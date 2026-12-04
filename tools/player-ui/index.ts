import "media-chrome";
import { createMediaStore } from "media-chrome/media-store/media-store";
import "./style.css";

const timeLabel = (seconds) => {
  const value = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(value / 3600);
  return (
    (hours ? hours + ":" : "") +
    String(Math.floor(value / 60) % 60).padStart(hours ? 2 : 1, "0") +
    ":" +
    String(value % 60).padStart(2, "0")
  );
};

window.SteepleComponent = {
  mount(wrapper: HTMLElement, video: HTMLVideoElement, { liveOnly = false } = {}) {
    const timeline = video.steepleTimeline,
      live = video.steepleIsLive;
    const controller = document.createElement("media-controller");
    controller.className = "component-player";
    for (const attr of ["noautohide", "gesturesdisabled", "nodefaultstore"])
      controller.setAttribute(attr, "");
    if (liveOnly) {
      controller.setAttribute("nohotkeys", "");
      controller.setAttribute("data-live-only", "");
    }
    const activitySurface = (liveOnly && wrapper.closest(".preview-panel")) || controller;
    controller.fullscreenElement = wrapper;
    video.controls = false;
    video.slot = "media";
    video.before(controller);
    controller.append(video);
    const listeners = new AbortController();
    const listen = (element: any, type: string, callback: any, options: any = {}) =>
      element.addEventListener(type, callback, { ...options, signal: listeners.signal });
    const bar = document.createElement("media-control-bar");
    bar.className = "player-bar";
    bar.innerHTML = liveOnly
      ? '<button class="preview-mute" type="button"></button><div class="player-actions"><media-captions-button></media-captions-button><media-fullscreen-button></media-fullscreen-button></div>'
      : '<media-play-button class="desktop-play"></media-play-button><div class="player-volume"><media-mute-button></media-mute-button><media-volume-range></media-volume-range></div><span class="player-time"></span><media-time-range aria-label="Seek"></media-time-range><button class="player-live" type="button">Live</button><div class="player-actions"><media-captions-button></media-captions-button><media-pip-button></media-pip-button><media-fullscreen-button></media-fullscreen-button></div>';
    const previewMute = bar.querySelector<HTMLButtonElement>(".preview-mute");
    if (previewMute) {
      const updateMute = () => {
        previewMute.textContent = video.muted || video.volume === 0 ? "Unmute" : "Mute";
      };
      listen(previewMute, "click", () => {
        if (video.volume === 0) {
          video.volume = 1;
          video.muted = false;
        } else {
          video.muted = !video.muted;
        }
        updateMute();
      });
      listen(video, "volumechange", updateMute);
      updateMute();
    }
    const center = document.createElement("media-play-button");
    center.className = "touch-play";
    center.slot = "centered-chrome";
    const top = document.createElement("div");
    top.className = "player-top";
    top.slot = "top-chrome";
    const position = bar.querySelector(".player-time"),
      range = bar.querySelector("media-time-range"),
      liveButton = bar.querySelector(".player-live"),
      actions = bar.querySelector(".player-actions")!;
    const volume = bar.querySelector("media-volume-range");
    if (volume) volume.range.step = "0.05";
    if (range) range.hidden = live && !timeline;
    if (liveButton) {
      liveButton.hidden = !live || !timeline;
      liveButton.disabled = !timeline;
      listen(liveButton, "click", () => timeline?.goLive());
    }
    if (!liveOnly) controller.append(top, center);
    controller.append(bar);
    for (const element of [top, center, bar]) element.setAttribute("noautohide", "");
    let dragging = false,
      pendingSeek: number | null = null,
      touch = matchMedia("(pointer: coarse)").matches,
      hideTimer: ReturnType<typeof setTimeout> | undefined;
    const nativeStore = createMediaStore({
      media: video,
      fullscreenElement: wrapper,
      documentElement: document,
      options: { noAutoSeekToLive: true, noVolumePref: true, noMutedPref: true },
    });
    const subscribers = new Set<(state: any) => void>();
    const project = () => {
      const native = nativeStore.getState();
      if (!timeline) return native;
      const state = timeline.getState();
      return {
        ...native,
        mediaCurrentTime: pendingSeek ?? state.current,
        mediaDuration: state.end,
        mediaSeekable: [state.start, state.end],
        mediaBuffered: [],
        mediaStreamType: "live",
        mediaTimeIsLive: state.live,
        mediaLoading: native.mediaLoading || state.busy,
      };
    };
    const render = () => {
      const state = project(),
        broadcast = timeline?.getState(),
        current = state.mediaCurrentTime || 0;
      actions.querySelector("media-captions-button")!.hidden = !state.mediaSubtitlesList?.length;
      if (position)
        position.textContent = live
          ? timeline
            ? timeLabel(current)
            : ""
          : timeLabel(current) + " / " + timeLabel(state.mediaDuration);
      if (broadcast && range && liveButton) {
        range.toggleAttribute("disabled", !broadcast.available);
        range.title = broadcast.available
          ? "Available from " + timeLabel(broadcast.start) + " after meeting start"
          : "Rewind history is not available yet";
        liveButton.textContent = broadcast.live ? "Live" : "Back to live";
        liveButton.setAttribute("aria-label", liveButton.textContent);
        liveButton.dataset.live = String(broadcast.live);
      }
      const duration = (state.mediaDuration || 0) - (broadcast?.start || 0);
      if (range && duration > 0) range.range.step = String(Math.min(1, 5 / duration));
      controller.toggleAttribute("data-paused", !liveOnly && Boolean(state.mediaPaused));
      if (!dragging) for (const callback of subscribers) callback(state);
    };
    const seek = (time) =>
      timeline
        ? timeline.seek(time)
        : nativeStore.dispatch({ type: "mediaseekrequest", detail: time });
    controller.mediaStore = {
      getState: project,
      subscribe(callback) {
        subscribers.add(callback);
        callback(project());
        return () => subscribers.delete(callback);
      },
      dispatch(event) {
        if (liveOnly && ["mediapauserequest", "mediaseekrequest"].includes(event.type)) return;
        if (event.type === "mediaseekrequest") {
          if (dragging) pendingSeek = event.detail;
          else seek(event.detail);
          return;
        }
        if (timeline && event.type === "mediaseektoliverequest") return timeline.goLive();
        nativeStore.dispatch(event);
      },
    };
    const unsubscribeNative = nativeStore.subscribe(render);
    const unsubscribeTimeline = timeline?.subscribe(render);
    const reveal = () => {
      controller.removeAttribute("data-hidden");
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        const focused = controller.matches(liveOnly ? ":has(:focus-visible)" : ":focus-within");
        if (!dragging && (liveOnly || !video.paused) && !focused)
          controller.setAttribute("data-hidden", "");
      }, 3000);
    };
    const setTouch = (value) => {
      touch = value;
      controller.toggleAttribute("data-touch", value);
      const parent = value && !liveOnly ? top : bar;
      if (actions.parentElement !== parent) parent.append(actions);
      reveal();
    };
    setTouch(touch);
    listen(
      activitySurface,
      "pointerdown",
      (event) => {
        setTouch(event.pointerType === "touch" || event.pointerType === "pen");
        reveal();
      },
      { capture: true },
    );
    listen(activitySurface, "pointermove", (event) => {
      if (event.pointerType === "mouse") {
        if (touch) setTouch(false);
        reveal();
      }
    });
    if (!liveOnly)
      listen(video, "click", () => {
        if (!touch) {
          if (video.paused) video.play().catch(() => {});
          else video.pause();
        }
      });
    listen(controller, "focusin", reveal);
    listen(controller, "focusout", reveal);
    if (!liveOnly) {
      listen(video, "pause", reveal);
      listen(video, "playing", reveal);
    }
    if (range)
      listen(
        range,
        "pointerdown",
        () => {
          dragging = true;
          pendingSeek = null;
          reveal();
        },
        { capture: true },
      );
    const finishSeek = () => {
      if (!dragging) return;
      dragging = false;
      const target = pendingSeek;
      pendingSeek = null;
      if (target !== null) seek(target);
      render();
      reveal();
    };
    listen(window, "pointerup", finishSeek);
    listen(window, "pointercancel", () => {
      pendingSeek = null;
      finishSeek();
    });
    render();
    return () => {
      clearTimeout(hideTimer);
      listeners.abort();
      unsubscribeTimeline?.();
      unsubscribeNative();
      controller.remove();
      subscribers.clear();
    };
  },
};
