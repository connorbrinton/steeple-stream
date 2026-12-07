import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const origin = "https://broadcasts.example.test";
const source = (await fs.readFile("tools/player-ui/sw.js", "utf8")).replace(
  /^import .* from "workbox-precaching";\n/,
  "",
);

function worker(publicViewer) {
  const handlers = new Map();
  const appShell = new Response("app", {
    headers: {
      "x-steeple-channel": "chapel",
      "x-steeple-public-viewer": String(publicViewer),
    },
  });
  const asset = new Response("bundle");
  const network = new Response("network");
  const entries = new Map([
    ["/app-shell", appShell],
    ["/build/app.js", asset],
    ["/vendor/hls.min.js", asset],
  ]);
  vm.runInNewContext(source, {
    URL,
    Response,
    precache() {},
    matchPrecache: async (path) => entries.get(path)?.clone(),
    fetch: async () => network.clone(),
    self: {
      __WB_MANIFEST: [],
      location: { origin },
      clients: { get: async () => null },
      addEventListener: (name, handler) => handlers.set(name, handler),
    },
  });
  return {
    async request(path, { mode = "navigate", referrer = "", method = "GET" } = {}) {
      let response;
      handlers.get("fetch")({
        request: { url: origin + path, method, mode, referrer },
        respondWith: (value) => {
          response = value;
        },
      });
      return response ? await response : undefined;
    },
  };
}

test("public landing and dated occurrence use the shared cached shell", async () => {
  const browser = worker(true);
  assert.equal(await (await browser.request("/")).text(), "app");
  assert.equal(await (await browser.request("/broadcasts/chapel")).text(), "app");
  assert.equal(await (await browser.request("/broadcasts/unknown")).text(), "network");
  assert.equal(await (await browser.request("/broadcasts/ward/2026-12-06")).text(), "app");
});

test("broadcaster shortcut works offline and private root preserves its redirect", async () => {
  const browser = worker(false);
  for (const path of ["/", "/broadcaster"]) {
    const response = await browser.request(path);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), origin + "/broadcasts/chapel/broadcaster");
  }
  assert.equal(await (await browser.request("/broadcasts/chapel/broadcaster")).text(), "app");
  assert.equal(await (await browser.request("/broadcasts/unknown/broadcaster")).text(), "network");
  assert.equal(await (await browser.request("/broadcasts/ward/2026-12-06")).text(), "network");
  assert.equal(await (await browser.request("/broadcasts/chapel")).text(), "network");
});

test("API, auth and media remain outside the cache", async () => {
  const browser = worker(true);
  for (const path of ["/api/session", "/auth/login", "/hls/stream.m3u8"]) {
    assert.equal(await browser.request(path), undefined);
  }
  assert.equal(await browser.request("/api/ptz/recall", { method: "POST" }), undefined);
});

test("shared shell assets are cached for all application routes", async () => {
  const browser = worker(true);
  const asset = "/build/app.js?v=old";
  assert.equal(
    await (
      await browser.request("/vendor/hls.min.js", {
        mode: "cors",
        referrer: origin + "/broadcasts/chapel",
      })
    ).text(),
    "bundle",
  );
  assert.equal(
    await (await browser.request(asset, { mode: "cors", referrer: origin + "/" })).text(),
    "bundle",
  );
  assert.equal(
    await (await browser.request(asset, { mode: "cors", referrer: origin + "/admin" })).text(),
    "bundle",
  );
});

test("administrator routes share the cached shell even on private appliances", async () => {
  for (const publicViewer of [true, false]) {
    const browser = worker(publicViewer);
    for (const path of [
      "/admin",
      "/admin/units",
      "/admin/schedules",
      "/admin/people",
      "/broadcasts/chapel/admin",
    ]) {
      assert.equal(await (await browser.request(path)).text(), "app");
    }
    assert.equal(await (await browser.request("/broadcasts/unknown/admin")).text(), "network");
    assert.equal(await browser.request("/api/admin/catalog"), undefined);
    assert.equal(await browser.request("/api/admin/access"), undefined);
  }
});
