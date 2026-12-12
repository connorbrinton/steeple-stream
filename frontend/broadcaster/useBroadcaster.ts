import { useCallback, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { getUpdateAvailable, refreshApplication } from "../../public/assets/application-updates.ts";
import { initialBroadcastControls } from "../../public/assets/broadcast-controls-state.ts";
import { mountBroadcaster } from "../../public/assets/broadcaster.ts";
import { connection } from "../../public/assets/connection.ts";
import { installPreviewScrollFallback } from "../../public/assets/preview-scroll.ts";
import type { CameraPreviewController } from "./CameraPreview.tsx";
import type { PresetSnapshot } from "./CameraPresets.tsx";

const initialPresets: PresetSnapshot = {
  presets: [],
  cameraReady: false,
  pendingId: null,
  recentId: null,
  currentId: null,
  request: 0,
};

/** Own the broadcaster session and its view state for a single mounted page. */
export function useBroadcaster() {
  const controller = useRef<ReturnType<typeof mountBroadcaster> | null>(null);
  const [store] = useState(() =>
    createStore(() => ({ broadcast: initialBroadcastControls(), presets: initialPresets })),
  );
  const broadcast = useStore(store, (state) => state.broadcast);
  const presets = useStore(store, (state) => state.presets);
  const [refreshing, setRefreshing] = useState(false);
  const refreshPending = useRef(false);

  const mount = useCallback(
    (preview: CameraPreviewController) => {
      // The preview's layout effect runs before its parent's ref is attached on
      // initial mount. Resolve the stable page root from the mounted preview.
      const root = document.getElementById("broadcaster-page");
      if (!root) throw new Error("Broadcaster root is unavailable");
      const current = mountBroadcaster(
        root,
        preview,
        (nextPresets) => store.setState({ presets: nextPresets }),
        (nextBroadcast) => store.setState({ broadcast: nextBroadcast }),
      );
      controller.current = current;
      const disposeScroll = installPreviewScrollFallback();
      return () => {
        controller.current = null;
        current.dispose();
        disposeScroll?.();
      };
    },
    [store],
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
