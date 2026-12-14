import type { RecallCommand } from "./api-client.js";
import {
  createPresetStore,
  type PresetConfiguration,
  type PresetSnapshot,
} from "./preset-store.js";

export function createPresetRecall(options: {
  lifetime: AbortSignal;
  recall: (command: RecallCommand) => Promise<unknown>;
  refresh: () => Promise<void>;
  publish?: (snapshot: PresetSnapshot) => void;
  model?: ReturnType<typeof createPresetStore>;
  coordinated: (enabled: boolean) => void;
  notify: (message: string) => void;
  storage: Pick<Storage, "getItem" | "setItem">;
  storageKey: string;
  fetch?: typeof fetch;
}) {
  const { lifetime, storage, storageKey } = options;
  const send = options.fetch ?? fetch;
  const model = options.model ?? createPresetStore();
  const unsubscribe = options.publish ? model.store.subscribe(options.publish) : undefined;
  let coordinatedRecall = false;
  let pending: { operationId: string; finish(error: string | null): void } | null = null;

  function configure(state: PresetConfiguration) {
    coordinatedRecall = state.ptz.coordinatedRecall === true;
    options.coordinated(coordinatedRecall);
    if (model.configure(state)) pending?.finish(null);
  }

  function update(state: PresetConfiguration) {
    if (lifetime.aborted) return;
    configure(state);
    try {
      const { presets, cameraReady } = model.store.getState();
      storage.setItem(
        storageKey,
        JSON.stringify({
          cameraReady,
          presets: presets.map(({ id, name, group, ndiPreset }) => ({
            id,
            name,
            group,
            ndiPreset,
          })),
        }),
      );
    } catch {
      // Storage may be unavailable; online controls still work.
    }
  }

  function restore() {
    if (lifetime.aborted) return;
    options.publish?.(model.store.getState());
    try {
      const snapshot = JSON.parse(storage.getItem(storageKey) || "null");
      if (!snapshot || !Array.isArray(snapshot.presets)) return;
      configure({
        ptz: { presets: snapshot.presets },
        cameraReady: snapshot.cameraReady === true,
      });
    } catch {
      // An absent or invalid snapshot should not interfere with startup.
    }
  }

  async function recallPreset(presetId: string, hasPosition = false) {
    if (lifetime.aborted) return;
    const request = model.begin(presetId);
    const smooth = hasPosition && coordinatedRecall;
    pending?.finish(null);
    if (smooth) {
      const operationId = crypto.randomUUID();
      const finish = (error: string | null) => {
        clearTimeout(timer);
        clearTimeout(statusTimer);
        if (pending?.operationId !== operationId) return;
        pending = null;
        if (lifetime.aborted || !model.finish(request, true)) return;
        if (error) options.notify(error);
      };
      let statusTimer: ReturnType<typeof setTimeout>;
      const checkResult = async () => {
        try {
          const response = await send(`/api/ptz/recall/${operationId}`, {
            cache: "no-store",
            signal: AbortSignal.any([lifetime, AbortSignal.timeout(2500)]),
          });
          if (response.status === 200) {
            const { error } = await response.json();
            finish(error);
          }
        } catch {
          // A transient status request failure can recover on the next check.
        } finally {
          if (!lifetime.aborted && pending?.operationId === operationId)
            statusTimer = setTimeout(() => void checkResult(), 2500);
        }
      };
      const timer = setTimeout(
        () => finish("Camera recall result was not received. Check the preview before retrying."),
        65000,
      );
      pending = { operationId, finish };
      statusTimer = setTimeout(() => void checkResult(), 6500);
      try {
        await options.recall({ presetId, mode: "smooth", operationId });
      } catch {
        finish(null);
      }
      return;
    }
    try {
      await options.recall({ presetId, mode: "native" });
      if (lifetime.aborted || !model.acknowledge(request, presetId)) return;
      void options.refresh().catch(console.error);
    } catch {
      if (!lifetime.aborted) model.finish(request);
    }
  }

  return {
    update,
    restore,
    recallPreset,
    clearRecent(request: number) {
      if (!lifetime.aborted) model.clearRecent(request);
    },
    current(presetId: string | null) {
      if (!lifetime.aborted) model.current(presetId);
    },
    result(operationId: string, error: string | null) {
      if (pending?.operationId === operationId) pending.finish(error);
    },
    dispose() {
      unsubscribe?.();
      pending?.finish(null);
    },
  };
}
