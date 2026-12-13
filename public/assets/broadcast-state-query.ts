import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { isRecord, readApi } from "./api-client.js";

export interface ControlSource {
  type?: string;
  ndi?: { sourceName?: string };
}

export interface ControlPreset {
  id: string;
  name: string;
  group?: string;
  ndiPreset?: number;
  position?: unknown;
}

interface Playback {
  hlsUrl?: string;
  webrtcUrl?: string;
  recordingUrl?: string;
}

export interface BroadcastState {
  broadcast: {
    status: string;
    mode: string;
    playback?: Playback | null;
    association?: { unitName: string; title: string } | null;
  };
  capabilities?: { broadcastControls?: boolean; sceneControls?: boolean };
  preview?: Playback | null;
  source?: ControlSource | null;
  cameraControlSource?: ControlSource | null;
  cameraReady?: boolean;
  ptz: { presets: ControlPreset[]; coordinatedRecall?: boolean };
}

export interface BroadcastHealth {
  ingest: unknown;
}

export function decodeBroadcastState(value: unknown): BroadcastState {
  if (
    !isRecord(value) ||
    !isRecord(value.broadcast) ||
    typeof value.broadcast.status !== "string" ||
    typeof value.broadcast.mode !== "string" ||
    !isRecord(value.ptz) ||
    !Array.isArray(value.ptz.presets) ||
    !value.ptz.presets.every(
      (preset) =>
        isRecord(preset) && typeof preset.id === "string" && typeof preset.name === "string",
    )
  )
    throw new Error("Invalid broadcast state");
  return value as unknown as BroadcastState;
}

export function decodeBroadcastHealth(value: unknown): BroadcastHealth {
  if (!isRecord(value) || !("ingest" in value)) throw new Error("Invalid broadcast health");
  return { ingest: value.ingest };
}

/** One independent HTTP/SSE cache. A live event supersedes any outstanding read. */
function createLiveQuery<T>(
  client: QueryClient,
  key: string,
  read: (signal: AbortSignal) => Promise<T>,
  publish: (value: T) => void,
  lifetime: AbortSignal,
) {
  const queryKey = ["broadcaster", key] as const;
  const options = {
    queryKey,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      read(AbortSignal.any([signal, lifetime, AbortSignal.timeout(6000)])),
    staleTime: 0,
    refetchInterval: 30000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
  };
  let observer: QueryObserver<T> | undefined;
  let unsubscribe: (() => void) | undefined;
  let previous: T | undefined;

  function start() {
    if (unsubscribe || lifetime.aborted) return;
    observer = new QueryObserver<T>(client, options);
    unsubscribe = observer.subscribe((result) => {
      if (lifetime.aborted || result.data === undefined || result.data === previous) return;
      previous = result.data;
      publish(result.data);
    });
  }

  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    observer = undefined;
    previous = undefined;
    void client.cancelQueries({ queryKey });
    client.removeQueries({ queryKey });
  }

  function event(value: T) {
    if (!unsubscribe || lifetime.aborted) return;
    // Cancellation is synchronous with respect to the query retryer. A late
    // HTTP response cannot subsequently publish over the event.
    void client.cancelQueries({ queryKey });
    client.setQueryData(queryKey, value);
  }

  return {
    start,
    stop,
    event,
    async refresh() {
      if (!observer || lifetime.aborted) return;
      // A command acknowledgement makes any pre-command read stale.
      const current = observer;
      await client.cancelQueries({ queryKey });
      if (observer !== current || lifetime.aborted) return;
      await client.invalidateQueries({ queryKey, refetchType: "none" });
      if (observer !== current || lifetime.aborted) return;
      await current.refetch({ cancelRefetch: false });
    },
  };
}

export function createBroadcastStateQueries(
  lifetime: AbortSignal,
  callbacks: {
    state: (value: BroadcastState) => void;
    health: (value: BroadcastHealth) => void;
    response: (response: Response) => void;
  },
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, networkMode: "always", gcTime: Infinity } },
  });
  const state = createLiveQuery(
    client,
    "state",
    (signal) => readApi("/api/state", decodeBroadcastState, signal, callbacks.response),
    callbacks.state,
    lifetime,
  );
  const health = createLiveQuery(
    client,
    "health",
    (signal) => readApi("/api/health", decodeBroadcastHealth, signal),
    callbacks.health,
    lifetime,
  );
  return {
    start() {
      state.start();
      health.start();
    },
    stop() {
      state.stop();
      health.stop();
    },
    stateEvent(value: unknown) {
      state.event(decodeBroadcastState(value));
    },
    healthEvent(value: unknown) {
      health.event(decodeBroadcastHealth(value));
    },
    refresh: state.refresh,
  };
}
