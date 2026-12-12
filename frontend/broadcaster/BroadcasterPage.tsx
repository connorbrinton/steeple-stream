import { useSyncExternalStore } from "react";
import { useParams } from "react-router-dom";
import {
  getUpdateAvailable,
  getUpdateSnapshot,
  subscribeToUpdates,
} from "../../public/assets/application-updates.ts";
import { BroadcastControls, BroadcastStatus, UnitSelection } from "./BroadcastControls.tsx";
import { CameraPreview } from "./CameraPreview.tsx";
import { CameraPresets } from "./CameraPresets.tsx";
import { useBroadcaster } from "./useBroadcaster.ts";

export function BroadcasterPage() {
  const { channelId } = useParams();
  return <BroadcasterShell key={channelId} />;
}

function BroadcasterShell() {
  const { mount, broadcast, presets, refreshing, refresh, recall, clearRecent, actions } =
    useBroadcaster();

  return (
    <div id="broadcaster-page">
      <main className="shell broadcaster-shell">
        <header className="topbar">
          <div className="brand">Steeple Stream Broadcaster</div>
          <BroadcastStatus snapshot={broadcast} />
          <ApplicationRefresh onRefresh={refresh} busy={refreshing} />
        </header>
        <section className="layout admin-grid broadcaster-layout">
          <div className="preview-anchor">{!refreshing && <CameraPreview mount={mount} />}</div>
          <div className="preview-reserve" aria-hidden="true" />
          <div className="panel operator-panel">
            <h2>Broadcast Controls</h2>
            <div className="operator-groups">
              <BroadcastControls snapshot={broadcast} actions={actions} />
              <div>
                <div className="control-label">Camera</div>
                <div className="ptz-groups" id="ptz-controls">
                  <CameraPresets snapshot={presets} recall={recall} clearRecent={clearRecent} />
                </div>
                <div id="manual-camera" />
              </div>
            </div>
            <p className="meta" id="broadcast-details" hidden={!broadcast.details}>
              {broadcast.details}
            </p>
          </div>
        </section>
      </main>
      <LegacyDialogs />
      <UnitSelection units={broadcast.units} actions={actions} />
    </div>
  );
}

// The remaining imperative camera framing and diagnostic adapters own these
// stable DOM nodes. React owns their structure, not their transient contents.
function LegacyDialogs() {
  return (
    <>
      <footer className="broadcaster-footer">
        <button
          className="diagnostics-link"
          id="diagnostics-open"
          type="button"
          aria-haspopup="dialog"
        >
          Build <code id="app-revision">…</code> · Diagnostics
        </button>
      </footer>
      <dialog id="frame-shot-dialog" aria-labelledby="frame-shot-title">
        <h2 id="frame-shot-title">Reframe Shot</h2>
        <p className="meta">
          Drag to aim. Pinch or scroll to zoom. The grid marks areas outside the starting view.
        </p>
        <div
          className="frame-shot-stage"
          tabIndex={0}
          aria-label="Shot preview. Use arrow keys to aim and plus or minus to zoom."
        >
          <canvas className="frame-shot-panorama" aria-hidden="true" hidden></canvas>
          <canvas className="frame-shot-grid" aria-hidden="true" hidden></canvas>
          <canvas className="frame-shot-image" aria-hidden="true" hidden></canvas>
          <p className="frame-shot-toast" role="status"></p>
        </div>
        <div className="frame-shot-actions">
          <button className="button" id="frame-shot-cancel" type="button">
            Cancel
          </button>
          <button className="button primary" id="frame-shot-confirm" type="button" disabled>
            Move Camera
          </button>
        </div>
      </dialog>
      <dialog
        className="diagnostics-dialog"
        id="diagnostics-dialog"
        aria-labelledby="diagnostics-title"
      >
        <h2 id="diagnostics-title">Broadcaster diagnostics</h2>
        <p>Versions and offline-cache status for this device. No login details are included.</p>
        <dl className="diagnostics-grid">
          <dt>Loaded UI commit</dt>
          <dd id="diag-ui-commit">—</dd>
          <dt>Live server commit</dt>
          <dd id="diag-server-commit">Checking…</dd>
          <dt>Browser network signal</dt>
          <dd id="diag-online">—</dd>
          <dt>Service worker registration</dt>
          <dd id="diag-registration">Checking…</dd>
          <dt>Service worker controlling page</dt>
          <dd id="diag-controller">—</dd>
          <dt>Active service worker commit</dt>
          <dd id="diag-worker-commit">—</dd>
          <dt>Waiting update commit</dt>
          <dd id="diag-waiting-commit">—</dd>
          <dt>Offline control cache</dt>
          <dd id="diag-cache">Checking…</dd>
        </dl>
        <div className="diagnostics-actions">
          <button className="button" id="diagnostics-recheck" type="button">
            Recheck
          </button>
          <button className="button" id="diagnostics-copy" type="button">
            Copy diagnostics
          </button>
          <button className="button primary" id="diagnostics-close" type="button">
            Close
          </button>
        </div>
        <p id="diagnostics-copy-status" className="meta" role="status" hidden></p>
      </dialog>
    </>
  );
}

function ApplicationRefresh({ onRefresh, busy }: { onRefresh: () => void; busy: boolean }) {
  const snapshot = useSyncExternalStore(subscribeToUpdates, getUpdateSnapshot);
  const available = getUpdateAvailable();
  return (
    <button
      id="refresh-update"
      className="button compact"
      type="button"
      hidden={!available}
      disabled={snapshot.refreshing || busy}
      onClick={onRefresh}
    >
      Refresh for new version
    </button>
  );
}
