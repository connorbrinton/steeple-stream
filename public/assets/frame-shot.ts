import { FramingProjection, type FramingCalibration } from "../../src/framingPath.js";
import type { PtzPosition } from "../../src/domain.js";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

type Vector = readonly [number, number, number];

function cameraBasis(yaw: number, pitch: number): readonly [Vector, Vector, Vector] {
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw),
    cp = Math.cos(pitch),
    sp = Math.sin(pitch);
  return [
    [cy, 0, -sy],
    [-sy * sp, cp, -cy * sp],
    [sy * cp, sp, cy * cp],
  ];
}

const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function drawSphereGrid(
  grid: HTMLCanvasElement,
  basis: readonly [Vector, Vector, Vector],
  yaw: number,
  pitch: number,
  focal: number,
  step: number,
) {
  const width = grid.clientWidth,
    height = grid.clientHeight;
  if (grid.width !== width || grid.height !== height) {
    grid.width = width;
    grid.height = height;
  }
  const context = grid.getContext("2d")!;
  context.clearRect(0, 0, width, height);
  context.strokeStyle = "rgba(198, 217, 225, 0.28)";
  context.beginPath();
  // Draw meridians and parallels on the same viewing sphere as the captured image.
  const span = Math.atan(Math.hypot(width, height) / (2 * focal)) * 1.5;
  for (const meridian of [false, true]) {
    const center = meridian ? yaw : pitch;
    for (let line = Math.floor((center - span) / step); line <= (center + span) / step; line++) {
      let drawing = false;
      for (let index = 0; index <= 40; index++) {
        const variable = (meridian ? pitch : yaw) + span * (index / 20 - 1);
        const longitude = meridian ? line * step : variable;
        const latitude = meridian ? variable : line * step;
        const ray: Vector = [
          Math.sin(longitude) * Math.cos(latitude),
          Math.sin(latitude),
          Math.cos(longitude) * Math.cos(latitude),
        ];
        const depth = dot(basis[2], ray);
        if (depth <= 0.1) {
          drawing = false;
          continue;
        }
        const x = width / 2 + (focal * dot(basis[0], ray)) / depth;
        const y = height / 2 + (focal * dot(basis[1], ray)) / depth;
        if (drawing) context.lineTo(x, y);
        else context.moveTo(x, y);
        drawing = true;
      }
    }
  }
  context.stroke();
}

export function installFrameShot(preview: HTMLElement, csrf: () => string) {
  const open = document.querySelector<HTMLButtonElement>("#frame-shot-open")!;
  const dialog = document.querySelector<HTMLDialogElement>("#frame-shot-dialog")!;
  const stage = dialog.querySelector<HTMLElement>(".frame-shot-stage")!;
  const image = stage.querySelector<HTMLCanvasElement>(".frame-shot-image")!;
  const grid = stage.querySelector<HTMLCanvasElement>(".frame-shot-grid")!;
  const moveStatus = document.querySelector<HTMLElement>("#frame-shot-move-status")!;
  const status = dialog.querySelector<HTMLElement>("[role=status]")!;
  const confirm = dialog.querySelector<HTMLButtonElement>("#frame-shot-confirm")!;
  const cancel = dialog.querySelector<HTMLButtonElement>("#frame-shot-cancel")!;
  let shot: { pose: PtzPosition; calibration: FramingCalibration } | undefined;
  let projection: FramingProjection;
  let target: PtzPosition;
  let submitting = false;
  let reading: AbortController | undefined;
  const pointers = new Map<number, { x: number; y: number }>();

  async function request(options?: RequestInit) {
    const response = await fetch("/api/ptz/frame", { cache: "no-store", ...options });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not frame the camera shot.");
    return data;
  }

  function render() {
    if (!shot || !stage.clientWidth) return;
    const { pose, calibration } = shot;
    const from = projection.project(pose);
    const to = projection.project(target);
    const sourceFocal = stage.clientWidth / (2 * Math.tan((from[1] - from[0]) / 2));
    const targetFocal = stage.clientWidth / (2 * Math.tan((to[1] - to[0]) / 2));
    const yaw = target.pan * calibration.panPerUnit;
    const pitch = target.tilt * calibration.tiltPerUnit;
    const source = cameraBasis(
      pose.pan * calibration.panPerUnit,
      pose.tilt * calibration.tiltPerUnit,
    );
    const view = cameraBasis(yaw, pitch);
    const rotate = (axis: Vector): Vector => [
      dot(axis, source[0]),
      dot(axis, source[1]),
      dot(axis, source[2]),
    ];
    const [x, y, z] = [rotate(view[0]), rotate(view[1]), rotate(view[2])] as const;
    const unchanged =
      pose.pan === target.pan && pose.tilt === target.tilt && pose.zoom === target.zoom;
    const scale = targetFocal / sourceFocal;
    // Unproject each source pixel onto the viewing sphere, then project into
    // the target camera. Pure rotation makes this mapping a homography.
    image.style.transform = unchanged
      ? "none"
      : `matrix3d(${scale * x[0]}, ${scale * y[0]}, 0, ${z[0] / sourceFocal},
      ${scale * x[1]}, ${scale * y[1]}, 0, ${z[1] / sourceFocal},
      0, 0, 1, 0,
      ${targetFocal * x[2]}, ${targetFocal * y[2]}, 0, ${z[2]})`;
    drawSphereGrid(grid, view, yaw, pitch, targetFocal, Math.PI / 36);
    confirm.disabled =
      submitting || (["pan", "tilt", "zoom"] as const).every((axis) => pose[axis] === target[axis]);
  }

  function adjust(dx: number, dy: number, zoomFactor = 1) {
    if (!shot || submitting) return;
    const { panPerUnit, tiltPerUnit, panRange, tiltRange, zoomSamples } = shot.calibration;
    const frame = projection.project(target);
    const half = (frame[1] - frame[0]) / 2;
    const nextHalf = Math.atan(Math.tan(half) / zoomFactor);
    const zoom = projection.poseAt([-nextHalf, nextHalf, 0, 0]).zoom;
    target = {
      pan: clamp(target.pan - (dx * (2 * half)) / stage.clientWidth / panPerUnit, ...panRange!),
      tilt: clamp(
        target.tilt - (dy * (frame[3] - frame[2])) / stage.clientHeight / tiltPerUnit,
        ...tiltRange!,
      ),
      zoom: clamp(zoom, zoomSamples[0]!.zoom, zoomSamples.at(-1)!.zoom),
    };
    render();
  }

  open.addEventListener("click", async () => {
    if (submitting) return;
    moveStatus.hidden = true;
    const video = Array.from(preview.querySelectorAll("video")).find(
      (candidate) => candidate.readyState >= 2 && candidate.getBoundingClientRect().width > 0,
    );
    if (!video) {
      alert("Play the camera preview before framing a shot.");
      return;
    }
    window.dispatchEvent(new Event("camera-framing-open"));
    dialog.showModal();
    status.textContent = "Reading camera position…";
    const controller = new AbortController();
    reading = controller;
    try {
      const data = await request({
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      });
      if (!dialog.open || controller.signal.aborted) return;
      shot = data;
      projection = new FramingProjection(data.calibration);
      target = { ...data.pose };
      image.width = video.videoWidth;
      image.height = video.videoHeight;
      stage.style.aspectRatio = `${image.width} / ${image.height}`;
      image.getContext("2d")!.drawImage(video, 0, 0);
      image.hidden = grid.hidden = false;
      status.textContent = "";
      render();
    } catch (error) {
      if (controller.signal.aborted) return;
      status.textContent =
        error instanceof Error ? error.message : "Could not read camera position.";
    }
  });

  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointers.size >= 2) return;
    stage.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  });
  stage.addEventListener("pointermove", (event) => {
    const prior = pointers.get(event.pointerId);
    if (!prior) return;
    const next = { x: event.clientX, y: event.clientY };
    const other = Array.from(pointers).find(([id]) => id !== event.pointerId)?.[1];
    pointers.set(event.pointerId, next);
    if (!other) adjust(next.x - prior.x, next.y - prior.y);
    else {
      const before = Math.hypot(prior.x - other.x, prior.y - other.y);
      const after = Math.hypot(next.x - other.x, next.y - other.y);
      if (before >= 8 && after >= 8)
        adjust((next.x - prior.x) / 2, (next.y - prior.y) / 2, after / before);
    }
  });
  stage.addEventListener("lostpointercapture", (event) => pointers.delete(event.pointerId));
  stage.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      adjust(0, 0, Math.exp(-clamp(event.deltaY, -100, 100) * 0.004));
    },
    { passive: false },
  );
  stage.addEventListener("keydown", (event) => {
    const movement: Record<string, [number, number, number?]> = {
      ArrowLeft: [24, 0],
      ArrowRight: [-24, 0],
      ArrowUp: [0, 24],
      ArrowDown: [0, -24],
      "+": [0, 0, 1.15],
      "=": [0, 0, 1.15],
      "-": [0, 0, 1 / 1.15],
    };
    const input = movement[event.key];
    if (input) {
      event.preventDefault();
      adjust(...input);
    }
  });
  new ResizeObserver(render).observe(stage);

  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    reading?.abort();
    reading = undefined;
    shot = undefined;
    pointers.clear();
    image.hidden = grid.hidden = true;
    confirm.disabled = true;
    open.focus();
  });
  window.addEventListener("camera-source-changed", () => {
    if (dialog.open && !submitting) dialog.close();
  });
  confirm.addEventListener("click", async () => {
    if (!shot || submitting) return;
    submitting = open.disabled = true;
    const start = shot.pose;
    const rounded = {
      pan: Math.round(target.pan),
      tilt: Math.round(target.tilt),
      zoom: Math.round(target.zoom),
    };
    dialog.close();
    moveStatus.textContent = "Moving camera…";
    moveStatus.hidden = false;
    try {
      await request({
        method: "POST",
        headers: { "content-type": "application/json", "x-steeple-csrf": csrf() },
        body: JSON.stringify({ start, target: rounded }),
        signal: AbortSignal.timeout(16000),
      });
      moveStatus.hidden = true;
    } catch (error) {
      moveStatus.textContent =
        error instanceof Error ? error.message : "Check the preview before trying again.";
    } finally {
      submitting = open.disabled = false;
    }
  });
}
