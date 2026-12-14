import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PtzPosition as Pose, PtzPreset } from "./domain.js";

type Photo = { reference: string; thumbnail: string };
type Entry = Photo & {
  id: string;
  number: number;
  pose: Pose;
  captured?: Pose;
  time?: number;
  automatic?: boolean;
  token?: string;
  focus?: number;
};
type History = { preset: string; time: number; epoch: string; status: string; correction?: number };
type Camera = {
  read: () => Promise<Pose>;
  focus: () => Promise<number>;
  move: (target: Pose) => Promise<void>;
  covers: (pose: Pose) => boolean;
  photo: () => Promise<Photo>;
};
function fail(message: string): never {
  throw Object.assign(new Error(message), { status: 409 });
}
function save(file: string, data: unknown) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}
function near(a: Pose, b: Pose) {
  return (
    Math.abs(a.pan - b.pan) <= 2 &&
    Math.abs(a.tilt - b.tilt) <= 2 &&
    Math.abs(a.zoom - b.zoom) <= 32
  );
}
export async function capturePhoto(url: string): Promise<Photo> {
  if (!/^rtsp:\/\/(127\.0\.0\.1|localhost):\d+\/[a-zA-Z0-9_-]+$/.test(url))
    fail("Local camera preview required.");
  const { stdout } = await promisify(execFile)(
    "python3",
    [path.join(import.meta.dirname, "../tools/visual/capture.py"), url],
    { timeout: 12000, maxBuffer: 8000000 },
  );
  const result = JSON.parse(stdout);
  if (result.error) fail(result.error);
  return result;
}
export class ReferenceCapture {
  active = false;
  message = "";
  private cancelled = false;
  private stopped = false;
  private pending: Entry[] = [];
  private approved: Entry[] = [];
  readonly file: string;
  constructor(
    private host: string,
    dir: string,
    seed: string | undefined,
    private optics: string,
    private pause: () => Promise<void> = () => delay(400),
  ) {
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "references-" + host + ".json");
    const source = existsSync(this.file) ? this.file : seed;
    if (source) {
      const library = JSON.parse(readFileSync(source, "utf8"));
      if (library.host === host) this.approved = library.references;
    }
    if (!existsSync(this.file)) save(this.file, { host, references: this.approved });
    if (existsSync(this.file + ".pending"))
      this.pending = JSON.parse(readFileSync(this.file + ".pending", "utf8"));
    this.pending = this.pending.filter((p) => !this.approved.some((a) => a.token === p.token));
  }
  assertInactive() {
    if (this.active) fail("Reference capture is running. Cancel it first.");
  }
  cancel(stop = false) {
    this.cancelled = true;
    this.stopped ||= stop;
  }
  private offset(presets: PtzPreset[], history: History[]) {
    const epoch = createHash("sha256")
      .update(readFileSync(this.file))
      .update(readFileSync(this.optics))
      .digest("hex");
    const cutoff = Date.now() - 3600000;
    const offsets: number[] = [];
    for (const a of this.approved) {
      const p = presets.find((item) => item.id === a.id && item.ndiPreset === a.number);
      if (a.automatic || !p?.position || !near(p.position, a.pose)) continue;
      const measurement = history.find(
        (h) => h.preset === a.id && h.time > cutoff && h.epoch === epoch && h.status === "accepted",
      );
      const value =
        measurement?.correction ??
        (a.captured &&
        a.time &&
        a.time > cutoff &&
        Math.abs(a.captured.tilt - a.pose.tilt) <= 4 &&
        Math.abs(a.captured.zoom - a.pose.zoom) <= 32
          ? a.captured.pan - a.pose.pan
          : undefined);
      if (value !== undefined) offsets.push(value);
    }
    if (
      offsets.length < 2 ||
      Math.max(...offsets) - Math.min(...offsets) > 5 ||
      offsets.some((x) => Math.abs(x) > 150)
    )
      return null;
    return Math.round(offsets.reduce((x, y) => x + y, 0) / offsets.length);
  }
  snapshot(presets: PtzPreset[], history: History[]) {
    return {
      active: this.active,
      message: this.message,
      offset: this.offset(presets, history),
      history: history.slice(0, 20),
      presets: presets.map((p) => {
        const match = (a: Entry) => a.id === p.id && a.number === p.ndiPreset;
        const a = this.approved.find(match),
          c = this.pending.find(match);
        return {
          id: p.id,
          name: p.name,
          approved: a?.thumbnail,
          candidate: c && {
            token: c.token,
            thumbnail: c.thumbnail,
            automatic: c.automatic,
            time: c.time,
            focus: c.focus,
          },
        };
      }),
    };
  }
  image(token: string) {
    return this.pending.find((p) => p.token === token)?.reference;
  }
  decide(token: string, approve: boolean, presets: PtzPreset[]) {
    this.assertInactive();
    const c = this.pending.find((item) => item.token === token);
    if (!c) fail("Candidate no longer exists.");
    if (approve) {
      const p = presets.find((item) => item.id === c.id && item.ndiPreset === c.number);
      if (!p?.position || !near(p.position, c.pose)) fail("Preset changed. Reject and recapture.");
      const references = [...this.approved.filter((a) => a.id !== c.id), c];
      save(this.file, { host: this.host, references });
      this.approved = references;
    }
    this.update(this.pending.filter((p) => p !== c));
    this.message = approve ? "Reference approved." : "Candidate rejected.";
  }
  private update(entries: Entry[]) {
    save(this.file + ".pending", entries);
    this.pending = entries;
  }
  start(id: string | null, presets: PtzPreset[], history: History[], camera: Camera) {
    this.assertInactive();
    const offset = id === null ? this.offset(presets, history) : 0;
    if (offset === null) fail("Two recent, agreeing manual or measured references are required.");
    const queue = presets.filter(
      (p) =>
        p.position &&
        !this.pending.some((c) => c.id === p.id) &&
        (id === null ? !this.approved.some((a) => a.id === p.id) : p.id === id),
    );
    if (!queue.length) fail("No eligible preset. Review pending photos first.");
    this.active = true;
    this.cancelled = this.stopped = false;
    this.message = "Checking camera…";
    return this.run(queue, id === null, offset, camera).finally(() => {
      this.active = false;
    });
  }
  private async run(queue: PtzPreset[], automatic: boolean, offset: number, camera: Camera) {
    let restore: Pose | undefined;
    const check = () => {
      if (this.cancelled) fail("Capture cancelled.");
    };
    try {
      const original = await camera.read();
      await this.pause();
      if (!near(original, await camera.read()) || !camera.covers(original))
        fail("Wait for a stable shot inside the calibrated range.");
      for (const p of queue) {
        check();
        const pose = p.position!;
        this.message = "Capturing " + p.name + "…";
        const target = { ...pose, pan: pose.pan + offset };
        if (automatic) {
          if (!camera.covers(target)) fail("Target outside calibrated range.");
          restore = original;
          await camera.move(target);
          check();
        }
        await this.pause();
        const captured = await camera.read();
        if (automatic && !near(target, captured)) fail("Camera missed the requested position.");
        if (!automatic && !near(original, captured)) fail("Camera moved before capture.");
        let focus = await camera.focus();
        for (let attempt = 0; ; attempt++) {
          await this.pause();
          check();
          if (!near(captured, await camera.read())) fail("Camera still moving.");
          const next = await camera.focus();
          if (Math.abs(focus - next) <= 32) break;
          if (attempt >= 7) fail("Autofocus did not settle.");
          focus = next;
        }
        const photo = await camera.photo();
        if (!near(captured, await camera.read()) || Math.abs(focus - (await camera.focus())) > 32)
          fail("Camera or focus changed during capture.");
        check();
        this.update([
          ...this.pending,
          {
            ...photo,
            id: p.id,
            number: p.ndiPreset,
            pose,
            captured,
            focus,
            automatic,
            time: Date.now(),
            token: randomUUID(),
          },
        ]);
      }
      this.message = "Capture complete. Review the proposed shots.";
    } catch (error) {
      this.message =
        error instanceof Error && "status" in error
          ? error.message
          : "Capture failed. Check camera feedback and preview.";
    } finally {
      if (restore && !this.stopped) {
        try {
          await camera.move(restore);
          if (!near(restore, await camera.read())) this.message += " Return position mismatch.";
        } catch {
          this.message += " Check the camera. Could not confirm return to starting shot.";
        }
      }
    }
  }
}
