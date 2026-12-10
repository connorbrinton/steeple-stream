window.SteeplePlayer = {
  destroy(container) {
    destroy(container);
  },
  renderPreviewStatus(container, source, audience = "broadcaster") {
    const configured =
      source?.type === "ndi"
        ? Boolean(source.ndi?.sourceName)
        : source?.type === "capture"
          ? Boolean(source.capture?.videoDevice && source.capture?.audioDevice)
          : Boolean(source?.network?.uri);
    if (configured) return false;
    this.renderSlate(
      container,
      "Camera preview not configured",
      audience === "admin"
        ? "No video source is selected."
        : "An administrator needs to select a video source.",
    );
    return true;
  },
  async renderWebRtc(container, whepUrl, options: any = {}) {
    const sourceKey = options.streamKey ? `webrtc:${whepUrl}:${options.streamKey}` : whepUrl;
    if (container.steepleSrc === sourceKey && container.querySelector("video"))
      return container.querySelector("video");
    destroy(container);
    container.steepleSrc = sourceKey;
    const video = getVideo(container);
    const generation = container.steepleGeneration;
    video.controls = options.controls !== false;
    video.autoplay = Boolean(options.autoplay);
    video.playsInline = true;
    video.steepleObserverCleanup = options.onVideo?.(video);
    renderVideoFrame(container, video, "WebRTC", options);
    monitorPlayback(container, video, options);
    const connect = async () => {
      options.onTransport?.({ transport: "connecting" });
      try {
        await attachWebRtc(container, video, whepUrl, options);
      } catch (error) {
        if (container.steepleGeneration !== generation) return;
        options.onTransport?.({
          transport: "error",
          reason: error instanceof Error ? error.message : String(error),
        });
        showPlaybackStatus(
          container,
          "Waiting for video",
          "The video is temporarily unavailable. Retrying automatically.",
        );
        container.steeplePeer?.close();
        if (container.steepleWhepResource) {
          fetch(container.steepleWhepResource, { method: "DELETE" }).catch(() => {});
          container.steepleWhepResource = null;
        }
        if (options.retry !== false)
          container.steepleRetryTimer = setTimeout(() => {
            if (container.isConnected && container.steepleGeneration === generation) connect();
          }, options.retryDelayMs || 5000);
      }
    };
    await connect();
    return video;
  },
  renderRecording(container, url, options: any = {}) {
    if (container.steepleSrc === url && container.querySelector("video"))
      return container.querySelector("video");
    destroy(container);
    container.steepleSrc = url;
    const video = getVideo(container);
    video.controls = true;
    video.autoplay = Boolean(options.autoplay);
    video.playsInline = true;
    video.steepleObserverCleanup = options.onVideo?.(video);
    video.src = url;
    renderVideoFrame(container, video, "Replay");
    monitorPlayback(container, video, { ...options, recording: true });
    return video;
  },
  renderHls(container, hlsUrl, options: any = {}) {
    if (options.controls === "live") return this.renderHybridLive(container, { hlsUrl }, options);
    const sourceKey = options.streamKey ? `hls:${hlsUrl}:${options.streamKey}` : hlsUrl;
    if (container.steepleSrc === sourceKey && container.querySelector("video"))
      return container.querySelector("video");
    destroy(container);
    container.steepleSrc = sourceKey;
    const video = getVideo(container);
    video.controls = options.controls !== false && options.controls !== "live";
    video.autoplay = Boolean(options.autoplay);
    video.playsInline = true;
    video.steepleObserverCleanup = options.onVideo?.(video);
    renderVideoFrame(container, video, "HLS", options);
    options.onTransport?.({ transport: "hls" });

    attachHls(container, video, hlsUrl, options);
    return video;
  },

  renderHybridLive(container, playback, options: any = {}) {
    const hlsUrl = playback?.hlsUrl;
    const webrtcUrl = playback?.webrtcUrl;
    const timelineEnabled = options.timeline !== false;
    const key = `hybrid:${webrtcUrl || ""}:${hlsUrl || ""}:${timelineEnabled}:${options.timelineStartAt || ""}:${options.streamKey || ""}`;
    if (container.steepleSrc === key && container.querySelector("video"))
      return container.querySelector("video");
    if (!hlsUrl && !webrtcUrl) {
      destroy(container);
      container.steepleSrc = null;
      renderMessage(container, "Preview Unavailable", "No local preview URL is configured.");
      return null;
    }

    destroy(container);
    container.steepleSrc = key;
    renderHybridPlayer(container, { hlsUrl, webrtcUrl }, options);
    return container.querySelector("video");
  },

  renderSlate(container, title, message) {
    const slateKey = `${title}\n${message}`;
    if (container.steepleSlate === slateKey) return;
    destroy(container);
    container.steepleSrc = null;
    container.steepleSlate = slateKey;
    renderMessage(container, title, message);
  },
};

function destroy(container) {
  if (container.steepleControlsCleanup) {
    container.steepleControlsCleanup();
    container.steepleControlsCleanup = null;
  }
  const video = container.steepleVideo;
  removeCurrentMedia(container, video);
  video?.steepleUiCleanup?.();
  if (video) video.steepleTimeline = null;
  container.steepleSlate = null;
}

// Keep the element (and its browser playback permission) for this container,
// including across offline slates. Transports and controls have shorter lives.
function getVideo(container) {
  const video = (container.steepleVideo ||= document.createElement("video"));
  video.classList.remove("preview-preplay-video");
  return video;
}

function renderHybridPlayer(container, playback, options: any = {}) {
  const wrapper = document.createElement("div");
  wrapper.className = "live-player";
  const video = getVideo(container);
  let mode: string | null = null;
  let stopped = false;
  let requestedTime: number | null = null;
  let followingLive = true;
  let advertised: { start: number; end: number; updatedAt: number } | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let rtcRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let rtcRetryDelay = 2000;
  let candidate: any = null;
  const subscribers = new Set<() => void>();
  const startedAt = Date.parse(options.timelineStartAt || "") || Date.now();
  const elapsed = () => Math.max(0, (Date.now() - startedAt) / 1000);
  const notify = () => {
    for (const callback of subscribers) callback();
  };
  const hlsOffset = () => {
    const hls = container.steepleHls;
    const fragments = hls?.levels?.[hls.currentLevel]?.details?.fragments;
    const anchor = fragments?.find((fragment) => Number.isFinite(fragment.programDateTime));
    if (anchor) return (anchor.programDateTime - startedAt) / 1000 - anchor.start;
    const range = getLiveWindow(video);
    return range && advertised ? advertised.end - range.end : null;
  };
  const state = () => {
    const end = elapsed();
    const offset = mode === "hls" ? hlsOffset() : null;
    const current = requestedTime ?? (offset !== null ? video.currentTime + offset : end);
    const advertisedWindow = advertised;
    const available = Boolean(advertisedWindow && Date.now() - advertisedWindow.updatedAt < 15000);
    return {
      start: available && advertisedWindow ? Math.max(0, advertisedWindow.start) : end,
      end,
      current: clamp(current, 0, end),
      live: followingLive,
      available: Boolean(
        available &&
        advertisedWindow &&
        advertisedWindow.end > Math.max(0, advertisedWindow.start) + 1,
      ),
      busy: requestedTime !== null,
    };
  };
  const switchMedia = (transport) => {
    removeCurrentMedia(container, video);
    mode = transport;
    video.steepleObserverCleanup = options.onVideo?.(video);
    monitorPlayback(container, video, options);
  };
  const seekHls = () => {
    if (requestedTime === null || mode !== "hls") return;
    const range = getLiveWindow(video);
    const offset = hlsOffset();
    if (!range || offset === null) return;
    video.currentTime = clamp(requestedTime - offset, range.start, range.end - 0.5);
    requestedTime = null;
    video.play().catch(() => {});
    notify();
  };
  const cleanupCandidate = (stage: any) => {
    stage.host.steepleTransportCleanup?.();
    stage.host.steeplePeer?.close();
    // Invalidate the old candidate so a late WHEP response deletes its session.
    stage.host.steeplePeer = null;
    const resource = stage.host.steepleWhepResource;
    if (resource) fetch(resource, { method: "DELETE", keepalive: true }).catch(() => {});
    stage.host.steepleWhepResource = null;
    stage.video.pause();
    stage.video.srcObject = null;
    stage.video.remove();
    if (candidate === stage) candidate = null;
  };
  const stopCandidate = () => {
    clearTimeout(rtcRetryTimer);
    if (candidate) cleanupCandidate(candidate);
  };
  const showHls = (time: number | null = null, fallbackReason: string | null = null) => {
    if (!playback.hlsUrl || stopped) return;
    if (time !== null) stopCandidate();
    requestedTime = time;
    followingLive = time === null;
    if (mode !== "hls") {
      switchMedia("hls");
      const listeners = new AbortController();
      container.steepleTransportCleanup = () => listeners.abort();
      for (const event of ["loadedmetadata", "progress", "canplay"]) {
        video.addEventListener(event, seekHls, { signal: listeners.signal });
      }
      attachHls(container, video, playback.hlsUrl, options);
    }
    options.onTransport?.({ transport: "hls", fallbackReason, connectingWebRtc: !!candidate });
    seekHls();
    if (time === null) {
      const range = getLiveWindow(video);
      if (range) video.currentTime = range.end - 0.5;
      video.play().catch(() => {});
    }
    notify();
  };
  const retryWebRtc = (reason: string) => {
    if (stopped || !followingLive || mode !== "hls") return;
    options.onTransport?.({ transport: "hls", fallbackReason: reason });
    clearTimeout(rtcRetryTimer);
    rtcRetryTimer = setTimeout(startWebRtc, rtcRetryDelay);
    rtcRetryDelay = Math.min(rtcRetryDelay * 2, 60000);
  };
  const startWebRtc = () => {
    if (stopped || !followingLive || mode !== "hls" || !playback.webrtcUrl || candidate) return;
    const warmVideo = document.createElement("video");
    warmVideo.className = "webrtc-prewarm";
    warmVideo.muted = true;
    warmVideo.toggleAttribute("disablepictureinpicture", Boolean(options.liveOnly));
    warmVideo.autoplay = true;
    warmVideo.playsInline = true;
    const stage: any = { video: warmVideo, host: {}, promoted: false, failureReason: null };
    candidate = stage;
    wrapper.append(warmVideo);
    options.onTransport?.({ transport: "hls", connectingWebRtc: true });
    void (async () => {
      try {
        await attachWebRtc(stage.host, warmVideo, playback.webrtcUrl, {
          ...options,
          // The preview remains HLS until WebRTC has actually decoded a frame.
          onTransport: (event: any) => {
            if (event.transport.startsWith("webrtc-")) stage.candidateType = event.candidateType;
            if (stage.promoted && candidate === stage && mode === "webrtc")
              options.onTransport?.(event);
          },
          onConnectionFailure: (reason: string) => {
            if (candidate !== stage) return;
            if (stage.promoted && mode === "webrtc") {
              showHls(null, reason);
              retryWebRtc(reason);
            } else {
              stage.failureReason = reason;
              stage.host.steepleTransportCleanup?.();
            }
          },
        });
        await waitForVideoFrame(warmVideo);
        if (stopped || !followingLive || mode !== "hls" || candidate !== stage) {
          cleanupCandidate(stage);
          return;
        }
        // Keep the decoded frame visible on top of HLS until the existing,
        // user-activated video has rendered the promoted WebRTC stream.
        stage.promoted = true;
        warmVideo.classList.add("webrtc-prewarm-visible");
        switchMedia("webrtc");
        container.steepleTransportCleanup = () => cleanupCandidate(stage);
        video.srcObject = warmVideo.srcObject;
        const candidateType = stage.candidateType || "unknown";
        options.onTransport?.({ transport: `webrtc-${candidateType}`, candidateType });
        const uncover = () => {
          warmVideo.pause();
          warmVideo.srcObject = null;
          warmVideo.remove();
        };
        video.addEventListener("playing", uncover, { once: true });
        if (video.readyState >= 3 && !video.paused) uncover();
        video.play().catch((error) => {
          if (error.name === "NotAllowedError" && !stopped) options.onAutoplayBlocked?.();
        });
        rtcRetryDelay = 2000;
        notify();
      } catch (error) {
        if (candidate !== stage || stopped) return;
        const reason =
          stage.failureReason || (error instanceof Error ? error.message : String(error));
        cleanupCandidate(stage);
        retryWebRtc(reason);
      }
    })();
  };
  const goLive = async () => {
    if (stopped) return;
    requestedTime = null;
    followingLive = true;
    if (mode === "webrtc") {
      video.play().catch(() => {});
      return;
    }
    if (playback.hlsUrl) {
      // HLS never waits for WHEP signaling, ICE or a WebRTC timeout.
      showHls();
      startWebRtc();
      return;
    }
    if (!playback.webrtcUrl) return;
    switchMedia("webrtc");
    options.onTransport?.({ transport: "connecting" });
    const generation = container.steepleGeneration;
    const fallBack = (reason: string) => {
      if (!stopped && generation === container.steepleGeneration)
        options.onTransport?.({ transport: "error", reason });
    };
    try {
      await attachWebRtc(container, video, playback.webrtcUrl, {
        ...options,
        onConnectionFailure: fallBack,
      });
    } catch (error) {
      fallBack(error instanceof Error ? error.message : String(error));
    }
    notify();
  };
  const timeline = {
    getState: state,
    subscribe(callback) {
      subscribers.add(callback);
      return () => {
        subscribers.delete(callback);
      };
    },
    seek(time) {
      const value = state();
      if (time >= value.end - 1.5) {
        goLive();
        return;
      }
      if (!value.available || !advertised) return;
      showHls(clamp(time, value.start, Math.min(value.end, advertised.end) - 0.5));
    },
    goLive,
  };
  video.steepleTimeline = options.timeline === false ? null : timeline;
  video.steepleIsLive = true;
  video.autoplay = Boolean(options.autoplay);
  video.playsInline = true;
  wrapper.append(video);
  container.replaceChildren(wrapper);
  attachVolumeControls(wrapper, video, options);

  // Read only the playlist, not a second video stream. Until it advertises
  // dated segments, do not promise viewers a rewind range we cannot locate.
  const refreshWindow = async () => {
    if (!playback.hlsUrl || stopped) return;
    request = new AbortController();
    const timeout = setTimeout(() => request?.abort(), 8000);
    try {
      let url = new URL(playback.hlsUrl, window.location.href);
      let response = await fetch(url, { signal: request.signal, cache: "no-store" });
      if (!response.ok) throw new Error("HLS playlist unavailable");
      let text = await response.text();
      const variant = hlsVariant(text);
      if (variant) {
        url = new URL(variant, url);
        response = await fetch(url, { signal: request.signal, cache: "no-store" });
        if (!response.ok) throw new Error("HLS playlist unavailable");
        text = await response.text();
      }
      if (stopped) return;
      const range = hlsPlaylistWindow(text);
      if (range)
        advertised = {
          start: (range.start - startedAt) / 1000,
          end: (range.end - startedAt) / 1000,
          updatedAt: Date.now(),
        };
      seekHls();
      notify();
    } catch {
      /* Keep the last range briefly; then disable unavailable seeking. */
    } finally {
      clearTimeout(timeout);
      if (!stopped) refreshTimer = setTimeout(refreshWindow, 3000);
    }
  };
  const timer = setInterval(notify, 500);
  container.steepleControlsCleanup = () => {
    stopped = true;
    stopCandidate();
    clearInterval(timer);
    clearTimeout(refreshTimer);
    request?.abort();
    subscribers.clear();
  };
  if (options.timeline !== false) refreshWindow();
  goLive();
}

// Return the first advertised variant; media playlists have no variant tag.
function hlsVariant(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const index = lines.findIndex((line) => line.startsWith("#EXT-X-STREAM-INF:"));
  return index < 0 ? null : lines.slice(index + 1).find((line) => line && !line.startsWith("#"));
}

function hlsPlaylistWindow(text) {
  let date: number | null = null;
  let duration: number | null = null;
  let start: number | null = null;
  let end: number | null = null;
  for (const line of text.split(/\r?\n/).map((playlistLine) => playlistLine.trim())) {
    if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      const parsed = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length));
      date = Number.isFinite(parsed) ? parsed : null;
    } else if (line.startsWith("#EXTINF:")) {
      duration = Number.parseFloat(line.slice(8));
    } else if (
      line &&
      !line.startsWith("#") &&
      date !== null &&
      duration !== null &&
      Number.isFinite(duration) &&
      duration > 0
    ) {
      start ??= date;
      date += duration * 1000;
      end = date;
      duration = null;
    }
  }
  return start !== null && end !== null && end > start ? { start, end } : null;
}

function waitForIceGathering(pc, timeoutMs) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, timeoutMs);
    pc.addEventListener("icegatheringstatechange", function handler() {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(timeout);
      pc.removeEventListener("icegatheringstatechange", handler);
      resolve();
    });
  });
}

function waitForPlaying(video, timeoutMs, signal) {
  if (video.readyState >= 3) return video.play().catch(() => {});
  return new Promise<void>((resolve, reject) => {
    const finish = (error: Error | null = null) => {
      clearTimeout(timeout);
      video.removeEventListener("playing", playing);
      signal?.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const playing = () => finish();
    const aborted = () => finish(new Error("WebRTC source changed"));
    const timeout = setTimeout(() => finish(new Error("WebRTC playback timed out")), timeoutMs);
    video.addEventListener("playing", playing, { once: true });
    signal?.addEventListener("abort", aborted, { once: true });
    // The playback monitor offers a Play button. Browser autoplay policy is
    // not a transport failure and must not trigger a reconnect/HLS fallback.
    video.play().catch((error) => {
      if (error.name === "NotAllowedError") finish();
    });
  });
}

async function selectedCandidateType(pc) {
  const stats = await pc.getStats();
  let pair: (RTCStats & { remoteCandidateId?: string }) | undefined;
  for (const report of stats.values()) {
    if (report.type === "transport" && report.selectedCandidatePairId)
      pair = stats.get(report.selectedCandidatePairId) as typeof pair;
    if (
      !pair &&
      report.type === "candidate-pair" &&
      report.nominated &&
      report.state === "succeeded"
    )
      pair = report as typeof pair;
  }
  const remote = pair?.remoteCandidateId ? stats.get(pair.remoteCandidateId) : undefined;
  return remote?.candidateType || "unknown";
}

/** Wait for decoded media, not merely successful WHEP/ICE negotiation. */
function waitForVideoFrame(video: HTMLVideoElement, timeoutMs = 2500): Promise<void> {
  if (typeof video.requestVideoFrameCallback !== "function") {
    if (video.readyState >= 2 && video.videoWidth > 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        video.removeEventListener("loadeddata", ready);
        reject(new Error("WebRTC produced no decoded frame"));
      }, timeoutMs);
      const ready = () => {
        clearTimeout(timeout);
        video.removeEventListener("loadeddata", ready);
        resolve();
      };
      video.addEventListener("loadeddata", ready, { once: true });
    });
  }
  return new Promise<void>((resolve, reject) => {
    let callbackId: number;
    const timeout = setTimeout(() => {
      video.cancelVideoFrameCallback(callbackId);
      if (video.readyState >= 2 && video.videoWidth > 0) resolve();
      else reject(new Error("WebRTC produced no decoded frame"));
    }, timeoutMs);
    callbackId = video.requestVideoFrameCallback(() => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function attachWebRtc(container, video, whepUrl, options: any = {}) {
  const pc = new RTCPeerConnection();
  container.steeplePeer = pc;
  const pending = new AbortController();
  container.steepleTransportCleanup = () => pending.abort();
  const isCurrent = () => container.steeplePeer === pc;
  let disconnectedTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDisconnectTimer = () => {
    clearTimeout(disconnectedTimer);
    disconnectedTimer = undefined;
  };
  pending.signal.addEventListener("abort", clearDisconnectTimer, { once: true });
  const connectionFailed = (reason: string) => {
    if (!isCurrent()) return;
    clearDisconnectTimer();
    options.onTransport?.({ transport: "error", reason });
    options.onConnectionFailure?.(reason);
  };
  pc.addEventListener("connectionstatechange", () => {
    if (!isCurrent()) return;
    if (pc.connectionState === "failed") {
      connectionFailed("WebRTC peer connection failed");
    } else if (pc.connectionState === "disconnected") {
      // A brief ICE disconnect is common on unstable Wi-Fi. Let it recover
      // before replacing the peer with HLS.
      clearDisconnectTimer();
      options.onTransport?.({ transport: "reconnecting" });
      disconnectedTimer = setTimeout(() => {
        if (isCurrent() && pc.connectionState === "disconnected")
          connectionFailed("WebRTC peer connection disconnected");
      }, 2500);
    } else if (pc.connectionState === "connected") {
      clearDisconnectTimer();
      void selectedCandidateType(pc)
        .then((candidateType) => {
          if (isCurrent())
            options.onTransport?.({ transport: `webrtc-${candidateType}`, candidateType });
        })
        .catch(() => {});
    }
  });
  const checkCurrent = () => {
    if (!isCurrent()) throw new Error("WebRTC source changed");
  };
  const stream = new MediaStream();
  video.srcObject = stream;
  pc.ontrack = (event) => stream.addTrack(event.track);
  pc.addTransceiver("video", { direction: "recvonly" });
  pc.addTransceiver("audio", { direction: "recvonly" });
  const offer = await pc.createOffer();
  checkCurrent();
  await pc.setLocalDescription(offer);
  await waitForIceGathering(pc, 3000);
  checkCurrent();
  const response = await fetch(whepUrl, {
    method: "POST",
    headers: { "content-type": "application/sdp" },
    body: pc.localDescription!.sdp,
  });
  const location = response.headers.get("location");
  const resource = location ? new URL(location, new URL(whepUrl, window.location.href)).href : null;
  if (!isCurrent()) {
    if (resource) fetch(resource, { method: "DELETE", keepalive: true }).catch(() => {});
    checkCurrent();
  }
  if (!response.ok) throw new Error(`WHEP returned HTTP ${response.status}`);
  container.steepleWhepResource = resource;
  const sdp = await response.text();
  checkCurrent();
  await pc.setRemoteDescription({ type: "answer", sdp });
  checkCurrent();
  await waitForPlaying(video, options.timeoutMs || 4000, pending.signal);
  checkCurrent();
  const candidateType = await selectedCandidateType(pc);
  checkCurrent();
  options.onTransport?.({ transport: `webrtc-${candidateType}`, candidateType });
}

function attachHls(container, video, hlsUrl, options: any = {}) {
  const generation = container.steepleGeneration;
  let retryPending = false;
  const fail = (data: any = {}) => {
    if (container.steepleGeneration !== generation || !container.contains(video)) return;
    const denied = [401, 403].includes(data.response?.code);
    if (retryPending && !denied) return;
    showPlaybackStatus(
      container,
      denied ? "Access expired" : "Waiting for video",
      denied
        ? "Reload this page to sign in again."
        : "The video is temporarily unavailable. Retrying automatically.",
    );
    clearTimeout(container.steepleRetryTimer);
    if (denied || options.retry === false) {
      container.steepleMediaCleanup?.();
      container.steepleMediaCleanup = null;
      container.steepleHls?.stopLoad();
      return;
    }
    retryPending = true;
    container.steepleRetryTimer = setTimeout(() => {
      if (!container.isConnected || container.steepleGeneration !== generation) return;
      container.steepleHls?.destroy();
      container.steepleHls = null;
      attachHls(container, video, hlsUrl, options);
    }, options.retryDelayMs || 5000);
  };
  container.steepleMediaCleanup?.();
  monitorPlayback(container, video, {
    ...options,
    onStall: () => fail(),
    onProgress: () => {
      if (!retryPending) return;
      clearTimeout(container.steepleRetryTimer);
      retryPending = false;
    },
  });
  // Native HLS support does not guarantee a seekable live window (Chromium
  // can play this stream while reporting no ranges). Prefer HLS.js for DVR.
  if (window.Hls?.isSupported()) {
    const hls = new window.Hls({
      lowLatencyMode: true,
      backBufferLength: 30,
    });
    container.steepleHls = hls;
    hls.loadSource(hlsUrl);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) fail(data);
    });
    return video;
  }

  if (video.canPlayType("application/vnd.apple.mpegurl")) {
    const cleanupPlayback = container.steepleMediaCleanup;
    const nativeHlsError = () => fail();
    video.addEventListener("error", nativeHlsError);
    container.steepleMediaCleanup = () => {
      video.removeEventListener("error", nativeHlsError);
      cleanupPlayback?.();
    };
    video.src = hlsUrl;
    return video;
  }

  showPlaybackStatus(
    container,
    "Video unavailable in this browser",
    "Try another browser to watch this video.",
  );
  return null;
}

function removeCurrentMedia(container, video) {
  container.steepleGeneration = (container.steepleGeneration || 0) + 1;
  container.steepleTransportCleanup?.();
  container.steepleTransportCleanup = null;
  clearTimeout(container.steepleRetryTimer);
  container.steepleMediaCleanup?.();
  container.steepleMediaCleanup = null;
  if (container.steeplePeer) {
    container.steeplePeer.ontrack = null;
    container.steeplePeer.close();
    container.steeplePeer = null;
  }
  if (container.steepleWhepResource) {
    fetch(container.steepleWhepResource, { method: "DELETE", keepalive: true }).catch(() => {});
    container.steepleWhepResource = null;
  }
  if (container.steepleHls) {
    container.steepleHls.destroy();
    container.steepleHls = null;
  }
  if (video) {
    video.steepleObserverCleanup?.();
    video.steepleObserverCleanup = null;
    video.pause();
    video.removeAttribute("src");
    video.srcObject = null;
    video.load?.();
  }
  container.querySelector(".playback-status")?.remove();
}

function renderVideoFrame(container, video, transportLabel, options = {}) {
  video.steepleIsLive = transportLabel !== "Replay";
  const wrapper = document.createElement("div");
  wrapper.className = "live-player";
  wrapper.append(video);
  container.replaceChildren(wrapper);
  attachVolumeControls(wrapper, video, options);
}

const volumeStorageKey = "steeple-stream:audio";
let audioPreference = { volume: 1, muted: false };

function readAudioPreference() {
  try {
    const saved = JSON.parse(localStorage.getItem(volumeStorageKey) || "null");
    if (
      saved &&
      typeof saved.volume === "number" &&
      Number.isFinite(saved.volume) &&
      saved.volume >= 0 &&
      saved.volume <= 1 &&
      typeof saved.muted === "boolean"
    ) {
      audioPreference = { volume: saved.volume, muted: saved.muted };
    }
  } catch {
    /* Storage can be unavailable; retain the preference for this page. */
  }
  return audioPreference;
}

const previewAudio = new WeakSet<HTMLVideoElement>();

function attachVolumeControls(wrapper, video, { startMuted = false, liveOnly = false } = {}) {
  video.toggleAttribute("disablepictureinpicture", liveOnly);
  const preference = readAudioPreference();
  if (!startMuted || !previewAudio.has(video)) {
    video.volume = preference.volume;
    video.muted = startMuted || preference.muted;
    if (startMuted) previewAudio.add(video);
  }
  const save = () => {
    if (startMuted) return;
    audioPreference = { volume: video.volume, muted: video.muted };
    try {
      localStorage.setItem(volumeStorageKey, JSON.stringify(audioPreference));
    } catch {
      /* Optional storage. */
    }
  };
  const dispose = window.SteepleComponent.mount(wrapper, video, {
    liveOnly,
  });
  video.addEventListener("volumechange", save);
  video.steepleUiCleanup = () => {
    video.removeEventListener("volumechange", save);
    dispose?.();
    video.steepleUiCleanup = null;
  };
}

function getLiveWindow(video) {
  const ranges = video.seekable;
  if (!ranges.length) return null;
  const index = ranges.length - 1;
  const start = ranges.start(index);
  const end = ranges.end(index);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function renderMessage(container, title, message) {
  container.replaceChildren();
  const slate = document.createElement("div");
  slate.className = "slate";
  slate.setAttribute("role", "status");
  const wrapper = document.createElement("div");
  const heading = document.createElement("h2");
  const paragraph = document.createElement("p");
  heading.textContent = title;
  paragraph.textContent = message;
  wrapper.append(heading, paragraph);
  slate.append(wrapper);
  container.append(slate);
}

function showPlaybackStatus(container, title, message) {
  let overlay = container.querySelector(".playback-status");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.className = "slate playback-status";
    overlay.setAttribute("role", "status");
    const content = document.createElement("div");
    content.append(document.createElement("h2"), document.createElement("p"));
    overlay.append(content);
    container.append(overlay);
  }
  if (overlay.querySelector("h2").textContent !== title)
    overlay.querySelector("h2").textContent = title;
  if (overlay.querySelector("p").textContent !== message)
    overlay.querySelector("p").textContent = message;
}

function monitorPlayback(container, video, options) {
  let disposed = false;
  let waitingSince: number | null = null;
  let lastProgressAt = performance.now();
  let lastTime = video.currentTime;
  let hasPlayed = false;
  let autoplayBlocked = false;
  if (!container.querySelector(".playback-status")) {
    showPlaybackStatus(
      container,
      options.recording ? "Loading recording" : "Connecting to video",
      "",
    );
  }
  const playing = () => {
    hasPlayed = true;
    autoplayBlocked = false;
    waitingSince = null;
    container.querySelector(".playback-status")?.remove();
  };
  const progress = () => {
    if (video.seeking || video.currentTime === lastTime) return false;
    lastTime = video.currentTime;
    lastProgressAt = performance.now();
    options.onProgress?.();
    playing();
    return true;
  };
  const loaded = () => {
    if (!options.autoplay) return playing();
    video.play().catch((reason) => {
      if (disposed || !container.contains(video)) return;
      if (reason.name !== "NotAllowedError") return;
      autoplayBlocked = true;
      if (options.onAutoplayBlocked) {
        options.onAutoplayBlocked();
        return;
      }
      showPlaybackStatus(container, "Ready to watch", "");
      const overlay = container.querySelector(".playback-status")!;
      if (overlay.querySelector("button")) return;
      const button = document.createElement("button");
      button.className = "button";
      button.textContent = "Play video";
      button.addEventListener("click", () => video.play().catch(error));
      overlay.firstElementChild!.append(button);
    });
  };
  const waiting = () => {
    waitingSince ??= performance.now();
  };
  const error = () => {
    if (container.contains(video))
      showPlaybackStatus(
        container,
        options.recording ? "Recording unavailable" : "Video interrupted",
        options.recording
          ? "This recording may have expired or could not be loaded."
          : "Waiting for the video connection to recover.",
      );
  };
  const resumeLive = () => {
    if (
      !hasPlayed ||
      disposed ||
      !video.paused ||
      video.ended ||
      video.readyState < 2 ||
      !container.contains(video)
    )
      return;
    const range = getLiveWindow(video);
    const livePosition = container.steepleHls?.liveSyncPosition ?? (range ? range.end - 0.5 : null);
    if (livePosition !== null && livePosition - video.currentTime > 1)
      video.currentTime = livePosition;
    loaded();
  };
  if (options.liveOnly) video.addEventListener("pause", resumeLive);
  video.addEventListener("playing", playing);
  video.addEventListener("loadeddata", loaded);
  video.addEventListener("waiting", waiting);
  video.addEventListener("stalled", waiting);
  video.addEventListener("error", error);
  video.addEventListener("timeupdate", progress);
  // A stalled event can occur while buffered video still plays, and a dead
  // decoder need not emit a fatal error. Measure playback progress instead.
  const timer = setInterval(() => {
    if (!container.contains(video)) return;
    const now = performance.now();
    if (
      document.hidden ||
      autoplayBlocked ||
      video.ended ||
      (video.paused && (hasPlayed || !options.autoplay))
    ) {
      lastProgressAt = now;
      waitingSince = null;
      return;
    }
    if (progress()) return;
    if (waitingSince !== null && now - waitingSince >= 4000) error();
    if (now - lastProgressAt >= 12000) {
      lastProgressAt = now;
      waitingSince = null;
      if (options.onStall && options.retry !== false) options.onStall();
      else error();
    }
  }, 1000);
  container.steepleMediaCleanup = () => {
    disposed = true;
    clearInterval(timer);
    video.removeEventListener("pause", resumeLive);
    video.removeEventListener("playing", playing);
    video.removeEventListener("loadeddata", loaded);
    video.removeEventListener("waiting", waiting);
    video.removeEventListener("stalled", waiting);
    video.removeEventListener("error", error);
    video.removeEventListener("timeupdate", progress);
  };
}
