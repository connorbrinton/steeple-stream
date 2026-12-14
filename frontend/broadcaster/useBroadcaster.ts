import { useCallback, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  checkForApplicationUpdate,
  clientCommit,
  getUpdateAvailable,
  refreshApplication,
} from "../../public/assets/application-updates.ts";
import { connection } from "../../public/assets/connection.ts";
import { createBroadcasterSession } from "../../public/assets/broadcaster-session.ts";
import { createCommandClient } from "../../public/assets/api-client.ts";
import { createPresetRecall } from "../../public/assets/preset-recall.ts";
import { initialPresets, createPresetStore } from "../../public/assets/preset-store.ts";
import {
  initialBroadcastControls,
  type BroadcastControlsSnapshot,
} from "../../public/assets/broadcast-controls-state.ts";
import { installFrameShot } from "../../public/assets/frame-shot.ts";
import { installManualCamera } from "../../public/assets/manual-camera.ts";
import { createRtmpsQuery } from "../../public/assets/rtmps-query.ts";
import {
  createBroadcastStateQueries,
  type BroadcastState,
} from "../../public/assets/broadcast-state-query.ts";

import { installPreviewScrollFallback } from "../../public/assets/preview-scroll.ts";
import type { CameraPreviewController } from "./CameraPreview.tsx";

function createBroadcastStore() {
  return createStore(initialBroadcastControls);
}

/** Compose one mounted preview's services; the hook owns their lifetime. */
function mountServices(
  root: ParentNode,
  preview: CameraPreviewController,
  broadcastStore: ReturnType<typeof createBroadcastStore>,
  presetModel: ReturnType<typeof createPresetStore>,
) {
  const signalController = new AbortController();
  const { signal } = signalController;
  const adminPreview = root.querySelector<HTMLElement>("#admin-preview")!;
  broadcastStore.setState(initialBroadcastControls(), true);
  const commands = createCommandClient({
    lifetime: signal,
    csrfToken: () => session.csrfToken(),
    notify: alert,
  });
  const rtmpsQuery = createRtmpsQuery(signal, commands.updateRtmps);

  function updateBroadcast(patch: Partial<BroadcastControlsSnapshot>) {
    if (signal.aborted) return;
    broadcastStore.setState(patch);
  }

  function watchRtmps() {
    if (signal.aborted || !session.isReady() || !broadcastStore.getState().visible) return;
    rtmpsQuery.watch((state, resetForm) => {
      if (signal.aborted || !session.isReady() || !broadcastStore.getState().visible) return;
      const patch: Partial<BroadcastControlsSnapshot> = {
        rtmpsStatus: state
          ? state.enabled
            ? "Destination saved · " +
              state.status +
              (state.lastError ? " · " + state.lastError : "")
            : "RTMPS disabled. Local broadcasting is unaffected."
          : "RTMPS status unavailable; check your connection.",
      };
      if (state && resetForm) {
        patch.rtmpsServer = state.serverUrl;
        patch.rtmpsFormRevision = broadcastStore.getState().rtmpsFormRevision + 1;
      }
      updateBroadcast(patch);
    });
  }

  async function saveRtmps(serverUrl: string, streamKey: string) {
    await rtmpsQuery.update({ serverUrl, streamKey }).catch((error) => {
      console.warn("Could not save RTMPS settings", error);
    });
  }

  async function disableRtmps() {
    await rtmpsQuery.update({ enabled: false }).catch((error) => {
      console.warn("Could not disable RTMPS", error);
    });
  }

  async function setMode(mode: "chapel" | "sacrament") {
    await commands.setMode(mode).then(refresh).catch(console.warn);
  }

  async function endBroadcast() {
    await commands.end().then(refresh).catch(console.warn);
  }

  const presetRecall = createPresetRecall({
    lifetime: signal,
    recall: commands.recall,
    refresh,
    model: presetModel,
    coordinated: (enabled) => preview.setCoordinatedRecall(enabled),
    notify: alert,
    storage: {
      getItem: (key) => localStorage.getItem(key),
      setItem: (key, value) => localStorage.setItem(key, value),
    },
    storageKey: `steeple:camera-presets:${location.pathname}`,
  });
  let manualSourceSignature = "";

  async function startBroadcast(unitId?: string) {
    try {
      const result = await commands.start(unitId);
      if (result.kind === "unit-selection-required") {
        updateBroadcast({ units: result.units });
        return;
      }
      updateBroadcast({ units: null });
      await refresh();
    } catch (error) {
      if (!signal.aborted) console.warn("Could not start broadcast", error);
    }
  }

  const stateQueries = createBroadcastStateQueries(signal, {
    state: (state) => {
      if (session.isReady()) renderState(state);
    },
    health: (health) => {
      if (session.isReady()) preview.updateHealth(health.ingest);
    },
    response: (response) => {
      if (session.redirectIfSignedOut(response)) throw new Error("Authentication required");
    },
  });

  async function refresh() {
    await stateQueries.refresh();
  }

  function renderState(state: BroadcastState) {
    if (signal.aborted) return;
    const controlSource = JSON.stringify(state.cameraControlSource || state.source);
    if (manualSourceSignature && controlSource !== manualSourceSignature)
      window.dispatchEvent(new Event("camera-source-changed"));
    manualSourceSignature = controlSource;
    const broadcast = state.broadcast;
    const capabilities = state.capabilities || {};
    const association = broadcast.association;
    const wasVisible = broadcastStore.getState().visible;
    updateBroadcast({
      visible: Boolean(capabilities.broadcastControls),
      sceneControls: Boolean(capabilities.sceneControls),
      mode: broadcast.mode,
      statusVisible: Boolean(capabilities.broadcastControls),
      dotMode: broadcast.status === "live" ? broadcast.mode : "",
      status: broadcast.status === "live" ? `${broadcast.mode} live` : broadcast.status,
      details: association ? `Unit: ${association.unitName}. Meeting: ${association.title}.` : "",
    });
    if (!wasVisible && broadcastStore.getState().visible) watchRtmps();
    if (wasVisible && !broadcastStore.getState().visible) rtmpsQuery.cancel();
    preview.updateState(state);
    presetRecall.update(state);
  }

  const session = createBroadcasterSession({
    connection,
    focusTarget: window,
    ready() {
      stateQueries.start();
      watchRtmps();
    },
    disconnected() {
      stateQueries.stop();
      rtmpsQuery.cancel();
      updateBroadcast({ status: "Disconnected · retrying", statusVisible: true });
      presetRecall.current(null);
    },
    readinessChanged(ready) {
      const dataset = document.documentElement.dataset;
      if (ready) dataset.controlSessionReady = "true";
      else {
        if (dataset.controlSessionReady === "true" && !signal.aborted)
          window.dispatchEvent(new Event("camera-connection-lost"));
        delete dataset.controlSessionReady;
      }
    },
    redirect() {
      const returnTo = encodeURIComponent(location.pathname + location.search);
      location.replace(`/auth/login?returnTo=${returnTo}`);
    },
    events: {
      state: stateQueries.stateEvent,
      health: stateQueries.healthEvent,
      version(commit) {
        if (commit !== clientCommit) checkForApplicationUpdate();
      },
      currentPreset: presetRecall.current,
      recallResult: presetRecall.result,
    },
  });

  presetRecall.restore();
  const disposeManual = installManualCamera(() => session.csrfToken());
  const disposeFrame = installFrameShot(adminPreview, () => session.csrfToken());
  session.start();

  return {
    recallPreset: presetRecall.recallPreset,
    clearRecent: presetRecall.clearRecent,
    startBroadcast,
    setMode,
    endBroadcast,
    saveRtmps,
    disableRtmps,
    cancelUnitSelection: () => updateBroadcast({ units: null }),
    dispose() {
      if (signal.aborted) return;
      signalController.abort();
      stateQueries.stop();
      rtmpsQuery.cancel();
      session.dispose();
      presetRecall.dispose();
      disposeManual?.();
      disposeFrame?.();
    },
  };
}

/** Own the broadcaster session and its view state for a single mounted page. */
export function useBroadcaster() {
  const controller = useRef<ReturnType<typeof mountServices> | null>(null);
  const [broadcastStore] = useState(createBroadcastStore);
  const [presetStore] = useState(() => createStore(initialPresets));
  const broadcast = useStore(broadcastStore);
  const presets = useStore(presetStore);
  const [refreshing, setRefreshing] = useState(false);
  const refreshPending = useRef(false);

  const mount = useCallback(
    (preview: CameraPreviewController) => {
      // The preview's layout effect runs before its parent's ref is attached on
      // initial mount. Resolve the stable page root from the mounted preview.
      const root = document.getElementById("broadcaster-page");
      if (!root) throw new Error("Broadcaster root is unavailable");
      const current = mountServices(root, preview, broadcastStore, createPresetStore(presetStore));
      controller.current = current;
      const disposeScroll = installPreviewScrollFallback();
      return () => {
        controller.current = null;
        current.dispose();
        disposeScroll?.();
      };
    },
    [broadcastStore, presetStore],
  );

  async function refresh() {
    if (!getUpdateAvailable() || refreshPending.current) return;
    refreshPending.current = true;
    // Release media and control requests before activating the replacement worker.
    connection.stop();
    flushSync(() => setRefreshing(true));
    const success = await refreshApplication();
    if (!success) {
      refreshPending.current = false;
      connection.start();
      setRefreshing(false);
      alert("The new version is not ready yet. Please try again.");
    }
  }

  return {
    mount,
    broadcast,
    presets,
    refreshing,
    refresh,
    recall: (id: string, hasPosition: boolean) =>
      void controller.current?.recallPreset(id, hasPosition),
    clearRecent: (request: number) => controller.current?.clearRecent(request),
    actions: {
      startBroadcast: (unitId?: string) => void controller.current?.startBroadcast(unitId),
      setMode: (mode: "chapel" | "sacrament") => void controller.current?.setMode(mode),
      endBroadcast: () => void controller.current?.endBroadcast(),
      saveRtmps: (serverUrl: string, streamKey: string) =>
        void controller.current?.saveRtmps(serverUrl, streamKey),
      disableRtmps: () => void controller.current?.disableRtmps(),
      cancelUnitSelection: () => controller.current?.cancelUnitSelection(),
    },
  };
}
