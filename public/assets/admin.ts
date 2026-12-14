import { referencePanel } from "./referencePanel.ts";
function formatCameraPosition(position) {
  return position
    ? `pan=${position.pan}, tilt=${position.tilt}, zoom=${position.zoom}`
    : "Not available";
}

function helpForSource(type) {
  if (type === "ndi") {
    return "NDI uses audio and video together. Discovery depends on local NDI/mDNS visibility from this computer.";
  }
  if (type === "network") {
    return "Network encoders can provide RTSP or SRT audio and video directly to the local media pipeline.";
  }
  return "";
}

function sourceRolePills(source) {
  const roles = document.createElement("div");
  roles.className = "source-role-list";
  if (source.selected) roles.append(sourceRolePill("Stream"));
  if (source.cameraControl) roles.append(sourceRolePill("Camera"));
  return roles.childElementCount ? roles : null;
}

function sourceRolePill(label) {
  const pill = document.createElement("span");
  pill.className = "source-role-pill";
  pill.textContent = label;
  return pill;
}

function sourceBadge(type) {
  const badge = document.createElement("span");
  badge.className = "source-badge";
  badge.textContent = type === "ndi" ? "NDI" : type.toUpperCase();
  return badge;
}

function sourceHealthLevel(source) {
  if (source.selected && source.health?.status === "healthy") return "ok";
  if (source.selected) return source.health?.error ? "bad" : "warn";
  if (source.available) return "ok";
  return "warn";
}

function textNode(value) {
  return document.createTextNode(value || "");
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

function healthItem(label, level, value) {
  const item = document.createElement("div");
  item.className = "health-item";
  const dot = document.createElement("span");
  dot.className = `health-dot ${level}`;
  const name = document.createElement("span");
  name.className = "health-name";
  name.textContent = label;
  const detail = document.createElement("span");
  detail.className = "health-detail";
  detail.textContent = value || "Unknown";
  item.append(dot, name, detail);
  return item;
}

function statusLevel(status) {
  if (status === "running") return "ok";
  if (["starting", "waiting", "disabled", "stopped"].includes(status)) return "warn";
  return "bad";
}

function inputLevel(input) {
  if (!input?.expected) return "warn";
  return input.ready ? "ok" : "bad";
}

function outputLevel(output) {
  if (!output?.expected) return "warn";
  return output.ready ? "ok" : "bad";
}

function inputSummary(input) {
  if (!input?.expected) return "Not expected";
  return input.ready ? "Ready" : "Waiting";
}

function outputSummary(output) {
  if (!output?.expected) return "Not configured";
  return output.ready ? "Publishing" : "Waiting";
}

function sceneSummary(ingest) {
  const scene = ingest?.scene;
  if (!scene) return "Unknown";
  const observed = scene.observed ? `observed ${scene.observed}` : "not observed";
  return scene.transitioning
    ? `Transitioning to ${scene.requested}`
    : `${scene.requested || "none"}, ${observed}`;
}

export function mountCameraAdmin(root: ParentNode = document) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let eventStream: EventSource | undefined;
  let focusTimer: ReturnType<typeof setTimeout>;
  const timers: ReturnType<typeof setInterval>[] = [];
  const repeat = (callback: () => void, ms: number) => {
    timers.push(setInterval(callback, ms));
  };
  const reportError = (error: unknown) => {
    if (!signal.aborted) console.error(error);
  };
  const request = (url: string, options: RequestInit = {}) => {
    signal.throwIfAborted();
    return fetch(url, {
      ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
  };
  const requestJson = async (url: string) => {
    const response = await request(url);
    if (!response.ok) throw new Error(`Request failed: ${response.status}`);
    return response.json();
  };
  const statusDot = root.querySelector("#status-dot")!;
  const statusLabel = root.querySelector("#status-label")!;
  const health = root.querySelector("#health")!;
  const sourceForm = root.querySelector("#source-form")!;
  const sourceType = root.querySelector("#source-type")!;
  const sourceHelp = root.querySelector("#source-help")!;
  const adminPreview = root.querySelector("#admin-preview")!;
  const sourceCurrent = root.querySelector("#source-current")!;
  const sourceList = root.querySelector("#source-list")!;
  const sourceDiscoveryStatus = root.querySelector("#source-discovery-status")!;
  const sourceModal = root.querySelector("#manual-source-modal")!;
  const openManualSource = root.querySelector("#open-manual-source")!;
  const obsForm = root.querySelector("#obs-credential-form")!;
  const probeButton = root.querySelector<HTMLButtonElement>("#probe-camera")!;
  const probeStatus = root.querySelector("#camera-probe-status")!;
  const probeOutput = root.querySelector<HTMLElement>("#camera-probe-output")!;
  const capturePresetSelect = root.querySelector<HTMLSelectElement>("#camera-capture-preset")!;
  const capturePresetButton = root.querySelector<HTMLButtonElement>("#camera-capture-button")!;
  const capturePresetStatus = root.querySelector("#camera-capture-status")!;
  const captureAllButton = root.querySelector<HTMLButtonElement>("#capture-all-presets")!;
  const cancelCaptureAllButton = root.querySelector<HTMLButtonElement>("#cancel-capture-all")!;
  const captureAllProgress = root.querySelector("#capture-all-progress")!;
  const captureAllResults = root.querySelector("#capture-all-results")!;
  let captureBatchActive = false;
  let presetOptionsSignature = "";

  let latestHealth: { ingest?: unknown } | null = null;
  let latestState: unknown = null;
  let latestPreviewSignature = "";
  let obsCredentialsLoaded = false;
  let sourceCatalog: {
    sources?: Array<{ selected?: boolean; cameraControl?: boolean }>;
    discovery?: unknown;
  } | null = null;
  let selectingSourceId: string | null = null;
  let selectingCameraControlSourceId: string | null = null;
  let csrfToken = "";
  let role = "";

  probeButton.addEventListener(
    "click",
    async () => {
      if (!csrfToken || signal.aborted) return;
      probeButton.disabled = true;
      probeStatus.textContent = "Checking camera…";
      probeOutput.hidden = true;
      try {
        const response = await request("/api/admin/camera/probe", {
          method: "POST",
          headers: { "content-type": "application/json", "x-steeple-csrf": csrfToken },
          body: "{}",
        });
        const report = await response.json();
        if (signal.aborted) return;
        if (!response.ok) throw new Error(report.error || response.statusText);
        probeStatus.textContent =
          report.status === "reachable" ? "VISCA camera responded." : "VISCA did not respond.";
        probeOutput.textContent = [
          `Camera: ${report.host}`,
          `Transport: ${report.protocol || "Not detected"}${report.port ? ` (UDP ${report.port})` : ""}`,
          `VISCA version response: ${report.version || "Not available"}`,
          `Position: ${formatCameraPosition(report.position)}`,
          `Repeated position: ${formatCameraPosition(report.repeatedPosition)}`,
          `Response time: ${report.responseMs === null ? "Not available" : `${Math.round(report.responseMs)} ms`}`,
          "Motion Sync: Unknown (requires camera-specific verification)",
          report.note,
        ].join("\n");
        probeOutput.hidden = false;
      } catch (error) {
        if (signal.aborted) return;
        probeStatus.textContent = `Probe failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        if (!signal.aborted) probeButton.disabled = false;
      }
    },
    { signal },
  );

  captureAllButton.addEventListener(
    "click",
    async () => {
      if (
        !confirm(
          "The camera will MOVE through ALL configured presets. Only run this when nobody needs the camera for a service. Continue?",
        )
      )
        return;
      captureAllButton.disabled = true;
      try {
        const result = await post("/api/admin/camera/capture-all", {});
        renderCaptureBatch(result);
      } catch (error) {
        if (signal.aborted) return;
        captureAllProgress.textContent =
          "Unable to start: " + (error instanceof Error ? error.message : String(error));
      } finally {
        if (!signal.aborted) await refreshCaptureBatch().catch(reportError);
      }
    },
    { signal },
  );

  cancelCaptureAllButton.addEventListener(
    "click",
    async () => {
      cancelCaptureAllButton.disabled = true;
      try {
        const result = await post("/api/admin/camera/capture-all/cancel", {});
        renderCaptureBatch(result);
      } catch (error) {
        if (signal.aborted) return;
        captureAllProgress.textContent =
          "Unable to cancel: " + (error instanceof Error ? error.message : String(error));
      } finally {
        if (!signal.aborted) await refreshCaptureBatch().catch(reportError);
      }
    },
    { signal },
  );

  async function refreshCaptureBatch() {
    const response = await request("/api/admin/camera/capture-all");
    if (!response.ok) throw new Error("Could not load camera capture status");
    renderCaptureBatch(await response.json());
  }

  function renderCaptureBatch(batch) {
    if (signal.aborted) return;
    const active = batch.stage === "running" || batch.stage === "cancelling";
    captureBatchActive = active;
    captureAllButton.disabled = active || !capturePresetSelect.options.length;
    cancelCaptureAllButton.hidden = !active;
    cancelCaptureAllButton.disabled = batch.stage === "cancelling";
    capturePresetButton.disabled = active || !capturePresetSelect.options.length;
    const heading =
      {
        idle: "No batch capture has been run.",
        running: `Capturing ${batch.completed}/${batch.total} presets`,
        cancelling: `Cancelling… ${batch.completed}/${batch.total} saved`,
        completed: `Complete: ${batch.completed}/${batch.total} preset positions saved`,
        cancelled: `Cancelled: ${batch.completed}/${batch.total} positions saved`,
        failed: `Stopped after ${batch.completed}/${batch.total} positions`,
      }[batch.stage] || batch.stage;
    captureAllProgress.textContent =
      heading +
      (batch.current ? ` — ${batch.current.name}` : "") +
      (batch.error ? ` — ${batch.error}` : "");
    captureAllResults.replaceChildren();
    for (const result of batch.results || []) {
      const item = document.createElement("div");
      item.className = "list-item";
      item.textContent = `${result.name}: ${formatCameraPosition(result.position)}`;
      captureAllResults.append(item);
    }
  }

  capturePresetButton.addEventListener(
    "click",
    async () => {
      const presetId = capturePresetSelect.value;
      if (!presetId) return;
      capturePresetButton.disabled = true;
      capturePresetStatus.textContent = "Reading the current camera position…";
      try {
        const result = await post("/api/ptz/capture", { presetId });
        if (signal.aborted) return;
        capturePresetStatus.textContent =
          "Saved " + result.preset.name + ": " + formatCameraPosition(result.preset.position);
      } catch (error) {
        if (signal.aborted) return;
        capturePresetStatus.textContent =
          "Capture failed: " + (error instanceof Error ? error.message : String(error));
      } finally {
        if (!signal.aborted) capturePresetButton.disabled = false;
      }
    },
    { signal },
  );

  function renderPresetCapture(presets) {
    const signature = JSON.stringify(presets);
    if (signature === presetOptionsSignature) return;
    presetOptionsSignature = signature;
    const selected = capturePresetSelect.value;
    capturePresetSelect.replaceChildren();
    for (const preset of presets) {
      const option = document.createElement("option");
      option.value = preset.id;
      option.textContent = preset.name + (preset.position ? " (captured)" : " (not captured)");
      capturePresetSelect.append(option);
    }
    if (presets.some((preset) => preset.id === selected)) capturePresetSelect.value = selected;
    capturePresetButton.disabled = !presets.length || captureBatchActive;
    captureAllButton.disabled = !presets.length || captureBatchActive;
  }

  openManualSource.addEventListener("click", () => openManualSourceModal(), { signal });
  root
    .querySelector("#cancel-manual-source")!
    .addEventListener("click", () => closeManualSourceModal(), { signal });
  root
    .querySelector("#cancel-manual-source-x")!
    .addEventListener("click", () => closeManualSourceModal(), { signal });
  sourceModal.addEventListener(
    "click",
    (event) => {
      if (event.target === sourceModal) closeManualSourceModal();
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !sourceModal.hidden) closeManualSourceModal();
    },
    { signal },
  );
  sourceType.addEventListener("change", () => updateSourceFieldVisibility(sourceType.value), {
    signal,
  });
  sourceForm.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      try {
        const state = await post("/api/sources/manual", readSourceForm());
        if (signal.aborted) return;
        closeManualSourceModal({ reset: true });
        renderState(state);
        await loadSources();
      } catch (error) {
        reportError(error);
      }
    },
    { signal },
  );
  obsForm.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      try {
        const result = await post("/api/obs-credentials", {
          unitName: root.querySelector("#obs-unit-name")!.value,
          port: Number(root.querySelector("#obs-port")!.value),
        });
        if (signal.aborted) return;
        root.querySelector("#obs-new-password")!.textContent =
          `Password for ${result.unitName}: ${result.password}. This password is shown once.`;
        await loadObsCredentials();
      } catch (error) {
        reportError(error);
      }
    },
    { signal },
  );

  async function post(url, body = {}, method: "POST" | "PUT" = "POST") {
    if (role !== "administrator" || !csrfToken || signal.aborted)
      throw new Error("Administrator session is unavailable");
    const response = await request(url, {
      method,
      headers: { "content-type": "application/json", "x-steeple-csrf": csrfToken },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({ error: response.statusText }));
      if (!signal.aborted) alert(payload.error);
      throw new Error(payload.error);
    }
    const payload = await response.json().catch(() => null);
    if (signal.aborted) throw new Error("Camera administration is unmounted");
    if (method === "POST") await refresh();
    signal.throwIfAborted();
    return payload;
  }

  async function refresh() {
    const [state, healthState] = await Promise.all([
      requestJson("/api/state"),
      requestJson("/api/health"),
    ]);
    if (signal.aborted) return;
    latestHealth = healthState;
    renderState(state);
    renderHealth(healthState);
  }

  function renderState(state) {
    if (signal.aborted) return;
    latestState = state;
    const broadcast = state.broadcast;
    const capabilities = state.capabilities || {};
    root.querySelector("#obs-credentials-panel")!.hidden =
      role !== "administrator" || !capabilities.obsControl;
    if (role === "administrator" && capabilities.obsControl && !obsCredentialsLoaded) {
      obsCredentialsLoaded = true;
      loadObsCredentials().catch(reportError);
    }
    statusDot.className = `dot ${broadcast.status === "live" ? broadcast.mode : ""}`;
    statusLabel.textContent = capabilities.broadcastControls
      ? broadcast.status === "live"
        ? `${broadcast.mode} live`
        : broadcast.status
      : "camera control";
    renderPreview(state);
    renderSource(state.source);
    renderPresetCapture(state.ptz?.presets || []);
  }

  function renderSource(source) {
    if (!source) return;
    updateSourceFieldVisibility(sourceType.value);
    renderSourceCatalog();
  }

  function readSourceForm() {
    return {
      type: sourceType.value,
      ndi: {
        sourceName: root.querySelector("#add-ndi-source-name")!.value,
        urlAddress: root.querySelector("#add-ndi-url-address")!.value,
        discoveryServer: "",
      },
      network: {
        protocol: root.querySelector("#network-protocol")!.value,
        uri: root.querySelector("#network-uri")!.value,
      },
      notes: root.querySelector("#source-notes")!.value,
    };
  }

  function updateSourceFieldVisibility(type) {
    for (const section of root.querySelectorAll("[data-source-fields]")) {
      section.classList.toggle("active", section.dataset.sourceFields === type);
    }
    sourceHelp.textContent = helpForSource(type);
  }

  async function loadSources({ silent = false } = {}) {
    if (signal.aborted) return;
    if (!silent) {
      sourceDiscoveryStatus.textContent = "Refreshing...";
    }
    try {
      const response = await request("/api/sources");
      if (!response.ok) throw new Error("Could not load sources");
      const catalog = await response.json();
      if (signal.aborted) return;
      sourceCatalog = catalog;
    } catch (error) {
      if (!signal.aborted && !silent)
        sourceDiscoveryStatus.textContent = `Refresh failed: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }
    renderSourceCatalog();
  }

  async function loadObsCredentials() {
    const response = await request("/api/obs-credentials");
    if (response.status === 404) return;
    if (!response.ok) throw new Error("Could not load OBS credentials");
    const payload = await response.json();
    if (signal.aborted) return;
    const list = root.querySelector("#obs-credentials")!;
    list.replaceChildren();
    for (const credential of payload.credentials || []) {
      const item = document.createElement("div");
      item.className = "list-item";
      item.textContent = `${credential.unitName}: port ${credential.port}`;
      list.append(item);
    }
  }

  function renderSourceCatalog() {
    if (signal.aborted) return;
    const catalog = sourceCatalog;
    const sources = catalog?.sources || [];
    const active = sources.find((source) => source.selected) || null;
    const camera = sources.find((source) => source.cameraControl) || null;
    renderCurrentSource(active);
    renderCameraControlSource(camera);
    renderSourceRows(sources);
    renderSourceDiscoveryStatus(catalog?.discovery);
  }

  function renderCameraControlSource(source) {
    const detail = document.createElement("div");
    detail.className = "source-detail";
    detail.textContent = source
      ? `Camera control: ${source.name}${source.available ? "" : " (saved, not discovered)"}`
      : "Camera control: not configured";
    sourceCurrent.append(detail);
  }

  function renderCurrentSource(source) {
    sourceCurrent.replaceChildren();
    if (!source) {
      sourceCurrent.className = "source-current warn";
      sourceCurrent.textContent = "No input source is selected.";
      return;
    }
    sourceCurrent.className = `source-current ${sourceHealthLevel(source)}`;
    const title = document.createElement("div");
    title.className = "source-current-title";
    title.append(sourceBadge(source.type), textNode(source.name));
    const detail = document.createElement("div");
    detail.className = "source-detail";
    detail.textContent = [source.health?.message, source.detail].filter(Boolean).join(" · ");
    sourceCurrent.append(title, detail);
  }

  function renderSourceRows(sources) {
    sourceList.replaceChildren();
    if (!sources.length) {
      const empty = document.createElement("div");
      empty.className = "source-empty";
      empty.textContent = "No discovered or manual sources are available yet.";
      sourceList.append(empty);
      return;
    }
    for (const source of sources) {
      const row = document.createElement("div");
      row.className = `source-row ${source.selected ? "selected" : ""} ${source.cameraControl ? "camera-control" : ""} ${sourceHealthLevel(source)}`;

      const main = document.createElement("div");
      main.className = "source-row-main";
      const title = document.createElement("div");
      title.className = "source-row-title";
      title.append(sourceBadge(source.type), textNode(source.name));
      const detail = document.createElement("div");
      detail.className = "source-detail";
      detail.textContent = source.detail || source.origin;
      main.append(title, detail);

      const status = document.createElement("div");
      status.className = "source-row-status";
      status.append(sourceStatusPill(source));
      const roles = sourceRolePills(source);
      if (roles) status.append(roles);
      const actions = sourceActions(source);
      if (actions) status.append(actions);

      row.append(main, status);
      sourceList.append(row);
    }
  }

  function sourceActions(source) {
    const actions = document.createElement("div");
    actions.className = "source-actions-inline";
    if (!source.selected) actions.append(streamActionButton(source));
    if (source.type === "ndi" && !source.cameraControl)
      actions.append(cameraControlActionButton(source));
    return actions.childElementCount ? actions : null;
  }

  function streamActionButton(source) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "source-action-label";
    button.disabled = source.id === selectingSourceId;
    button.textContent = source.id === selectingSourceId ? "Selecting..." : "Use for Stream";
    button.addEventListener("click", () => void selectSource(source).catch(reportError));
    return button;
  }

  function cameraControlActionButton(source) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "source-action-label secondary";
    button.disabled = source.id === selectingCameraControlSourceId;
    button.textContent =
      source.id === selectingCameraControlSourceId ? "Saving..." : "Use for Camera";
    button.addEventListener(
      "click",
      () => void selectCameraControlSource(source).catch(reportError),
    );
    return button;
  }

  async function selectSource(source) {
    if (signal.aborted) return;
    selectingSourceId = source.id;
    renderSourceCatalog();
    try {
      const state = await post("/api/source", source.source, "PUT");
      renderState(state);
      await loadSources({ silent: true });
    } finally {
      selectingSourceId = null;
      renderSourceCatalog();
    }
  }

  async function selectCameraControlSource(source) {
    if (signal.aborted) return;
    selectingCameraControlSourceId = source.id;
    renderSourceCatalog();
    try {
      const state = await post("/api/camera-control-source", source.source, "PUT");
      renderState(state);
      await loadSources({ silent: true });
    } finally {
      selectingCameraControlSourceId = null;
      renderSourceCatalog();
    }
  }

  function renderSourceDiscoveryStatus(discovery) {
    const ndi = discovery?.ndi;
    if (!ndi) {
      sourceDiscoveryStatus.textContent = "";
      return;
    }
    if (ndi.lastError) {
      sourceDiscoveryStatus.textContent = `Last refresh failed: ${ndi.lastError.message}`;
      return;
    }
    const completed = ndi.lastCompletedAt
      ? new Date(ndi.lastCompletedAt).toLocaleTimeString()
      : "not yet";
    sourceDiscoveryStatus.textContent = ndi.refreshing
      ? `Refreshing, ${ndi.sourceCount} found`
      : `Last refreshed ${completed}, ${ndi.sourceCount} found`;
  }

  function sourceStatusPill(source) {
    const pill = document.createElement("span");
    pill.className = `source-pill ${sourceHealthLevel(source)}`;
    if (source.id === selectingSourceId) pill.textContent = "Selecting";
    else if (source.id === selectingCameraControlSourceId) pill.textContent = "Saving";
    else if (source.selected && source.health?.status === "healthy") pill.textContent = "Receiving";
    else if (source.selected) pill.textContent = source.health?.error ? "Error" : "Connecting";
    else if (source.available) pill.textContent = "Available";
    else if (source.configured) pill.textContent = "Manual";
    else pill.textContent = "Unavailable";
    return pill;
  }

  function openManualSourceModal() {
    sourceModal.hidden = false;
    updateSourceFieldVisibility(sourceType.value);
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      if (!signal.aborted && !sourceModal.hidden) sourceType.focus();
    }, 0);
  }

  function closeManualSourceModal({ reset = false } = {}) {
    sourceModal.hidden = true;
    if (reset) sourceForm.reset();
    updateSourceFieldVisibility(sourceType.value);
  }

  function renderPreview(state) {
    if (signal.aborted) return;
    if (window.SteeplePlayer.renderPreviewStatus(adminPreview, state.source, "admin")) return;
    const broadcast = state.broadcast;
    const playback = broadcast.playback || state.preview;
    const hlsUrl = playback?.hlsUrl;
    const webrtcUrl = playback?.webrtcUrl;
    const streamKey = previewStreamKey(latestHealth?.ingest);
    latestPreviewSignature = streamKey;
    if (hlsUrl && webrtcUrl) {
      window.SteeplePlayer.renderHybridLive(adminPreview, playback, {
        autoplay: true,
        controls: false,
        timeline: false,
        timeoutMs: 4000,
        streamKey,
      });
      return;
    }
    if (webrtcUrl) {
      window.SteeplePlayer.renderWebRtc(adminPreview, webrtcUrl, {
        autoplay: true,
        controls: false,
        timeoutMs: 4000,
        streamKey,
        retry: true,
      }).catch(() => {
        if (signal.aborted) return;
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
        controls: false,
        streamKey,
      });
      return;
    }
    window.SteeplePlayer.renderSlate(
      adminPreview,
      "Preview Unavailable",
      "No local preview URL is configured.",
    );
  }

  function renderHealth(payload) {
    if (signal.aborted) return;
    const backend = payload.backend;
    const ingest = payload.ingest;
    health.replaceChildren();
    health.className = "health-grid";

    health.append(
      healthItem(
        "MediaMTX",
        backend.ok && backend.ready ? "ok" : "warn",
        backend.ok ? `Ready, ${backend.readers} readers` : backend.message,
      ),
      healthItem(
        "Engine",
        statusLevel(ingest?.status),
        ingest ? `${ingest.status}: ${ingest.message}` : "No ingest status",
      ),
      healthItem("Scene", ingest?.scene?.transitioning ? "warn" : "ok", sceneSummary(ingest)),
      healthItem(
        "Input video",
        inputLevel(ingest?.inputs?.video),
        inputSummary(ingest?.inputs?.video),
      ),
      healthItem(
        "Input audio",
        inputLevel(ingest?.inputs?.audio),
        inputSummary(ingest?.inputs?.audio),
      ),
      healthItem("RTMP", outputLevel(ingest?.outputs?.rtmp), outputSummary(ingest?.outputs?.rtmp)),
      healthItem(
        "RTSP/WebRTC",
        outputLevel(ingest?.outputs?.rtsp),
        outputSummary(ingest?.outputs?.rtsp),
      ),
    );

    if (ingest?.lastError) {
      health.append(
        healthItem(
          "Last error",
          "bad",
          `${ingest.lastError.category}: ${ingest.lastError.message}`,
        ),
      );
    }
  }

  async function initialize() {
    const response = await request("/api/session", { redirect: "manual" });
    if (signal.aborted) return;
    if (response.status === 401 || response.type === "opaqueredirect") {
      location.href = `/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
      return;
    }
    if (!response.ok) throw new Error(`Session request failed: ${response.status}`);
    const principal = await response.json();
    if (signal.aborted) return;
    if (principal.role !== "administrator") {
      location.href = `/broadcasts/${location.pathname.split("/")[2] || "stakecenter"}/broadcaster`;
      return;
    }
    role = principal.role;
    csrfToken = principal.csrfToken;
    const panel = root.querySelector<HTMLDetailsElement>("#references");
    if (panel)
      referencePanel(panel, () => requestJson("/api/admin/camera/references"), post, signal);
    await loadSources();
    if (signal.aborted) return;
    await refresh();
    await refreshCaptureBatch();
    if (signal.aborted) return;
    repeat(() => refreshCaptureBatch().catch(reportError), 1500);
    const events = new EventSource("/api/events");
    eventStream = events;
    events.addEventListener("state", (event) => renderState(JSON.parse(event.data)), { signal });
    events.addEventListener(
      "health",
      (event) => {
        const healthState = JSON.parse(event.data);
        latestHealth = healthState;
        renderHealth(healthState);
        if (latestState && previewStreamKey(healthState.ingest) !== latestPreviewSignature) {
          renderPreview(latestState);
        }
        renderSourceCatalog();
      },
      { signal },
    );
    repeat(() => loadSources({ silent: true }).catch(reportError), 7000);
    repeat(() => refresh().catch(reportError), 30000);
  }

  void initialize().catch((error: unknown) => {
    if (signal.aborted) return;
    statusLabel.textContent = "Administration unavailable — reconnect and reload";
    reportError(error);
  });

  return () => {
    if (signal.aborted) return;
    lifetime.abort();
    eventStream?.close();
    for (const timer of timers) clearInterval(timer);
    clearTimeout(focusTimer);
    window.SteeplePlayer?.destroy(adminPreview);
    root.querySelector("#obs-new-password")!.textContent = "";
    sourceModal.hidden = true;
  };
}
