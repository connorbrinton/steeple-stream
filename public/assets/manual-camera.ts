export interface Velocity {
  pan: number;
  tilt: number;
  zoom: number;
}
const neutral = (): Velocity => ({ pan: 0, tilt: 0, zoom: 0 });
const maximumSpeed = 0.45;
export function deadZone(value: number, threshold = 0.12) {
  if (!Number.isFinite(value) || Math.abs(value) <= threshold) return 0;
  return (Math.sign(value) * (Math.min(Math.abs(value), 1) - threshold)) / (1 - threshold);
}
export function gamepadVelocity(pad: Gamepad): Velocity {
  const scale = pad.buttons[4]?.pressed ? 0.15 : 0.45;
  const stickZoom = deadZone(-(pad.axes[3] || 0));
  return {
    pan: deadZone(pad.axes[0] || 0) * scale,
    tilt: -deadZone(pad.axes[1] || 0) * scale,
    zoom:
      (stickZoom || deadZone((pad.buttons[7]?.value || 0) - (pad.buttons[6]?.value || 0))) * scale,
  };
}

export function gamepadIsNeutral(pad: Gamepad): boolean {
  return (
    deadZone(pad.axes[0] || 0) === 0 &&
    deadZone(pad.axes[1] || 0) === 0 &&
    deadZone(pad.axes[3] || 0) === 0 &&
    deadZone(pad.buttons[6]?.value || 0) === 0 &&
    deadZone(pad.buttons[7]?.value || 0) === 0
  );
}

export function joystickVelocity(dx: number, dy: number, radius: number) {
  const distance = Math.hypot(dx, dy);
  if (!distance || radius <= 0) return { pan: 0, tilt: 0 };
  const speed = deadZone(distance / radius) * maximumSpeed;
  if (!speed) return { pan: 0, tilt: 0 };
  return { pan: (dx / distance) * speed, tilt: (-dy / distance) * speed };
}

export function installManualCamera(csrf: () => string) {
  const host = document.querySelector<HTMLElement>("#manual-camera");
  if (!host) return () => {};
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  host.innerHTML = `<div class="camera-joysticks">
      <div><div class="control-label">Pan / tilt</div>
        <div class="camera-joystick camera-joystick-pan" role="group" aria-label="Pan and tilt joystick">
          <span class="joystick-origin" aria-hidden="true"></span>
          <span class="joystick-thumb" aria-hidden="true"></span>
        </div></div>
      <div><div class="control-label">Zoom</div>
        <div class="camera-joystick camera-joystick-zoom" role="group" aria-label="Zoom joystick">
          <span class="zoom-direction zoom-in" aria-hidden="true">+</span>
          <span class="zoom-direction zoom-out" aria-hidden="true">−</span>
          <span class="joystick-origin" aria-hidden="true"></span>
          <span class="joystick-thumb" aria-hidden="true"></span>
        </div></div>
    </div>
    <p class="meta">Press anywhere and drag to move. Drag farther for more speed; release to stop.</p>
    <p class="meta" role="status" id="camera-control-status"></p>`;
  const status = host.querySelector<HTMLElement>("#camera-control-status")!;
  const panPad = host.querySelector<HTMLElement>(".camera-joystick-pan")!;
  const zoomPad = host.querySelector<HTMLElement>(".camera-joystick-zoom")!;
  type Drag = { id: number; x: number; y: number; radius: number };
  const drags = new Map<HTMLElement, Drag>();
  let session = crypto.randomUUID();
  let pointer = neutral();
  let current = neutral();
  let armed = false;
  let inFlight = false;
  let wasMoving = false;
  let lastSent = 0;
  let activePad: number | null = null;
  let epoch = 0;
  let sequence = 0;

  const renderJoysticks = () => {
    for (const pad of [panPad, zoomPad]) {
      const drag = drags.get(pad);
      const x = drag?.x ?? pad.clientWidth / 2;
      const y = drag?.y ?? pad.clientHeight / 2;
      const radius = drag?.radius ?? Math.min(panPad.clientWidth, pad.clientHeight) * 0.35;
      const origin = pad.querySelector<HTMLElement>(".joystick-origin")!;
      const thumb = pad.querySelector<HTMLElement>(".joystick-thumb")!;
      origin.style.left = `${x}px`;
      origin.style.top = `${y}px`;
      thumb.style.left = `${x + (pad === panPad ? (current.pan / maximumSpeed) * radius : 0)}px`;
      thumb.style.top = `${y - ((pad === panPad ? current.tilt : current.zoom) / maximumSpeed) * radius}px`;
      pad.dataset.pan = String(pad === panPad ? current.pan : 0);
      pad.dataset.tilt = String(pad === panPad ? current.tilt : 0);
      pad.dataset.zoom = String(pad === zoomPad ? current.zoom : 0);
      pad.classList.toggle(
        "is-moving",
        pad === panPad ? Boolean(current.pan || current.tilt) : Boolean(current.zoom),
      );
    }
  };

  const send = async (velocity: Velocity, keepalive = false) => {
    const token = csrf();
    if (!token) return;
    const response = await fetch("/api/ptz/move", {
      method: "POST",
      keepalive,
      signal: AbortSignal.timeout(3000),
      headers: { "content-type": "application/json", "x-steeple-csrf": token },
      body: JSON.stringify({ ...velocity, session, sequence: sequence++ }),
    });
    if (!response.ok) {
      const body = await response.json();
      throw new Error(body.error || "Camera movement failed");
    }
  };
  const stop = () => {
    epoch++;
    pointer = neutral();
    current = neutral();
    drags.clear();
    renderJoysticks();
    armed = false;
    if (wasMoving) void send(neutral(), true).catch(() => {});
    wasMoving = false;
  };
  const reset = () => {
    stop();
    activePad = null;
    session = crypto.randomUUID();
    sequence = 0;
    status.textContent = "";
  };
  window.addEventListener("blur", reset, options);
  window.addEventListener("pagehide", reset, options);
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) reset();
    },
    options,
  );
  window.addEventListener(
    "gamepaddisconnected",
    (event) => {
      if (event.gamepad.index === activePad) reset();
    },
    options,
  );
  window.addEventListener("camera-source-changed", reset, options);
  window.addEventListener("camera-connection-lost", reset, options);
  window.addEventListener("camera-framing-open", reset, options);
  document.querySelector("#ptz-controls")?.addEventListener("click", reset, {
    ...options,
    capture: true,
  });
  for (const pad of [panPad, zoomPad]) {
    pad.addEventListener(
      "pointerdown",
      (event) => {
        if (!csrf() || event.button !== 0 || drags.has(pad)) return;
        if (!drags.size) reset();
        const rect = pad.getBoundingClientRect();
        drags.set(pad, {
          id: event.pointerId,
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
          radius: Math.min(panPad.clientWidth, pad.clientHeight) * 0.35,
        });
        pad.setPointerCapture(event.pointerId);
        renderJoysticks();
        event.preventDefault();
      },
      options,
    );
    pad.addEventListener(
      "pointermove",
      (event) => {
        const drag = drags.get(pad);
        if (!drag || drag.id !== event.pointerId) return;
        const rect = pad.getBoundingClientRect();
        const dx = event.clientX - rect.left - drag.x;
        const dy = event.clientY - rect.top - drag.y;
        if (pad === panPad) Object.assign(pointer, joystickVelocity(dx, dy, drag.radius));
        else pointer.zoom = deadZone(-dy / drag.radius) * maximumSpeed;
        event.preventDefault();
      },
      options,
    );
    const release = (event: PointerEvent) => {
      if (drags.get(pad)?.id !== event.pointerId) return;
      drags.delete(pad);
      if (pad === panPad) {
        pointer.pan = 0;
        pointer.tilt = 0;
        current.pan = 0;
        current.tilt = 0;
      } else {
        pointer.zoom = 0;
        current.zoom = 0;
      }
      renderJoysticks();
      if (wasMoving) void send({ ...current }, true).catch(() => {});
      wasMoving = Object.values(current).some(Boolean);
    };
    pad.addEventListener("pointerup", release, options);
    pad.addEventListener("pointercancel", release, options);
    pad.addEventListener("lostpointercapture", release, options);
  }
  const showStatus = (message: string) => {
    if (status.textContent !== message) status.textContent = message;
  };
  const timer = setInterval(() => {
    if (
      !csrf() ||
      document.hidden ||
      !document.hasFocus() ||
      host.closest("[hidden]") ||
      document.querySelector("#frame-shot-dialog[open]")
    ) {
      if (wasMoving || activePad !== null || drags.size) reset();
      return;
    }
    let target = pointer;
    if (!drags.size) {
      const pads = navigator.getGamepads?.() || [];
      const pad =
        activePad === null
          ? Array.from(pads).find((entry) => entry?.mapping === "standard")
          : pads[activePad];
      if (pad?.mapping === "standard") {
        activePad = pad.index;
        armed ||= gamepadIsNeutral(pad);
        if (armed) target = gamepadVelocity(pad);
        showStatus(
          armed
            ? "Gamepad connected. Left stick to aim, right stick or triggers to zoom."
            : "Release sticks and triggers to enable camera control.",
        );
      } else if (activePad !== null) {
        reset();
        target = pointer;
        showStatus("");
      }
    }
    for (const key of ["pan", "tilt", "zoom"] as const)
      current[key] = target[key] === 0 ? 0 : current[key] + (target[key] - current[key]) * 0.6;
    renderJoysticks();
    const moving = Object.values(current).some(Boolean);
    if (!moving && !wasMoving) return;
    if (inFlight || Date.now() - lastSent < 100) return;
    inFlight = true;
    wasMoving = moving;
    lastSent = Date.now();
    const sentEpoch = epoch;
    void send({ ...current })
      .catch((error: unknown) => {
        if (sentEpoch !== epoch) return;
        reset();
        showStatus(error instanceof Error ? error.message : "Camera connection lost");
      })
      .finally(() => {
        inFlight = false;
      });
  }, 50);
  return () => {
    clearInterval(timer);
    listeners.abort();
    reset();
  };
}
