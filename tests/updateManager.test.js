import assert from "node:assert/strict";
import test from "node:test";
import { createUpdateManager } from "../.test-build/update-manager.js";

function harness() {
  let server = "old";
  let phase = "activated";
  let revision = "old";
  let reloads = 0;
  let activations = 0;
  const manager = createUpdateManager("old", {
    async readServer() {
      return server;
    },
    async updateCache() {},
    async readCache() {
      return { phase, revision };
    },
    async activateCache() {
      activations++;
      phase = "activated";
    },
    reload() {
      reloads++;
    },
  });
  return {
    manager,
    server: (value) => {
      server = value;
    },
    cache: (nextPhase, nextRevision) => {
      phase = nextPhase;
      revision = nextRevision;
    },
    reloads: () => reloads,
    activations: () => activations,
  };
}

test("server version discovery alone cannot offer an unsafe refresh", async () => {
  const h = harness();
  h.server("new");
  await h.manager.check();
  assert.equal(h.manager.getSnapshot().serverRevision, "new");
  assert.equal(h.manager.canRefresh(), false);
  assert.equal(await h.manager.refresh(), false);
  assert.equal(h.reloads(), 0);
});

test("a complete waiting cache offers refresh before activation", async () => {
  const h = harness();
  h.cache("installed", "new");
  await h.manager.inspectCache();
  assert.equal(h.manager.canRefresh(), true);
  assert.equal(h.activations(), 0);
  assert.equal(await h.manager.refresh(), true);
  assert.equal(h.activations(), 1);
  assert.equal(h.reloads(), 1);
});

test("already activated update reloads without requesting activation again", async () => {
  const h = harness();
  h.cache("activated", "new");
  await h.manager.inspectCache();
  assert.equal(await h.manager.refresh(), true);
  assert.equal(h.activations(), 0);
  assert.equal(h.reloads(), 1);
});

test("incomplete download cannot reload the page", async () => {
  const h = harness();
  h.cache("downloading", "new");
  await h.manager.inspectCache();
  assert.equal(await h.manager.refresh(), false);
  assert.equal(h.reloads(), 0);
});

test("failed activation leaves the current page and allows retry", async () => {
  let reloads = 0;
  const manager = createUpdateManager("old", {
    readServer: async () => "new",
    updateCache: async () => {},
    readCache: async () => ({ phase: "installed", revision: "new" }),
    activateCache: async () => {
      throw new Error("timeout");
    },
    reload: () => reloads++,
  });
  await manager.check();
  assert.equal(await manager.refresh(), false);
  assert.equal(manager.getSnapshot().refreshing, false);
  assert.equal(manager.canRefresh(), true);
  assert.equal(reloads, 0);
});

test("stale cache inspection cannot overwrite newer state", async () => {
  const requests = [];
  const manager = createUpdateManager("old", {
    readServer: async () => null,
    updateCache: async () => {},
    readCache: () => new Promise((resolve) => requests.push(resolve)),
    activateCache: async () => {},
    reload() {},
  });
  const first = manager.inspectCache();
  const second = manager.inspectCache();
  requests[1]({ phase: "installed", revision: "new" });
  await second;
  requests[0]({ phase: "activated", revision: "old" });
  await first;
  assert.equal(manager.canRefresh(), true);
});
