# Steeple Stream

Reframe Shot can use a dimmed grayscale equirectangular PNG as a background. Install
`frame-panorama.png` in the application data directory on the box, or set
`STEEPLE_FRAME_PANORAMA_FILE` to an absolute path readable by the service. Align longitude
and latitude with the camera calibration and leave uncaptured areas transparent.
The panorama is served only to signed-in operators using the calibrated camera preview.

Steeple Stream is a self-hosted ward/stake broadcast control plane. It keeps
the church-specific workflow in this app and delegates media transport,
recording, playback, and protocol handling to MediaMTX.

## License

Steeple Stream is licensed under the GNU Affero General Public License v3.0
only. See [LICENSE](LICENSE).

## Run Locally

```bash
nix run
```

If the checkout is not a Git repository, or a tool has mounted a placeholder
`.git` directory, force Nix to use the local path fetcher:

```bash
scripts/nix-run-local.sh
```

Then open:

- Viewer: http://localhost:8080/broadcasts/stakecenter
- Broadcaster console: http://localhost:8080/broadcasts/stakecenter/broadcaster
- Admin setup: http://localhost:8080/broadcasts/stakecenter/admin
- Health: http://localhost:8080/api/health

State, OAuth sessions, OBS credentials, and playback metrics are stored in
`data/steeple-stream.sqlite`. An existing `steeple-stream.json` is imported once
and preserved as `steeple-stream.json.pre-sqlite`.

For development:

```bash
nix develop
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run build
npm start
```

Application source is TypeScript. The build type-checks and compiles the Node
service to colocated JavaScript, then uses Vite to compile the browser entry
points into the ignored `public/build` directory. Colocated server JavaScript
is ignored as well. Nix, Docker, and CI always compile both targets from source.
New application screens use React while the existing player and operator pages
are migrated incrementally.

The flake is the authoritative runtime definition. It provides Node, MediaMTX,
GStreamer, the GStreamer plugin set, `gst-plugin-ndi`, and the proprietary NDI
runtime library, then launches the app with the right `PATH`, `GST_PLUGIN_PATH`,
and `LD_LIBRARY_PATH`.

## Rollout Profiles

Steeple Stream supports two local deployment profiles:

```bash
STEEPLE_PROFILE=camera-control
STEEPLE_PROFILE=broadcast
```

`camera-control` is the phase-one rollout profile. It enables admin setup,
NDI source discovery, the broadcaster console, live WebRTC or HLS preview, and camera
preset recall. It disables broadcast start/end controls, Chapel/Sacrament scene
controls, public viewer routes, OBS control endpoints, HLS scrubbing, playback,
and recording.

`broadcast` is the full phase-two profile and remains the default. It enables
the public viewer, broadcast controls, scene switching, WebRTC live playback,
HLS scrubbing during live broadcasts, recording, replay, retention cleanup, and
OBS-compatible control endpoints.

Admin and broadcaster players are always live previews without a seek bar.
Viewer players provide the live timeline and recorded replays.

## Media Backend

The default backend adapter targets MediaMTX. Steeple Stream writes a generated
MediaMTX config to `data/mediamtx.yml`. In the full broadcast profile it accepts
RTMP, RTSP, SRT, WebRTC, and HLS, and records live broadcasts to
`data/recordings`. In the camera-control profile, MediaMTX is used only for
live preview with in-memory HLS available, without playback or recording. Recording
starts with the broadcast and expires 24 hours after the broadcast start time.

In the normal flake runtime, Steeple Stream starts `mediamtx` from `PATH`.
Fallback runtime modes are retained for development and debugging.

Useful environment variables:

- `STEEPLE_MEDIAMTX_AUTO_START=0` disables managed MediaMTX startup.
- `STEEPLE_MEDIAMTX_RUNTIME=system|auto|binary|nix|download` selects the runtime strategy.
- `STEEPLE_MEDIAMTX_BINARY=/path/to/mediamtx` uses a specific binary.
- `STEEPLE_MEDIAMTX_NIX_PACKAGE=nixpkgs#mediamtx` changes the Nix fallback package reference.
- `STEEPLE_MEDIAMTX_VERSION=v1.21.1` changes the downloaded fallback version.
- `STEEPLE_MEDIAMTX_CACHE_DIR=/path/to/cache` changes where downloaded fallback binaries are stored.

`docker-compose.yml` is retained only as an optional development convenience.

## External RTMPS output

In the `broadcast` profile, a broadcaster can optionally forward a live
broadcast to a destination such as YouTube Live. Open the broadcaster console,
enter the RTMPS server URL (for example, `rtmps://a.rtmps.youtube.com/live2`)
and its stream key in **separate fields**, and save. The key is retained between
broadcasts; leaving the key field blank when saving retains the previous value.
Disabling RTMPS removes the saved key.

Steeple Stream updates the main MediaMTX path's native `forward` list through
the localhost-only Control API when broadcasting starts or ends. MediaMTX
forwards the encoded H.264/AAC stream without an extra FFmpeg process,
independently of local playback and recording. Changes to the destination take
effect during a broadcast without restarting the stream. MediaMTX retries
disrupted forwarding connections; Steeple Stream retries Control API failures
and restores forwarding after an application or managed MediaMTX restart.
The broadcaster console shows MediaMTX's live forwarding state. An external
streaming failure does not stop the local broadcast.

Requires MediaMTX v1.20 or later (the bundled Nix runtime supplies v1.21.1
at the current lockfile; the downloaded fallback defaults to v1.21.1).
Stream keys are stored in the local SQLite database and sent only to the
loopback MediaMTX Control API; Steeple Stream never returns keys through its
HTTP API or health output. MediaMTX itself stores forwarding URLs including
stream keys in its in-memory config and returns them unredacted through its
localhost-only Control API, so keep that port private.
RTMPS is unavailable in `camera-control` profile until full broadcasting is enabled.

## Ingest and Playback

NDI is one supported ingest adapter, not a requirement of the media core.
RTSP and SRT network sources can also be selected in the admin setup interface.
MediaMTX does not ingest NDI directly, so Steeple Stream starts a managed
GStreamer adapter when the saved source is an NDI stream.

NDI discovery runs continuously in the backend. The admin source picker reads
from the in-memory cache immediately and asks the discovery service to refresh
optimistically in the background. Ingest startup also uses the cached discovery
state to refresh stale direct NDI addresses without persisting transient address
changes to SQLite.

The bridge:

- runs a single GStreamer compositor process from the flake-provided environment
- receives NDI audio and video
- switches between the live feed and sacrament slate without restarting output
- publishes synchronized H.264/AAC over RTMP for HLS/recording
- publishes H.264/Opus over RTSP for direct WebRTC playback
- reports structured media-engine state for input readiness, output publishing,
  scene transitions, heartbeats, and pipeline errors

Viewers attempt WebRTC first and fall back to low-latency HLS after eight
seconds. Only free STUN discovery is configured; there is no TURN relay.
Playback sessions record the selected ICE candidate type, HLS fallbacks,
startup time, buffering, duration, viewer name, UUID, IP, and user agent.
Detailed sessions are aggregated and removed after 90 days.

The GStreamer plugin still requires the proprietary NDI runtime library at
runtime. The flake wrapper provides `nixpkgs#ndi` and adds its `lib` directory
automatically.

If you need to use a local SDK install instead, set:

```bash
STEEPLE_NDI_RUNTIME_DIR=/path/to/ndi/lib
```

The admin Health panel shows ingest status. Saving a different source in the
admin UI restarts the bridge automatically. When an NDI ingest process crashes
unexpectedly, the supervisor alternates between the configured/discovered
direct NDI address and source-name discovery on retries. This allows recovery
if an NDI sender's advertised port has changed; an intentional source change
resets the fallback.

For a device-specific failure, compare `/api/health` ingest diagnostics with
`journalctl -u steeple-stream -n 100` on the appliance. Check whether the source
is present in discovery, whether video/audio buffers arrive, and whether the
GStreamer subprocess reports a missing NDI runtime. This fallback does not
correct missing SDK dependencies, multicast blocking, or incompatible firmware.

Useful environment variables:

- `STEEPLE_INGEST_RUNTIME=system|nix` selects the ingest runtime strategy.
- `STEEPLE_GST_LAUNCH_BINARY=/path/to/gst-launch-1.0` uses a specific GStreamer launcher.
- `STEEPLE_NDI_RUNTIME_DIR=/path/to/ndi/lib` adds a local NDI SDK runtime directory.
- `STEEPLE_NDI_NIX_PACKAGE=nixpkgs#ndi-6` changes the package used by the explicit Nix fallback.
- `STEEPLE_NDI_DISCOVERY_INTERVAL_MS=7000` changes the backend NDI discovery polling interval.

For manual debugging, the same bridge can be run with:

```bash
bash scripts/ndi-to-mediamtx.sh "CHAPEL CAMERA (Chapel Camera, 192.0.2.10)"
```

To create a synthetic NDI source with moving video and stereo audio:

```bash
nix develop
npm run ndi:synthetic
```

To verify a source independently of the compositor and MediaMTX:

```bash
npm run ndi:probe -- 'HOST (Source name)' --url-address HOST:PORT
```

Then the admin preview should play:

```text
http://localhost:8888/stakecenter/index.m3u8
```

Useful checks:

```bash
nix build .#gst-plugin-ndi
GST_PLUGIN_PATH=$(readlink -f result)/lib/gstreamer-1.0 \
  nix shell nixpkgs#gst_all_1.gstreamer nixpkgs#gst_all_1.gst-plugins-base \
    --command gst-inspect-1.0 ndisrc
```

## Current Scope

Implemented:

- Viewer page with first-visit name prompt.
- Admin setup page for stream source, camera-control source, and manual source configuration.
- Location-scoped broadcaster console for start, chapel, sacrament, end, and PTZ preset recall.
- Structured media-engine boundary between the Node control plane and the
  managed GStreamer compositor.
- NDI source selection model with audio and video always paired.
- SQLite-backed control API with Google sign-in for operators and administrators.
- Unit-specific authenticated OBS WebSocket v5 endpoints on separate ports.
- MediaMTX-oriented backend interface and default configuration.
- Live-only recording, recorded MP4 replay, physical 24-hour retention, and audit log.
- NDI camera preset recall without app-side selected-state highlighting.

## PTZ Control

The broadcaster console supports manual pan, tilt, and zoom over NDI. Press
anywhere in the pan/tilt pad to establish its center, then drag to set direction
and speed. The separate vertical zoom pad works the same way: drag up to zoom in
and down to zoom out. Returning to the press location stops movement, and release
stops immediately. Both pads reflect the current movement speed, including when
using a gamepad. Pan/tilt and zoom can be dragged simultaneously on a touchscreen.

Hold the
on-screen movement buttons with a mouse, touch, or keyboard, or enable gamepad
control for a browser-recognized standard Xbox/PlayStation-style controller.
Use the left stick to aim and the right stick vertically to zoom. Analog triggers
also control zoom when the right stick is within its dead zone. The left shoulder
button or on-screen Precision checkbox lowers movement speed. There is no
hold-to-enable button. Release sticks and triggers to neutral after enabling.

Movement uses a small dead zone, proportional speeds, and light smoothing;
releasing a control sends zero speed without easing to a stop. Control disables
when the page loses focus, the controller disconnects, or a preset is selected.
Only one browser control session can operate the camera at a time. A persistent
NDI helper stops motion after 750 ms without updates, on stdin EOF, and on normal
shutdown. Preset recall and source changes stop manual control first.

Manual movement currently requires `STEEPLE_PTZ_TRANSPORT=ndi` and an NDI camera
control source; VISCA preset recall remains available. Camera firmware determines
the lowest effective speed and whether it honors the NDI speed commands. Test
direction, zoom, and stopping on the installed camera before using manual control
during a meeting. Automated tests use fake receivers and gamepads, without
connecting to physical cameras.

Steeple Stream defaults to recalling the camera's read-only NDI presets:

```bash
STEEPLE_PTZ_TRANSPORT=ndi
```

The NDI preset mapping is:

- Full Stand: NDI preset 1
- Pulpit: NDI preset 2
- Music Director: NDI preset 8
- Choir: NDI preset 12
- Piano: NDI preset 13
- Pulpit Wide: NDI preset 16

These are the camera/web UI `Call` numbers. Steeple Stream converts them to
the NDI SDK's zero-based preset indexes when sending recall commands.

Steeple Stream does not store or overwrite NDI presets. Those presets are
treated as camera-owned configuration that should remain as installed by the AV
company.

Steeple Stream can also recall camera presets over VISCA-over-UDP:

```bash
STEEPLE_PTZ_TRANSPORT=visca-udp
```

By default, it infers the camera host from the selected NDI source name if it
contains an IP address, such as `CHAPEL CAMERA (..., 192.0.2.10)`. To set
the host explicitly:

```bash
STEEPLE_PTZ_HOST=192.0.2.10
STEEPLE_PTZ_PORT=52381
```

The VISCA fallback preset mapping is:

- Full Stand: VISCA memory 1
- Pulpit: VISCA memory 2
- Music Director: VISCA memory 8
- Choir: VISCA memory 12
- Piano: VISCA memory 13
- Pulpit Wide: VISCA memory 16

Next hardware-facing work:

- Use the administrator `Set` controls to capture RL500 absolute positions and
  verify its position-inquiry behavior; unsupported firmware automatically
  falls back to camera memory presets.
- Validate direct WebRTC success rates and transport metrics on church WiFi.

## Production Authentication

Google OAuth is optional only for loopback development. A non-loopback bind is
rejected unless these values are configured:

```bash
STEEPLE_PUBLIC_BASE_URL=https://apexstake.org
STEEPLE_GOOGLE_CLIENT_ID=...
STEEPLE_GOOGLE_CLIENT_SECRET=...
STEEPLE_ADMIN_EMAILS=admin@example.com
STEEPLE_OPERATOR_EMAILS=operator@example.com
STEEPLE_SESSION_SECRET=replace-with-a-long-random-secret
STEEPLE_TRUSTED_PROXY=1
```

Register `${STEEPLE_PUBLIC_BASE_URL}/auth/google/callback` as the Google OAuth
redirect URI. Cloudflare Tunnel or another HTTPS reverse proxy should route the
location to the loopback-bound application. The NixOS module is available as
`nixosModules.default` and accepts an environment file for secrets.

Use a session secret with at least 32 bytes of entropy, for example:

```bash
openssl rand -base64 48
```

Set `STEEPLE_TRUSTED_PROXY=1` only when Steeple Stream is reachable solely
through a trusted reverse proxy such as Cloudflare Tunnel. This lets auth rate
limits and viewer metrics use Cloudflare client IP headers.

For the first Cloudflare Tunnel deployment, use HLS for public viewers:

```bash
STEEPLE_PUBLIC_BASE_URL=https://broadcasts.example.org
STEEPLE_PUBLIC_WEBRTC=0
```

See [docs/cloudflare-tunnel.md](docs/cloudflare-tunnel.md) for the recommended
Cloudflare Tunnel deployment checklist. The flake exposes
`cloudflared` as `nix run .#cloudflared -- ...`, and the NixOS module can
manage the Cloudflare Tunnel service with
`services.steeple-stream.cloudflareTunnel`.

## Rollout Authentication Plan

For a loopback origin protected by Cloudflare Access, set:

```sh
STEEPLE_AUTH_MODE=trusted-proxy
STEEPLE_HOST=127.0.0.1
STEEPLE_PUBLIC_BASE_URL=https://broadcasts.example.org
STEEPLE_ADMIN_EMAILS=admin@example.org
STEEPLE_PROFILE=camera-control
STEEPLE_PUBLIC_WEBRTC=0
```

This explicit mode trusts `Cf-Access-Authenticated-User-Email` from loopback
connections. Protect the entire hostname with Access, including API and media
paths. Missing or unassigned identities are rejected. Administrators also have
all broadcaster permissions; additional broadcasters can be listed in
`STEEPLE_OPERATOR_EMAILS`. Google OAuth credentials and an Access audience tag
are not required. Mutation requests still require the CSRF token from
`/api/session`; restarting the app invalidates these tokens, so reload open pages.

With WebRTC disabled, camera-control preview uses in-memory HLS through the
tunnel, without recording or seek controls. This has more latency than WebRTC.

Phase one is camera control only. Expose the broadcaster console through
Cloudflare Tunnel and protect it with Cloudflare Access. The Access policy
should allow only approved operator email addresses, using Google sign-in or
Cloudflare one-time PIN email login. Keep the admin setup route restricted to
administrator email addresses. In this phase, the public viewer routes remain
disabled by `STEEPLE_PROFILE=camera-control`, so unauthenticated viewers do not
receive media endpoints.

Long term, keep admin and operator routes behind Cloudflare Access. Public
viewers should not need account sign-in, but should enter a name before viewing.
After name entry, Steeple Stream should issue a short-lived playback session
token and require that token on WebRTC, HLS, and recording endpoints before
proxying to MediaMTX. Tokens should expire quickly, apply to one broadcast or
recording window, and be recorded with viewer/session metrics. Cloudflare WAF
rate limiting is intentionally deferred until there is real abuse or traffic
pressure that justifies adding another operational control.

### Camera movement traces

Steeple Stream records PTZ encoder positions for the configured camera
when VISCA position feedback is available. It keeps the last eight
readings in memory and starts a trace when the position changes or the
app dispatches a PTZ command. A short stationary period closes the
trace. The app observes external preset recalls and manual moves
through position changes. It has no command metadata for controllers
outside the app, and movement that begins and ends between inquiries
can be missed.

Trace chunks are gzip-compressed JSON files in
`$STEEPLE_DATA_DIR/ptz-traces`. Set `STEEPLE_PTZ_TRACE_DIR` to move
the directory, or set it to `0` to disable recording. Files include
encoder positions, inquiry timing, preset dispatches and built-in
NDI helper command timestamps when available. They contain neither
video nor operator identity. The recorder writes nothing for idle
samples. Trace files are retained for later analysis.

Export episodes as newline-delimited JSON with:

```sh
node scripts/export-ptz-traces.mjs /path/to/ptz-traces
```

Add `--velocity` to export episodes containing enough timestamped NDI
SDK commands and position readings for the velocity benchmark.

### Preset reference photography

Open **Preset References** on the camera administration page. Use an empty, illuminated room outside broadcasts. Select the same NDI camera for control and preview. Compose a learned shot from the broadcaster page, choose its name in administration, and use **Capture Reference**. Inspect the proposed photo at full size before approving it. Approval updates the thumbnail and passive registration image. Neither firmware presets nor learned coordinates change.

**Capture Missing References** moves the camera. It requires two distinct approved anchors with recent pan offsets agreeing within five camera units. Use passive observations or manually compose two shots within an hour while keeping learned tilt and zoom. Automatically proposed shots never serve as anchors. The sweep applies only the estimated pan offset, checks focus and position, and attempts to return to the starting shot even on cancellation. Review each proposed image independently. A stable focus reading does not guarantee correct focus.

The first startup with calibrated tracking seeds the private data directory from STEEPLE_PRESET_REFERENCES_FILE. Subsequent starts use references-<camera>.json and a separate pending file. Set STEEPLE_REFERENCE_AGE to the age executable and STEEPLE_REFERENCE_RECIPIENT to a public recipient for administrator downloads of approved images. Keep backups off the appliance. To restore, stop the service, decrypt the backup into the matching camera file with service ownership and mode 0600, then restart. Do not commit decrypted images.

For calibrated RL500 installations, STEEPLE_PTZ_PAN_BIAS pins an integer pan correction in camera units (±150 maximum) for coordinated recalls. Use a reviewed estimate from passive calibration. Unset it to restore uncorrected recall. Updating the setting never initiates a move. Native NDI recall and stored positions remain unchanged. Passive measurements include the correction already applied, so a centered image still reports the full bias.
