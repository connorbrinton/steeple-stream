import { test, expect } from "@playwright/test";

const broadcaster = "/broadcasts/stakecenter/broadcaster";

async function waitForCachedShell(page) {
  await page.goto(broadcaster);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  const cachedPaths = await page.evaluate(async () => {
    const keys = await caches.keys();
    const cacheName = keys.find((key) => key.startsWith("workbox-precache-"));
    if (!cacheName) return [];
    const cache = await caches.open(cacheName);
    return (await cache.keys()).map((request) => new URL(request.url).pathname);
  });
  expect(cachedPaths).toEqual(
    expect.arrayContaining(["/app-shell", "/build/app.js", "/build/app.css"]),
  );
  await expect(page.locator(".topbar")).not.toContainText("Offline controls ready");
}

test("a newly opened tab loads the broadcaster controls while completely offline", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "webkit",
    "Playwright WebKit offline emulation crashes on service-worker navigation",
  );
  await waitForCachedShell(page);
  await page.evaluate(() => {
    localStorage.setItem(
      `steeple:camera-presets:${location.pathname}`,
      JSON.stringify({ cameraReady: true, presets: [{ id: "pulpit", name: "Pulpit" }] }),
    );
  });

  await context.setOffline(true);
  const newPage = await context.newPage();
  await newPage.goto(broadcaster);
  await expect(newPage.getByRole("button", { name: "Pulpit", exact: true })).toBeVisible();
  await context.setOffline(false);
});

test("cached broadcaster and presets open without an available API", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "webkit",
    "Playwright WebKit cannot simulate an offline SW reload reliably",
  );
  await waitForCachedShell(page);
  await page.evaluate(() => {
    localStorage.setItem(
      `steeple:camera-presets:${location.pathname}`,
      JSON.stringify({
        cameraReady: true,
        presets: [{ id: "pulpit", name: "Pulpit", group: "Camera", ndiPreset: 2 }],
      }),
    );
  });

  await context.setOffline(true);
  await page.reload();

  await expect(page.getByRole("button", { name: "Pulpit", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Pan and tilt joystick" })).toBeVisible();
  await expect(page.locator("#status-label")).toContainText("Disconnected");
  await context.setOffline(false);
});

test("footer diagnostics show the loaded UI, live server, and installed worker revisions", async ({
  page,
}) => {
  await waitForCachedShell(page);
  await page.locator("#diagnostics-open").click();
  await expect(page.locator("#diagnostics-dialog")).toBeVisible();
  const uiCommit = (await page.locator("#diag-ui-commit").textContent())?.trim();
  expect(uiCommit).toBeTruthy();
  await expect(page.locator("#diag-server-commit")).toHaveText(uiCommit);
  await expect(page.locator("#diag-worker-commit")).toHaveText(uiCommit);
  await expect(page.locator("#diag-registration")).toContainText("Registered");
  await expect(page.locator("#diag-controller")).toHaveText("Yes");
  await expect(page.locator("#diag-cache")).toContainText("Complete");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.copiedDiagnosticReport = text;
        },
      },
    });
  });
  await page.getByRole("button", { name: "Copy diagnostics" }).click();
  await expect(page.locator("#diagnostics-copy-status")).toHaveText("Diagnostics copied");
  const copied = await page.evaluate(() => window.copiedDiagnosticReport);
  expect(copied).toContain(`Loaded UI commit: ${uiCommit}`);
  expect(copied).toContain(`Live server commit: ${uiCommit}`);
  expect(copied).toContain("Offline control cache: Complete");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#diagnostics-dialog")).toBeHidden();
});

async function workerDiagnostics(page) {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    const controller = navigator.serviceWorker.controller;
    const commit = await new Promise((resolve) => {
      if (!controller) return resolve(null);
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve("timeout"), 2000);
      channel.port1.addEventListener("message", (event) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(event.data.commit);
      });
      channel.port1.start();
      controller.postMessage({ type: "GET_VERSION" }, [channel.port2]);
    });
    return {
      commit,
      active: registration?.active?.state,
      waiting: registration?.waiting?.state,
      installing: registration?.installing?.state,
      server: await fetch("/api/version").then((response) => response.json()),
    };
  });
}

test("fallback polling offers an operator-controlled refresh", async ({ page }) => {
  // Capture the fallback timer so the test can exercise polling without
  // advancing unrelated network, service worker, or media timers.
  await page.addInitScript(() => {
    const interval = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 5 * 60 * 1000) window.runWorkerPoll = () => callback(...args);
      return interval(callback, delay, ...args);
    };
    const update = ServiceWorkerRegistration.prototype.update;
    window.workerUpdateCalls = 0;
    window.workerUpdatesPending = 0;
    ServiceWorkerRegistration.prototype.update = function () {
      window.workerUpdateCalls++;
      window.workerUpdatesPending++;
      return update.call(this).finally(() => {
        window.workerUpdatesPending--;
      });
    };
  });
  await waitForCachedShell(page);
  await expect.poll(() => page.evaluate(() => window.workerUpdateCalls)).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => window.workerUpdatesPending)).toBe(0);
  await expect(page.locator("html")).toHaveAttribute("data-control-session-ready", "true");
  const refresh = page.getByRole("button", { name: "Refresh for new version" });
  await expect(refresh).toBeHidden();
  const initialCommit = await page.locator("#app-revision").textContent();
  const initialUpdateCalls = await page.evaluate(() => window.workerUpdateCalls);
  await page.request.post("/fixture/worker-update");
  await expect.poll(() => page.evaluate(() => typeof window.runWorkerPoll)).toBe("function");
  await page.evaluate(() => window.runWorkerPoll());
  await expect
    .poll(() => page.evaluate(() => window.workerUpdateCalls))
    .toBeGreaterThan(initialUpdateCalls);
  await expect.poll(() => page.evaluate(() => window.workerUpdatesPending)).toBe(0);
  // Chromium may defer a worker update while the previous update job is
  // settling. Exercise subsequent fallback polls as an open page would.
  await expect
    .poll(
      async () => {
        if (await refresh.isVisible()) return true;
        await page.evaluate(() => window.runWorkerPoll());
        return refresh.isVisible();
      },
      { timeout: 30000, intervals: [1000] },
    )
    .toBe(true)
    .catch(async (error) => {
      console.log("Worker update diagnostics:", await workerDiagnostics(page));
      throw error;
    });
  await expect(page.locator("#app-revision")).toHaveText(initialCommit);
  await refresh.click();
  await expect(page.locator("#app-revision")).not.toHaveText(initialCommit);
  await expect(refresh).toBeHidden();
  await expect(page.locator("#admin-preview")).toBeVisible();
});

test("a reconnected event stream offers one refresh without waiting for polling", async ({
  page,
}) => {
  await page.request.post("/fixture/worker-events");
  const initialStream = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/events" && response.ok(),
  );
  await waitForCachedShell(page);
  await initialStream;
  const refresh = page.getByRole("button", { name: "Refresh for new version" });
  await expect(refresh).toBeHidden();
  const initialCommit = await page.locator("#diag-ui-commit").textContent();

  await page.request.post("/fixture/worker-update");
  await expect(refresh)
    .toBeVisible({ timeout: 8000 })
    .catch(async (error) => {
      console.log("Worker update diagnostics:", await workerDiagnostics(page));
      throw error;
    });
  await expect(page.locator("#diag-ui-commit")).toHaveText(initialCommit);
  await refresh.click();
  await expect(page.locator("#diag-ui-commit")).not.toHaveText(initialCommit);
  await expect(refresh).toBeHidden();
});

for (const mode of ["google", "access"]) {
  test(`an expired ${mode} session opens sign-in from the cached shell`, async ({ page }) => {
    await waitForCachedShell(page);
    await page.request.post(`/fixture/session?mode=${mode}`);
    try {
      await page.reload();
      await expect(page).toHaveURL(
        /\/auth\/login\?returnTo=%2Fbroadcasts%2Fstakecenter%2Fbroadcaster$/,
      );
      await expect(page.getByText("Sign in", { exact: true })).toBeVisible();
    } finally {
      await page.request.post("/fixture/session?mode=active");
    }
  });
}

test("returning to an open broadcaster checks for a session that expired", async ({ page }) => {
  await waitForCachedShell(page);
  await expect(page.locator("html")).toHaveAttribute("data-control-session-ready", "true");
  await page.request.post("/fixture/session?mode=access");
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page).toHaveURL(/\/auth\/login\?/);
  } finally {
    await page.request.post("/fixture/session?mode=active");
  }
});

test("homepage and broadcaster shortcut load from the installed cache", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName === "webkit", "Playwright WebKit offline navigation is unreliable");
  await waitForCachedShell(page);
  await context.setOffline(true);
  try {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Watch a meeting" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Broadcaster sign in" })).toHaveAttribute(
      "href",
      "/broadcaster",
    );
    await page.getByRole("link", { name: "Broadcaster sign in" }).click();
    await expect(page).toHaveURL(/\/broadcasts\/stakecenter\/broadcaster$/);
    await expect(page.getByRole("group", { name: "Pan and tilt joystick" })).toBeVisible();
  } finally {
    await context.setOffline(false);
  }
});

test("administrator routes load offline without exposing private data", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName === "webkit", "Playwright WebKit offline navigation is unreliable");
  await waitForCachedShell(page);
  await context.setOffline(true);
  try {
    await page.goto("/admin/people");
    await expect(page.getByRole("heading", { name: "Administration unavailable" })).toBeVisible();
    await expect(page.getByText("admin@example.com")).toHaveCount(0);
    await page.goto("/broadcasts/stakecenter/admin");
    await expect(page.getByRole("heading", { name: "Camera Diagnostics" })).toBeVisible();
    await expect(page.locator("#status-label")).toContainText("Administration unavailable");
  } finally {
    await context.setOffline(false);
  }
});

test("broadcaster revalidates its session after an outage without reloading", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName === "webkit", "Playwright WebKit offline emulation is unreliable");
  await waitForCachedShell(page);
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-control-session-ready", "true");
  await page.evaluate(() => {
    window.recoveryMarker = true;
  });
  await context.setOffline(true);
  try {
    await expect(page.locator("#status-label")).toContainText("Disconnected", {
      timeout: 20000,
    });
    await expect(html).not.toHaveAttribute("data-control-session-ready", "true");
  } finally {
    await context.setOffline(false);
  }
  await expect(html).toHaveAttribute("data-control-session-ready", "true", {
    timeout: 20000,
  });
  await expect(page.locator("#status-label")).not.toContainText("Disconnected");
  expect(await page.evaluate(() => window.recoveryMarker)).toBe(true);
});

test("homepage and viewer have no global connectivity strip", async ({ page }) => {
  await page.goto("/?page=landing");
  await expect(page.getByRole("heading", { name: "Watch a meeting" })).toBeVisible();
  await expect(page.locator(".application-status")).toHaveCount(0);
  await page.getByRole("link", { name: "Watch live" }).click();
  await expect(page.getByRole("heading", { name: "Viewing Broadcast" })).toBeVisible();
  await expect(page.locator(".application-status")).toHaveCount(0);
});
