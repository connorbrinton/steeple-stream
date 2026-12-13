import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import fs from "node:fs/promises";
import { createCommandClient } from "../.test-build/api-client.js";
import { createPresetRecall } from "../.test-build/preset-recall.js";
import { initialBroadcastControls } from "../.test-build/broadcast-controls-state.js";

const source = await fs.readFile(new URL("../.test-build/broadcaster.js", import.meta.url), "utf8");

function harness() {
  let snapshot;
  let broadcast;
  const requests = [];
  const alerts = [];
  const intervals = new Set();
  const cleanup = [];
  const context = vm.createContext({
    document: {
      documentElement: { dataset: {} },
      querySelector: () => ({ addEventListener() {} }),
    },
    fetch(url, options) {
      if (url === "/api/session") return new Promise(() => {});
      return new Promise((resolve, reject) => requests.push({ resolve, reject, url, options }));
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
  context.initialBroadcastControls = initialBroadcastControls;
  context.createCommandClient = (options) =>
    createCommandClient({ ...options, fetch: context.fetch });
  context.createPresetRecall = (options) =>
    createPresetRecall({ ...options, fetch: context.fetch });
  context.createBroadcasterSession = () => ({
    csrfToken: () => "test",
    isReady: () => false,
    start() {
      intervals.add("session");
    },
    dispose() {
      intervals.delete("session");
    },
  });
  context.createBroadcastStateQueries = () => ({ start() {}, stop() {} });
  context.createRtmpsQuery = (_signal, write) => ({ update: write, watch() {}, cancel() {} });
  context.clientCommit = "development";
  context.shortCommit = (revision) => revision;
  context.connection = { subscribe: () => () => {}, getStatus: () => "checking", check() {} };
  context.installManualCamera = () => () => cleanup.push("manual");
  context.installFrameShot = () => () => cleanup.push("frame");
  const script = source
    .replace(
      /^import .*(manual-camera|frame-shot|connection|application-updates|broadcast-controls-state|rtmps-query|broadcast-state-query|api-client|preset-recall|preset-store|broadcaster-session).*;\n/gm,
      "",
    )
    .replace("export function mountBroadcaster", "function mountBroadcaster")
    .replace("async function refresh() {", "async function originalRefresh() {");
  vm.runInContext(script, context);
  context.refresh = async () => {};
  context.preview = { updateState() {}, updateHealth() {}, setCoordinatedRecall() {} };
  context.publishPresets = (value) => {
    snapshot = value;
  };
  context.publishBroadcast = (value) => {
    broadcast = value;
  };
  const controller = vm.runInContext(
    "mountBroadcaster(document, preview, publishPresets, publishBroadcast)",
    context,
  );
  context.recallPreset = controller.recallPreset;
  const resolve = (index) => requests[index].resolve({ ok: true, json: async () => ({}) });
  return {
    context,
    snapshot: () => snapshot,
    broadcast: () => broadcast,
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
  assert.equal(h.intervals.size, 1);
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

test("broadcast start exposes ambiguous unit selection and retries with the selected unit", async () => {
  const h = harness();
  const pending = h.controller.startBroadcast();
  assert.equal(h.requests[0].url, "/api/broadcast/start");
  h.requests[0].resolve({
    ok: false,
    json: async () => ({
      code: "unit-selection-required",
      error: "Choose a unit",
      units: [{ id: "ward-b", name: "Ward B" }],
    }),
  });
  await pending;
  assert.equal(h.broadcast().units[0].id, "ward-b");
  const selected = h.controller.startBroadcast("ward-b");
  assert.deepEqual(JSON.parse(h.requests[1].options.body), { unitId: "ward-b" });
  h.resolve(1);
  await selected;
  assert.equal(h.broadcast().units, null);
  assert.deepEqual(h.alerts, []);
});

test("RTMPS credentials are sent only in the explicit save command", async () => {
  const h = harness();
  const save = h.controller.saveRtmps("rtmps://example.test/live", "test-key");
  assert.equal(h.requests[0].url, "/api/broadcast/rtmps");
  assert.equal(h.requests[0].options.method, "PUT");
  assert.deepEqual(JSON.parse(h.requests[0].options.body), {
    serverUrl: "rtmps://example.test/live",
    streamKey: "test-key",
  });
  h.resolve(0);
  await save;
  assert.equal(JSON.stringify(h.broadcast()).includes("test-key"), false);
});
