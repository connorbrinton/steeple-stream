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

export function createPlaybackReporter(sessionId: string, viewerName: () => string) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let playback: PlaybackReport | null = null;
  function startPlaybackSession(broadcast: { id: string | null }) {
    if (playback?.broadcastId === broadcast.id) return;
    playback = {
      id: crypto.randomUUID(),
      viewerId: sessionId,
      viewerName: viewerName(),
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

  function updatePlayback(patch: Partial<PlaybackReport>) {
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

  function observeVideo(video: HTMLVideoElement) {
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

  const reportTimer = setInterval(() => reportPlayback(), 15000);
  window.addEventListener("pagehide", () => reportPlayback(true), { signal });
  return {
    startPlaybackSession,
    updatePlayback,
    observeVideo,
    dispose() {
      reportPlayback(true);
      lifetime.abort();
      clearInterval(reportTimer);
      playback = null;
    },
  };
}
