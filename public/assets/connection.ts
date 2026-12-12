import { createStore } from "zustand/vanilla";

export type ConnectionStatus = "checking" | "reachable" | "unreachable";

export interface ConnectionMonitorOptions {
  probe: (signal: AbortSignal) => Promise<boolean>;
  intervalMs?: number;
  maxRetryMs?: number;
  timeoutMs?: number;
}

export function createConnectionMonitor({
  probe,
  intervalMs = 5000,
  maxRetryMs = 15000,
  timeoutMs = 3500,
}: ConnectionMonitorOptions) {
  const store = createStore<{ status: ConnectionStatus }>(() => ({ status: "checking" }));
  let failures = 0;
  let lifetime: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let stopping = false;

  function publish(next: ConnectionStatus) {
    if (store.getState().status !== next) store.setState({ status: next });
  }

  async function check() {
    const current = lifetime;
    if (!current || current.signal.aborted || pending) return;
    clearTimeout(timer);
    pending = true;
    let reachable = false;
    try {
      reachable = await probe(AbortSignal.any([current.signal, AbortSignal.timeout(timeoutMs)]));
    } catch {
      // Network errors and timeouts are equivalent to a failed reachability probe.
    }
    if (current !== lifetime || current.signal.aborted) return;
    pending = false;
    failures = reachable ? 0 : failures + 1;
    publish(reachable ? "reachable" : "unreachable");
    if (current !== lifetime || current.signal.aborted) return;
    timer = setTimeout(
      () => void check(),
      reachable ? intervalMs : Math.min(maxRetryMs, 1000 * 2 ** Math.min(failures - 1, 5)),
    );
  }

  return {
    getStatus: () => store.getState().status,
    subscribe(listener: (status: ConnectionStatus) => void) {
      return store.subscribe((next, previous) => {
        if (!stopping && next.status !== previous.status) listener(next.status);
      });
    },
    check,
    start() {
      if (lifetime) return;
      lifetime = new AbortController();
      void check();
    },
    stop() {
      lifetime?.abort();
      lifetime = null;
      pending = false;
      clearTimeout(timer);
      failures = 0;
      stopping = true;
      try {
        store.setState({ status: "checking" });
      } finally {
        stopping = false;
      }
    },
  };
}

export const connection = createConnectionMonitor({
  async probe(signal) {
    const response = await fetch("/api/version", {
      cache: "no-store",
      redirect: "manual",
      signal,
    });
    if (!response.ok) return false;
    const payload: unknown = await response.json();
    return (
      typeof payload === "object" &&
      payload !== null &&
      "commit" in payload &&
      typeof payload.commit === "string"
    );
  },
});

export function startConnectionMonitor() {
  const lifetime = new AbortController();
  const check = () => void connection.check();
  window.addEventListener("online", check, { signal: lifetime.signal });
  window.addEventListener("offline", check, { signal: lifetime.signal });
  window.addEventListener("focus", check, { signal: lifetime.signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) check();
    },
    { signal: lifetime.signal },
  );
  connection.start();
  return () => {
    lifetime.abort();
    connection.stop();
  };
}
