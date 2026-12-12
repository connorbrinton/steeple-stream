export interface BroadcastControlsSnapshot {
  visible: boolean;
  sceneControls: boolean;
  mode: string;
  status: string;
  statusVisible: boolean;
  dotMode: string;
  details: string;
  units: Array<{ id: string; name: string }> | null;
  rtmpsStatus: string;
  rtmpsServer: string;
  rtmpsFormRevision: number;
}

export function initialBroadcastControls(): BroadcastControlsSnapshot {
  return {
    visible: false,
    sceneControls: false,
    mode: "",
    status: "Connecting…",
    statusVisible: true,
    dotMode: "",
    details: "",
    units: null,
    rtmpsStatus: "",
    rtmpsServer: "",
    rtmpsFormRevision: 0,
  };
}
