import { useLayoutEffect, useRef, useState } from "react";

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

export interface CameraPreviewController {
  updateState(state: unknown): void;
  updateHealth(ingest: unknown): void;
  setCoordinatedRecall(enabled: boolean): void;
}

type Overlay = "loading" | "blocked" | "hidden";

export function CameraPreview({
  mount,
}: {
  mount: (preview: CameraPreviewController) => () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const play = useRef<() => void>(() => {});
  const [overlay, setOverlay] = useState<Overlay>("loading");
  const [transport, setTransport] = useState("");
  const [canReframe, setCanReframe] = useState(false);
  useLayoutEffect(() => {
    const adminPreview = host.current!;
    const previewPanel = panel.current!;
    const lifecycle = new AbortController();
    const { signal } = lifecycle;
    const video = document.createElement("video");
    video.className = "preview-preplay-video";
    video.muted = true;
    video.setAttribute("disablepictureinpicture", "");
    video.playsInline = true;
    video.preload = "none";
    video.setAttribute("aria-hidden", "true");
    adminPreview.innerHTML =
      '<div class="slate"><div><h1>Broadcast Offline</h1><p>No stream is currently active.</p></div></div>';
    adminPreview.prepend(video);
    Object.assign(adminPreview, { steepleVideo: video, steepleSrc: null });
    let latestIngest: unknown;
    let latestState: unknown;
    let latestPreviewSignature = "";
    let previewRequested = false;
    let previewPlaying = false;
    let coordinatedRecall = false;
    let previewAssets: Promise<void> | null = null;
    setOverlay("loading");
    setTransport("");
    setCanReframe(false);

    function setPreviewPlaying(playing: boolean) {
      if (signal.aborted) return;
      previewPlaying = playing;
      setCanReframe(coordinatedRecall && playing);
      if (playing) setOverlay("hidden");
    }

    for (const event of ["playing", "emptied", "ended", "error"]) {
      adminPreview.addEventListener(
        event,
        (update) => {
          const target = update.target;
          if (!(target instanceof HTMLVideoElement) || target.classList.contains("webrtc-prewarm"))
            return;
          if (event === "emptied" && adminPreview.querySelector(".webrtc-prewarm-visible")) return;
          setPreviewPlaying(event === "playing");
        },
        { capture: true, signal },
      );
    }

    function showPreviewTransport({ transport }: { transport: string }) {
      if (signal.aborted) return;
      setTransport(transport === "hls" ? "HLS" : transport.startsWith("webrtc-") ? "WebRTC" : "");
    }

    function renderPreview(state) {
      if (signal.aborted) return;
      if (window.SteeplePlayer.renderPreviewStatus(adminPreview, state.source)) {
        setPreviewPlaying(false);
        showPreviewTransport({ transport: "unavailable" });
        setOverlay("hidden");
        return;
      }
      const broadcast = state.broadcast;
      const playback = broadcast.playback || state.preview;
      const hlsUrl = playback?.hlsUrl;
      const webrtcUrl = playback?.webrtcUrl;
      const streamKey = previewStreamKey(latestIngest);
      if (latestPreviewSignature !== streamKey) {
        showPreviewTransport({ transport: "connecting" });
        if (!previewPlaying) setOverlay("loading");
      }
      latestPreviewSignature = streamKey;
      if (hlsUrl && webrtcUrl) {
        window.SteeplePlayer.renderHybridLive(adminPreview, playback, {
          autoplay: true,
          startMuted: true,
          liveOnly: true,
          onAutoplayBlocked: () => {
            if (!signal.aborted) setOverlay("blocked");
          },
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
          onAutoplayBlocked: () => {
            if (!signal.aborted) setOverlay("blocked");
          },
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
          onAutoplayBlocked: () => {
            if (!signal.aborted) setOverlay("blocked");
          },
          controls: false,
          streamKey,
          onTransport: showPreviewTransport,
        });
        return;
      }
      setPreviewPlaying(false);
      showPreviewTransport({ transport: "unavailable" });
      setOverlay("hidden");
      window.SteeplePlayer.renderSlate(
        adminPreview,
        "Preview Unavailable",
        "No local preview URL is configured.",
      );
    }

    function requestPreview() {
      previewRequested = true;
      setOverlay("loading");
      previewAssets ??= (async () => {
        await Promise.all([import("../../tools/player-ui/index.ts"), loadHlsScript()]);
        await import("../../public/assets/player.ts");
      })().catch((error) => {
        previewAssets = null;
        throw error;
      });
      void previewAssets
        .then(() => {
          if (!signal.aborted && latestState) renderPreview(latestState);
        })
        .catch((error) => {
          if (signal.aborted) return;
          previewRequested = false;
          setOverlay("loading");
          console.error(error);
        });
    }

    play.current = () => {
      setOverlay("loading");
      video.play().catch((error) => {
        if (!signal.aborted && error.name === "NotAllowedError") setOverlay("blocked");
      });
    };

    let previewInfoTimer: ReturnType<typeof setTimeout>;
    const showPreviewInfo = () => {
      previewPanel.classList.add("show-preview-info");
      clearTimeout(previewInfoTimer);
      previewInfoTimer = setTimeout(() => previewPanel.classList.remove("show-preview-info"), 3000);
    };
    for (const event of ["pointerenter", "pointermove", "pointerdown"])
      previewPanel.addEventListener(event, showPreviewInfo, { signal });

    const dispose = mount({
      updateState(state: any) {
        if (signal.aborted) return;
        latestState = state;
        if (previewRequested && window.SteeplePlayer) renderPreview(state);
        else if (!previewRequested) {
          const playback = state.broadcast.playback || state.preview;
          if (playback?.hlsUrl || playback?.webrtcUrl) requestPreview();
        }
      },
      updateHealth(ingest) {
        latestIngest = ingest;
        if (
          !signal.aborted &&
          previewRequested &&
          window.SteeplePlayer &&
          latestState &&
          previewStreamKey(ingest) !== latestPreviewSignature
        )
          renderPreview(latestState);
      },
      setCoordinatedRecall(enabled) {
        coordinatedRecall = enabled;
        setCanReframe(enabled && previewPlaying);
      },
    });
    return () => {
      lifecycle.abort();
      dispose();
      clearTimeout(previewInfoTimer);
      window.SteeplePlayer?.destroy(adminPreview);
      adminPreview.replaceChildren();
      previewPanel.classList.remove("show-preview-info");
    };
  }, [mount]);

  return (
    <div className="panel preview-panel" aria-label="Live camera preview" ref={panel}>
      <div className="video-frame admin-preview" id="admin-preview" ref={host} />
      <div className="frame-shot-preview-controls">
        <button className="button compact" id="frame-shot-open" type="button" hidden={!canReframe}>
          Reframe Shot
        </button>
        <span id="frame-shot-move-status" role="status" hidden />
      </div>
      <div className="preview-start" id="preview-start" hidden={overlay === "hidden"}>
        <span
          className="preview-spinner"
          role="status"
          aria-label="Loading camera preview"
          hidden={overlay === "blocked"}
        />
        <button
          id="preview-play"
          type="button"
          aria-label="Play camera preview"
          hidden={overlay !== "blocked"}
          onClick={() => play.current()}
        >
          <span aria-hidden="true" />
        </button>
      </div>
      <div className="preview-connection-status" id="preview-connection-status" hidden={!transport}>
        {transport}
      </div>
    </div>
  );
}
