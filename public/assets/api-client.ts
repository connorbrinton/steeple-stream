/** Shared read transport. Decoders define the portion of the API contract used by a feature. */
export async function readApi<T>(
  path: string,
  decode: (value: unknown) => T,
  signal: AbortSignal,
  onResponse?: (response: Response) => void,
): Promise<T> {
  const response = await fetch(path, {
    cache: "no-store",
    redirect: "manual",
    signal,
  });
  signal.throwIfAborted();
  onResponse?.(response);
  if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
  const value: unknown = await response.json();
  signal.throwIfAborted();
  return decode(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type RtmpsUpdate = { serverUrl: string; streamKey: string } | { enabled: false };
export type RecallCommand =
  | { presetId: string; mode: "native" }
  | { presetId: string; mode: "smooth"; operationId: string };

export interface UnitChoice {
  id: string;
  name: string;
}

export type StartResult =
  | { kind: "started" }
  | { kind: "unit-selection-required"; units: UnitChoice[] };
type CommandOutcome = "acknowledged" | "unknown";

class CommandError extends Error {
  constructor(
    message: string,
    readonly payload: unknown,
  ) {
    super(message);
  }
}

function unitChoices(value: unknown): UnitChoice[] | null {
  if (!isRecord(value) || value.code !== "unit-selection-required" || !Array.isArray(value.units))
    return null;
  const units: UnitChoice[] = [];
  for (const unit of value.units) {
    if (!isRecord(unit) || typeof unit.id !== "string" || typeof unit.name !== "string")
      return null;
    units.push({ id: unit.id, name: unit.name });
  }
  return units;
}

/** Explicit user commands are never queued or automatically retried. */
export function createCommandClient(options: {
  lifetime: AbortSignal;
  csrfToken: () => string;
  notify: (message: string) => void;
  fetch?: typeof fetch;
}) {
  const { lifetime, csrfToken, notify } = options;
  const send = options.fetch ?? fetch;

  async function command(
    path: string,
    body: object,
    method: "POST" | "PUT",
    allowUnknown = false,
    allowUnitSelection = false,
  ): Promise<CommandOutcome> {
    lifetime.throwIfAborted();
    const token = csrfToken();
    if (!token) {
      notify("Connecting to camera control. Check your connection and try again.");
      throw new Error("Not connected to camera control");
    }
    let response: Response;
    try {
      response = await send(path, {
        method,
        headers: { "content-type": "application/json", "x-steeple-csrf": token },
        body: JSON.stringify(body),
        signal: AbortSignal.any([lifetime, AbortSignal.timeout(5000)]),
      });
    } catch (error) {
      lifetime.throwIfAborted();
      if (allowUnknown) return "unknown";
      notify("Could not send the request. Check your connection and try again.");
      throw error;
    }
    lifetime.throwIfAborted();
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      lifetime.throwIfAborted();
      const message =
        isRecord(payload) && typeof payload.error === "string"
          ? payload.error
          : response.statusText || "Command rejected";
      if (!allowUnitSelection || !unitChoices(payload)) notify(message);
      throw new CommandError(message, payload);
    }
    // Successful response bodies are not used for UI state. The state query
    // and SSE remain authoritative, and credentials never enter a response cache.
    return "acknowledged";
  }

  return {
    async start(unitId?: string): Promise<StartResult> {
      try {
        await command("/api/broadcast/start", unitId ? { unitId } : {}, "POST", false, true);
        return { kind: "started" };
      } catch (error) {
        const units = error instanceof CommandError ? unitChoices(error.payload) : null;
        if (units) return { kind: "unit-selection-required", units };
        throw error;
      }
    },
    setMode: (mode: "chapel" | "sacrament") => command("/api/broadcast/mode", { mode }, "POST"),
    end: () => command("/api/broadcast/end", {}, "POST"),
    recall: (body: RecallCommand) =>
      command("/api/ptz/recall", body, "POST", body.mode === "smooth"),
    updateRtmps: (body: RtmpsUpdate) => command("/api/broadcast/rtmps", body, "PUT"),
  };
}
