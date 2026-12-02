import assert from "node:assert/strict";
import test from "node:test";
import {
  easedFrame,
  frameAreaDisagreement,
  screenFlowErrorSquared,
  framingPath,
  FramingProjection,
  timedFramingPath,
} from "../src/framingPath.js";
import { forecastRetarget, selectReplacement } from "../src/retargetModel.js";

// Synthetic calibration reproduces the shared left edge for a controlled test.
const projection = new FramingProjection({
  panPerUnit: 0.75 / 382,
  tiltPerUnit: 0.001,
  aspectRatio: 16 / 9,
  zoomSamples: [
    { zoom: 0, width: 2 },
    { zoom: 13696, width: 0.5 },
    { zoom: 16384, width: 0.35 },
  ],
});
const loss = ({ framing }) =>
  framing.meanAreaError + 0.25 * framing.peakAreaError + 0.5 * framing.rmsScreenFlowError;
const chapel = { pan: -678, tilt: -304, zoom: 0 };
const pulpit = { pan: -1060, tilt: -70, zoom: 13696 };

test("an eased box path keeps its shared edge and can be mapped back to PTZ", () => {
  const from = projection.project(chapel);
  const to = projection.project(pulpit);
  for (let i = 0; i <= 20; i++) {
    const frame = easedFrame(from, to, i / 20);
    assert.ok(Math.abs(frame[0] - from[0]) < 1e-8);
    const actual = projection.project(projection.poseAt(frame));
    assert.ok(actual.every((edge, index) => Math.abs(edge - frame[index]) < 1e-8));
  }
  const halfway = projection.poseAt(easedFrame(from, to, 0.5));
  assert.ok(Math.abs(halfway.zoom - pulpit.zoom / 2) > 1000);
});

test("the framing score penalizes losing a target visible in both frames", () => {
  const score = framingPath([0, 10, 0, 6], [0, 4, 1.8, 4.2]);
  assert.equal(score([0, 7, 0.9, 5.1]).visibilityError, 0);
  assert.ok(score([3, 10, 0.9, 5.1]).visibilityError > 0);
  assert.ok(score([3, 10, 0.9, 5.1]).edgeError > 0);
});

test("image-space scoring chooses a better box path on the same timing budget", () => {
  const stopped = { pan: 0, tilt: 0, zoom: 0 };
  const input = [chapel, stopped, chapel, pulpit];
  const axisSchedule = selectReplacement(...input);
  const framingSchedule = selectReplacement(...input, undefined, projection);
  const duration = forecastRetarget(...input, axisSchedule).arrival + 0.125;
  const baseline = forecastRetarget(...input, axisSchedule, undefined, projection, duration);
  const revised = forecastRetarget(...input, framingSchedule, undefined, projection, duration);
  assert.ok(loss(revised) < loss(baseline));
  assert.equal(revised.framing.peakVisibilityError, 0);
  assert.ok(revised.arrival <= baseline.arrival + 0.25);
});

test("calibrated perspective widths narrow with zoom and respect the surveyed angles", () => {
  const model = new FramingProjection({
    panPerUnit: 0.001176,
    tiltPerUnit: -0.001015,
    aspectRatio: 16 / 9,
    wideFocalLength: 0.8889,
    panRange: [-1063, -675],
    tiltRange: [-307, -67],
    zoomSamples: [
      { zoom: 0, width: 1 },
      { zoom: 13696, width: 0.1231 },
    ],
  });
  assert.equal(model.covers(chapel), true);
  assert.equal(model.covers({ ...chapel, pan: 479 }), false);
  const frame = model.project(pulpit);
  const pose = model.poseAt(frame);
  assert.ok(Math.abs(pose.zoom - pulpit.zoom) < 1e-7);
  assert.ok(Math.abs(model.project(chapel)[0] - frame[0]) < 0.02);
});

test("a geometrically correct frame scores poorly when it arrives too early", () => {
  const from = [0, 10, 0, 6];
  const to = [0, 4, 1.8, 4.2];
  const score = timedFramingPath(from, to, 4);
  const frame = easedFrame(from, to, 0.5);
  assert.equal(score(frame, 2).peak, 0);
  assert.ok(score(frame, 0.5).peak > 0.2);
  assert.equal(score(to, 4).squared, 0);
});

test("an in-flight reference keeps the along-path velocity at the start", () => {
  const from = [0, 10, 0, 6];
  const to = [2, 12, 0, 6];
  const score = timedFramingPath(from, to, 4, [0.5, 0.5, 0, 0]);
  assert.ok(score([0.005, 10.005, 0, 6], 0.01).peak < 1e-6);
  assert.equal(score(to, 4).squared, 0);
});

test("frame area disagreement counts a crop and an expanded frame", () => {
  const desired = [0, 10, 0, 8];
  assert.equal(frameAreaDisagreement(desired, desired), 0);
  assert.equal(frameAreaDisagreement([2, 8, 0, 8], desired), 0.4);
  assert.equal(frameAreaDisagreement([-2, 12, 0, 8], desired), 0.4);
  assert.equal(frameAreaDisagreement([5, 15, 0, 8], desired), 1);
});

test("screen motion measures zoom as well as pan and tilt at any time", () => {
  const wide = [0, 10, 0, 6];
  const tight = [0, 5, 0, 3];
  const shiftedWide = [1, 11, 0, 6];
  const shiftedTight = [1, 6, 0, 3];
  const enlarged = [-5, 15, -3, 9];
  assert.ok(Math.abs(screenFlowErrorSquared(wide, shiftedWide, wide, wide) - 0.01) < 1e-8);
  assert.ok(Math.abs(screenFlowErrorSquared(tight, shiftedTight, tight, tight) - 0.04) < 1e-8);
  assert.ok(screenFlowErrorSquared(wide, enlarged, wide, wide) > 0);
  assert.equal(screenFlowErrorSquared(wide, enlarged, wide, enlarged), 0);
});
