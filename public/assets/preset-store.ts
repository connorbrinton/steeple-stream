import { createStore } from "zustand/vanilla";
import type { BroadcastState, ControlPreset } from "./broadcast-state-query.js";

export interface PresetSnapshot {
  presets: ControlPreset[];
  cameraReady: boolean;
  pendingId: string | null;
  recentId: string | null;
  currentId: string | null;
  request: number;
}

export type PresetConfiguration = Pick<
  BroadcastState,
  "ptz" | "cameraReady" | "cameraControlSource" | "source"
>;

export function initialPresets(): PresetSnapshot {
  return {
    presets: [],
    cameraReady: false,
    pendingId: null,
    recentId: null,
    currentId: null,
    request: 0,
  };
}

export function createPresetStore() {
  const store = createStore<PresetSnapshot>(initialPresets);
  let signature = "";
  let currentPresetId: string | null = null;

  function configure(state: PresetConfiguration) {
    const ready =
      typeof state.cameraReady === "boolean"
        ? state.cameraReady
        : Boolean(
            state.cameraControlSource?.ndi?.sourceName ||
            (state.source?.type === "ndi" && state.source?.ndi?.sourceName),
          );
    const next = JSON.stringify([
      state.ptz.presets,
      ready,
      state.cameraControlSource || state.source,
    ]);
    if (next === signature) return false;
    signature = next;
    store.setState((previous) => ({
      presets: state.ptz.presets,
      cameraReady: ready,
      pendingId: null,
      recentId: null,
      currentId: currentPresetId,
      request: previous.request + 1,
    }));
    return true;
  }

  return {
    store,
    configure,
    begin(presetId: string) {
      const request = store.getState().request + 1;
      store.setState({ request, pendingId: presetId, recentId: null, currentId: null });
      return request;
    },
    isCurrent: (request: number) => store.getState().request === request,
    acknowledge(request: number, presetId: string) {
      if (store.getState().request !== request) return false;
      store.setState({ pendingId: null, recentId: presetId });
      return true;
    },
    finish(request: number, revealCurrent = false) {
      if (store.getState().request !== request) return false;
      store.setState({ pendingId: null, ...(revealCurrent ? { currentId: currentPresetId } : {}) });
      return true;
    },
    clearRecent(request: number) {
      if (store.getState().request === request) store.setState({ recentId: null });
    },
    current(presetId: string | null) {
      currentPresetId = presetId;
      store.setState({ currentId: store.getState().pendingId ? null : presetId });
    },
  };
}
