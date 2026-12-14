import assert from "node:assert/strict";
import test from "node:test";
import { createCommandClient } from "../.test-build/api-client.js";
import { createPresetRecall } from "../.test-build/preset-recall.js";
import { createPresetStore } from "../.test-build/preset-store.js";

function harness() {
  const lifetime = new AbortController();
  const requests = [];
  const alerts = [];
  const model = createPresetStore();
  const refresh = { current: async () => {} };
  const commands = createCommandClient({
    lifetime: lifetime.signal,
    csrfToken: () => "test",
    notify: (message) => alerts.push(message),
    fetch: (url, options) =>
      new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
  });
  const service = createPresetRecall({
    lifetime: lifetime.signal,
    recall: commands.recall,
    refresh: () => refresh.current(),
    model,
    coordinated() {},
    notify: (message) => alerts.push(message),
    storage: { getItem: () => null, setItem() {} },
    storageKey: "presets",
  });
  const resolve = (index) => requests[index].resolve({ ok: true });
  return { lifetime, requests, alerts, service, refresh, snapshot: model.store.getState, resolve };
}

test("pending feedback ends at command response, without waiting for state refresh", async () => {
  const h = harness();
  h.refresh.current = () => new Promise(() => {});
  const promise = h.service.recallPreset("pulpit");
  assert.equal(h.snapshot().pendingId, "pulpit");
  h.resolve(0);
  await promise;
  assert.equal(h.snapshot().recentId, "pulpit");
  assert.equal(h.snapshot().pendingId, null);
});

test("latest tap owns feedback even when earlier responses arrive later", async () => {
  const h = harness();
  const first = h.service.recallPreset("pulpit");
  const second = h.service.recallPreset("choir");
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
  const first = h.service.recallPreset("pulpit");
  h.resolve(0);
  await first;
  const second = h.service.recallPreset("pulpit");
  assert.equal(h.requests.length, 2);
  assert.notEqual(h.snapshot().recentId, "pulpit");
  assert.equal(h.snapshot().pendingId, "pulpit");
  h.resolve(1);
  await second;
  assert.equal(h.snapshot().recentId, "pulpit");
});

test("failed requests clear pending feedback and keep the existing alert behavior", async () => {
  const h = harness();
  const request = h.service.recallPreset("pulpit");
  h.requests[0].resolve({ ok: false, json: async () => ({ error: "Camera unavailable" }) });
  await request;
  assert.notEqual(h.snapshot().pendingId, "pulpit");
  assert.notEqual(h.snapshot().recentId, "pulpit");
  assert.deepEqual(h.alerts, ["Camera unavailable"]);
});

test("disposing the preset service ignores a late command response", async () => {
  const h = harness();
  const pending = h.service.recallPreset("pulpit");
  h.lifetime.abort();
  h.service.dispose();
  h.resolve(0);
  await pending;
  assert.notEqual(h.snapshot().recentId, "pulpit");
  assert.deepEqual(h.alerts, []);
});
