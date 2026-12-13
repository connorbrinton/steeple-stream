import assert from "node:assert/strict";
import test from "node:test";
import { createRtmpsQuery } from "../.test-build/rtmps-query.js";

test("RTMPS reads share an in-flight request and exclude credentials from cache", async (t) => {
  let calls = 0;
  let resolve;
  t.mock.method(globalThis, "fetch", () => {
    calls++;
    return new Promise((done) => {
      resolve = done;
    });
  });
  const query = createRtmpsQuery(new AbortController().signal);
  try {
    const first = query.read();
    const second = query.read();
    assert.equal(calls, 1);
    resolve({
      ok: true,
      json: async () => ({
        enabled: true,
        serverUrl: "rtmps://example.test/live",
        status: "running",
        streamKey: "secret",
      }),
    });
    const state = await first;
    assert.deepEqual(await second, state);
    assert.equal("streamKey" in state, false);
    await query.invalidate();
    const next = query.read();
    assert.equal(calls, 2);
    resolve({ ok: true, json: async () => ({ enabled: false, status: "disabled" }) });
    assert.equal((await next).enabled, false);
  } finally {
    query.cancel();
  }
});

test("RTMPS cache cancellation aborts an outstanding read", async (t) => {
  let signal;
  t.mock.method(globalThis, "fetch", (_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const query = createRtmpsQuery(new AbortController().signal);
  const pending = query.read();
  const rejected = assert.rejects(pending);
  query.cancel();
  await rejected;
  assert.equal(signal.aborted, true);
});
