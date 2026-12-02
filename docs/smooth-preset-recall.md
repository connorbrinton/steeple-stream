# Experimental synchronized preset recall (Clear Touch RL500)

This feature uses the established NDI manual velocity commands to move the camera and **read-only raw VISCA inquiries** to observe pan, tilt, and zoom positions. It does not send VISCA movement commands, change a camera firmware setting, or overwrite camera-side presets.

## Preparation

1. Open **Admin → Video & Cameras → Camera Diagnostics**.
2. Confirm that the existing capability probe finds **raw VISCA UDP 1259**, with pan/tilt/zoom values (the RL500 did so in testing).
3. In the **Broadcaster** view, with experimental smooth recall **unchecked**, recall one of the usual camera presets. Wait for _all_ axes and zoom to stop.
4. Return to Camera Diagnostics, select the matching preset, and click **Save Current Position**. Repeat for each preset you want to test. This stores the VISCA feedback coordinates in Steeple Stream, not on the camera. **Don't capture during movement.**
5. In the Broadcaster view, check **Experimental smooth preset recall**, then select a _captured_ preset.

The checkbox defaults to **off** on every page load. Unchecked presets still use standard NDI firmware preset recall. Missing captured positions produce a clear error, **not** an unexpected fallback movement.

## Automatic capture of all presets

For a faster setup, open **Admin → Video & Cameras → Camera Diagnostics** and click
**Capture All Presets**. Confirm the warning that the camera will move, then leave
the page open to watch progress or return later; progress is maintained by the
server, not the browser.

- Steeple Stream recalls each existing **camera-side NDI preset in sequence**.
- It samples actual RL500 pan/tilt/zoom position over raw VISCA UDP 1259.
- A preset's position is saved only after the reading remains within a tight
  tolerance for 1.8 seconds, and a final reading confirms it is unchanged.
- If the camera already starts at the first preset, that preset is deferred
  until after another has moved.
- Captured coordinates are saved immediately after each successful preset;
  an interruption retains those completed captures.
- If a camera preset is unresponsive, still moving after 45 seconds, or its
  final position is unverified, the run stops with an error **without saving
  that preset**.
- **Cancel Remaining Captures** prevents further recalls, but does not
  guarantee that the camera stops its current native/firmware preset movement.
- Batch capture is blocked during a live broadcast. Manual movement, individual
  capture, source changes and new preset recalls are blocked while the batch
  is running, except the existing Stop Camera Motion action, which cancels
  further captures.

There is no need to capture each preset manually unless you want to override a
particular saved position or the automatic process cannot confirm it.

## Safety and current limitations

- Test with the camera pointed at a safe, empty area and no audience or active stream. The trajectory model has not been calibrated against the RL500's physical speed response.
- The first version uses an ease-in/out **speed envelope** and slows faster axes to follow the lagging axis. It does **not** guarantee a fixed-duration spline or mathematically exact simultaneous arrival on real motors.
- Pan, tilt, and zoom direction conventions must be verified on hardware. If position feedback moves against the intended direction, motion aborts. The probe alone doesn't verify the movement direction.
- Capture is from the _current_ physical camera position, so ensure the camera reached the actual preset before saving. If camera-side presets are later edited, recapture the corresponding Steeple Stream positions.
- An explicit stop is issued on success, interruption, camera-feedback failure, and timeout. The NDI helper watchdog remains 750 ms for manual movement and is extended to 1500 ms for the experimental automated controller to accommodate delayed position feedback. The default transition timeout is 45 seconds.
- The Broadcaster view provides a **Stop Camera Motion** button. A new preset or manual movement also interrupts an in-flight smooth transition. We never automatically fall back to a firmware recall **after smooth movement has started**, which could otherwise cause an unintended fast movement.
- Feedback is provided by the VISCA UDP 1259 endpoint. If another camera uses a different port, set `STEEPLE_NDI_PTZ_FEEDBACK_PORT` to its raw VISCA port.
- The basic capture/readout path is supported by the current VISCA probe; velocity-control response, physical arrival accuracy, easing and interruption still require RL500 testing before enabling by default.

### Image-space framing prototype

The optional framing objective places each shot in a common reference
coordinate system. It interpolates all four rectangle edges on one
eased timeline. A shared endpoint edge remains fixed on that reference
path. Every candidate uses the same reference duration for the move.
The planner minimizes RMS and peak error to the reference frame at
each instant. A mid-move redirect carries the measured component of
velocity along the new frame path into the easing curve.

To enable the prototype for the configured retarget camera, set
`STEEPLE_PTZ_FRAMING_CALIBRATION` to the path of a JSON calibration.
The file contains `panPerUnit` and `tiltPerUnit` as signed changes in
reference coordinates per encoder step, `aspectRatio` as width divided
by height, and `zoomSamples` as an array of `{zoom, width}` measurements.
With `wideFocalLength` supplied, widths and focal length use the same
normalized reference units and the signed center coefficients are in
radians per encoder unit. The forecast converts widths to angular
fields of view. Use `panRange` and `tiltRange` arrays to limit the
model to covered encoder ranges. Without the focal length, the
coefficients and widths use one common linear coordinate system. To derive the widths, register clips at several zoom settings
to a wide reference using fixed landmarks, then read VISCA zoom at
those settings. Estimate the center scale using small pan-only and
tilt-only moves at fixed zoom. Include the full operating zoom range.

This is a separable projection approximation. It does not account
for perspective changes across a wide pan, lens distortion or
scene depth, so check its predicted edge positions against actual
frames. The ideal path can be inverted to intermediate camera poses.
The prototype still executes one finite destination per command
group. The planner admits framing schedules up to 250 ms slower in the model than
the shared-progress baseline. If the current pose or either
destination is outside the calibration range, the existing
shared-axis objective is used.

The stake center calibration used stationary, verified VISCA
readings and directly captured RTSP frames. Optical zoom boundaries
were registered at eight calibrated positions. Two withheld
positions differed by 0.45% and 2.07% in horizontal width. A
withheld Chapel frame predicted its center within 0.08° horizontally
and 0.68° vertically. The independently registered Chapel and
Pulpit frames placed their left edges within 0.14° of each other.
The geometry is limited to the measured pan and tilt corridor
around those views. The application uses the existing recall
objective elsewhere.

In two prospective Chapel-to-Pulpit trials with the final schedule,
the left edge moved 1.93–2.36° outside the endpoint edge band,
compared with 5.32–5.55° across two current-planner runs. The
calibrated projection kept the Pulpit center inside the sampled
frames. Arrival was 3.59–3.67 s compared with 3.52–3.61 s. These
in-motion scores project encoder readings through the calibrated
geometry. The endpoint edge measurements came from registered
camera frames. The reverse move retained the current schedule
after a slower framing candidate failed to improve anchoring.

### Model-based position estimate

The finite-command estimator predicts encoder position and velocity
using the same dynamics as the planner. It records command history,
corrects the predicted state at the time of each position sample,
then reapplies later commands when predicting the current state.
Pan/tilt and zoom have separate timestamps because the camera is
queried sequentially. Timing uncertainty reduces the weight of a
sample during rapid motion.

The optional `STEEPLE_PTZ_POSE_ESTIMATOR=1` setting uses this state to
seed replacement planning. The existing freshness gate also checks
estimated sample age. Arrival and the motion envelope still use
actual encoder readings. The estimator exposes position uncertainty
for future tracker constraints. The runtime flag does not add
intermediate framing commands.

After building the server, run
`node scripts/replay-pose-estimator.mjs CALIBRATION TRACE...` on
bounded hardware trial traces. The `--pan-tilt-age-ms` option checks
sensitivity on older traces that recorded only combined receipt
times. Replay held out each next reading until after scoring its
prediction. On 20 Chapel/Pulpit moves and 480 readings, mean
predicted frame-edge error was 0.41% of wide frame width, versus
1.39% with velocity extrapolation. Across the 114 gaps of at least
250 ms, those figures were 0.79% and 3.24%. These are retrospective
predictions on fixed-destination moves, with reversal behavior tested
in software. Verify in-flight redirects on hardware before relying
on the estimates to schedule intermediate commands.

### Image-space tracking loss

The planner compares two shot footprints in the calibrated reference
view at each time on the eased trajectory. Framing loss is the area
of the symmetric difference divided by the desired shot area.
Both missing content and extra content count. Each time step is
weighted equally, so wide shots do not dominate by area alone.

The motion term compares predicted and desired screen-space optical
flow in the rectangular crop model. It includes translation from
pan and tilt and scale change from zoom, integrated over the
normalized image. It uses model predictions and encoder feedback
instead of computing optical flow from video pixels. Ranking combines
mean framing loss, peak framing loss, and RMS flow error over the
entire timeline. Arrival and bounded command checks still apply.

### In-flight framing tracker

`STEEPLE_PTZ_FRAMING_TRACKER=1` enables an experimental controller
when a camera has framing calibration and timestamped pose estimation.
It seeds the eased frame trajectory once per request. During the
move it evaluates nearby pan/tilt speed settings on a receding
horizon using the latest model-based position and velocity. A
candidate must lower predicted framing and screen-motion error
without materially delaying arrival.

A correction only changes pan and tilt speeds. It resends the same
finite destination and leaves the lens command alone. Corrections
are at least 350 ms apart and capped at six per request. Stale or
high-uncertainty observations suppress corrections, so the finite
command already in flight can continue. A redirect discards the old
reference and generates a new one from the estimated moving state.
The observed encoder position still verifies arrival.

In isolated hardware tests, both Chapel-to-Pulpit tracker runs
sent two corrections and lowered mean area disagreement from
38–39% to 30–34%, with comparable arrival times. The reverse trials
sent no additional commands and showed run-to-run timing variation.
The tracker is disabled in production.

Two additional hardware runs redirected the move to Chapel 650 ms
and 1400 ms after the first command. Both superseded the earlier
request without sending a subsequent old-goal command, and both
verified Chapel at the endpoint. The first harness attempt stopped
before sending motion when the read-only preflight did not finish
within its wait window.
