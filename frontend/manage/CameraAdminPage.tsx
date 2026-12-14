import { useLayoutEffect, useRef } from "react";
import { Link, useParams } from "react-router-dom";
import { mountCameraAdmin } from "../../public/assets/admin.ts";

const markup = `
    <main class="shell">
      <header class="topbar">
        <div class="brand">Steeple Stream Operator</div>
        <div class="status">
          <span id="status-dot" class="dot"></span><span id="status-label">Loading</span>
        </div>
      </header>
      <section class="layout admin-grid">
        <div class="panel preview-panel">
          <h2>Preview</h2>
          <div class="video-frame admin-preview" id="admin-preview">
            <div class="slate">
              <div>
                <h1>Broadcast Offline</h1>
                <p>No stream is currently active.</p>
              </div>
            </div>
          </div>
        </div>

        <div class="panel" id="source-panel">
          <div class="panel-heading">
            <h2>Input Source</h2>
          </div>
          <div class="source-current" id="source-current"></div>
          <div class="source-toolbar">
            <div>
              <div class="control-label">Available Sources</div>
              <div class="meta" id="source-discovery-status">Checking sources.</div>
            </div>
            <button class="button compact" id="open-manual-source" type="button">
              Add Manual Source
            </button>
          </div>
          <div class="source-list" id="source-list"></div>

          <p class="meta" id="source-help"></p>
        </div>

        <details class="panel" id="references"><summary>Preset References</summary>
          <p class="meta">Compose the shot on the broadcaster page, then capture it here. Review each photo before approval. Camera presets stay unchanged.</p>
          <div class="controls"><select aria-label="Reference preset"></select><button class="button" data-action="capture">Capture Reference</button><button class="button" data-action="sweep">Capture Missing References</button><button class="button" data-action="cancel">Cancel Sweep</button></div>
          <p role="status"></p><p class="meta" data-offset></p><div data-review></div>
          <a hidden download href="/api/admin/camera/references?backup=1">Download Encrypted Backup</a>
          <details><summary>Calibration History</summary><div class="meta" data-history></div></details>
        </details>
        <div class="panel" id="camera-diagnostics">
          <h2>Camera Diagnostics</h2>
          <p class="meta">
            Probe the configured camera's VISCA connectivity and position feedback. This test only
            reads camera information and never moves it or changes presets.
          </p>
          <button type="button" class="button primary" id="probe-camera">
            Run Capability Probe
          </button>
          <p class="meta" id="camera-probe-status" role="status"></p>
          <pre class="probe-report" id="camera-probe-output" hidden></pre>
          <div class="source-toolbar">
            <div>
              <div class="control-label">Capture preset position</div>
              <p class="meta">
                First recall a saved camera preset normally and allow it to finish. Then capture its
                current position for smooth recall.
              </p>
            </div>
          </div>
          <div class="controls">
            <select id="camera-capture-preset" aria-label="Preset to capture"></select>
            <button class="button" id="camera-capture-button" type="button">
              Save Current Position
            </button>
          </div>
          <p class="meta" id="camera-capture-status" role="status"></p>
          <div class="source-toolbar">
            <div>
              <div class="control-label">Capture all preset positions</div>
              <p class="meta">
                Moves the camera through every configured preset using native NDI recall. Steeple
                Stream waits for VISCA position feedback to stabilize before saving each position.
                Run this only when the camera is not needed for a service.
              </p>
            </div>
          </div>
          <div class="controls">
            <button class="button primary" id="capture-all-presets" type="button">
              Capture All Presets
            </button>
            <button class="button danger" id="cancel-capture-all" type="button" hidden>
              Cancel Remaining Captures
            </button>
          </div>
          <p class="meta" id="capture-all-progress" role="status" aria-live="polite"></p>
          <div class="list" id="capture-all-results"></div>
          <p class="meta">
            Cancelling prevents further presets from being recalled. The camera may complete its
            current built-in preset movement.
          </p>
        </div>

        <div class="panel">
          <h2>Health</h2>
          <div class="meta" id="health">Checking health.</div>
        </div>

        <div class="panel" id="obs-credentials-panel" hidden>
          <h2>OBS Control Credentials</h2>
          <form id="obs-credential-form" class="source-form">
            <label>Unit name<input id="obs-unit-name" required /></label>
            <label
              >WebSocket port<input
                id="obs-port"
                type="number"
                min="1024"
                max="65535"
                value="4455"
                required
            /></label>
            <button class="button primary" type="submit">Create Credential</button>
          </form>
          <div class="list" id="obs-credentials"></div>
          <p class="meta" id="obs-new-password"></p>
        </div>
      </section>
    </main>
    <div class="modal-backdrop" id="manual-source-modal" hidden>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="manual-source-title">
        <div class="modal-header">
          <h2 id="manual-source-title">Add Manual Source</h2>
          <button class="button compact" id="cancel-manual-source-x" type="button">Cancel</button>
        </div>
        <form id="source-form" class="source-form">
          <label>
            Source type
            <select id="source-type" name="type">
              <option value="ndi">NDI camera stream</option>
              <option value="network">Network encoder</option>
            </select>
          </label>

          <div class="source-fields" data-source-fields="ndi">
            <label>
              NDI source name
              <input id="add-ndi-source-name" placeholder="HOST (Source name)" />
            </label>
            <label>
              Direct address
              <input id="add-ndi-url-address" placeholder="Optional host:port" />
            </label>
          </div>

          <div class="source-fields" data-source-fields="network">
            <label>
              Protocol
              <select id="network-protocol">
                <option value="rtsp">RTSP</option>
                <option value="srt">SRT</option>
              </select>
            </label>
            <label>
              Source URI
              <input id="network-uri" placeholder="rtsp://encoder.local/stream" />
            </label>
          </div>

          <label>
            Notes
            <textarea
              id="source-notes"
              rows="3"
              placeholder="Setup notes for this location"
            ></textarea>
          </label>

          <div class="modal-actions">
            <button class="button" id="cancel-manual-source" type="button">Cancel</button>
            <button class="button primary" type="submit">Save Manual Source</button>
          </div>
        </form>
      </div>
    </div>
`;

export function CameraAdminPage() {
  const host = useRef<HTMLDivElement>(null);
  const { channelId } = useParams();
  useLayoutEffect(() => {
    const root = host.current;
    if (!root) return;
    root.innerHTML = markup;
    const dispose = mountCameraAdmin(root);
    return () => {
      dispose();
      root.replaceChildren();
    };
  }, [channelId]);
  return (
    <>
      <Link className="button compact" to="/admin">
        Back to administration
      </Link>
      <div ref={host} />
    </>
  );
}
