import { FramingProjection, type FramingCalibration } from "../../src/framingPath.js";
import type { PtzPosition } from "../../src/domain.js";
import { createFramePanorama } from "./frame-panorama.js";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

type Point = { x: number; y: number };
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

async function request(options?: RequestInit) {
  const response = await fetch("/api/ptz/frame", { cache: "no-store", ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Could not frame the camera shot.");
  return data;
}

export function installFrameShot(preview: HTMLElement, csrf: () => string) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const open = document.querySelector<HTMLButtonElement>("#frame-shot-open")!;
  const dialog = document.querySelector<HTMLDialogElement>("#frame-shot-dialog")!;
  const stage = dialog.querySelector<HTMLElement>(".frame-shot-stage")!;
  const image = stage.querySelector<HTMLCanvasElement>(".frame-shot-image")!;
  const panoramaCanvas = stage.querySelector<HTMLCanvasElement>(".frame-shot-panorama")!;
  let panorama: ReturnType<typeof createFramePanorama>;
  let panoramaReady = false;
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
  let limitToastTimer: ReturnType<typeof setTimeout>;
  const pointers = new Map<number, Point>();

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
    if (panoramaReady) panorama?.draw(view, targetFocal);
    drawSphereGrid(grid, view, yaw, pitch, targetFocal, Math.PI / 36);
    confirm.disabled =
      submitting || (["pan", "tilt", "zoom"] as const).every((axis) => pose[axis] === target[axis]);
  }

  function adjust(from: Point, to: Point, zoomFactor = 1) {
    if (!shot || submitting) return;
    const { panPerUnit, tiltPerUnit, panRange, tiltRange, zoomSamples } = shot.calibration;
    const frame = projection.project(target);
    const half = (frame[1] - frame[0]) / 2;
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const focal = width / (2 * Math.tan(half));
    const nextHalf = Math.atan(Math.tan(half) / zoomFactor);
    const zoom =
      zoomFactor === 1
        ? target.zoom
        : clamp(
            projection.poseAt([-nextHalf, nextHalf, 0, 0]).zoom,
            zoomSamples[0]!.zoom,
            zoomSamples.at(-1)!.zoom,
          );
    const zoomed = projection.project({ ...target, zoom });
    const nextFocal = width / (2 * Math.tan((zoomed[1] - zoomed[0]) / 2));

    // Keep the same world ray under the pointer as the lens and aim change.
    const yaw = target.pan * panPerUnit;
    const [right, down, forward] = cameraBasis(yaw, target.tilt * tiltPerUnit);
    const u = (from.x - width / 2) / focal;
    const v = (from.y - height / 2) / focal;
    const ray: Vector = [
      forward[0] + u * right[0] + v * down[0],
      forward[1] + u * right[1] + v * down[1],
      forward[2] + u * right[2] + v * down[2],
    ];
    const x = (to.x - width / 2) / nextFocal;
    const y = (to.y - height / 2) / nextFocal;
    const worldY = ray[1] / Math.hypot(...ray);
    const pitch =
      Math.asin(clamp((worldY * Math.hypot(x, y, 1)) / Math.hypot(y, 1), -1, 1)) - Math.atan(y);
    const aimYaw =
      Math.atan2(ray[0], ray[2]) - Math.atan2(x, Math.cos(pitch) - y * Math.sin(pitch));
    const yawDelta = Math.atan2(Math.sin(aimYaw - yaw), Math.cos(aimYaw - yaw));
    const pan = (yaw + yawDelta) / panPerUnit;
    const tilt = pitch / tiltPerUnit;
    target = {
      pan: clamp(pan, ...panRange!),
      tilt: clamp(tilt, ...tiltRange!),
      zoom,
    };
    if (Math.abs(pan - target.pan) > 0.01 || Math.abs(tilt - target.tilt) > 0.01) {
      const message = "Reached the framing limit in this direction.";
      if (status.textContent !== message) status.textContent = message;
      clearTimeout(limitToastTimer);
      limitToastTimer = setTimeout(() => {
        status.textContent = "";
      }, 1800);
    }
    render();
  }

  function stagePoint(event: MouseEvent): Point {
    const bounds = stage.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  open.addEventListener(
    "click",
    async () => {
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
        const background = new Image();
        background.addEventListener(
          "load",
          () => {
            if (!dialog.open || controller.signal.aborted) return;
            panorama ??= createFramePanorama(panoramaCanvas);
            panoramaReady = panorama?.load(background) ?? false;
            panoramaCanvas.hidden = !panoramaReady;
            render();
          },
          { once: true },
        );
        background.src = "/api/ptz/frame/panorama";
      } catch (error) {
        if (controller.signal.aborted) return;
        status.textContent =
          error instanceof Error ? error.message : "Could not read camera position.";
      }
    },
    { signal },
  );

  stage.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0 || pointers.size >= 2) return;
      stage.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, stagePoint(event));
    },
    { signal },
  );
  stage.addEventListener(
    "pointermove",
    (event) => {
      const prior = pointers.get(event.pointerId);
      if (!prior) return;
      const next = stagePoint(event);
      const other = Array.from(pointers).find(([id]) => id !== event.pointerId)?.[1];
      pointers.set(event.pointerId, next);
      if (!other) adjust(prior, next);
      else {
        const before = Math.hypot(prior.x - other.x, prior.y - other.y);
        const after = Math.hypot(next.x - other.x, next.y - other.y);
        if (before >= 8 && after >= 8)
          adjust(
            { x: (prior.x + other.x) / 2, y: (prior.y + other.y) / 2 },
            { x: (next.x + other.x) / 2, y: (next.y + other.y) / 2 },
            after / before,
          );
      }
    },
    { signal },
  );
  stage.addEventListener("lostpointercapture", (event) => pointers.delete(event.pointerId), {
    signal,
  });
  stage.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const point = stagePoint(event);
      adjust(point, point, Math.exp(-clamp(event.deltaY, -100, 100) * 0.004));
    },
    { passive: false, signal },
  );
  stage.addEventListener(
    "keydown",
    (event) => {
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
        const center = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
        adjust(center, { x: center.x + input[0], y: center.y + input[1] }, input[2]);
      }
    },
    { signal },
  );
  const observer = new ResizeObserver(render);
  observer.observe(stage);

  cancel.addEventListener("click", () => dialog.close(), { signal });
  dialog.addEventListener(
    "close",
    () => {
      clearTimeout(limitToastTimer);
      status.textContent = "";
      reading?.abort();
      reading = undefined;
      shot = undefined;
      pointers.clear();
      panoramaReady = false;
      image.hidden = grid.hidden = panoramaCanvas.hidden = true;
      confirm.disabled = true;
      open.focus();
    },
    { signal },
  );
  const sourceChanged = () => {
    if (dialog.open && !submitting) dialog.close();
  };
  window.addEventListener("camera-source-changed", sourceChanged, { signal });
  confirm.addEventListener(
    "click",
    async () => {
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
    },
    { signal },
  );
  return () => {
    listeners.abort();
    observer.disconnect();
    reading?.abort();
    clearTimeout(limitToastTimer);
    window.removeEventListener("camera-source-changed", sourceChanged);
    if (dialog.open) dialog.close();
  };
}
