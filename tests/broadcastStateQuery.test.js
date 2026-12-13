import assert from "node:assert/strict";
import test from "node:test";
import { createBroadcastStateQueries } from "../.test-build/broadcast-state-query.js";

function state(mode) {
  return { broadcast: { status: "live", mode }, ptz: { presets: [] } };
}

const settle = () => new Promise(setImmediate);

function harness(t) {
  const requests = [];
  const states = [];
  const health = [];
  t.mock.method(
    globalThis,
    "fetch",
    (path, options) =>
      new Promise((resolve) => requests.push({ path, signal: options.signal, resolve })),
  );
  const queries = createBroadcastStateQueries(new AbortController().signal, {
    state: (value) => states.push(value),
    health: (value) => health.push(value),
    response() {},
  });
  const respond = (index, value) => requests[index].resolve({ ok: true, json: async () => value });
  return { queries, requests, states, health, respond };
}

test("state and health start independently; slow health does not block controls", async (t) => {
  const h = harness(t);
  try {
    h.queries.start();
    assert.deepEqual(
      h.requests.map((request) => request.path),
      ["/api/state", "/api/health"],
    );
    h.respond(0, state("chapel"));
    await settle();
    assert.equal(h.states.at(-1).broadcast.mode, "chapel");
    assert.equal(h.health.length, 0);
    h.respond(1, { ingest: { ready: true } });
    await settle();
    assert.equal(h.health.at(-1).ingest.ready, true);
  } finally {
    h.queries.stop();
  }
});

test("live events supersede older HTTP responses and allow subsequent refreshes", async (t) => {
  const h = harness(t);
  try {
    h.queries.start();
    h.queries.stateEvent(state("sacrament"));
    h.queries.healthEvent({ ingest: { ready: true } });
    assert.equal(h.requests[0].signal.aborted, true);
    assert.equal(h.requests[1].signal.aborted, true);
    h.respond(0, state("chapel"));
    h.respond(1, { ingest: { ready: false } });
    await settle();
    assert.deepEqual(
      h.states.map((value) => value.broadcast.mode),
      ["sacrament"],
    );
    assert.deepEqual(
      h.health.map((value) => value.ingest.ready),
      [true],
    );
    const refresh = h.queries.refresh();
    await settle();
    assert.equal(h.requests.length, 3);
    h.respond(2, state("chapel"));
    await refresh;
    assert.equal(h.states.at(-1).broadcast.mode, "chapel");
  } finally {
    h.queries.stop();
  }
});

test("disconnect cancels both requests and reconnect creates fresh queries", async (t) => {
  const h = harness(t);
  try {
    h.queries.start();
    h.queries.stop();
    assert.ok(h.requests.every((request) => request.signal.aborted));
    h.queries.stateEvent(state("chapel"));
    h.respond(0, state("chapel"));
    h.respond(1, { ingest: null });
    await settle();
    assert.equal(h.states.length, 0);
    assert.equal(h.health.length, 0);
    h.queries.start();
    assert.equal(h.requests.length, 4);
    h.respond(2, state("sacrament"));
    await settle();
    assert.equal(h.states.at(-1).broadcast.mode, "sacrament");
  } finally {
    h.queries.stop();
  }
});

test("command refresh cancels a pre-command read before fetching fresh state", async (t) => {
  const h = harness(t);
  try {
    h.queries.start();
    const refresh = h.queries.refresh();
    await settle();
    assert.equal(h.requests[0].signal.aborted, true);
    assert.equal(h.requests.length, 3);
    h.respond(0, state("chapel"));
    h.respond(2, state("sacrament"));
    await refresh;
    assert.deepEqual(
      h.states.map((value) => value.broadcast.mode),
      ["sacrament"],
    );
  } finally {
    h.queries.stop();
  }
});
