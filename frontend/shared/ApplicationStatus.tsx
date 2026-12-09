import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { connection } from "../../public/assets/connection.ts";
import { getUpdateAvailable, subscribeToUpdates } from "../../public/assets/application-updates.ts";

export function ApplicationStatus() {
  const status = useSyncExternalStore(connection.subscribe, connection.getStatus);
  const updateAvailable = useSyncExternalStore(subscribeToUpdates, getUpdateAvailable);
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const updateHeight = () => {
      document.documentElement.style.setProperty(
        "--application-status-height",
        `${element.offsetHeight}px`,
      );
    };
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(element);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--application-status-height");
    };
  }, []);
  return (
    <div className="application-status" ref={host}>
      <span className="application-connection" data-connection={status} role="status">
        <span className="application-connection-dot" aria-hidden="true" />
        {status === "reachable"
          ? "Server connected"
          : status === "unreachable"
            ? "Disconnected · retrying"
            : "Checking connection"}
      </span>
      {updateAvailable && (
        <button className="button compact" type="button" onClick={() => location.reload()}>
          Refresh for new version
        </button>
      )}
    </div>
  );
}
