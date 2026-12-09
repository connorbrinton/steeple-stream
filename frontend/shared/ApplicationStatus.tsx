import { useSyncExternalStore } from "react";
import { connection } from "../../public/assets/connection.ts";
import {
  getUpdateAvailable,
  subscribeToUpdates,
} from "../../public/assets/application-updates.ts";

export function ApplicationStatus() {
  const status = useSyncExternalStore(connection.subscribe, connection.getStatus);
  const updateAvailable = useSyncExternalStore(subscribeToUpdates, getUpdateAvailable);
  return (
    <div className="application-status">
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
