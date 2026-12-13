import { isRecord } from "./api-client.js";
import type { ConnectionStatus } from "./connection.js";

interface SessionEvents {
  state: (value: unknown) => void;
  health: (value: unknown) => void;
  version: (commit: string) => void;
  currentPreset: (id: string | null) => void;
  recallResult: (operationId: string, error: string | null) => void;
}

interface SessionOptions {
  connection: {
    getStatus(): ConnectionStatus;
    subscribe(listener: (status: ConnectionStatus) => void): () => void;
    check(): Promise<void>;
  };
  events: SessionEvents;
  ready(): void;
  disconnected(): void;
  readinessChanged(ready: boolean): void;
  redirect(): void;
  fetch?: typeof fetch;
  openEvents?: () => EventSource;
  focusTarget?: Pick<Window, "addEventListener">;
  retryMs?: number;
}

export function createBroadcasterSession(options: SessionOptions) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const send = options.fetch ?? fetch;
  let token = "";
  let ready = false;
  let pending = false;
  let signingIn = false;
  let generation = 0;
  let started = false;
  let stream: EventSource | undefined;
  let streamLifetime: AbortController | undefined;
  let unsubscribe: (() => void) | undefined;
  let retry: ReturnType<typeof setInterval> | undefined;

  function closeEvents() {
    streamLifetime?.abort();
    streamLifetime = undefined;
    stream?.close();
    stream = undefined;
  }

  function disconnect() {
    generation++;
    token = "";
    ready = false;
    closeEvents();
    options.readinessChanged(false);
    options.disconnected();
  }

  function redirectIfSignedOut(response: Response): boolean {
    if (signal.aborted) return true;
    if (response.status !== 401 && response.type !== "opaqueredirect") return false;
    if (!signingIn) {
      signingIn = true;
      disconnect();
      options.redirect();
    }
    return true;
  }

  function openEvents() {
    if (stream && stream.readyState !== 2) return;
    closeEvents();
    const events = options.openEvents ? options.openEvents() : new EventSource("/api/events");
    stream = events;
    streamLifetime = new AbortController();
    const eventSignal = streamLifetime.signal;
    const active = () => ready && !signal.aborted && stream === events && !eventSignal.aborted;
    function listen(name: string, handler: (value: unknown) => void) {
      events.addEventListener(
        name,
        (event: MessageEvent) => {
          if (!active()) return;
          try {
            handler(JSON.parse(event.data));
          } catch (error) {
            console.warn("Invalid broadcaster event", name, error);
          }
        },
        { signal: eventSignal },
      );
    }
    listen("state", options.events.state);
    listen("health", options.events.health);
    listen("version", (value) => {
      if (isRecord(value) && typeof value.commit === "string") options.events.version(value.commit);
    });
    listen("camera-preset", (value) => {
      if (isRecord(value) && (typeof value.presetId === "string" || value.presetId === null))
        options.events.currentPreset(value.presetId);
    });
    listen("preset-recall-result", (value) => {
      if (
        isRecord(value) &&
        typeof value.operationId === "string" &&
        (typeof value.error === "string" || value.error === null)
      )
        options.events.recallResult(value.operationId, value.error);
    });
    events.addEventListener(
      "error",
      () => {
        if (!active()) return;
        options.events.currentPreset(null);
        void options.connection.check();
        void connect();
      },
      { signal: eventSignal },
    );
  }

  async function connect() {
    if (signal.aborted || pending || signingIn) return;
    pending = true;
    const current = generation;
    try {
      const response = await send("/api/session", {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      });
      if (signal.aborted || current !== generation || redirectIfSignedOut(response)) return;
      if (!response.ok) throw new Error(`Session request failed: ${response.status}`);
      const principal: unknown = await response.json();
      if (signal.aborted || current !== generation) return;
      if (!isRecord(principal) || typeof principal.csrfToken !== "string" || !principal.csrfToken)
        throw new Error("Invalid session response");
      token = principal.csrfToken;
      const recovering = !ready;
      ready = true;
      options.readinessChanged(true);
      if (recovering) options.ready();
      openEvents();
    } catch (error) {
      if (signal.aborted || current !== generation) return;
      // Network failures are not evidence of logout.
      token = "";
      ready = false;
      closeEvents();
      options.readinessChanged(false);
      options.disconnected();
      console.warn("Camera control not yet reachable", error);
    } finally {
      pending = false;
      if (
        current !== generation &&
        options.connection.getStatus() === "reachable" &&
        !signal.aborted &&
        !signingIn
      )
        void connect();
    }
  }

  return {
    csrfToken: () => token,
    isReady: () => ready,
    redirectIfSignedOut,
    connect,
    start() {
      if (started || signal.aborted) return;
      started = true;
      unsubscribe = options.connection.subscribe((status) => {
        if (status === "unreachable") disconnect();
        if (status === "reachable") void connect();
      });
      options.focusTarget?.addEventListener("focus", () => void connect(), { signal });
      retry = setInterval(() => {
        if (!ready) void connect();
      }, options.retryMs ?? 8000);
      void connect();
    },
    dispose() {
      if (signal.aborted) return;
      lifetime.abort();
      generation++;
      token = "";
      ready = false;
      unsubscribe?.();
      clearInterval(retry);
      closeEvents();
      options.readinessChanged(false);
    },
  };
}
