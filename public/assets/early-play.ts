// Preserve synchronous playback activation inside the operator's click.
export function installEarlyPlay(root: ParentNode) {
  const frame = root.querySelector<HTMLElement>("#admin-preview");
  const video = frame?.querySelector<HTMLVideoElement>(".preview-preplay-video");
  const overlay = root.querySelector<HTMLElement>("#preview-start");
  const button = root.querySelector<HTMLElement>("#preview-play");
  const message = root.querySelector<HTMLElement>("#preview-play-message");
  if (!frame || !video || !button || !overlay || !message) return;

  // The player reuses this element for HLS, WebRTC, and any later fallback.
  Object.assign(frame, { steepleVideo: video });
  const listeners = new AbortController();
  let requested = false;
  const tryPlay = () => {
    const promise = video.play();
    promise?.catch(() => {
      // A browser can reject play() before a source has been assigned. The
      // normal player will retry after media becomes available.
    });
  };
  button.addEventListener(
    "click",
    () => {
      requested = true;
      message.textContent = "Connecting to camera…";
      // Invoke play() synchronously inside the user gesture, *before* awaiting
      // any backend requests or media negotiation.
      tryPlay();
    },
    { signal: listeners.signal },
  );

  const earlyPlay = {
    get requested() {
      return requested;
    },
    playing() {
      overlay.hidden = true;
    },
    blocked() {
      overlay.hidden = false;
      button.textContent = "Play camera preview";
      message.textContent = "Tap to start the preview.";
    },
    waiting() {
      message.textContent = "Connecting to camera…";
    },
  };
  window.SteepleEarlyPlay = earlyPlay;
  return () => {
    listeners.abort();
    if (window.SteepleEarlyPlay === earlyPlay) delete window.SteepleEarlyPlay;
  };
}
