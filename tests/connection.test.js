import assert from "node:assert/strict";
import test from "node:test";
import { createConnectionMonitor } from "../.test-build/connection.js";

test("reachability checks are single-flight and notify only on changes", async () => {
  const probes = [];
  const monitor = createConnectionMonitor({
    probe: (signal) =>
      new Promise((resolve) => {
        probes.push({ resolve, signal });
      }),
  });
  const statuses = [];
  const unsubscribe = monitor.subscribe((status) => statuses.push(status));
  monitor.start();
  try {
    await monitor.check();
    assert.equal(probes.length, 1);
    probes[0].resolve(false);
    await new Promise(setImmediate);
    assert.equal(monitor.getStatus(), "unreachable");
    const recovery = monitor.check();
    probes[1].resolve(true);
    await recovery;
    assert.equal(monitor.getStatus(), "reachable");
    const steady = monitor.check();
    probes[2].resolve(true);
    await steady;
    assert.deepEqual(statuses, ["unreachable", "reachable"]);
  } finally {
    unsubscribe();
    monitor.stop();
  }
});

test("stopping aborts an active probe and ignores its late result", async () => {
  let resolve;
  let probeSignal;
  const monitor = createConnectionMonitor({
    probe: (signal) =>
      new Promise((done) => {
        resolve = done;
        probeSignal = signal;
      }),
  });
  const statuses = [];
  monitor.subscribe((status) => statuses.push(status));
  monitor.start();
  monitor.stop();
  assert.equal(probeSignal.aborted, true);
  resolve(true);
  await new Promise(setImmediate);
  assert.equal(monitor.getStatus(), "checking");
  assert.deepEqual(statuses, []);
});
