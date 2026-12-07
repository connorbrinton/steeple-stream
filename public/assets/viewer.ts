import "./player.ts";

export function mountViewer(root: HTMLElement) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let refreshing = false;
  const sessionKey = "steeple.viewerSessionId";
  const nameKey = "steeple.viewerName";
  const sessionId = localStorage.getItem(sessionKey) || crypto.randomUUID();
  localStorage.setItem(sessionKey, sessionId);

  const statusDot = root.querySelector("#status-dot")!;
  const statusLabel = root.querySelector("#status-label")!;
  const details = root.querySelector("#details")!;
  const frame = root.querySelector("#video-frame")!;
  const namePanel = root.querySelector("#name-panel")!;
  const nameForm = root.querySelector("#name-form")!;
  const nameInput = root.querySelector("#viewer-name")!;

  const storedName = localStorage.getItem(nameKey);
  let viewerName = storedName || "";
  interface PlaybackReport {
    id: string;
    viewerId: string;
    viewerName: string;
    broadcastId: string | null;
    startedAt: string;
    transport: string | null;
    watchSeconds: number;
    bufferingMs: number;
    bufferingCount: number;
    reconnectCount: number;
    [key: string]: unknown;
  }

  let playback: PlaybackReport | null = null;
  if (storedName) {
    nameInput.value = storedName;
    registerViewer(storedName)
      .then(() => {
        if (!signal.aborted) namePanel.style.display = "none";
      })
      .catch(console.error);
  }

  nameForm.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      const name = nameInput.value.trim();
      if (!name) return;
      try {
        await registerViewer(name);
        if (signal.aborted) return;
        localStorage.setItem(nameKey, name);
        namePanel.style.display = "none";
      } catch (error) {
        if (!signal.aborted) {
          details.textContent =
            "Could not register your name. Check your connection and try again.";
          console.error(error);
        }
      }
    },
    { signal },
  );

  async function registerViewer(name) {
    const response = await fetch("/api/viewers", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, sessionId }),
    });
    if (!response.ok) throw new Error(`Viewer registration returned ${response.status}`);
    if (signal.aborted) return;
    viewerName = name;
    await refresh();
  }

  async function refresh() {
    if (refreshing || signal.aborted) return;
    refreshing = true;
    try {
      const response = await fetch("/api/public-state", {
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      });
      if (!response.ok) throw new Error(`Broadcast status returned ${response.status}`);
      const state = await response.json();
      if (!signal.aborted) render(state);
    } catch (error) {
      if (signal.aborted) return;
      statusLabel.textContent = "Connection interrupted";
      details.textContent = "Reconnecting to the broadcast service.";
      if (!frame.querySelector("video")) {
        window.SteeplePlayer.renderSlate(
          frame,
          "Unable to connect",
          "The broadcast service is temporarily unavailable. Retrying automatically.",
        );
      }
      console.error(error);
    } finally {
      refreshing = false;
    }
  }

  function render(state) {
    const broadcast = state.broadcast;
    statusDot.className = `dot ${broadcast.status === "live" ? broadcast.mode : ""}`;
    statusLabel.textContent = labelFor(broadcast);
    details.textContent = detailsFor(broadcast, state.viewerCount);

    if (!viewerName) {
      window.SteeplePlayer.renderSlate(
        frame,
        "Name Required",
        "Enter your name to watch the broadcast.",
      );
      return;
    }

    if (broadcast.status === "replay" && broadcast.playback?.recordingUrl) {
      startPlaybackSession(broadcast);
      updatePlayback({ transport: "recording" });
      window.SteeplePlayer.renderRecording(frame, broadcast.playback.recordingUrl, {
        autoplay: true,
        onVideo: observeVideo,
      });
      return;
    }

    if (broadcast.status === "live" && broadcast.playback?.hlsUrl) {
      startPlaybackSession(broadcast);
      if (frame.dataset.broadcastId !== broadcast.id || !frame.querySelector("video")) {
        frame.dataset.broadcastId = broadcast.id;
        const started = performance.now();
        window.SteeplePlayer.renderHybridLive(frame, broadcast.playback, {
          autoplay: true,
          timelineStartAt: broadcast.startedAt,
          streamKey: broadcast.id,
          timeoutMs: 8000,
          onVideo: observeVideo,
          onTransport: ({ transport, candidateType, fallbackReason }) =>
            updatePlayback({
              transport,
              candidateType,
              fallbackReason,
              startupMs: Math.round(performance.now() - started),
            }),
        });
      }
      return;
    }

    window.SteeplePlayer.renderSlate(
      frame,
      "Broadcast Offline",
      "The meeting broadcast is not currently active.",
    );
  }

  function startPlaybackSession(broadcast) {
    if (playback?.broadcastId === broadcast.id) return;
    playback = {
      id: crypto.randomUUID(),
      viewerId: sessionId,
      viewerName,
      broadcastId: broadcast.id,
      startedAt: new Date().toISOString(),
      transport: null,
      watchSeconds: 0,
      bufferingMs: 0,
      bufferingCount: 0,
      reconnectCount: 0,
    };
    reportPlayback();
  }

  function updatePlayback(patch) {
    if (!playback || signal.aborted) return;
    Object.assign(playback, patch);
    reportPlayback();
  }

  function reportPlayback(beacon = false) {
    if (!playback) return;
    playback.watchSeconds = Math.max(
      0,
      (Date.now() - new Date(playback.startedAt).getTime()) / 1000,
    );
    const body = JSON.stringify(playback);
    if (beacon)
      navigator.sendBeacon(
        "/api/playback-sessions",
        new Blob([body], { type: "application/json" }),
      );
    else
      fetch("/api/playback-sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => {});
  }

  function observeVideo(video) {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let waitingAt: number | null = null;
    video.addEventListener(
      "waiting",
      () => {
        waitingAt = performance.now();
        if (playback) playback.bufferingCount += 1;
      },
      options,
    );
    video.addEventListener(
      "playing",
      () => {
        if (waitingAt !== null && playback) playback.bufferingMs += performance.now() - waitingAt;
        waitingAt = null;
      },
      options,
    );
    video.addEventListener(
      "stalled",
      () => {
        if (playback) playback.reconnectCount += 1;
      },
      options,
    );
    video.addEventListener(
      "error",
      () => updatePlayback({ terminalError: video.error?.message || "Media playback error" }),
      options,
    );
    return () => listeners.abort();
  }

  function labelFor(broadcast) {
    if (broadcast.status === "live" && broadcast.mode === "sacrament")
      return "Sacrament in progress";
    if (broadcast.status === "live") return "Live";
    if (broadcast.status === "replay") return "Replay available";
    return "Offline";
  }

  function detailsFor(broadcast, viewerCount) {
    if (broadcast.status === "offline") return "No current broadcast.";
    const started = broadcast.startedAt
      ? new Date(broadcast.startedAt).toLocaleString()
      : "unknown";
    const expires = broadcast.expiresAt
      ? new Date(broadcast.expiresAt).toLocaleString()
      : "unknown";
    return `Started ${started}. Replay expires ${expires}. Connected names recorded: ${viewerCount}.`;
  }

  refresh().catch(console.error);
  const refreshTimer = setInterval(() => refresh().catch(console.error), 5000);
  const reportTimer = setInterval(() => reportPlayback(), 15000);
  window.addEventListener("pagehide", () => reportPlayback(true), { signal });
  return () => {
    reportPlayback(true);
    lifetime.abort();
    clearInterval(refreshTimer);
    clearInterval(reportTimer);
    window.SteeplePlayer.destroy(frame);
    frame.replaceChildren();
    namePanel.style.display = "";
    playback = null;
  };
}
