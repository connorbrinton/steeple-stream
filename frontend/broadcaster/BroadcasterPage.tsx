import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal, flushSync } from "react-dom";
import { useParams } from "react-router-dom";
import {
  getUpdateAvailable,
  getUpdateSnapshot,
  refreshApplication,
  subscribeToUpdates,
} from "../../public/assets/application-updates.ts";
import { mountBroadcaster } from "../../public/assets/broadcaster.ts";
import { connection } from "../../public/assets/connection.ts";
import { initialBroadcastControls } from "../../public/assets/broadcast-controls-state.ts";
import { BroadcastControls, BroadcastStatus, UnitSelection } from "./BroadcastControls.tsx";
import { CameraPreview, type CameraPreviewController } from "./CameraPreview.tsx";
import { CameraPresets, type PresetSnapshot } from "./CameraPresets.tsx";
import { installPreviewScrollFallback } from "../../public/assets/preview-scroll.ts";

// This markup is owned by the broadcaster controller, not React. Recreate it
// for each mount so StrictMode and route transitions cannot reuse mutated DOM.
const markup = `
    <main class="shell broadcaster-shell">
      <header class="topbar">
        <div class="brand">Steeple Stream Broadcaster</div>
        <div id="broadcast-status-anchor" style="display: contents"></div>
        <div id="refresh-update-anchor" style="display: contents"></div>
      </header>
      <section class="layout admin-grid broadcaster-layout">
        <div class="preview-anchor"></div>
        <div class="preview-reserve" aria-hidden="true"></div>

        <div class="panel operator-panel">
          <h2>Broadcast Controls</h2>
          <div class="operator-groups">
            <div id="broadcast-controls-anchor" style="display: contents"></div>
            <div>
              <div class="control-label">Camera</div>
              <div class="ptz-groups" id="ptz-controls"></div>
              <div id="manual-camera"></div>
            </div>
          </div>
          <div id="broadcast-details-anchor" style="display: contents"></div>
        </div>
      </section>
    </main>
    <footer class="broadcaster-footer">
      <button class="diagnostics-link" id="diagnostics-open" type="button" aria-haspopup="dialog">
        Build <code id="app-revision">…</code> · Diagnostics
      </button>
    </footer>
    <dialog id="frame-shot-dialog" aria-labelledby="frame-shot-title">
      <h2 id="frame-shot-title">Reframe Shot</h2>
      <p class="meta">
        Drag to aim. Pinch or scroll to zoom. The grid marks areas outside the starting view.
      </p>
      <div
        class="frame-shot-stage"
        tabindex="0"
        aria-label="Shot preview. Use arrow keys to aim and plus or minus to zoom."
      >
        <canvas class="frame-shot-panorama" aria-hidden="true" hidden></canvas>
        <canvas class="frame-shot-grid" aria-hidden="true" hidden></canvas>
        <canvas class="frame-shot-image" aria-hidden="true" hidden></canvas>
        <p class="frame-shot-toast" role="status"></p>
      </div>
      <div class="frame-shot-actions">
        <button class="button" id="frame-shot-cancel" type="button">Cancel</button>
        <button class="button primary" id="frame-shot-confirm" type="button" disabled>
          Move Camera
        </button>
      </div>
    </dialog>
    <dialog class="diagnostics-dialog" id="diagnostics-dialog" aria-labelledby="diagnostics-title">
      <h2 id="diagnostics-title">Broadcaster diagnostics</h2>
      <p>Versions and offline-cache status for this device. No login details are included.</p>
      <dl class="diagnostics-grid">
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
      <div class="diagnostics-actions">
        <button class="button" id="diagnostics-recheck" type="button">Recheck</button>
        <button class="button" id="diagnostics-copy" type="button">Copy diagnostics</button>
        <button class="button primary" id="diagnostics-close" type="button">Close</button>
      </div>
      <p id="diagnostics-copy-status" class="meta" role="status" hidden></p>
    </dialog>
    <div id="unit-dialog-anchor" style="display: contents"></div>
`;

export function BroadcasterPage() {
  const { channelId } = useParams();
  return <BroadcasterShell key={channelId} />;
}

function BroadcasterShell() {
  const host = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [updateAnchor, setUpdateAnchor] = useState<HTMLElement | null>(null);
  const [presetAnchor, setPresetAnchor] = useState<HTMLElement | null>(null);
  const [broadcastAnchors, setBroadcastAnchors] = useState<{
    status: HTMLElement;
    controls: HTMLElement;
    details: HTMLElement;
    units: HTMLElement;
  } | null>(null);
  const [broadcast, setBroadcast] = useState(initialBroadcastControls);
  const [refreshingApplication, setRefreshingApplication] = useState(false);
  const [snapshot, setSnapshot] = useState<PresetSnapshot>({
    presets: [],
    cameraReady: false,
    pendingId: null,
    recentId: null,
    currentId: null,
    request: 0,
  });
  const controls = useRef<ReturnType<typeof mountBroadcaster> | null>(null);
  useLayoutEffect(() => {
    const root = host.current!;
    root.innerHTML = markup;
    setAnchor(root.querySelector<HTMLElement>(".preview-anchor")!);
    setPresetAnchor(root.querySelector<HTMLElement>("#ptz-controls")!);
    setUpdateAnchor(root.querySelector<HTMLElement>("#refresh-update-anchor")!);
    setBroadcastAnchors({
      status: root.querySelector<HTMLElement>("#broadcast-status-anchor")!,
      controls: root.querySelector<HTMLElement>("#broadcast-controls-anchor")!,
      details: root.querySelector<HTMLElement>("#broadcast-details-anchor")!,
      units: root.querySelector<HTMLElement>("#unit-dialog-anchor")!,
    });
  }, []);

  const mount = useCallback((preview: CameraPreviewController) => {
    const root = host.current!;
    const controller = mountBroadcaster(root, preview, setSnapshot, setBroadcast);
    controls.current = controller;
    const disposeScroll = installPreviewScrollFallback();
    return () => {
      controls.current = null;
      controller.dispose();
      disposeScroll?.();
    };
  }, []);

  async function refreshAndReleaseResources() {
    if (!getUpdateAvailable() || refreshingApplication) return;
    // Release the old worker\'s outstanding media and control requests before
    // asking Chromium to activate its replacement.
    connection.stop();
    flushSync(() => setRefreshingApplication(true));
    const success = await refreshApplication();
    if (!success) {
      connection.start();
      setRefreshingApplication(false);
      alert("The new version is not ready yet. Please try again.");
    }
  }

  const broadcastActions = {
    startBroadcast: (unitId?: string) => void controls.current?.startBroadcast(unitId),
    setMode: (mode: "chapel" | "sacrament") => void controls.current?.setMode(mode),
    endBroadcast: () => void controls.current?.endBroadcast(),
    saveRtmps: (serverUrl: string, streamKey: string) =>
      void controls.current?.saveRtmps(serverUrl, streamKey),
    disableRtmps: () => void controls.current?.disableRtmps(),
    cancelUnitSelection: () => controls.current?.cancelUnitSelection(),
  };

  return (
    <>
      <div ref={host} />
      {anchor && !refreshingApplication && createPortal(<CameraPreview mount={mount} />, anchor)}
      {updateAnchor &&
        createPortal(
          <ApplicationRefresh
            onRefresh={refreshAndReleaseResources}
            busy={refreshingApplication}
          />,
          updateAnchor,
        )}
      {broadcastAnchors && (
        <>
          {createPortal(<BroadcastStatus snapshot={broadcast} />, broadcastAnchors.status)}
          {createPortal(
            <BroadcastControls snapshot={broadcast} actions={broadcastActions} />,
            broadcastAnchors.controls,
          )}
          {createPortal(
            <p className="meta" id="broadcast-details" hidden={!broadcast.details}>
              {broadcast.details}
            </p>,
            broadcastAnchors.details,
          )}
          {createPortal(
            <UnitSelection units={broadcast.units} actions={broadcastActions} />,
            broadcastAnchors.units,
          )}
        </>
      )}
      {presetAnchor &&
        createPortal(
          <CameraPresets
            snapshot={snapshot}
            recall={(id, hasPosition) => void controls.current?.recallPreset(id, hasPosition)}
            clearRecent={(request) => controls.current?.clearRecent(request)}
          />,
          presetAnchor,
        )}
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
