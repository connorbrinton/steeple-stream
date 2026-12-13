import assert from "node:assert/strict";
import test from "node:test";
import { createCommandClient } from "../.test-build/api-client.js";

function harness() {
  const lifetime = new AbortController();
  let token = "first";
  const requests = [];
  const notifications = [];
  const client = createCommandClient({
    lifetime: lifetime.signal,
    csrfToken: () => token,
    notify: (message) => notifications.push(message),
    fetch: (path, options) =>
      new Promise((resolve, reject) => requests.push({ path, options, resolve, reject })),
  });
  return {
    client,
    lifetime,
    requests,
    notifications,
    setToken: (value) => {
      token = value;
    },
  };
}

test("commands use the current CSRF token and typed request bodies", async () => {
  const h = harness();
  const start = h.client.start("ward-a");
  assert.equal(h.requests[0].path, "/api/broadcast/start");
  assert.equal(h.requests[0].options.headers["x-steeple-csrf"], "first");
  assert.deepEqual(JSON.parse(h.requests[0].options.body), { unitId: "ward-a" });
  h.requests[0].resolve({ ok: true });
  assert.deepEqual(await start, { kind: "started" });
  h.setToken("second");
  const mode = h.client.setMode("sacrament");
  assert.equal(h.requests[1].options.headers["x-steeple-csrf"], "second");
  assert.deepEqual(JSON.parse(h.requests[1].options.body), { mode: "sacrament" });
  h.requests[1].resolve({ ok: true });
  assert.equal(await mode, "acknowledged");
});

test("unit selection is a typed result rather than an alert", async () => {
  const h = harness();
  const start = h.client.start();
  const units = [{ id: "ward-b", name: "Ward B" }];
  h.requests[0].resolve({
    ok: false,
    json: async () => ({ code: "unit-selection-required", error: "Choose a unit", units }),
  });
  assert.deepEqual(await start, { kind: "unit-selection-required", units });
  assert.deepEqual(h.notifications, []);
});

test("network errors never replay native or smooth recall commands", async () => {
  const h = harness();
  const native = h.client.recall({ presetId: "pulpit", mode: "native" });
  h.requests[0].reject(new Error("network lost"));
  await assert.rejects(native, /network lost/);
  assert.equal(h.notifications.length, 1);
  const smooth = h.client.recall({ presetId: "pulpit", mode: "smooth", operationId: "operation" });
  h.requests[1].reject(new Error("network lost"));
  assert.equal(await smooth, "unknown");
  assert.equal(h.requests.length, 2);
  assert.equal(h.notifications.length, 1);
});

test("explicit rejection of a smooth recall remains an error", async () => {
  const h = harness();
  const pending = h.client.recall({ presetId: "pulpit", mode: "smooth", operationId: "operation" });
  h.requests[0].resolve({ ok: false, json: async () => ({ error: "Camera unavailable" }) });
  await assert.rejects(pending, /Camera unavailable/);
  assert.deepEqual(h.notifications, ["Camera unavailable"]);
});

test("missing credentials and disposal prevent new commands", async () => {
  const h = harness();
  h.setToken("");
  await assert.rejects(h.client.end(), /Not connected/);
  assert.equal(h.requests.length, 0);
  h.setToken("restored");
  const pending = h.client.end();
  h.lifetime.abort();
  assert.equal(h.requests[0].options.signal.aborted, true);
  h.requests[0].resolve({ ok: true });
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(h.client.end(), { name: "AbortError" });
  assert.equal(h.requests.length, 1);
  assert.equal(h.notifications.length, 1);
});
