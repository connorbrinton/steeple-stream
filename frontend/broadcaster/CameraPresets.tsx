export interface CameraPreset {
  id: string;
  name: string;
  group?: string;
  ndiPreset?: number;
  position?: unknown;
  thumbnail?: string;
}

export interface PresetFeedback {
  pendingId: string | null;
  recentId: string | null;
  currentId: string | null;
  request: number;
}

export interface PresetSnapshot extends PresetFeedback {
  presets: CameraPreset[];
  cameraReady: boolean;
}

export function CameraPresets({
  snapshot,
  recall,
  clearRecent,
}: {
  snapshot: PresetSnapshot;
  recall: (presetId: string, hasPosition: boolean) => void;
  clearRecent: (request: number) => void;
}) {
  const groups = new Map<string, CameraPreset[]>();
  for (const preset of snapshot.presets) {
    const group = preset.group || "Other";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(preset);
  }

  return (
    <>
      {Array.from(groups, ([group, presets]) => (
        <section key={group}>
          <h3>{group}</h3>
          <div className="controls">
            {presets.map((preset) => {
              const pending = snapshot.pendingId === preset.id;
              const recent = snapshot.recentId === preset.id;
              return (
                <button
                  key={preset.id}
                  className={`button${pending ? " preset-pending" : recent ? " preset-recent" : ""}`}
                  data-preset-id={preset.id}
                  disabled={!snapshot.cameraReady}
                  title={
                    snapshot.cameraReady
                      ? `Camera preset ${preset.ndiPreset}`
                      : "Camera control source is not configured"
                  }
                  aria-busy={pending || undefined}
                  aria-current={
                    !snapshot.pendingId && snapshot.currentId === preset.id ? true : undefined
                  }
                  onClick={() => recall(preset.id, Boolean(preset.position))}
                  onAnimationEnd={(event) => {
                    if (
                      recent &&
                      event.target === event.currentTarget &&
                      event.animationName.startsWith("preset-recent")
                    )
                      clearRecent(snapshot.request);
                  }}
                >
                  {preset.thumbnail && (
                    <img
                      key={preset.thumbnail}
                      src={preset.thumbnail}
                      alt=""
                      draggable={false}
                      onError={(event) => {
                        event.currentTarget.hidden = true;
                      }}
                    />
                  )}
                  {preset.name}
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </>
  );
}
