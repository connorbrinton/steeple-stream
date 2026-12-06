/** Supply scroll distance only when the browser cannot drive the CSS timeline. */
export function installPreviewScrollFallback() {
  if (CSS.supports("animation-timeline", "scroll(root)")) return;
  const layout = document.querySelector<HTMLElement>(".broadcaster-layout");
  const reserve = layout?.querySelector<HTMLElement>(".preview-reserve");
  if (!layout || !reserve) return;
  layout.classList.add("preview-scroll-fallback");
  let start = 0;
  let pending = false;
  let frame = 0;
  const update = () => {
    pending = false;
    layout.style.setProperty("--preview-scroll", `${Math.max(0, window.scrollY - start)}px`);
  };
  const schedule = () => {
    if (pending) return;
    pending = true;
    frame = requestAnimationFrame(update);
  };
  const measure = () => {
    start = reserve.getBoundingClientRect().top + window.scrollY;
    schedule();
  };
  // The reserve keeps its original height, so observing it cannot feed back
  // into the animation. No element measurements are made during scrolling.
  const observer = new ResizeObserver(measure);
  observer.observe(reserve);
  window.addEventListener("resize", measure);
  window.addEventListener("scroll", schedule, { passive: true });
  measure();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", measure);
    window.removeEventListener("scroll", schedule);
  };
}
