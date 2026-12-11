import { useLayoutEffect, useRef } from "react";
import { useParams } from "react-router-dom";
import { getUpdateAvailable, subscribeToUpdates } from "../../public/assets/application-updates.ts";
import { mountBroadcaster } from "../../public/assets/broadcaster.ts";
import { installEarlyPlay } from "../../public/assets/early-play.ts";
import { installPreviewScrollFallback } from "../../public/assets/preview-scroll.ts";

// This markup is owned by the broadcaster controller, not React. Recreate it
// for each mount so StrictMode and route transitions cannot reuse mutated DOM.
const markup = `
    <main class="shell broadcaster-shell">
      <header class="topbar">
        <div class="brand">Steeple Stream Broadcaster</div>
        <div class="status" id="broadcaster-status">
          <span id="status-dot" class="dot"></span><span id="status-label">Connecting…</span>
        </div>
        <button id="refresh-update" class="button compact" type="button" hidden>
          Refresh for new version
        </button>
      </header>
      <section class="layout admin-grid broadcaster-layout">
        <div class="preview-anchor">
          <div class="panel preview-panel" aria-label="Live camera preview">
            <div class="video-frame admin-preview" id="admin-preview">
              <video
                class="preview-preplay-video"
                muted
                disablepictureinpicture
                playsinline
                preload="none"
                aria-hidden="true"
              ></video>
              <div class="slate">
                <div>
                  <h1>Broadcast Offline</h1>
                  <p>No stream is currently active.</p>
                </div>
              </div>
            </div>
            <div class="frame-shot-preview-controls">
              <button class="button compact" id="frame-shot-open" type="button" hidden>
                Reframe Shot
              </button>
              <span id="frame-shot-move-status" role="status" hidden></span>
            </div>
            <div class="preview-start" id="preview-start">
              <span class="preview-spinner" role="status" aria-label="Loading camera preview"></span>
              <button id="preview-play" type="button" aria-label="Play camera preview" hidden>
                <span aria-hidden="true"></span>
              </button>
            </div>
            <div class="preview-connection-status" id="preview-connection-status" hidden></div>
          </div>
        </div>
        <div class="preview-reserve" aria-hidden="true"></div>

        <div class="panel operator-panel">
          <h2>Broadcast Controls</h2>
          <div class="operator-groups">
            <div id="broadcast-controls-group" hidden>
              <div class="control-label">Scenes</div>
              <div class="controls">
                <button class="button primary" id="start">Start Broadcast</button>
                <button class="button" id="chapel">Chapel</button>
                <button class="button" id="sacrament">Sacrament</button>
                <button class="button danger" id="end">End Broadcast</button>
              </div>
              <div class="rtmps-settings">
                <h3>External RTMPS stream (optional)</h3>
                <p class="meta">
                  Publish the broadcast to YouTube Live or another RTMPS server. Local viewers and
                  recordings are independent.
                </p>
                <label for="rtmps-server">RTMPS server URL</label>
                <input
                  id="rtmps-server"
                  type="url"
                  inputmode="url"
                  autocomplete="off"
                  placeholder="rtmps://a.rtmps.youtube.com/live2"
                />
                <label for="rtmps-key">Stream key</label>
                <input
                  id="rtmps-key"
                  type="password"
                  autocomplete="off"
                  placeholder="Leave blank to keep saved key"
                />
                <div class="controls">
                  <button class="button" id="rtmps-save" type="button">Save destination</button>
                  <button class="button" id="rtmps-disable" type="button">Disable RTMPS</button>
                </div>
                <p class="meta" id="rtmps-status" role="status" aria-live="polite"></p>
              </div>
            </div>
            <div>
              <div class="control-label">Camera</div>
              <div class="ptz-groups" id="ptz-controls"></div>
              <div id="manual-camera"></div>
            </div>
          </div>
          <p class="meta" id="broadcast-details" hidden></p>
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
    <dialog class="unit-dialog" id="unit-dialog" aria-labelledby="unit-dialog-title">
      <h2 id="unit-dialog-title">Which unit is broadcasting?</h2>
      <p>More than one of your assigned units could be starting now.</p>
      <div class="unit-dialog-options" id="unit-dialog-options"></div>
      <button class="button" id="unit-dialog-cancel" type="button">Cancel</button>
    </dialog>
`;

export function BroadcasterPage() {
  const host = useRef<HTMLDivElement>(null);
  const { channelId } = useParams();
  useLayoutEffect(() => {
    const root = host.current;
    if (!root) return;
    root.innerHTML = markup;
    const refreshButton = root.querySelector<HTMLButtonElement>("#refresh-update")!;
    const updateRefreshButton = () => {
      refreshButton.hidden = !getUpdateAvailable();
    };
    const reload = () => location.reload();
    refreshButton.addEventListener("click", reload);
    const unsubscribe = subscribeToUpdates(updateRefreshButton);
    updateRefreshButton();
    const disposeEarlyPlay = installEarlyPlay(root);
    const controller = mountBroadcaster(root);
    const disposeScroll = installPreviewScrollFallback();
    return () => {
      unsubscribe();
      refreshButton.removeEventListener("click", reload);
      controller.dispose();
      disposeScroll?.();
      disposeEarlyPlay?.();
      root.replaceChildren();
    };
  }, [channelId]);
  return <div ref={host} />;
}
