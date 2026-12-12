import { connection } from "./connection.js";
import { createUpdateManager } from "./update-manager.js";
import type { CachePhase } from "./update-manager.js";

export function workerCommit(worker: ServiceWorker | null): Promise<string> {
  if (!worker) return Promise.resolve("Not installed");
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let complete = false;
    const finish = (value: string) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      channel.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish("No response"), 2000);
    channel.port1.addEventListener("message", (event) => {
      finish(typeof event.data?.commit === "string" ? event.data.commit : "Unknown");
    });
    channel.port1.start();
    try {
      worker.postMessage({ type: "GET_VERSION" }, [channel.port2]);
    } catch {
      finish("Unavailable");
    }
  });
}

export async function cacheDiagnostics(): Promise<string> {
  if (!("caches" in window)) return "Cache Storage unavailable";
  const required = ["/app-shell", "/build/app.js", "/build/app.css"];
  const keys = (await caches.keys()).filter((key) => key.startsWith("workbox-precache-"));
  if (!keys.length) return "No Workbox cache installed";
  const descriptions: string[] = [];
  for (const name of keys) {
    const cache = await caches.open(name);
    const cachedPaths = new Set(
      (await cache.keys()).map((request) => new URL(request.url).pathname),
    );
    const missing = required.filter((url) => !cachedPaths.has(url));
    descriptions.push(
      missing.length
        ? `Incomplete (missing: ${missing.join(", ")})`
        : `Complete (${cachedPaths.size} cached resources)`,
    );
  }
  return descriptions.join("; ");
}

// oxlint-disable no-underscore-dangle -- Vite injects this build-time identifier.
declare const __STEEPLE_BUILD_COMMIT__: string;

// This revision is baked into the JS bundle. It remains available even if the
// appliance has upgraded while this browser is running an older offline shell.
export const clientCommit =
  typeof __STEEPLE_BUILD_COMMIT__ === "string" ? __STEEPLE_BUILD_COMMIT__ : "development";
// oxlint-enable no-underscore-dangle
export const shortCommit = (revision: string) =>
  /^[0-9a-f]{40}$/i.test(revision) ? revision.slice(0, 9) : revision;

let registration: ServiceWorkerRegistration | undefined;
let started = false;

const manager = createUpdateManager(clientCommit, {
  async readServer() {
    const response = await fetch("/api/version", {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const { commit } = await response.json();
    return typeof commit === "string" ? commit : null;
  },
  async updateCache() {
    await registration?.update();
  },
  async readCache() {
    const controller = navigator.serviceWorker.controller;
    const worker = registration?.waiting ?? controller;
    const phase: CachePhase = registration?.waiting
      ? "installed"
      : controller?.state === "activated"
        ? "activated"
        : registration?.installing
          ? "downloading"
          : "unknown";
    const revision = await workerCommit(worker);
    if (worker !== (registration?.waiting ?? navigator.serviceWorker.controller))
      throw new Error("Service worker changed during inspection");
    if (worker && !/^[0-9a-f]{40}$/i.test(revision) && revision !== "development")
      throw new Error("Worker revision unavailable");
    return { phase, revision: worker ? revision : null };
  },
  async activateCache() {
    const waiting = registration?.waiting;
    if (!waiting) return;
    await new Promise<void>((resolve, reject) => {
      const workers = navigator.serviceWorker;
      const listeners = new AbortController();
      const finish = (error?: Error) => {
        clearTimeout(timer);
        clearInterval(retry);
        listeners.abort();
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        if (workers.controller === waiting && waiting.state === "activated") finish();
        else if (waiting.state === "redundant") finish(new Error("Update superseded"));
      };
      const timer = setTimeout(() => finish(new Error("Update activation timed out")), 15000);
      workers.addEventListener("controllerchange", check, { signal: listeners.signal });
      waiting.addEventListener("statechange", check, { signal: listeners.signal });
      const requestActivation = () => {
        if (waiting.state === "installed") waiting.postMessage({ type: "SKIP_WAITING" }, []);
        check();
      };
      const retry = setInterval(requestActivation, 1000);
      requestActivation();
    });
  },
  reload: () => location.reload(),
});

export const getUpdateAvailable = manager.canRefresh;
export const subscribeToUpdates = manager.subscribe;
export const getUpdateSnapshot = manager.getSnapshot;
export const refreshApplication = manager.refresh;

export function checkForApplicationUpdate() {
  if (registration) void manager.check();
}

export function startApplicationUpdates() {
  if (started || !("serviceWorker" in navigator)) return;
  started = true;
  const workers = navigator.serviceWorker;
  workers.addEventListener("controllerchange", () => void manager.inspectCache());
  void workers
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then((installed) => {
      registration = installed;
      const watchInstaller = () => {
        installed.installing?.addEventListener("statechange", () => void manager.inspectCache());
        void manager.inspectCache();
      };
      installed.addEventListener("updatefound", watchInstaller);
      watchInstaller();
      window.addEventListener("focus", checkForApplicationUpdate);
      window.addEventListener("online", checkForApplicationUpdate);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) checkForApplicationUpdate();
      });
      connection.subscribe((status) => {
        if (status === "reachable") checkForApplicationUpdate();
      });
      setInterval(
        () => {
          if (!document.hidden && connection.getStatus() !== "unreachable")
            checkForApplicationUpdate();
        },
        5 * 60 * 1000,
      );
      checkForApplicationUpdate();
    })
    .catch((error: unknown) => console.warn("Offline shell could not be installed", error));
}
