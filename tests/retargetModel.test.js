import assert from "node:assert/strict";
import test from "node:test";
import { forecastRetarget, selectReplacement, sharedProgress } from "../src/retargetModel.js";

test("leading axes do not increase shared completion", () => {
  assert.deepEqual(sharedProgress([80, 75, 25]), { shared: 25, gap: 55 });
  assert.deepEqual(sharedProgress([90, 75, 25]), { shared: 25, gap: 65 });
});

test("the planner prefers spreading pan across a long zoom to a late fast swing", () => {
  const start = { pan: -678, tilt: -304, zoom: 0 };
  const target = { pan: -1060, tilt: -70, zoom: 13696 };
  const stopped = { pan: 0, tilt: 0, zoom: 0 };
  const input = [start, stopped, start, target];
  const previous = forecastRetarget(...input, [20, 6, -200]);
  const chosen = selectReplacement(...input);
  const coordinated = forecastRetarget(...input, chosen);
  assert.ok(coordinated.peakGap <= 0.25);
  assert.ok(coordinated.peakGap < previous.peakGap);
  assert.ok(coordinated.cumulativeGap < previous.cumulativeGap);
  assert.ok(coordinated.arrival <= previous.arrival + 0.5);
  assert.ok(chosen[0] < 20);
});

test("small physical adjustments do not dominate synchronized progress", () => {
  const start = { pan: 150, tilt: -80, zoom: 1300 };
  const target = { pan: 154, tilt: -78, zoom: 5800 };
  const stopped = { pan: 0, tilt: 0, zoom: 0 };
  const choice = selectReplacement(start, stopped, start, target);
  const forecast = forecastRetarget(start, stopped, start, target, choice);
  assert.equal(forecast.peakGap, 0);
  assert.ok(forecast.incomplete > 0);
});

test("the moving forecast retains the previous speed before its replacement is sent", () => {
  const pose = { pan: 0, tilt: 0, zoom: 1000 };
  const velocity = { pan: 80, tilt: 0, zoom: 1500 };
  const previous = { pan: 260, tilt: 0, zoom: 8000 };
  const target = { pan: -240, tilt: 0, zoom: 1500 };
  const schedule = [6, 1, -250];
  const slow = forecastRetarget(pose, velocity, previous, target, schedule, [6, 1]);
  const fast = forecastRetarget(pose, velocity, previous, target, schedule, [20, 1]);
  assert.notEqual(slow.arrival, fast.arrival);
});
