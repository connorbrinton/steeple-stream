import { useCallback, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<ReturnType<typeof mountBroadcaster> | null>(null);
  const [broadcast, setBroadcast] = useState(initialBroadcastControls);
  const [presets, setPresets] = useState(initialPresets);
  const [refreshing, setRefreshing] = useState(false);
  const refreshPending = useRef(false);

  const mount = useCallback((preview: CameraPreviewController) => {
    const current = mountBroadcaster(host.current!, preview, setPresets, setBroadcast);
    controller.current = current;
    const disposeScroll = installPreviewScrollFallback();
    return () => {
      controller.current = null;
      current.dispose();
      disposeScroll?.();
    };
  }, []);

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
    host,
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
