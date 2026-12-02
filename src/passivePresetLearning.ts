import type { PtzPosition, PtzPreset } from "./domain.js";
import {
  confirmSettledPreset,
  samePresetPosition,
  waitForPresetToSettle,
} from "./presetCaptureBatch.js";

type Observation = { origin: number; before: PtzPosition; position: PtzPosition };
type SettlingOptions = NonNullable<Parameters<typeof waitForPresetToSettle>[3]>;

export class PassivePresetLearning {
  private active: AbortController | null = null;
  private cameraKey = "";
  private last: { number: number; position: PtzPosition } | null = null;
  private candidates = new Map<number, Observation>();

  constructor(private options: SettlingOptions = {}) {}

  interrupt() {
    this.active?.abort();
    this.active = null;
    this.last = null;
  }

  begin() {
    this.active?.abort();
    this.active = new AbortController();
    return this.active.signal;
  }

  async prepare(
    cameraKey: string,
    presets: PtzPreset[],
    target: PtzPreset,
    read: () => Promise<PtzPosition>,
    signal: AbortSignal,
    save: (position: PtzPosition) => Promise<void>,
  ) {
    if (signal.aborted) return;
    if (cameraKey !== this.cameraKey) {
      this.cameraKey = cameraKey;
      this.candidates.clear();
      this.last = null;
    }
    if (target.position) return;
    const before = await read();
    if (signal.aborted) return;
    const known = new Set(
      presets
        .filter((preset) => preset.position && samePresetPosition(preset.position, before))
        .map((preset) => preset.ndiPreset),
    );
    if (this.last && samePresetPosition(this.last.position, before)) known.add(this.last.number);
    // A starting pose must uniquely identify a different previously settled preset.
    const origin = known.size === 1 ? [...known][0] : undefined;
    return async () => {
      const settled = await waitForPresetToSettle(read, before, signal, {
        retryReadErrors: true,
        ...this.options,
      });
      if (!settled.moved || samePresetPosition(before, settled.position)) return;
      const position = await confirmSettledPreset(read, settled.position, signal, this.options);
      this.last = { number: target.ndiPreset, position };
      if (origin === undefined || origin === target.ndiPreset) return;
      const first = this.candidates.get(target.ndiPreset);
      if (!first || !samePresetPosition(first.position, position)) {
        this.candidates.set(target.ndiPreset, { origin, before, position });
        return;
      }
      if (first.origin === origin || samePresetPosition(first.before, before)) return;
      await save(position);
      if (!signal.aborted) this.candidates.delete(target.ndiPreset);
    };
  }
}
