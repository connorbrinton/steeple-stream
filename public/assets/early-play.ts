// Keep the media element stable across transports and invoke play inside the user gesture.
export function installEarlyPlay(root: ParentNode) {
  const frame = root.querySelector<HTMLElement>("#admin-preview");
  const video = frame?.querySelector<HTMLVideoElement>(".preview-preplay-video");
  const overlay = root.querySelector<HTMLElement>("#preview-start");
  const button = root.querySelector<HTMLButtonElement>("#preview-play");
  const spinner = root.querySelector<HTMLElement>(".preview-spinner");
  if (!frame || !video || !button || !overlay || !spinner) return;

  Object.assign(frame, { steepleVideo: video });
  const listeners = new AbortController();
  let requested = false;
  const waiting = () => {
    overlay.hidden = false;
    button.hidden = true;
    spinner.hidden = false;
  };
  const blocked = () => {
    overlay.hidden = false;
    button.hidden = false;
    spinner.hidden = true;
  };
  button.addEventListener(
    "click",
    () => {
      requested = true;
      waiting();
      video.play().catch((error) => {
        if (!listeners.signal.aborted && error.name === "NotAllowedError") blocked();
      });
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
    blocked,
    waiting,
  };
  window.SteepleEarlyPlay = earlyPlay;
  return () => {
    listeners.abort();
    if (window.SteepleEarlyPlay === earlyPlay) delete window.SteepleEarlyPlay;
  };
}
