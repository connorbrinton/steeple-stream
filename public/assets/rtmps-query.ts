import { QueryClient } from "@tanstack/react-query";

export interface RtmpsState {
  enabled: boolean;
  serverUrl: string;
  status: string;
  lastError?: string | null;
}

export function createRtmpsQuery(lifetime: AbortSignal) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, networkMode: "always", gcTime: Infinity },
      mutations: { retry: false, networkMode: "always" },
    },
  });
  const queryKey = ["broadcast", "rtmps"] as const;
  const cancel = () => {
    void client.cancelQueries({ queryKey });
    client.removeQueries({ queryKey });
  };

  return {
    read: () =>
      client.fetchQuery({
        queryKey,
        staleTime: 0,
        queryFn: async ({ signal }): Promise<RtmpsState> => {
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
      }),
    async invalidate() {
      await client.cancelQueries({ queryKey });
      await client.invalidateQueries({ queryKey, refetchType: "none" });
    },
    cancel,
  };
}
