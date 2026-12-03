import { installFrameShot } from "./frame-shot.js";
import { installManualCamera } from "./manual-camera.js";
const statusDot = document.querySelector("#status-dot")!;
const statusLabel = document.querySelector("#status-label")!;
const details = document.querySelector("#broadcast-details")!;
const broadcastControlsGroup = document.querySelector("#broadcast-controls-group")!;
const ptzControls = document.querySelector("#ptz-controls")!;
const adminPreview = document.querySelector<HTMLElement>("#admin-preview")!;
const reframeShot = document.querySelector<HTMLButtonElement>("#frame-shot-open")!;
const previewTransport = document.querySelector<HTMLElement>("#preview-transport")!;
const previewTransportDetail = document.querySelector<HTMLElement>("#preview-transport-detail")!;
const unitDialog = document.querySelector<HTMLDialogElement>("#unit-dialog")!;
const unitDialogOptions = document.querySelector("#unit-dialog-options")!;
const rtmpsServer = document.querySelector<HTMLInputElement>("#rtmps-server")!;
const rtmpsKey = document.querySelector<HTMLInputElement>("#rtmps-key")!;
const rtmpsStatus = document.querySelector<HTMLElement>("#rtmps-status")!;
let rtmpsInitialized = false;

async function refreshRtmps(fillForm = false) {
  if (!sessionReady || broadcastControlsGroup.hidden) return;
  try {
    const response = await fetch("/api/broadcast/rtmps", {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("RTMPS status is unavailable");
    const state = await response.json();
    if (fillForm || !rtmpsInitialized) {
      rtmpsServer.value = state.serverUrl || "";
      rtmpsKey.value = "";
      rtmpsInitialized = true;
    }
    rtmpsStatus.textContent = state.enabled
      ? "Destination saved · " + state.status + (state.lastError ? " · " + state.lastError : "")
      : "RTMPS disabled. Local broadcasting is unaffected.";
  } catch {
    rtmpsStatus.textContent = "RTMPS status unavailable; check your connection.";
  }
}

document.querySelector("#rtmps-save")!.addEventListener("click", async () => {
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
});
document.querySelector("#rtmps-disable")!.addEventListener("click", async () => {
  try {
    await post("/api/broadcast/rtmps", { enabled: false }, "PUT", false);
    await refreshRtmps(true);
  } catch (error) {
    console.warn("Could not disable RTMPS", error);
  }
});

let latestHealth: { ingest?: unknown } | null = null;
let latestState: unknown = null;
let latestPreviewSignature = "";
let csrfToken = "";
let sessionReady = false;
let sessionPending = false;
let signInPending = false;
let previewRequested = false;
let previewPlaying = false;
let previewAssets: Promise<void> | null = null;
const presetStorageKey = `steeple:camera-presets:${location.pathname}`;
let presetSignature = "";
let latestRecall = 0;
let pendingSmoothRecall: { operationId: string; finish(error: string | null): void } | null = null;
let currentPresetId: string | null = null;
let manualSourceSignature = "";

document.querySelector("#start")!.addEventListener("click", () => startBroadcast());
document.querySelector("#unit-dialog-cancel")!.addEventListener("click", () => unitDialog.close());
document
  .querySelector("#chapel")!
  .addEventListener("click", () => post("/api/broadcast/mode", { mode: "chapel" }));
document
  .querySelector("#sacrament")!
  .addEventListener("click", () => post("/api/broadcast/mode", { mode: "sacrament" }));
document.querySelector("#end")!.addEventListener("click", () => post("/api/broadcast/end"));

async function post(
  url,
  body = {},
  method: "POST" | "PUT" = "POST",
  refreshAfter = true,
  awaitRecallEvent = false,
) {
  if (!csrfToken) {
    alert("Connecting to camera control. Check your connection and try again.");
    throw new Error("Not connected to camera control");
  }
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json", "x-steeple-csrf": csrfToken },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  }).catch((error) => {
    if (awaitRecallEvent) return null;
    alert("Could not send the request. Check your connection and try again.");
    throw error;
  });
  if (!response) return null;
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: response.statusText }));
    if (payload.code === "unit-selection-required")
      throw Object.assign(new Error(payload.error), { payload });
    alert(payload.error);
    throw new Error(payload.error);
  }
  const payload = await response.json().catch(() => null);
  if (method === "POST" && refreshAfter) await refresh();
  return payload;
}

async function startBroadcast(unitId?: string) {
  try {
    await post("/api/broadcast/start", unitId ? { unitId } : {});
    if (unitDialog.open) unitDialog.close();
  } catch (error) {
    const payload = error instanceof Error && "payload" in error ? error.payload : null;
    if (!isUnitSelection(payload)) return;
    unitDialogOptions.innerHTML = "";
    for (const unit of payload.units) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button primary";
      button.textContent = unit.name;
      button.addEventListener("click", () => startBroadcast(unit.id));
      unitDialogOptions.append(button);
    }
    unitDialog.showModal();
  }
}

function isUnitSelection(
  value: unknown,
): value is { code: "unit-selection-required"; units: Array<{ id: string; name: string }> } {
  if (!value || typeof value !== "object") return false;
  const payload = value as { code?: unknown; units?: unknown };
  return payload.code === "unit-selection-required" && Array.isArray(payload.units);
}

function redirectIfSignedOut(response: Response): boolean {
  // A manual fetch exposes Cloudflare Access's cross-origin login redirect
  // as an opaque redirect, without trying to follow it through CORS.
  if (response.status !== 401 && response.type !== "opaqueredirect") return false;
  if (!signInPending) {
    signInPending = true;
    const returnTo = encodeURIComponent(location.pathname + location.search);
    location.replace(`/auth/login?returnTo=${returnTo}`);
  }
  return true;
}

async function refresh() {
  const response = await fetch("/api/state", {
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(6000),
  });
  if (redirectIfSignedOut(response)) return;
  if (!response.ok) throw new Error(`Could not refresh camera state: ${response.status}`);
  renderState(await response.json());

  // A slow health/preview endpoint must not delay camera controls.
  void fetch("/api/health", { cache: "no-store", signal: AbortSignal.timeout(6000) })
    .then((result) => {
      if (!result.ok) throw new Error(`Health request failed: ${result.status}`);
      return result.json();
    })
    .then((healthState) => {
      latestHealth = healthState;
      if (previewRequested && window.SteeplePlayer && latestState) renderPreview(latestState);
    })
    .catch(console.error);
}

function renderState(state) {
  const controlSource = JSON.stringify(state.cameraControlSource || state.source);
  if (manualSourceSignature && controlSource !== manualSourceSignature)
    window.dispatchEvent(new Event("camera-source-changed"));
  manualSourceSignature = controlSource;
  latestState = state;
  const broadcast = state.broadcast;
  const capabilities = state.capabilities || {};
  broadcastControlsGroup.hidden = !capabilities.broadcastControls;
  document.querySelector("#chapel")!.hidden = !capabilities.sceneControls;
  document.querySelector("#sacrament")!.hidden = !capabilities.sceneControls;
  statusDot.className = `dot ${broadcast.status === "live" ? broadcast.mode : ""}`;
  statusLabel.textContent = capabilities.broadcastControls
    ? broadcast.status === "live"
      ? `${broadcast.mode} live`
      : broadcast.status
    : "camera control";
  const association = broadcast.association
    ? ` Unit: ${broadcast.association.unitName}. Meeting: ${broadcast.association.title}.`
    : "";
  details.textContent = `Status: ${broadcast.status}. Mode: ${broadcast.mode}.${association} Started: ${format(broadcast.startedAt)}. Expires: ${format(broadcast.expiresAt)}.`;
  document.querySelector("#chapel")!.classList.toggle("active", broadcast.mode === "chapel");
  document.querySelector("#sacrament")!.classList.toggle("active", broadcast.mode === "sacrament");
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
    button.addEventListener("click", () => recallPreset(button, preset.id, !!preset.position));
    button.addEventListener("animationend", (event) => {
      if (event.target === button && event.animationName.startsWith("preset-recent"))
        button.classList.remove("preset-recent");
    });
    groups.get(group).append(button);
  }
  renderCurrentPreset();
}

async function recallPreset(button, presetId, hasPosition: boolean) {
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
      if (request !== latestRecall || !ptzControls.contains(button)) return;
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
          signal: AbortSignal.timeout(2500),
        });
        if (response.status === 200) {
          const { error } = await response.json();
          finish(error);
        }
      } catch {
        // A transient status request failure can recover on the next check.
      } finally {
        if (pendingSmoothRecall?.operationId === operationId)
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
      await post("/api/ptz/recall", { presetId, mode: "smooth", operationId }, "POST", false, true);
    } catch {
      finish(null);
    }
    return;
  }
  try {
    await post("/api/ptz/recall", { presetId, mode: "native" }, "POST", false);
    if (request !== latestRecall || !ptzControls.contains(button)) return;
    button.classList.remove("preset-pending");
    button.removeAttribute("aria-busy");
    // Restart the recent-request animation even when the same preset is tapped again.
    void button.offsetWidth;
    button.classList.add("preset-recent");
    refresh().catch(console.error);
  } catch {
    if (request !== latestRecall) return;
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
  previewPlaying = playing;
  reframeShot.hidden = !coordinatedRecall || !playing;
  if (playing) window.SteepleEarlyPlay?.playing();
}

for (const event of ["playing", "pause", "waiting", "emptied", "ended", "error"]) {
  adminPreview.addEventListener(
    event,
    (update) => {
      const video = update.target;
      if (!(video instanceof HTMLVideoElement) || video.classList.contains("webrtc-prewarm"))
        return;
      setPreviewPlaying(event === "playing");
    },
    true,
  );
}

function showPreviewTransport(info) {
  const transport = info?.transport || "unknown";
  let label = "Preview transport unknown";
  let detail = "";
  if (transport === "connecting") {
    label = "WebRTC · Connecting…";
  } else if (transport === "reconnecting") {
    label = "WebRTC · Reconnecting…";
  } else if (transport.startsWith("webrtc-")) {
    const type = info.candidateType;
    label =
      type === "relay"
        ? "WebRTC · Relay"
        : type === "host" || type === "srflx" || type === "prflx"
          ? "WebRTC · Direct"
          : "WebRTC · Connected";
    detail = type && type !== "unknown" ? `ICE candidate: ${type}` : "";
  } else if (transport === "hls") {
    label = info.connectingWebRtc ? "HLS · Checking WebRTC" : "HLS · Higher latency";
    detail = info.fallbackReason ? `WebRTC unavailable: ${info.fallbackReason}` : "";
  } else if (transport === "error") {
    label = "WebRTC · Connection failed";
    detail = info.reason || "Retrying the video connection.";
  } else if (transport === "unavailable") {
    label = "Preview unavailable";
    detail = info.reason || "";
  }
  previewTransport.textContent = label;
  previewTransportDetail.textContent = detail;
  previewTransportDetail.hidden = !detail;
}

function renderPreview(state) {
  if (window.SteeplePlayer.renderPreviewStatus(adminPreview, state.source)) {
    setPreviewPlaying(false);
    showPreviewTransport({
      transport: "unavailable",
      reason: "No camera video source configured.",
    });
    return;
  }
  const broadcast = state.broadcast;
  const playback = broadcast.playback || state.preview;
  const hlsUrl = playback?.hlsUrl;
  const webrtcUrl = playback?.webrtcUrl;
  const streamKey = previewStreamKey(latestHealth?.ingest);
  if (latestPreviewSignature !== streamKey)
    showPreviewTransport(
      webrtcUrl
        ? { transport: "connecting" }
        : hlsUrl
          ? { transport: "hls" }
          : { transport: "unavailable", reason: "No preview URL available." },
    );
  latestPreviewSignature = streamKey;
  if (hlsUrl && webrtcUrl) {
    window.SteeplePlayer.renderHybridLive(adminPreview, playback, {
      autoplay: true,
      startMuted: true,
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
      onAutoplayBlocked: () => window.SteepleEarlyPlay?.blocked(),
      controls: false,
      timeoutMs: 4000,
      streamKey,
      retry: true,
      onTransport: showPreviewTransport,
    }).catch(() => {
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
      onAutoplayBlocked: () => window.SteepleEarlyPlay?.blocked(),
      controls: false,
      streamKey,
      onTransport: showPreviewTransport,
    });
    return;
  }
  setPreviewPlaying(false);
  showPreviewTransport({ transport: "unavailable", reason: "No playback URL configured." });
  window.SteeplePlayer.renderSlate(
    adminPreview,
    "Preview Unavailable",
    "No local preview URL is configured.",
  );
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

function format(value) {
  return value ? new Date(value).toLocaleString() : "not set";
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
  previewRequested = true;
  window.SteepleEarlyPlay?.waiting();
  void loadPreview()
    .then(() => {
      if (latestState) renderPreview(latestState);
    })
    .catch((error) => {
      previewTransport.textContent = "Preview failed to load. Tap Play to retry.";
      console.error(error);
    });
}
document.querySelector("#preview-play")!.addEventListener("click", requestPreview);
// early-play.js runs before the main bundle. Honor clicks made during a slow initial load.
if (window.SteepleEarlyPlay?.requested) requestPreview();

/** Reauthenticate only when reachable; don't redirect due to network timeouts. */
let checkForUpdate = () => {};

async function connect() {
  if (sessionPending || signInPending) return;
  sessionPending = true;
  try {
    const response = await fetch("/api/session", {
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
    });
    if (redirectIfSignedOut(response)) return;
    if (!response.ok) throw new Error(`Session request failed: ${response.status}`);
    const principal = await response.json();
    csrfToken = principal.csrfToken;
    if (sessionReady) return;
    sessionReady = true;
    document.documentElement.dataset.controlSessionReady = "true";
    void refresh().catch(console.error);
    void refreshRtmps(true);

    const events = new EventSource("/api/events");
    events.addEventListener("version", (event) => {
      const { commit } = JSON.parse(event.data);
      if (typeof commit === "string" && commit !== clientCommit) checkForUpdate();
    });
    events.addEventListener("preset-recall-result", (event) => {
      const { operationId, error } = JSON.parse(event.data);
      const pending = pendingSmoothRecall;
      if (pending && pending.operationId === operationId) pending.finish(error);
    });
    events.addEventListener("camera-preset", (event) => {
      currentPresetId = JSON.parse(event.data).presetId;
      renderCurrentPreset();
    });
    events.addEventListener("error", () => {
      currentPresetId = null;
      renderCurrentPreset();
      void connect();
    });
    events.addEventListener("state", (event) => renderState(JSON.parse(event.data)));
    events.addEventListener("health", (event) => {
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
    });
  } catch (error) {
    statusLabel.textContent = "Disconnected · retrying";
    console.warn("Camera control not yet reachable", error);
  } finally {
    sessionPending = false;
  }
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

const diagnosticsDialog = document.querySelector<HTMLDialogElement>("#diagnostics-dialog")!;
const diagnosticsOpen = document.querySelector<HTMLButtonElement>("#diagnostics-open")!;
const diagnosticsCopyStatus = document.querySelector<HTMLElement>("#diagnostics-copy-status")!;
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

document.querySelector("#app-revision")!.textContent = shortCommit(clientCommit);
document.querySelector("#diag-ui-commit")!.textContent = clientCommit;

function diagnosticValue(id: string, value: string) {
  document.getElementById(id)!.textContent = value;
}

/** Read the installed worker's own revision, not the browser page's JS revision. */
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
  const required = ["/operator-shell", "/build/broadcaster.js", "/build/app.css"];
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

async function refreshDiagnostics() {
  diagnosticValue("diag-online", navigator.onLine ? "Online (browser signal)" : "Offline");
  diagnosticValue("diag-server-commit", "Checking…");
  diagnosticValue("diag-registration", "Checking…");
  diagnosticValue("diag-cache", "Checking…");

  const registration =
    "serviceWorker" in navigator
      ? await navigator.serviceWorker.getRegistration().catch(() => undefined)
      : undefined;
  diagnosticValue(
    "diag-registration",
    registration
      ? `Registered (active: ${registration.active?.state ?? "none"}; installing: ${registration.installing?.state ?? "none"})`
      : "Not registered",
  );
  diagnosticValue("diag-controller", navigator.serviceWorker?.controller ? "Yes" : "No");

  const results = await Promise.allSettled([
    fetch("/api/version", { cache: "no-store", signal: AbortSignal.timeout(3500) }).then(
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
  previewInfoTimer = setTimeout(hidePreviewInfo, 2500);
};
previewPanel.addEventListener("pointerenter", showPreviewInfo);
previewPanel.addEventListener("pointermove", showPreviewInfo);
previewPanel.addEventListener("pointerdown", showPreviewInfo);
previewPanel.addEventListener("pointerleave", (event) => {
  if (event.pointerType !== "touch") hidePreviewInfo();
});

diagnosticsOpen.addEventListener("click", () => {
  diagnosticsDialog.showModal();
  void refreshDiagnostics();
});
document.querySelector("#diagnostics-recheck")!.addEventListener("click", () => {
  void refreshDiagnostics();
});
document.querySelector("#diagnostics-close")!.addEventListener("click", () => {
  diagnosticsDialog.close();
});
document.querySelector("#diagnostics-copy")!.addEventListener("click", () => {
  const report = diagnosticIds
    .map(([label, id]) => `${label}: ${document.getElementById(id)!.textContent}`)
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
      diagnosticsCopyStatus.textContent = "Diagnostics copied";
      diagnosticsCopyStatus.hidden = false;
    },
    (error) => {
      console.warn("Could not copy diagnostic report", error);
      diagnosticsCopyStatus.textContent = "Copy failed; you can select the values above";
      diagnosticsCopyStatus.hidden = false;
    },
  );
});

const offlineStatus = document.querySelector<HTMLElement>("#offline-status")!;

/**
 * The browser may display the broadcaster before the service worker has
 * finished installing. Check the actual precached resources, not just
 * registration, before telling an operator that offline startup is ready.
 */
async function verifyOfflineCache(): Promise<boolean> {
  if (!navigator.serviceWorker.controller) return false;
  const required = ["/operator-shell", "/build/broadcaster.js", "/build/app.css"];
  const keys = await caches.keys();
  for (const cacheName of keys.filter((key) => key.startsWith("workbox-precache-"))) {
    const cache = await caches.open(cacheName);
    const paths = new Set((await cache.keys()).map((request) => new URL(request.url).pathname));
    if (required.every((resource) => paths.has(resource))) return true;
  }
  return false;
}

async function registerOfflineShell() {
  if (!("serviceWorker" in navigator) || !("caches" in window)) {
    offlineStatus.textContent = "Offline cache unavailable";
    return;
  }
  const checkOfflineReady = async () => {
    try {
      offlineStatus.textContent = (await verifyOfflineCache())
        ? "Offline controls ready"
        : "Preparing offline controls…";
    } catch (error) {
      console.warn("Offline cache status check failed", error);
      offlineStatus.textContent = "Offline cache unavailable";
    }
  };
  const refreshUpdate = document.querySelector<HTMLButtonElement>("#refresh-update")!;
  refreshUpdate.addEventListener("click", () => location.reload());
  const checkUpdateReady = async () => {
    const controller = navigator.serviceWorker.controller;
    if (!controller) return;
    const revision = await workerCommit(controller);
    if (controller !== navigator.serviceWorker.controller) return;
    refreshUpdate.hidden = !/^[0-9a-f]{40}$/i.test(revision) || revision === clientCommit;
  };
  const checkInstalledWorker = () => {
    void checkOfflineReady();
    void checkUpdateReady();
  };
  navigator.serviceWorker.addEventListener("controllerchange", checkInstalledWorker);
  try {
    const registration = await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
    const activateWaiting = () => {
      registration.waiting?.postMessage({ type: "SKIP_WAITING" });
    };
    const watchInstaller = () => {
      registration.installing?.addEventListener("statechange", () => {
        activateWaiting();
        void checkOfflineReady();
      });
      activateWaiting();
    };
    registration.addEventListener("updatefound", watchInstaller);
    watchInstaller();
    checkInstalledWorker();

    // Update checks must never delay app startup or interrupt the operator.
    checkForUpdate = () => {
      void registration.update().catch(console.warn);
      void checkUpdateReady();
    };
    checkForUpdate();
    window.addEventListener("online", checkForUpdate);
    window.addEventListener("focus", checkForUpdate);
    setInterval(
      () => {
        if (!document.hidden && navigator.onLine) checkForUpdate();
      },
      5 * 60 * 1000,
    );
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) checkForUpdate();
    });
  } catch (error) {
    console.warn("Offline shell could not be installed", error);
    offlineStatus.textContent = "Offline cache unavailable";
  }
}

restorePresets();
installManualCamera(() => csrfToken);
installFrameShot(document.querySelector<HTMLElement>("#admin-preview")!, () => csrfToken);
void registerOfflineShell();
void connect();
window.addEventListener("online", () => void connect());
window.addEventListener("focus", () => void connect());
setInterval(() => {
  if (!sessionReady) void connect();
}, 8000);
setInterval(() => {
  if (sessionReady) void refresh().catch(console.error);
}, 30000);
setInterval(() => {
  if (sessionReady) void refreshRtmps();
}, 5000);
