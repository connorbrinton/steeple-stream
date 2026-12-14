import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { PtzPosition } from "./domain.js";
import { readViscaPositionSample, type ViscaPositionSample } from "./viscaProbe.js";

const compress = promisify(gzip);
const now = () => Number(process.hrtime.bigint()) / 1e6;
const idleMs = 350;
const movingMs = 150;
const settleMs = 1400;
const chunkMs = 15_000;
type Values = (string | number | boolean | null)[];
type Row = [number, ...Values];
type Episode = { id: string; wallTime: string; start: number; part: number; rows: Row[] };
type Camera = {
  position?: PtzPosition;
  stable: number;
  lastRead: number;
  lastActivity: number;
  failures: number;
  recent: Row[];
  episode?: Episode;
  pending?: Promise<ViscaPositionSample>;
};

const samePosition = (a: PtzPosition, b: PtzPosition) =>
  a.pan === b.pan && a.tilt === b.tilt && a.zoom === b.zoom;

export class PtzTrace {
  private cameras = new Map<string, Camera>();
  private target: { host: string; port: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private saves = new Set<Promise<void>>();
  private lastWarning = -Infinity;

  constructor(
    private directory: string | null,
    private query: (
      ...args: Parameters<typeof readViscaPositionSample>
    ) => Promise<PtzPosition | ViscaPositionSample> = readViscaPositionSample,
    private isPaused: () => boolean = () => false,
  ) {}

  get enabled() {
    return this.directory !== null;
  }

  watch(host: string | null, port: number) {
    if (!this.enabled || this.closed) return;
    if (host === this.target?.host && port === this.target.port) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.target) {
      const old = this.cameras.get(this.target.host);
      if (old) this.finish(this.target.host, old);
    }
    this.target = host ? { host, port } : null;
    if (host) this.schedule(0);
  }

  lastActivity(host: string) {
    return this.cameras.get(host)?.lastActivity;
  }

  stablePosition(host: string): PtzPosition | null {
    const state = this.cameras.get(host);
    return state?.position && state.stable >= 2 && now() - state.lastRead < 1600
      ? state.position
      : null;
  }

  command(host: string, values: Values, at = now()) {
    if (!this.enabled || this.closed) return;
    const state = this.state(host);
    const wasIdle = !state.episode;
    state.lastActivity = now();
    this.add(host, state, [at, ...values], true);
    if (wasIdle && this.target?.host === host && this.timer) {
      clearTimeout(this.timer);
      this.schedule(0);
    }
  }

  async read(host: string, options: { port?: number; timeoutMs?: number }): Promise<PtzPosition> {
    return (await this.readSample(host, options)).pose;
  }

  readSample(
    host: string,
    options: { port?: number; timeoutMs?: number },
  ): Promise<ViscaPositionSample> {
    const query = async () => {
      const started = performance.now();
      const result = await this.query(host, options);
      if ("pose" in result) return result;
      const end = performance.now();
      const middle = (started + end) / 2;
      const radius = (end - started) / 2;
      return {
        pose: result,
        sampledAt: { pan: middle, tilt: middle, zoom: middle },
        uncertaintyMs: { pan: radius, tilt: radius, zoom: radius },
      };
    };
    if (!this.enabled || this.closed) return query();
    const state = this.state(host);
    if (state.pending) return state.pending;
    const started = now();
    const promise = query()
      .then((sample) => {
        if (this.closed) return sample;
        const position = sample.pose;
        const ended = now();
        const changed = !!state.position && !samePosition(state.position, position);
        state.stable = changed ? 1 : state.stable + 1;
        state.position = position;
        state.lastRead = ended;
        state.failures = 0;
        if (changed) state.lastActivity = ended;
        this.add(
          host,
          state,
          [ended, "position", started, position.pan, position.tilt, position.zoom],
          changed,
        );
        return sample;
      })
      .catch((error: unknown) => {
        if (!this.closed) {
          state.failures++;
          state.stable = 0;
          this.add(host, state, [now(), "read-failed", started], false);
        }
        throw error;
      })
      .finally(() => {
        state.pending = undefined;
      });
    state.pending = promise;
    return promise;
  }

  async close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const [host, state] of this.cameras) this.finish(host, state);
    await Promise.all(this.saves);
  }

  private state(host: string) {
    let state = this.cameras.get(host);
    if (!state) {
      state = { stable: 0, lastRead: -Infinity, lastActivity: -Infinity, failures: 0, recent: [] };
      this.cameras.set(host, state);
    }
    return state;
  }

  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, delay).unref();
  }

  private async poll() {
    const target = this.target;
    if (!target || this.closed) return;
    const state = this.state(target.host);
    if (!this.isPaused() && now() - state.lastRead >= movingMs)
      await this.read(target.host, { port: target.port, timeoutMs: 220 }).catch(() => {});
    if (state.episode && now() - state.lastActivity >= settleMs) this.finish(target.host, state);
    if (this.target !== target || this.closed) return;
    const delay = state.failures >= 3 ? 2000 : state.episode ? movingMs : idleMs;
    this.schedule(delay);
  }

  private add(host: string, state: Camera, row: Row, activity: boolean) {
    if (!state.episode && activity) {
      state.episode = {
        id: randomUUID(),
        wallTime: new Date().toISOString(),
        start: state.recent[0]?.[0] ?? row[0],
        part: 0,
        rows: [...state.recent],
      };
    }
    const episode = state.episode;
    if (episode) {
      episode.rows.push(row);
      if (episode.rows.length >= 2048 || row[0] - episode.rows[0]![0] >= chunkMs)
        this.flush(host, episode);
    }
    state.recent.push(row);
    if (state.recent.length > 8) state.recent.shift();
  }

  private finish(host: string, state: Camera) {
    if (!state.episode) return;
    this.flush(host, state.episode);
    state.episode = undefined;
  }

  private flush(host: string, episode: Episode) {
    if (!episode.rows.length || !this.directory) return;
    const rows = episode.rows;
    episode.rows = [];
    const part = episode.part++;
    if (this.saves.size >= 8) {
      this.warn(new Error("PTZ trace writer is backed up"));
      return;
    }
    const directory = this.directory;
    const file = path.join(directory, `${episode.id}-${part}.json.gz`);
    const temp = file + ".tmp";
    const camera = createHash("sha256").update(host).digest("hex").slice(0, 16);
    const payload = {
      version: 1,
      camera,
      episode: episode.id,
      part,
      startedAt: episode.wallTime,
      monotonicBaseMs: episode.start,
      rows: rows.map(([time, ...values]) => [
        Math.round((time - episode.start) * 1000) / 1000,
        ...values,
      ]),
    };
    const save = (async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(temp, await compress(JSON.stringify(payload)), { mode: 0o600 });
      await rename(temp, file);
    })()
      .catch(async (error: unknown) => {
        await rm(temp, { force: true }).catch(() => {});
        this.warn(error);
      })
      .finally(() => {
        this.saves.delete(save);
      });
    this.saves.add(save);
  }

  private warn(error: unknown) {
    if (now() - this.lastWarning < 60_000) return;
    this.lastWarning = now();
    console.warn("Could not persist PTZ movement trace", error);
  }
}
