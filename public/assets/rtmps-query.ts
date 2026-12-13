import { QueryClient, QueryObserver } from "@tanstack/react-query";

export interface RtmpsState {
  enabled: boolean;
  serverUrl: string;
  status: string;
  lastError?: string | null;
}

type RtmpsUpdate = { serverUrl: string; streamKey: string } | { enabled: false };

export function createRtmpsQuery(
  lifetime: AbortSignal,
  write?: (body: RtmpsUpdate) => Promise<unknown>,
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, networkMode: "always", gcTime: Infinity },
      mutations: { retry: false, networkMode: "always", gcTime: 0 },
    },
  });
  const queryKey = ["broadcast", "rtmps"] as const;
  const options = {
    queryKey,
    staleTime: 0,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<RtmpsState> => {
      const response = await fetch("/api/broadcast/rtmps", {
        cache: "no-store",
        signal: AbortSignal.any([lifetime, signal, AbortSignal.timeout(5000)]),
      });
      if (!response.ok) throw new Error("RTMPS status is unavailable");
      const data = await response.json();
      if (
        typeof data?.enabled !== "boolean" ||
        typeof data.status !== "string" ||
        (data.serverUrl != null && typeof data.serverUrl !== "string")
      )
        throw new Error("Invalid RTMPS response");
      return {
        enabled: data.enabled,
        serverUrl: data.serverUrl || "",
        status: data.status,
        lastError: typeof data.lastError === "string" ? data.lastError : null,
      };
    },
  };
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  let writing = false;
  const stop = () => {
    generation++;
    unsubscribe?.();
    unsubscribe = undefined;
    void client.cancelQueries({ queryKey });
    client.removeQueries({ queryKey });
  };

  function watch(publish: (state: RtmpsState | null, resetForm: boolean) => void) {
    if (unsubscribe || lifetime.aborted) return;
    let resetForm = true;
    const observer = new QueryObserver(client, {
      ...options,
      refetchInterval: 5000,
      refetchIntervalInBackground: true,
    });
    let lastResult: RtmpsState | undefined;
    let lastUpdated = -1;
    unsubscribe = observer.subscribe((result) => {
      if (lifetime.aborted || writing || result.isFetching) return;
      if (result.isError) publish(null, false);
      else if (
        result.data &&
        (resetForm || result.data !== lastResult || result.dataUpdatedAt !== lastUpdated)
      ) {
        lastResult = result.data;
        lastUpdated = result.dataUpdatedAt;
        publish(result.data, resetForm);
        resetForm = false;
      }
    });
    resetAfterWrite = () => {
      resetForm = true;
    };
  }

  let resetAfterWrite = () => {};
  async function invalidate() {
    await client.cancelQueries({ queryKey });
    await client.invalidateQueries({ queryKey, refetchType: "none" });
  }

  async function update(body: RtmpsUpdate) {
    if (!write || lifetime.aborted || writing) return;
    const current = generation;
    writing = true;
    // Capture the explicit command in the function, not mutation variables.
    // Never retain a stream key in query data or replay a failed command.
    const mutation = client.getMutationCache().build(client, {
      mutationFn: () => write(body).then(() => undefined),
      retry: false,
      networkMode: "always",
    });
    try {
      await mutation.execute(undefined);
      if (current !== generation || lifetime.aborted) return;
      await invalidate();
      if (current !== generation || lifetime.aborted) return;
      resetAfterWrite();
    } finally {
      client.getMutationCache().remove(mutation);
      writing = false;
    }
    if (current === generation && !lifetime.aborted && unsubscribe) {
      await client.refetchQueries({ queryKey, type: "active" });
    }
  }

  return {
    read: () => client.fetchQuery(options),
    invalidate,
    watch,
    update,
    cancel: stop,
  };
}
