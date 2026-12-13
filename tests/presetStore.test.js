import assert from "node:assert/strict";
import test from "node:test";
import { createPresetStore } from "../.test-build/preset-store.js";
import { createPresetRecall } from "../.test-build/preset-recall.js";

const presets = [{ id: "pulpit", name: "Pulpit", position: { pan: 10 } }];
const configuration = {
  ptz: { presets, coordinatedRecall: true },
  cameraReady: true,
  cameraControlSource: { type: "ndi", ndi: { sourceName: "camera" } },
};

test("preset store ignores stale acknowledgements and recent-feedback timers", () => {
  const model = createPresetStore();
  model.configure(configuration);
  const first = model.begin("pulpit");
  const second = model.begin("choir");
  assert.equal(model.acknowledge(first, "pulpit"), false);
  assert.equal(model.acknowledge(second, "choir"), true);
  model.clearRecent(first);
  assert.equal(model.store.getState().recentId, "choir");
  model.clearRecent(second);
  assert.equal(model.store.getState().recentId, null);
});

test("same configuration preserves pending recall; camera source changes invalidate it", () => {
  const model = createPresetStore();
  model.configure(configuration);
  const request = model.begin("pulpit");
  model.current("pulpit");
  assert.equal(model.store.getState().currentId, null);
  assert.equal(model.configure(structuredClone(configuration)), false);
  assert.equal(model.isCurrent(request), true);
  assert.equal(
    model.configure({
      ...configuration,
      cameraControlSource: { type: "ndi", ndi: { sourceName: "other" } },
    }),
    true,
  );
  assert.equal(model.isCurrent(request), false);
  assert.equal(model.store.getState().pendingId, null);
});

function harness() {
  const lifetime = new AbortController();
  const commands = [];
  const notifications = [];
  const snapshots = [];
  const persisted = new Map();
  const service = createPresetRecall({
    lifetime: lifetime.signal,
    recall: async (command) => {
      commands.push(command);
    },
    refresh: async () => {},
    publish: (snapshot) => snapshots.push(snapshot),
    coordinated() {},
    notify: (message) => notifications.push(message),
    storage: {
      getItem: (key) => persisted.get(key) ?? null,
      setItem: (key, value) => persisted.set(key, value),
    },
    storageKey: "presets",
  });
  return { service, lifetime, commands, notifications, snapshots, persisted };
}

test("smooth recall waits for matching completion and ignores superseded results", async () => {
  const h = harness();
  try {
    h.service.update(configuration);
    await h.service.recallPreset("pulpit", true);
    await h.service.recallPreset("choir", true);
    assert.equal(h.snapshots.at(-1).pendingId, "choir");
    h.service.result(h.commands[0].operationId, "stale failure");
    assert.equal(h.snapshots.at(-1).pendingId, "choir");
    h.service.current("choir");
    h.service.result(h.commands[1].operationId, null);
    assert.equal(h.snapshots.at(-1).pendingId, null);
    assert.equal(h.snapshots.at(-1).currentId, "choir");
    assert.deepEqual(h.notifications, []);
  } finally {
    h.lifetime.abort();
    h.service.dispose();
  }
});

test("offline persistence restores only preset metadata, not pending commands or positions", () => {
  const h = harness();
  const next = harness();
  try {
    h.service.update(configuration);
    const saved = h.persisted.get("presets");
    assert.deepEqual(JSON.parse(saved), {
      cameraReady: true,
      presets: [{ id: "pulpit", name: "Pulpit" }],
    });
    next.persisted.set("presets", saved);
    next.service.restore();
    assert.equal(next.snapshots.at(-1).cameraReady, true);
    assert.equal(next.snapshots.at(-1).pendingId, null);
    assert.deepEqual(next.snapshots.at(-1).presets, [{ id: "pulpit", name: "Pulpit" }]);
  } finally {
    h.lifetime.abort();
    h.service.dispose();
    next.lifetime.abort();
    next.service.dispose();
  }
});
