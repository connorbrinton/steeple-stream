import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import fs from "node:fs/promises";

const source = await fs.readFile(new URL("../.test-build/broadcaster.js", import.meta.url), "utf8");

function harness() {
  let snapshot;
  const requests = [];
  const alerts = [];
  const intervals = new Set();
  const cleanup = [];
  const context = vm.createContext({
    document: {
      documentElement: { dataset: {} },
      querySelector: () => ({ addEventListener() {} }),
    },
    fetch(url) {
      if (url === "/api/session") return new Promise(() => {});
      return new Promise((resolve, reject) => requests.push({ resolve, reject }));
    },
    alert: (message) => alerts.push(message),
    location: { pathname: "/broadcasts/stakecenter/broadcaster" },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: {},
    window: { addEventListener() {} },
    AbortController,
    AbortSignal,
    console,
    setInterval(callback) {
      intervals.add(callback);
      return callback;
    },
    clearInterval: (callback) => intervals.delete(callback),
    setTimeout,
    clearTimeout,
  });
  // Manual controls and framing are exercised separately; stub their installers here.
  context.clientCommit = "development";
  context.shortCommit = (revision) => revision;
  context.connection = { subscribe: () => () => {}, getStatus: () => "checking", check() {} };
  context.installManualCamera = () => () => cleanup.push("manual");
  context.installFrameShot = () => () => cleanup.push("frame");
  const script = source
    .replace(/^import .*(manual-camera|frame-shot|connection|application-updates).*;\n/gm, "")
    .replace("export function mountBroadcaster", "function mountBroadcaster")
    .replace('let csrfToken = "";', 'let csrfToken = "test";')
    .replace("async function refresh() {", "async function originalRefresh() {");
  vm.runInContext(script, context);
  context.refresh = async () => {};
  context.preview = { updateState() {}, updateHealth() {}, setCoordinatedRecall() {} };
  context.publishPresets = (value) => {
    snapshot = value;
  };
  const controller = vm.runInContext(
    "mountBroadcaster(document, preview, publishPresets)",
    context,
  );
  context.recallPreset = controller.recallPreset;
  const resolve = (index) => requests[index].resolve({ ok: true, json: async () => ({}) });
  return {
    context,
    snapshot: () => snapshot,
    requests,
    resolve,
    alerts,
    controller,
    intervals,
    cleanup,
  };
}

test("pending feedback ends at command response, without waiting for state refresh", async () => {
  const h = harness();
  h.context.refresh = () => new Promise(() => {});
  const promise = h.context.recallPreset("pulpit");
  assert.equal(h.snapshot().pendingId, "pulpit");
  h.resolve(0);
  await promise;
  assert.equal(h.snapshot().recentId, "pulpit");
  assert.equal(h.snapshot().pendingId, null);
});

test("latest tap owns feedback even when earlier responses arrive later", async () => {
  const h = harness();
  const first = h.context.recallPreset("pulpit");
  const second = h.context.recallPreset("choir");
  assert.notEqual(h.snapshot().pendingId, "pulpit");
  assert.notEqual(h.snapshot().recentId, "pulpit");
  h.resolve(1);
  await second;
  h.resolve(0);
  await first;
  assert.notEqual(h.snapshot().pendingId, "pulpit");
  assert.notEqual(h.snapshot().recentId, "pulpit");
  assert.equal(h.snapshot().recentId, "choir");
});

test("repeat taps send repeat requests and restart pending feedback", async () => {
  const h = harness();
  const first = h.context.recallPreset("pulpit");
  h.resolve(0);
  await first;
  const second = h.context.recallPreset("pulpit");
  assert.equal(h.requests.length, 2);
  assert.notEqual(h.snapshot().recentId, "pulpit");
  assert.equal(h.snapshot().pendingId, "pulpit");
  h.resolve(1);
  await second;
  assert.equal(h.snapshot().recentId, "pulpit");
});

test("failed requests clear pending feedback and keep the existing alert behavior", async () => {
  const h = harness();
  const request = h.context.recallPreset("pulpit");
  h.requests[0].resolve({ ok: false, json: async () => ({ error: "Camera unavailable" }) });
  await request;
  assert.notEqual(h.snapshot().pendingId, "pulpit");
  assert.notEqual(h.snapshot().recentId, "pulpit");
  assert.deepEqual(h.alerts, ["Camera unavailable"]);
});

test("disposing the broadcaster clears polling and ignores a late preset response", async () => {
  const h = harness();
  assert.equal(h.intervals.size, 3);
  const pending = h.context.recallPreset("pulpit");
  h.controller.dispose();
  h.controller.dispose();
  assert.equal(h.intervals.size, 0);
  assert.deepEqual(h.cleanup, ["manual", "frame"]);
  h.resolve(0);
  await pending;
  assert.notEqual(h.snapshot().recentId, "pulpit");
  assert.deepEqual(h.alerts, []);
});
