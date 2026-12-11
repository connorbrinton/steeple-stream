import { connection } from "./connection.js";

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

let updateAvailable = false;
let registration: ServiceWorkerRegistration | undefined;
let started = false;
let checking: Promise<void> | undefined;
let checkQueued = false;
let controllerCheck = 0;
const listeners = new Set<() => void>();

export const getUpdateAvailable = () => updateAvailable;

export function subscribeToUpdates(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function readActiveRevision() {
  const controller = navigator.serviceWorker.controller;
  const request = ++controllerCheck;
  const revision = await workerCommit(controller);
  if (request !== controllerCheck || controller !== navigator.serviceWorker.controller) return;
  // A worker can be temporarily busy during activation. Do not withdraw an
  // already verified update merely because its version request timed out.
  if (!/^[0-9a-f]{40}$/i.test(revision)) return;
  const available = revision !== clientCommit;
  if (available === updateAvailable) return;
  updateAvailable = available;
  for (const listener of listeners) listener();
}

export function checkForApplicationUpdate() {
  if (!registration) return;
  if (checking) {
    checkQueued = true;
    return;
  }
  checking = registration
    .update()
    .then(() => undefined)
    .catch(console.warn)
    .finally(() => {
      checking = undefined;
      registration?.waiting?.postMessage({ type: "SKIP_WAITING" });
      void readActiveRevision();
      if (checkQueued) {
        checkQueued = false;
        checkForApplicationUpdate();
      }
    });
}

export function startApplicationUpdates() {
  if (started || !("serviceWorker" in navigator)) return;
  started = true;
  const workers = navigator.serviceWorker;
  workers.addEventListener("controllerchange", () => void readActiveRevision());
  void workers
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then((installed) => {
      registration = installed;
      const activateWaiting = () => installed.waiting?.postMessage({ type: "SKIP_WAITING" });
      const watchInstaller = () => {
        installed.installing?.addEventListener("statechange", () => {
          activateWaiting();
          void readActiveRevision();
        });
        activateWaiting();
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
      void readActiveRevision();
      checkForApplicationUpdate();
    })
    .catch((error: unknown) => console.warn("Offline shell could not be installed", error));
}
