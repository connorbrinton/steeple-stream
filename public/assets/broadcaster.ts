import { connection } from "./connection.js";
import { installFrameShot } from "./frame-shot.js";
import { installManualCamera } from "./manual-camera.js";

function isUnitSelection(
  value: unknown,
): value is { code: "unit-selection-required"; units: Array<{ id: string; name: string }> } {
  if (!value || typeof value !== "object") return false;
  const payload = value as { code?: unknown; units?: unknown };
  return payload.code === "unit-selection-required" && Array.isArray(payload.units);
}

function previewStreamKey(ingest) {
  if (!ingest) return "ingest:unknown";
  return JSON.stringify({
    status: ingest.status || null,
    ready: Boolean(ingest.ready),
    startedAt: ingest.startedAt || null,
    sourceName: ingest.sourceName || null,
    error: ingest.lastError?.message || null,
  });
}

function loadHlsScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Hls) return resolve();
    const script = document.createElement("script");
    script.src = "/vendor/hls.min.js";
    script.addEventListener("load", () => resolve(), { once: true });
    script.addEventListener("error", () => reject(new Error("Could not load HLS preview")), {
      once: true,
    });
    document.head.append(script);
  });
}

function workerCommit(worker: ServiceWorker | null): Promise<string> {
  if (!worker) return Promise.resolve("Not installed");
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let complete = false;
    const finish = (value: string) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      channel.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish("No response"), 2000);
    channel.port1.addEventListener("message", (event) => {
      finish(typeof event.data?.commit === "string" ? event.data.commit : "Unknown");
    });
    channel.port1.start();
    try {
      worker.postMessage({ type: "GET_VERSION" }, [channel.port2]);
    } catch {
      finish("Unavailable");
    }
  });
}

async function cacheDiagnostics(): Promise<string> {
  if (!("caches" in window)) return "Cache Storage unavailable";
  const required = ["/app-shell", "/build/app.js", "/build/app.css"];
  const keys = (await caches.keys()).filter((key) => key.startsWith("workbox-precache-"));
  if (!keys.length) return "No Workbox cache installed";
  const descriptions: string[] = [];
  for (const name of keys) {
    const cache = await caches.open(name);
    const cachedPaths = new Set(
      (await cache.keys()).map((request) => new URL(request.url).pathname),
    );
    const missing = required.filter((url) => !cachedPaths.has(url));
    descriptions.push(
      missing.length
        ? `Incomplete (missing: ${missing.join(", ")})`
        : `Complete (${cachedPaths.size} cached resources)`,
    );
  }
  return descriptions.join("; ");
}

// oxlint-disable no-underscore-dangle -- Vite injects this build-time identifier.
declare const __STEEPLE_BUILD_COMMIT__: string;

// This revision is baked into the JS bundle. It remains available even if the
// appliance has upgraded while this browser is running an older offline shell.
const clientCommit =
  typeof __STEEPLE_BUILD_COMMIT__ === "string" ? __STEEPLE_BUILD_COMMIT__ : "development";
// oxlint-enable no-underscore-dangle
const shortCommit = (revision: string) =>
  /^[0-9a-f]{40}$/i.test(revision) ? revision.slice(0, 9) : revision;

export function mountBroadcaster(root: ParentNode = document) {
  const signalController = new AbortController();
  const { signal } = signalController;
  const requestSignal = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  let eventStream: EventSource | undefined;
  const intervals: ReturnType<typeof setInterval>[] = [];
  const repeat = (callback: () => void, ms: number) => {
    intervals.push(setInterval(callback, ms));
  };
  const broadcasterStatus = root.querySelector<HTMLElement>("#broadcaster-status")!;
  const statusDot = root.querySelector("#status-dot")!;
  const statusLabel = root.querySelector("#status-label")!;
  const details = root.querySelector<HTMLElement>("#broadcast-details")!;
  const broadcastControlsGroup = root.querySelector("#broadcast-controls-group")!;
  const ptzControls = root.querySelector("#ptz-controls")!;
  const adminPreview = root.querySelector<HTMLElement>("#admin-preview")!;
  const reframeShot = root.querySelector<HTMLButtonElement>("#frame-shot-open")!;
  const previewTransport = root.querySelector<HTMLElement>("#preview-connection-status")!;
  const unitDialog = root.querySelector<HTMLDialogElement>("#unit-dialog")!;
  const unitDialogOptions = root.querySelector("#unit-dialog-options")!;
  const rtmpsServer = root.querySelector<HTMLInputElement>("#rtmps-server")!;
  const rtmpsKey = root.querySelector<HTMLInputElement>("#rtmps-key")!;
  const rtmpsStatus = root.querySelector<HTMLElement>("#rtmps-status")!;
  let rtmpsInitialized = false;

  async function refreshRtmps(fillForm = false) {
    if (signal.aborted || !sessionReady || broadcastControlsGroup.hidden) return;
    try {
      const response = await fetch("/api/broadcast/rtmps", {
        cache: "no-store",
        signal: requestSignal(5000),
      });
      if (!response.ok) throw new Error("RTMPS status is unavailable");
      const state = await response.json();
      if (signal.aborted) return;
      if (fillForm || !rtmpsInitialized) {
        rtmpsServer.value = state.serverUrl || "";
        rtmpsKey.value = "";
        rtmpsInitialized = true;
      }
      rtmpsStatus.textContent = state.enabled
        ? "Destination saved · " + state.status + (state.lastError ? " · " + state.lastError : "")
        : "RTMPS disabled. Local broadcasting is unaffected.";
    } catch {
      if (!signal.aborted)
        rtmpsStatus.textContent = "RTMPS status unavailable; check your connection.";
    }
  }

  root.querySelector("#rtmps-save")!.addEventListener(
    "click",
    async () => {
      try {
        await post(
          "/api/broadcast/rtmps",
          {
            serverUrl: rtmpsServer.value,
            streamKey: rtmpsKey.value,
          },
          "PUT",
          false,
        );
        await refreshRtmps(true);
      } catch (error) {
        console.warn("Could not save RTMPS settings", error);
      }
    },
    { signal },
  );
  root.querySelector("#rtmps-disable")!.addEventListener(
    "click",
    async () => {
      try {
        await post("/api/broadcast/rtmps", { enabled: false }, "PUT", false);
        await refreshRtmps(true);
      } catch (error) {
        console.warn("Could not disable RTMPS", error);
      }
    },
    { signal },
  );

  let latestHealth: { ingest?: unknown } | null = null;
  let latestState: unknown = null;
  let latestPreviewSignature = "";
  let csrfToken = "";
  let sessionReady = false;
  let sessionPending = false;
  let connectionGeneration = 0;
  let refreshing = false;
  let signInPending = false;
  let previewRequested = false;
  let previewPlaying = false;
  let previewAssets: Promise<void> | null = null;
  const presetStorageKey = `steeple:camera-presets:${location.pathname}`;
  let presetSignature = "";
  let latestRecall = 0;
  let pendingSmoothRecall: { operationId: string; finish(error: string | null): void } | null =
    null;
  let currentPresetId: string | null = null;
  let manualSourceSignature = "";

  root.querySelector("#start")!.addEventListener("click", () => startBroadcast(), { signal });
  root
    .querySelector("#unit-dialog-cancel")!
    .addEventListener("click", () => unitDialog.close(), { signal });
  root
    .querySelector("#chapel")!
    .addEventListener("click", () => post("/api/broadcast/mode", { mode: "chapel" }), { signal });
  root
    .querySelector("#sacrament")!
    .addEventListener("click", () => post("/api/broadcast/mode", { mode: "sacrament" }), {
      signal,
    });
  root
    .querySelector("#end")!
    .addEventListener("click", () => post("/api/broadcast/end"), { signal });

  async function post(
    url,
    body = {},
    method: "POST" | "PUT" = "POST",
    refreshAfter = true,
    awaitRecallEvent = false,
  ) {
    if (signal.aborted) throw new Error("Broadcaster is unmounted");
    if (!csrfToken) {
      alert("Connecting to camera control. Check your connection and try again.");
      throw new Error("Not connected to camera control");
    }
    const response = await fetch(url, {
      method,
      headers: { "content-type": "application/json", "x-steeple-csrf": csrfToken },
      body: JSON.stringify(body),
      signal: requestSignal(5000),
    }).catch((error) => {
      if (signal.aborted) throw error;
      if (awaitRecallEvent) return null;
      alert("Could not send the request. Check your connection and try again.");
      throw error;
    });
    if (signal.aborted || !response) return null;
    if (!response.ok) {
      const payload = await response.json().catch(() => ({ error: response.statusText }));
      if (signal.aborted) return null;
      if (payload.code === "unit-selection-required")
        throw Object.assign(new Error(payload.error), { payload });
      alert(payload.error);
      throw new Error(payload.error);
    }
    const payload = await response.json().catch(() => null);
    if (!signal.aborted && method === "POST" && refreshAfter) await refresh();
    return payload;
  }

  async function startBroadcast(unitId?: string) {
    try {
      await post("/api/broadcast/start", unitId ? { unitId } : {});
      if (!signal.aborted && unitDialog.open) unitDialog.close();
    } catch (error) {
      if (signal.aborted) return;
      const payload = error instanceof Error && "payload" in error ? error.payload : null;
      if (!isUnitSelection(payload)) return;
      unitDialogOptions.innerHTML = "";
      for (const unit of payload.units) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "button primary";
        button.textContent = unit.name;
        button.addEventListener("click", () => startBroadcast(unit.id), { signal });
        unitDialogOptions.append(button);
      }
      unitDialog.showModal();
    }
  }

  function redirectIfSignedOut(response: Response): boolean {
    // A manual fetch exposes Cloudflare Access's cross-origin login redirect
    // as an opaque redirect, without trying to follow it through CORS.
    if (signal.aborted) return true;
    if (response.status !== 401 && response.type !== "opaqueredirect") return false;
    if (!signInPending) {
      signInPending = true;
      const returnTo = encodeURIComponent(location.pathname + location.search);
      location.replace(`/auth/login?returnTo=${returnTo}`);
    }
    return true;
  }

  async function refresh() {
    if (refreshing || signal.aborted) return;
    refreshing = true;
    const generation = connectionGeneration;
    try {
      const response = await fetch("/api/state", {
        cache: "no-store",
        redirect: "manual",
        signal: requestSignal(6000),
      });
      if (generation !== connectionGeneration || redirectIfSignedOut(response)) return;
      if (!response.ok) throw new Error(`Could not refresh camera state: ${response.status}`);
      const state = await response.json();
      if (signal.aborted || generation !== connectionGeneration) return;
      renderState(state);

      // A slow health/preview endpoint must not delay camera controls.
      void fetch("/api/health", { cache: "no-store", signal: requestSignal(6000) })
        .then((result) => {
          if (!result.ok) throw new Error(`Health request failed: ${result.status}`);
          return result.json();
        })
        .then((healthState) => {
          if (signal.aborted || generation !== connectionGeneration) return;
          latestHealth = healthState;
          if (previewRequested && window.SteeplePlayer && latestState) renderPreview(latestState);
        })
        .catch(console.error);
    } finally {
      refreshing = false;
      if (generation !== connectionGeneration && sessionReady && !signal.aborted)
        void refresh().catch(console.error);
    }
  }

  function renderState(state) {
    if (signal.aborted) return;
    const controlSource = JSON.stringify(state.cameraControlSource || state.source);
    if (manualSourceSignature && controlSource !== manualSourceSignature)
      window.dispatchEvent(new Event("camera-source-changed"));
    manualSourceSignature = controlSource;
    latestState = state;
    const broadcast = state.broadcast;
    const capabilities = state.capabilities || {};
    broadcastControlsGroup.hidden = !capabilities.broadcastControls;
    root.querySelector("#chapel")!.hidden = !capabilities.sceneControls;
    root.querySelector("#sacrament")!.hidden = !capabilities.sceneControls;
    broadcasterStatus.hidden = !capabilities.broadcastControls;
    statusDot.className = `dot ${broadcast.status === "live" ? broadcast.mode : ""}`;
    statusLabel.textContent =
      broadcast.status === "live" ? `${broadcast.mode} live` : broadcast.status;
    const association = broadcast.association;
    details.hidden = !association;
    details.textContent = association
      ? `Unit: ${association.unitName}. Meeting: ${association.title}.`
      : "";
    root.querySelector("#chapel")!.classList.toggle("active", broadcast.mode === "chapel");
    root.querySelector("#sacrament")!.classList.toggle("active", broadcast.mode === "sacrament");
    if (previewRequested && window.SteeplePlayer) renderPreview(state);
    else if (!previewRequested) {
      const playback = broadcast.playback || state.preview;
      if (playback?.hlsUrl || playback?.webrtcUrl) requestPreview();
    }
    renderPtzControls(state);
    try {
      localStorage.setItem(
        presetStorageKey,
        JSON.stringify({
          cameraReady: Boolean(
            state.cameraControlSource?.ndi?.sourceName ||
            (state.source?.type === "ndi" && state.source?.ndi?.sourceName),
          ),
          presets: state.ptz.presets.map((preset) => ({
            id: preset.id,
            name: preset.name,
            group: preset.group,
            ndiPreset: preset.ndiPreset,
          })),
        }),
      );
    } catch {
      // Storage may be unavailable; online controls still work.
    }
  }

  let coordinatedRecall = false;
  function renderPtzControls(state) {
    coordinatedRecall = state.ptz.coordinatedRecall === true;
    reframeShot.hidden = !coordinatedRecall || !previewPlaying;
    const cameraReady =
      typeof state.cameraReady === "boolean"
        ? state.cameraReady
        : Boolean(
            state.cameraControlSource?.ndi?.sourceName ||
            (state.source?.type === "ndi" && state.source?.ndi?.sourceName),
          );
    const signature = JSON.stringify([
      state.ptz.presets,
      cameraReady,
      state.cameraControlSource || state.source,
    ]);
    if (signature === presetSignature) return;
    presetSignature = signature;
    latestRecall++;
    ptzControls.innerHTML = "";
    const groups = new Map();
    for (const preset of state.ptz.presets) {
      const group = preset.group || "Other";
      if (!groups.has(group)) {
        const section = document.createElement("section");
        const heading = document.createElement("h3");
        heading.textContent = group;
        const controls = document.createElement("div");
        controls.className = "controls";
        section.append(heading, controls);
        ptzControls.append(section);
        groups.set(group, controls);
      }
      const button = document.createElement("button");
      button.className = "button";
      button.dataset.presetId = preset.id;
      button.textContent = preset.name;
      button.disabled = !cameraReady;
      button.title = cameraReady
        ? `Camera preset ${preset.ndiPreset}`
        : "Camera control source is not configured";
      button.addEventListener("click", () => recallPreset(button, preset.id, !!preset.position), {
        signal,
      });
      button.addEventListener(
        "animationend",
        (event) => {
          if (event.target === button && event.animationName.startsWith("preset-recent"))
            button.classList.remove("preset-recent");
        },
        { signal },
      );
      groups.get(group).append(button);
    }
    renderCurrentPreset();
  }

  async function recallPreset(button, presetId, hasPosition = false) {
    if (signal.aborted) return;
    const request = ++latestRecall;
    const smooth = hasPosition && coordinatedRecall;
    pendingSmoothRecall?.finish(null);
    for (const other of ptzControls.querySelectorAll("button")) {
      other.classList.remove("preset-pending", "preset-recent");
      other.removeAttribute("aria-busy");
      other.removeAttribute("aria-current");
    }
    button.classList.add("preset-pending");
    button.setAttribute("aria-busy", "true");
    if (smooth) {
      const operationId = crypto.randomUUID();
      const finish = (error: string | null) => {
        clearTimeout(timer);
        clearTimeout(statusTimer);
        if (pendingSmoothRecall?.operationId !== operationId) return;
        pendingSmoothRecall = null;
        if (signal.aborted || request !== latestRecall || !ptzControls.contains(button)) return;
        button.classList.remove("preset-pending");
        button.removeAttribute("aria-busy");
        renderCurrentPreset();
        if (error) alert(error);
      };
      let statusTimer: ReturnType<typeof setTimeout>;
      const checkResult = async () => {
        try {
          const response = await fetch(`/api/ptz/recall/${operationId}`, {
            cache: "no-store",
            signal: requestSignal(2500),
          });
          if (response.status === 200) {
            const { error } = await response.json();
            finish(error);
          }
        } catch {
          // A transient status request failure can recover on the next check.
        } finally {
          if (!signal.aborted && pendingSmoothRecall?.operationId === operationId)
            statusTimer = setTimeout(() => void checkResult(), 2500);
        }
      };
      const timer = setTimeout(
        () => finish("Camera recall result was not received. Check the preview before retrying."),
        65000,
      );
      pendingSmoothRecall = { operationId, finish };
      statusTimer = setTimeout(() => void checkResult(), 6500);
      try {
        await post(
          "/api/ptz/recall",
          { presetId, mode: "smooth", operationId },
          "POST",
          false,
          true,
        );
      } catch {
        finish(null);
      }
      return;
    }
    try {
      await post("/api/ptz/recall", { presetId, mode: "native" }, "POST", false);
      if (signal.aborted || request !== latestRecall || !ptzControls.contains(button)) return;
      button.classList.remove("preset-pending");
      button.removeAttribute("aria-busy");
      // Restart the recent-request animation even when the same preset is tapped again.
      void button.offsetWidth;
      button.classList.add("preset-recent");
      refresh().catch(console.error);
    } catch {
      if (signal.aborted || request !== latestRecall) return;
      button.classList.remove("preset-pending");
      button.removeAttribute("aria-busy");
    }
  }

  function renderCurrentPreset() {
    const presetId = ptzControls.querySelector(".preset-pending") ? null : currentPresetId;
    for (const button of ptzControls.querySelectorAll("button")) {
      if (button.dataset.presetId === presetId) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }

  function setPreviewPlaying(playing: boolean) {
    if (signal.aborted) return;
    previewPlaying = playing;
    reframeShot.hidden = !coordinatedRecall || !playing;
    if (playing) window.SteepleEarlyPlay?.playing();
  }

  for (const event of ["playing", "emptied", "ended", "error"]) {
    adminPreview.addEventListener(
      event,
      (update) => {
        const video = update.target;
        if (!(video instanceof HTMLVideoElement) || video.classList.contains("webrtc-prewarm"))
          return;
        if (event === "emptied" && adminPreview.querySelector(".webrtc-prewarm-visible")) return;
        setPreviewPlaying(event === "playing");
      },
      { capture: true, signal },
    );
  }

  function showPreviewTransport({ transport }: { transport: string }) {
    if (signal.aborted) return;
    const label = transport === "hls" ? "HLS" : transport.startsWith("webrtc-") ? "WebRTC" : "";
    previewTransport.textContent = label;
    previewTransport.hidden = !label;
  }

  function renderPreview(state) {
    if (signal.aborted) return;
    if (window.SteeplePlayer.renderPreviewStatus(adminPreview, state.source)) {
      setPreviewPlaying(false);
      showPreviewTransport({ transport: "unavailable" });
      return;
    }
    const broadcast = state.broadcast;
    const playback = broadcast.playback || state.preview;
    const hlsUrl = playback?.hlsUrl;
    const webrtcUrl = playback?.webrtcUrl;
    const streamKey = previewStreamKey(latestHealth?.ingest);
    if (latestPreviewSignature !== streamKey) showPreviewTransport({ transport: "connecting" });
    latestPreviewSignature = streamKey;
    if (hlsUrl && webrtcUrl) {
      window.SteeplePlayer.renderHybridLive(adminPreview, playback, {
        autoplay: true,
        startMuted: true,
        liveOnly: true,
        onAutoplayBlocked: () => window.SteepleEarlyPlay?.blocked(),
        controls: false,
        timeline: false,
        timeoutMs: 4000,
        streamKey,
        onTransport: showPreviewTransport,
      });
      return;
    }
    if (webrtcUrl) {
      window.SteeplePlayer.renderWebRtc(adminPreview, webrtcUrl, {
        autoplay: true,
        startMuted: true,
        liveOnly: true,
        onAutoplayBlocked: () => window.SteepleEarlyPlay?.blocked(),
        controls: false,
        timeoutMs: 4000,
        streamKey,
        retry: true,
        onTransport: showPreviewTransport,
      }).catch(() => {
        if (signal.aborted) return;
        setPreviewPlaying(false);
        window.SteeplePlayer.renderSlate(
          adminPreview,
          "Preview Waiting",
          "No playable stream is available yet.",
        );
      });
      return;
    }
    if (hlsUrl) {
      window.SteeplePlayer.renderHls(adminPreview, hlsUrl, {
        autoplay: true,
        startMuted: true,
        liveOnly: true,
        onAutoplayBlocked: () => window.SteepleEarlyPlay?.blocked(),
        controls: false,
        streamKey,
        onTransport: showPreviewTransport,
      });
      return;
    }
    setPreviewPlaying(false);
    showPreviewTransport({ transport: "unavailable" });
    window.SteeplePlayer.renderSlate(
      adminPreview,
      "Preview Unavailable",
      "No local preview URL is configured.",
    );
  }

  /** Show last-known controls before making a network request. */
  function restorePresets() {
    try {
      const snapshot = JSON.parse(localStorage.getItem(presetStorageKey) || "null");
      if (!snapshot || !Array.isArray(snapshot.presets)) return;
      renderPtzControls({
        ptz: { presets: snapshot.presets },
        cameraReady: snapshot.cameraReady === true,
      });
    } catch {
      // An absent or invalid snapshot should not interfere with startup.
    }
  }

  function loadPreview(): Promise<void> {
    previewAssets ??= (async () => {
      await Promise.all([import("../../tools/player-ui/index.ts"), loadHlsScript()]);
      await import("./player.ts");
    })().catch((error) => {
      previewAssets = null;
      throw error;
    });
    return previewAssets;
  }

  function requestPreview() {
    if (signal.aborted) return;
    previewRequested = true;
    window.SteepleEarlyPlay?.waiting();
    void loadPreview()
      .then(() => {
        if (!signal.aborted && latestState) renderPreview(latestState);
      })
      .catch((error) => {
        if (signal.aborted) return;
        window.SteepleEarlyPlay?.blocked();
        root.querySelector("#preview-play-message")!.textContent =
          "Preview failed to load. Tap Play to retry.";
        console.error(error);
      });
  }
  root.querySelector("#preview-play")!.addEventListener("click", requestPreview, { signal });
  // early-play.js runs before the main bundle. Honor clicks made during a slow initial load.
  if (window.SteepleEarlyPlay?.requested) requestPreview();

  /** Reauthenticate only when reachable; don't redirect due to network timeouts. */
  let checkForUpdate: (() => void) | undefined;

  async function connect() {
    if (signal.aborted || sessionPending || signInPending) return;
    sessionPending = true;
    const generation = connectionGeneration;
    try {
      const response = await fetch("/api/session", {
        cache: "no-store",
        redirect: "manual",
        signal: requestSignal(6000),
      });
      if (generation !== connectionGeneration || redirectIfSignedOut(response)) return;
      if (!response.ok) throw new Error(`Session request failed: ${response.status}`);
      const principal = await response.json();
      if (signal.aborted || generation !== connectionGeneration) return;
      csrfToken = principal.csrfToken;
      const recovering = !sessionReady;
      sessionReady = true;
      document.documentElement.dataset.controlSessionReady = "true";
      if (recovering) {
        void refresh().catch(console.error);
        void refreshRtmps(true);
      }
      if (eventStream && eventStream.readyState !== EventSource.CLOSED) return;
      eventStream?.close();

      const events = new EventSource("/api/events");
      eventStream = events;
      events.addEventListener(
        "version",
        (event) => {
          const { commit } = JSON.parse(event.data);
          if (typeof commit === "string" && commit !== clientCommit) checkForUpdate?.();
        },
        { signal },
      );
      events.addEventListener(
        "preset-recall-result",
        (event) => {
          const { operationId, error } = JSON.parse(event.data);
          const pending = pendingSmoothRecall;
          if (pending && pending.operationId === operationId) pending.finish(error);
        },
        { signal },
      );
      events.addEventListener(
        "camera-preset",
        (event) => {
          currentPresetId = JSON.parse(event.data).presetId;
          renderCurrentPreset();
        },
        { signal },
      );
      events.addEventListener(
        "error",
        () => {
          currentPresetId = null;
          renderCurrentPreset();
          void connection.check();
          if (events.readyState === EventSource.CLOSED) void connect();
          else if (sessionReady) void connect();
        },
        { signal },
      );
      events.addEventListener(
        "state",
        (event) => {
          if (sessionReady) renderState(JSON.parse(event.data));
        },
        { signal },
      );
      events.addEventListener(
        "health",
        (event) => {
          if (!sessionReady) return;
          const healthState = JSON.parse(event.data);
          latestHealth = healthState;
          if (
            previewRequested &&
            window.SteeplePlayer &&
            latestState &&
            previewStreamKey(healthState.ingest) !== latestPreviewSignature
          ) {
            renderPreview(latestState);
          }
        },
        { signal },
      );
    } catch (error) {
      if (signal.aborted || generation !== connectionGeneration) return;
      markDisconnected(false);
      console.warn("Camera control not yet reachable", error);
    } finally {
      sessionPending = false;
      if (
        generation !== connectionGeneration &&
        connection.getStatus() === "reachable" &&
        !signal.aborted
      )
        void connect();
    }
  }

  function markDisconnected(invalidate = true) {
    if (invalidate) connectionGeneration++;
    if (sessionReady) window.dispatchEvent(new Event("camera-connection-lost"));
    csrfToken = "";
    sessionReady = false;
    delete document.documentElement.dataset.controlSessionReady;
    statusLabel.textContent = "Disconnected · retrying";
    broadcasterStatus.hidden = false;
    currentPresetId = null;
    renderCurrentPreset();
  }

  const diagnosticsDialog = root.querySelector<HTMLDialogElement>("#diagnostics-dialog")!;
  const diagnosticsOpen = root.querySelector<HTMLButtonElement>("#diagnostics-open")!;
  const diagnosticsCopyStatus = root.querySelector<HTMLElement>("#diagnostics-copy-status")!;
  const diagnosticIds = [
    ["Loaded UI commit", "diag-ui-commit"],
    ["Live server commit", "diag-server-commit"],
    ["Browser network signal", "diag-online"],
    ["Service worker registration", "diag-registration"],
    ["Service worker controlling page", "diag-controller"],
    ["Active service worker commit", "diag-worker-commit"],
    ["Waiting update commit", "diag-waiting-commit"],
    ["Offline control cache", "diag-cache"],
  ] as const;

  root.querySelector("#app-revision")!.textContent = shortCommit(clientCommit);
  root.querySelector("#diag-ui-commit")!.textContent = clientCommit;

  function diagnosticValue(id: string, value: string) {
    root.querySelector<HTMLElement>(`#${id}`)!.textContent = value;
  }

  /** Read the installed worker's own revision, not the browser page's JS revision. */
  async function refreshDiagnostics() {
    diagnosticValue("diag-online", navigator.onLine ? "Online (browser signal)" : "Offline");
    diagnosticValue("diag-server-commit", "Checking…");
    diagnosticValue("diag-registration", "Checking…");
    diagnosticValue("diag-cache", "Checking…");

    const registration =
      "serviceWorker" in navigator
        ? await navigator.serviceWorker.getRegistration().catch(() => undefined)
        : undefined;
    if (signal.aborted) return;
    diagnosticValue(
      "diag-registration",
      registration
        ? `Registered (active: ${registration.active?.state ?? "none"}; installing: ${registration.installing?.state ?? "none"})`
        : "Not registered",
    );
    diagnosticValue("diag-controller", navigator.serviceWorker?.controller ? "Yes" : "No");

    const results = await Promise.allSettled([
      fetch("/api/version", { cache: "no-store", signal: requestSignal(3500) }).then(
        async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const payload: unknown = await response.json();
          if (
            typeof payload !== "object" ||
            payload === null ||
            !("commit" in payload) ||
            typeof payload.commit !== "string"
          )
            throw new Error("Unexpected response");
          return payload.commit;
        },
      ),
      workerCommit(registration?.active ?? null),
      workerCommit(registration?.waiting ?? null),
      cacheDiagnostics(),
    ]);

    if (signal.aborted) return;
    const ids = ["diag-server-commit", "diag-worker-commit", "diag-waiting-commit", "diag-cache"];
    for (let i = 0; i < ids.length; i++) {
      const result = results[i]!;
      diagnosticValue(
        ids[i]!,
        result.status === "fulfilled"
          ? result.value
          : i === 0
            ? "Unreachable / older server"
            : "Unavailable",
      );
    }
  }

  const previewPanel = previewTransport.closest<HTMLElement>(".preview-panel")!;
  let previewInfoTimer: ReturnType<typeof setTimeout>;
  const hidePreviewInfo = () => previewPanel.classList.remove("show-preview-info");
  const showPreviewInfo = () => {
    previewPanel.classList.add("show-preview-info");
    clearTimeout(previewInfoTimer);
    previewInfoTimer = setTimeout(hidePreviewInfo, 3000);
  };
  previewPanel.addEventListener("pointerenter", showPreviewInfo, { signal });
  previewPanel.addEventListener("pointermove", showPreviewInfo, { signal });
  previewPanel.addEventListener("pointerdown", showPreviewInfo, { signal });

  diagnosticsOpen.addEventListener(
    "click",
    () => {
      diagnosticsDialog.showModal();
      void refreshDiagnostics();
    },
    { signal },
  );
  root.querySelector("#diagnostics-recheck")!.addEventListener(
    "click",
    () => {
      void refreshDiagnostics();
    },
    { signal },
  );
  root.querySelector("#diagnostics-close")!.addEventListener(
    "click",
    () => {
      diagnosticsDialog.close();
    },
    { signal },
  );
  root.querySelector("#diagnostics-copy")!.addEventListener(
    "click",
    () => {
      const report = diagnosticIds
        .map(([label, id]) => `${label}: ${root.querySelector<HTMLElement>(`#${id}`)!.textContent}`)
        .join("\n");
      diagnosticsCopyStatus.hidden = true;
      // Clipboard access requires a user gesture; invoke it synchronously.
      let copyResult: Promise<void>;
      try {
        copyResult = navigator.clipboard.writeText(report);
      } catch (error) {
        copyResult = Promise.reject(error);
      }
      void copyResult.then(
        () => {
          if (signal.aborted) return;
          diagnosticsCopyStatus.textContent = "Diagnostics copied";
          diagnosticsCopyStatus.hidden = false;
        },
        (error) => {
          if (signal.aborted) return;
          console.warn("Could not copy diagnostic report", error);
          diagnosticsCopyStatus.textContent = "Copy failed; you can select the values above";
          diagnosticsCopyStatus.hidden = false;
        },
      );
    },
    { signal },
  );

  async function registerOfflineShell() {
    if (!("serviceWorker" in navigator)) return;
    const refreshUpdate = root.querySelector<HTMLButtonElement>("#refresh-update")!;
    refreshUpdate.addEventListener("click", () => location.reload(), { signal });
    const checkUpdateReady = async () => {
      const controller = navigator.serviceWorker.controller;
      if (!controller) return;
      const revision = await workerCommit(controller);
      if (signal.aborted || controller !== navigator.serviceWorker.controller) return;
      refreshUpdate.hidden = !/^[0-9a-f]{40}$/i.test(revision) || revision === clientCommit;
    };
    navigator.serviceWorker.addEventListener("controllerchange", () => void checkUpdateReady(), {
      signal,
    });
    try {
      const registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      });
      if (signal.aborted) return;
      const activateWaiting = () => {
        registration.waiting?.postMessage({ type: "SKIP_WAITING" });
      };
      const watchInstaller = () => {
        registration.installing?.addEventListener("statechange", activateWaiting, { signal });
        activateWaiting();
      };
      registration.addEventListener("updatefound", watchInstaller, { signal });
      watchInstaller();
      void checkUpdateReady();

      // Update checks must never delay app startup or interrupt the operator.
      checkForUpdate = () => {
        void registration.update().catch(console.warn);
        void checkUpdateReady();
      };
      checkForUpdate?.();
      window.addEventListener("online", checkForUpdate, { signal });
      window.addEventListener("focus", checkForUpdate, { signal });
      repeat(
        () => {
          if (!document.hidden && navigator.onLine) checkForUpdate?.();
        },
        5 * 60 * 1000,
      );
      document.addEventListener(
        "visibilitychange",
        () => {
          if (!document.hidden) checkForUpdate?.();
        },
        { signal },
      );
    } catch (error) {
      console.warn("Offline shell could not be installed", error);
    }
  }

  restorePresets();
  const disposeManual = installManualCamera(() => csrfToken);
  const disposeFrame = installFrameShot(adminPreview, () => csrfToken);
  void registerOfflineShell();
  const unsubscribeConnection = connection.subscribe((status) => {
    if (status === "unreachable") markDisconnected();
    if (status === "reachable") void connect();
  });
  void connect();
  window.addEventListener("focus", () => void connect(), { signal });
  repeat(() => {
    if (!sessionReady) void connect();
  }, 8000);
  repeat(() => {
    if (sessionReady) void refresh().catch(console.error);
  }, 30000);
  repeat(() => {
    if (sessionReady) void refreshRtmps();
  }, 5000);

  return {
    recallPreset,
    dispose() {
      if (signal.aborted) return;
      signalController.abort();
      unsubscribeConnection();
      eventStream?.close();
      for (const timer of intervals) clearInterval(timer);
      clearTimeout(previewInfoTimer);
      pendingSmoothRecall?.finish(null);
      disposeManual?.();
      disposeFrame?.();
      window.SteeplePlayer?.destroy(adminPreview);
      ptzControls.replaceChildren();
      if (unitDialog.open) unitDialog.close();
      if (diagnosticsDialog.open) diagnosticsDialog.close();
      delete document.documentElement.dataset.controlSessionReady;
    },
  };
}
