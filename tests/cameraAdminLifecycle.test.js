import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const panelSource = (
  await fs.readFile(new URL("../.test-build/referencePanel.js", import.meta.url), "utf8")
).replace("export function referencePanel", "function referencePanel");
const source = (await fs.readFile(new URL("../.test-build/admin.js", import.meta.url), "utf8"))
  .replace(/^import .*referencePanel.*$/m, panelSource)
  .replace("export function mountCameraAdmin", "function mountCameraAdmin");

function harness() {
  const elements = new Map();
  const requests = [];
  const timers = new Set();
  const streams = [];
  const destroyed = [];
  class Element extends EventTarget {
    textContent = "";
    hidden = false;
    options = [];
    classList = { toggle() {} };
    replaceChildren() {}
    append() {}
  }
  const root = {
    querySelector(id) {
      if (id === "#references") return null;
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    querySelectorAll: () => [],
  };
  const context = vm.createContext({
    AbortController,
    AbortSignal,
    document: Object.assign(new EventTarget(), {
      createElement: () => new Element(),
      createTextNode: (value) => value,
    }),
    window: {
      SteeplePlayer: {
        renderPreviewStatus: () => true,
        destroy: (element) => destroyed.push(element),
      },
    },
    location: { pathname: "/broadcasts/stakecenter/admin", search: "" },
    fetch(url, options) {
      requests.push({ url, signal: options.signal });
      if (url === "/api/session") return session;
      const data = {
        "/api/sources": { sources: [] },
        "/api/state": { broadcast: { status: "offline" }, ptz: { presets: [] } },
        "/api/health": { backend: { ok: true, ready: true } },
        "/api/admin/camera/capture-all": { stage: "idle" },
      }[url];
      return Promise.resolve({ ok: true, json: async () => data });
    },
    EventSource: class extends EventTarget {
      closed = false;
      constructor() {
        super();
        streams.push(this);
      }
      close() {
        this.closed = true;
      }
    },
    setInterval(callback) {
      timers.add(callback);
      return callback;
    },
    clearInterval: (callback) => timers.delete(callback),
    setTimeout,
    clearTimeout,
    console,
    root,
  });
  let resolveSession;
  const session = new Promise((resolve) => {
    resolveSession = resolve;
  });
  vm.runInContext(source, context);
  const dispose = vm.runInContext("mountCameraAdmin(root)", context);
  return {
    dispose,
    requests,
    timers,
    streams,
    destroyed,
    root,
    authorize() {
      resolveSession({
        ok: true,
        json: async () => ({ role: "administrator", csrfToken: "test" }),
      });
    },
  };
}

test("disposing during session establishment prevents polling and event subscriptions", async () => {
  const h = harness();
  h.dispose();
  h.authorize();
  await new Promise(setImmediate);
  assert.equal(h.requests.length, 1);
  assert.ok(h.requests[0].signal.aborted);
  assert.equal(h.timers.size, 0);
  assert.equal(h.streams.length, 0);
});

test("disposing mounted camera administration closes streams and clears polling", async () => {
  const h = harness();
  h.authorize();
  await new Promise(setImmediate);
  assert.equal(h.timers.size, 3);
  assert.equal(h.streams.length, 1);
  h.root.querySelector("#obs-new-password").textContent = "temporary password";
  h.dispose();
  h.dispose();
  assert.equal(h.timers.size, 0);
  assert.ok(h.streams[0].closed);
  assert.ok(h.requests.every((request) => request.signal.aborted));
  assert.deepEqual(h.destroyed, [h.root.querySelector("#admin-preview")]);
  assert.equal(h.root.querySelector("#obs-new-password").textContent, "");
});
