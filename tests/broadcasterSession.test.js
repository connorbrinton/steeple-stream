import assert from "node:assert/strict";
import test from "node:test";
import { createBroadcasterSession } from "../.test-build/broadcaster-session.js";

const settle = () => new Promise(setImmediate);

class FakeEvents extends EventTarget {
  readyState = 1;
  close() {
    this.readyState = 2;
  }
  emit(name, value) {
    this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(value) }));
  }
}

function harness() {
  const requests = [];
  const streams = [];
  const received = [];
  const readiness = [];
  let status = "checking";
  let listener;
  let redirects = 0;
  let readyCount = 0;
  let disconnects = 0;
  const session = createBroadcasterSession({
    connection: {
      getStatus: () => status,
      subscribe(callback) {
        listener = callback;
        return () => {
          listener = undefined;
        };
      },
      check: async () => {},
    },
    fetch: (_path, options) =>
      new Promise((resolve, reject) => requests.push({ options, resolve, reject })),
    openEvents() {
      const stream = new FakeEvents();
      streams.push(stream);
      return stream;
    },
    events: {
      state: (value) => received.push(value),
      health: (value) => received.push(value),
      version: (value) => received.push(value),
      currentPreset: (value) => received.push(value),
      recallResult: (id, error) => received.push({ id, error }),
    },
    ready() {
      readyCount++;
    },
    disconnected() {
      disconnects++;
    },
    readinessChanged: (value) => readiness.push(value),
    redirect() {
      redirects++;
    },
  });
  return {
    session,
    requests,
    streams,
    received,
    readiness,
    redirects: () => redirects,
    readyCount: () => readyCount,
    disconnects: () => disconnects,
    subscribed: () => Boolean(listener),
    connection(value) {
      status = value;
      listener?.(value);
    },
    authenticate(index, token) {
      requests[index].resolve({ ok: true, json: async () => ({ csrfToken: token }) });
    },
  };
}

test("session authenticates once, rotates CSRF and owns a single event stream", async () => {
  const h = harness();
  try {
    h.session.start();
    h.session.start();
    await h.session.connect();
    assert.equal(h.requests.length, 1);
    h.authenticate(0, "first");
    await settle();
    assert.equal(h.session.csrfToken(), "first");
    assert.equal(h.readyCount(), 1);
    const refresh = h.session.connect();
    h.authenticate(1, "second");
    await refresh;
    assert.equal(h.session.csrfToken(), "second");
    assert.equal(h.streams.length, 1);
    assert.equal(h.readyCount(), 1);
    h.streams[0].emit("state", { mode: "chapel" });
    assert.deepEqual(h.received, [{ mode: "chapel" }]);
  } finally {
    h.session.dispose();
  }
});

test("disconnect clears credentials, closes SSE and reconnect ignores old events", async () => {
  const h = harness();
  try {
    h.session.start();
    h.authenticate(0, "first");
    await settle();
    h.connection("unreachable");
    assert.equal(h.session.csrfToken(), "");
    assert.equal(h.session.isReady(), false);
    assert.equal(h.streams[0].readyState, 2);
    h.connection("reachable");
    h.authenticate(1, "second");
    await settle();
    h.streams[0].emit("state", "old");
    h.streams[1].emit("state", "new");
    assert.deepEqual(h.received, ["new"]);
    assert.equal(h.readyCount(), 2);
  } finally {
    h.session.dispose();
  }
});

test("late authentication cannot restore a disconnected session", async () => {
  const h = harness();
  try {
    h.session.start();
    h.connection("unreachable");
    h.connection("reachable");
    h.authenticate(0, "stale");
    await settle();
    assert.equal(h.session.csrfToken(), "");
    assert.equal(h.streams.length, 0);
    assert.equal(h.requests.length, 2);
    h.authenticate(1, "fresh");
    await settle();
    assert.equal(h.session.csrfToken(), "fresh");
  } finally {
    h.session.dispose();
  }
});

test("authentication redirect happens once, whereas network failure stays offline", async () => {
  const h = harness();
  try {
    h.session.start();
    h.requests[0].reject(new Error("offline"));
    await settle();
    assert.equal(h.redirects(), 0);
    assert.equal(h.disconnects(), 1);
    const retry = h.session.connect();
    h.requests[1].resolve({ ok: false, status: 401 });
    await retry;
    assert.equal(h.redirects(), 1);
    assert.equal(h.session.redirectIfSignedOut({ status: 401 }), true);
    await h.session.connect();
    assert.equal(h.redirects(), 1);
    assert.equal(h.requests.length, 2);
  } finally {
    h.session.dispose();
  }
});

test("disposing aborts pending authentication and removes connection subscription", async () => {
  const h = harness();
  h.session.start();
  h.session.dispose();
  h.session.dispose();
  assert.equal(h.requests[0].options.signal.aborted, true);
  assert.equal(h.subscribed(), false);
  h.authenticate(0, "late");
  await settle();
  assert.equal(h.session.csrfToken(), "");
  assert.equal(h.streams.length, 0);
  assert.equal(h.readyCount(), 0);
});
