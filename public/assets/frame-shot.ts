import { FramingProjection, type FramingCalibration } from "../../src/framingPath.js";
import type { PtzPosition } from "../../src/domain.js";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function installFrameShot(preview: HTMLElement, csrf: () => string) {
  const open = document.querySelector<HTMLButtonElement>("#frame-shot-open")!;
  const dialog = document.querySelector<HTMLDialogElement>("#frame-shot-dialog")!;
  const stage = dialog.querySelector<HTMLElement>(".frame-shot-stage")!;
  const image = stage.querySelector("canvas")!;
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
    if (!shot) return;
    const { pose, calibration } = shot;
    const from = projection.project(pose);
    const to = projection.project(target);
    const sourceFocal = stage.clientWidth / (2 * Math.tan((from[1] - from[0]) / 2));
    const targetFocal = stage.clientWidth / (2 * Math.tan((to[1] - to[0]) / 2));
    const yaw = (target.pan - pose.pan) * calibration.panPerUnit;
    const pitch = (target.tilt - pose.tilt) * calibration.tiltPerUnit;
    const cy = Math.cos(yaw),
      sy = Math.sin(yaw),
      cp = Math.cos(pitch),
      sp = Math.sin(pitch);
    const scale = targetFocal / sourceFocal;
    // Perspective projection of the frozen image plane into the proposed camera view.
    image.style.transform = `matrix3d(${scale * cy}, ${-scale * sp * sy}, 0, ${(cp * sy) / sourceFocal},
      0, ${scale * cp}, 0, ${sp / sourceFocal},
      0, 0, 1, 0,
      ${-targetFocal * sy}, ${-targetFocal * sp * cy}, 0, ${cp * cy})`;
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
      image.getContext("2d")!.drawImage(video, 0, 0);
      image.hidden = false;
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
  dialog.addEventListener("cancel", (event) => {
    if (submitting) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    reading?.abort();
    reading = undefined;
    shot = undefined;
    pointers.clear();
    image.hidden = true;
    confirm.disabled = true;
    open.focus();
  });
  window.addEventListener("camera-source-changed", () => {
    if (dialog.open && !submitting) dialog.close();
  });
  confirm.addEventListener("click", async () => {
    if (!shot || submitting) return;
    submitting = cancel.disabled = confirm.disabled = true;
    status.textContent = "Moving camera…";
    try {
      const rounded = {
        pan: Math.round(target.pan),
        tilt: Math.round(target.tilt),
        zoom: Math.round(target.zoom),
      };
      await request({
        method: "POST",
        headers: { "content-type": "application/json", "x-steeple-csrf": csrf() },
        body: JSON.stringify({ start: shot.pose, target: rounded }),
        signal: AbortSignal.timeout(16000),
      });
      dialog.close();
    } catch (error) {
      status.textContent =
        error instanceof Error ? error.message : "Check the preview before trying again.";
      shot = undefined;
    } finally {
      submitting = cancel.disabled = false;
    }
  });
}
