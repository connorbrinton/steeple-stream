import assert from "node:assert/strict";
import test from "node:test";
import { FramingProjection, frameAreaDisagreement, timedFramingPath } from "../src/framingPath.js";
import { FramingTracker } from "../src/framingTracker.js";
import { finiteAxisStep, motionAxes } from "../src/finiteMotionModel.js";
import { FinitePoseEstimator } from "../src/finitePoseEstimator.js";

const model = new FramingProjection({
  panPerUnit: 0.001176,
  tiltPerUnit: -0.001015,
  aspectRatio: 16 / 9,
  wideFocalLength: 0.889,
  zoomSamples: [
    { zoom: 0, width: 1 },
    { zoom: 5000, width: 0.546 },
    { zoom: 8500, width: 0.326 },
    { zoom: 13696, width: 0.123 },
  ],
});
const start = { pan: -678, tilt: -304, zoom: 0 };
const target = { pan: -1060, tilt: -70, zoom: 13696 };
const stopped = { pan: 0, tilt: 0, zoom: 0 };
const duration = 3.475;

function simulate(closedLoop) {
  const tracker = new FramingTracker(model, start, stopped, target, 0, duration);
  const estimator = new FinitePoseEstimator(start, 0);
  const desired = timedFramingPath(model.project(start), model.project(target), duration);
  let speeds = [7, 6];
  estimator.sent("pan-tilt", target, speeds, 0);
  estimator.sent("zoom", target, speeds, 125);
  const pose = { ...start };
  const velocity = { ...stopped };
  let pending;
  let framingError = 0;
  let arrival = 0;
  const corrections = [];
  for (let ms = 0; ms < 4800; ms += 25) {
    for (const [index, axis] of motionAxes.entries()) {
      const zoom = axis === "zoom";
      const goal = ms >= (zoom ? 150 : 45) ? target[axis] : start[axis];
      const speed = zoom ? 1 : speeds[index] * (axis === "pan" ? 0.8 : 1);
      const step = finiteAxisStep(axis, pose[axis], velocity[axis], goal, speed, 0.025);
      pose[axis] = step.position;
      velocity[axis] = step.velocity;
    }
    if (ms % 125 === 0 && ms !== 1000 && ms !== 2250) pending = { ms, pose: { ...pose } };
    if (pending && ms >= pending.ms + 50) {
      estimator.observe(pending.pose, { pan: pending.ms, tilt: pending.ms, zoom: pending.ms });
      pending = undefined;
    }
    if (closedLoop) {
      const correction = tracker.update(ms, estimator.predict(ms), speeds);
      if (correction) {
        speeds = correction;
        corrections.push(ms);
        estimator.sent("pan-tilt", target, speeds, ms);
      }
    }
    const frame = model.project(pose);
    framingError += frameAreaDisagreement(frame, desired(frame, (ms + 25) / 1000).reference);
    if (motionAxes.some((axis, i) => Math.abs(pose[axis] - target[axis]) > [12, 12, 64][i]))
      arrival = ms;
  }
  return { framingError, arrival, corrections, pose };
}

test("feedback-based speed corrections compensate for a slower pan plant", () => {
  const baseline = simulate(false);
  const tracked = simulate(true);
  assert.ok(tracked.corrections.length > 0 && tracked.corrections.length <= 6);
  assert.ok(
    tracked.corrections.every((time, i) => i === 0 || time - tracked.corrections[i - 1] >= 350),
  );
  assert.ok(tracked.framingError < baseline.framingError);
  assert.ok(tracked.arrival <= baseline.arrival + 250);
  assert.deepEqual(tracked.pose, target);
});

test("stale or uncertain encoder feedback blocks a correction", () => {
  const tracker = new FramingTracker(model, start, stopped, target, 0, duration);
  const estimate = { pose: start, velocity: stopped, sigma: stopped, ageMs: 201 };
  assert.equal(tracker.update(1000, estimate, [7, 6]), null);
  assert.equal(
    tracker.update(1000, { ...estimate, ageMs: 50, sigma: { pan: 200, tilt: 0, zoom: 0 } }, [7, 6]),
    null,
  );
});
