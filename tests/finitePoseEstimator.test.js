import assert from "node:assert/strict";
import test from "node:test";
import { FinitePoseEstimator } from "../src/finitePoseEstimator.js";

const start = { pan: 0, tilt: 0, zoom: 0 };

test("the estimator continues moving during inquiry gaps and predicts the finite stop", () => {
  const estimator = new FinitePoseEstimator(start, 0);
  estimator.sent("pan-tilt", { ...start, pan: 250 }, [9, 6], 10);
  assert.equal(estimator.predict(45).pose.pan, 0);
  const moving = estimator.predict(450);
  assert.ok(moving.pose.pan > 0 && moving.velocity.pan > 0);
  assert.ok(moving.sigma.pan > estimator.predict(45).sigma.pan);
  assert.equal(estimator.predict(5000).pose.pan, 250);
  assert.equal(estimator.predict(5000).velocity.pan, 0);
});

test("delayed position correction replays a command sent after the sample", () => {
  const estimator = new FinitePoseEstimator(start, 0);
  estimator.sent("pan-tilt", { ...start, pan: 250 }, [9, 6], 10);
  const at = { pan: 400, tilt: 400, zoom: 430 };
  const earlier = estimator.predict(400).pose;
  estimator.sent("pan-tilt", { ...start, pan: -100 }, [9, 6], 480);
  estimator.observe({ ...earlier, pan: earlier.pan + 15 }, at);
  assert.ok(estimator.predict(400).pose.pan > earlier.pan);
  assert.equal(estimator.predict(800).ageMs, 400);
  assert.ok(estimator.predict(900).velocity.pan < 0);
  assert.equal(estimator.predict(4000).pose.pan, -100);
});

test("separate sample times are preserved and obsolete samples are ignored", () => {
  const estimator = new FinitePoseEstimator(start, 0);
  estimator.observe(start, { pan: 80, tilt: 80, zoom: 120 });
  const before = estimator.predict(160);
  estimator.observe({ pan: 200, tilt: 200, zoom: 4000 }, { pan: 70, tilt: 70, zoom: 90 });
  assert.deepEqual(estimator.predict(160), before);
  assert.equal(before.ageMs, 80);
});

test("uncertain measurement time reduces the weight of an encoder correction", () => {
  const exact = new FinitePoseEstimator(start, 0);
  const uncertain = new FinitePoseEstimator(start, 0);
  for (const filter of [exact, uncertain])
    filter.sent("zoom", { ...start, zoom: 10000 }, [6, 6], 0);
  const at = { pan: 500, tilt: 500, zoom: 500 };
  const baseline = exact.predict(500).pose.zoom;
  const measured = { ...start, zoom: baseline + 400 };
  exact.observe(measured, at);
  uncertain.observe(measured, at, { pan: 0, tilt: 0, zoom: 100 });
  assert.ok(exact.predict(500).pose.zoom > uncertain.predict(500).pose.zoom);
});
