import { useLayoutEffect, useRef, useState } from "react";
import type { BroadcastControlsSnapshot } from "../../public/assets/broadcast-controls-state.ts";

export interface BroadcastActions {
  startBroadcast(unitId?: string): void;
  setMode(mode: "chapel" | "sacrament"): void;
  endBroadcast(): void;
  saveRtmps(serverUrl: string, streamKey: string): void;
  disableRtmps(): void;
  cancelUnitSelection(): void;
}

export function BroadcastStatus({ snapshot }: { snapshot: BroadcastControlsSnapshot }) {
  return (
    <div className="status" id="broadcaster-status" hidden={!snapshot.statusVisible}>
      <span id="status-dot" className={`dot ${snapshot.dotMode}`} />
      <span id="status-label">{snapshot.status}</span>
    </div>
  );
}

export function BroadcastControls({
  snapshot,
  actions,
}: {
  snapshot: BroadcastControlsSnapshot;
  actions: BroadcastActions;
}) {
  return (
    <div id="broadcast-controls-group" hidden={!snapshot.visible}>
      <div className="control-label">Scenes</div>
      <div className="controls">
        <button className="button primary" id="start" onClick={() => actions.startBroadcast()}>
          Start Broadcast
        </button>
        <button
          className={`button${snapshot.mode === "chapel" ? " active" : ""}`}
          id="chapel"
          hidden={!snapshot.sceneControls}
          onClick={() => actions.setMode("chapel")}
        >
          Chapel
        </button>
        <button
          className={`button${snapshot.mode === "sacrament" ? " active" : ""}`}
          id="sacrament"
          hidden={!snapshot.sceneControls}
          onClick={() => actions.setMode("sacrament")}
        >
          Sacrament
        </button>
        <button className="button danger" id="end" onClick={() => actions.endBroadcast()}>
          End Broadcast
        </button>
      </div>
      <div className="rtmps-settings">
        <h3>External RTMPS stream (optional)</h3>
        <p className="meta">
          Publish the broadcast to YouTube Live or another RTMPS server. Local viewers and recordings
          are independent.
        </p>
        <RtmpsForm
          key={snapshot.rtmpsFormRevision}
          initialServer={snapshot.rtmpsServer}
          actions={actions}
        />
        <p className="meta" id="rtmps-status" role="status" aria-live="polite">
          {snapshot.rtmpsStatus}
        </p>
      </div>
    </div>
  );
}

function RtmpsForm({
  initialServer,
  actions,
}: {
  initialServer: string;
  actions: BroadcastActions;
}) {
  const [server, setServer] = useState(initialServer);
  const [streamKey, setStreamKey] = useState("");
  return (
    <>
      <label htmlFor="rtmps-server">RTMPS server URL</label>
      <input
        id="rtmps-server"
        type="url"
        inputMode="url"
        autoComplete="off"
        placeholder="rtmps://a.rtmps.youtube.com/live2"
        value={server}
        onChange={(event) => setServer(event.target.value)}
      />
      <label htmlFor="rtmps-key">Stream key</label>
      <input
        id="rtmps-key"
        type="password"
        autoComplete="off"
        placeholder="Leave blank to keep saved key"
        value={streamKey}
        onChange={(event) => setStreamKey(event.target.value)}
      />
      <div className="controls">
        <button
          className="button"
          id="rtmps-save"
          type="button"
          onClick={() => actions.saveRtmps(server, streamKey)}
        >
          Save destination
        </button>
        <button className="button" id="rtmps-disable" type="button" onClick={actions.disableRtmps}>
          Disable RTMPS
        </button>
      </div>
    </>
  );
}

export function UnitSelection({
  units,
  actions,
}: {
  units: BroadcastControlsSnapshot["units"];
  actions: BroadcastActions;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (units && !dialog.open) dialog.showModal();
    if (!units && dialog.open) dialog.close();
  }, [units]);

  return (
    <dialog
      ref={ref}
      className="unit-dialog"
      id="unit-dialog"
      aria-labelledby="unit-dialog-title"
      onCancel={actions.cancelUnitSelection}
    >
      <h2 id="unit-dialog-title">Which unit is broadcasting?</h2>
      <p>More than one of your assigned units could be starting now.</p>
      <div className="unit-dialog-options" id="unit-dialog-options">
        {units?.map((unit) => (
          <button
            key={unit.id}
            type="button"
            className="button primary"
            onClick={() => actions.startBroadcast(unit.id)}
          >
            {unit.name}
          </button>
        ))}
      </div>
      <button
        className="button"
        id="unit-dialog-cancel"
        type="button"
        onClick={actions.cancelUnitSelection}
      >
        Cancel
      </button>
    </dialog>
  );
}
