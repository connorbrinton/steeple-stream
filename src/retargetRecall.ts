import { setTimeout as sleep } from "node:timers/promises";
import type { PtzPosition } from "./domain.js";
import type { FramingProjection } from "./framingPath.js";
import { FinitePoseEstimator } from "./finitePoseEstimator.js";
import type { ViscaPositionSample } from "./viscaProbe.js";
import { FramingTracker } from "./framingTracker.js";
import { forecastRetarget, selectReplacement } from "./retargetModel.js";

type Result = "recalled" | "superseded" | null;
type Group = "pan-tilt" | "zoom";
type Active = { job: Job | null; task: Promise<void>; wake?: () => void };
type InitialSchedule = (
  start: PtzPosition,
  target: PtzPosition,
) => readonly [number, number, number] | null;
type Job = {
  initialSchedule: InitialSchedule;
  target: PtzPosition;
  finish(result: Result): void;
  fail(error: unknown): void;
};
export interface RetargetHardware {
  read(): Promise<PtzPosition>;
  readSample?(): Promise<ViscaPositionSample>;
  send(group: Group, target: PtzPosition, speeds: readonly [number, number]): Promise<void>;
  close(): void;
}

const axes = ["pan", "tilt", "zoom"] as const;
const near = (a: PtzPosition, b: PtzPosition) =>
  axes.every((axis) => Math.abs(a[axis] - b[axis]) <= 2);

/** One command and feedback owner. Superseded jobs can never publish arrival. */
export class RetargetRecall {
  private active: Active | null = null;

  constructor(
    private open: () => Promise<RetargetHardware>,
    private initialSchedule: InitialSchedule,
    private projection?: FramingProjection,
    private tracking = false,
  ) {}

  recall(target: PtzPosition, initialSchedule = this.initialSchedule): Promise<Result> {
    // A custom shot must start at the stationary pose it was composed from.
    if (this.active && initialSchedule !== this.initialSchedule) return Promise.resolve(null);
    let job!: Job;
    const promise = new Promise<Result>((finish, fail) => {
      job = { target, initialSchedule, finish, fail };
    });
    if (this.active) {
      this.active.job?.finish("superseded");
      this.active.job = job;
      this.active.wake?.();
    } else {
      const active: Active = { job, task: Promise.resolve() };
      this.active = active;
      active.task = this.run(active).finally(() => {
        if (this.active === active) this.active = null;
      });
    }
    return promise;
  }

  async interrupt() {
    const active = this.active;
    if (!active) return;
    active.job?.finish("superseded");
    active.job = null;
    active.wake?.();
    await active.task;
  }

  private async run(active: Active) {
    let hardware: RetargetHardware | undefined;
    try {
      hardware = await this.open();
      let prior: PtzPosition | null = null;
      let initial: PtzPosition | null = null;
      for (let attempt = 0; attempt < 8 && active.job; attempt++) {
        const sample = await hardware.read().catch(() => null);
        if (sample && prior && near(sample, prior)) {
          initial = sample;
          break;
        }
        prior = sample;
        await sleep(45);
      }
      if (!initial || !active.job) {
        active.job?.finish(null);
        return;
      }
      let pose = initial;
      const expected = { ...pose };
      let lastFeedback = performance.now();
      const estimator = hardware.readSample ? new FinitePoseEstimator(pose, lastFeedback) : null;
      let deadline = lastFeedback + 12000;
      let lastPacket = -Infinity;
      let dispatched: Job | null = null;
      let stable = 0;
      let sent = false;
      const min = { ...pose };
      const max = { ...pose };
      type Feedback = {
        pose: PtzPosition | null;
        sample?: ViscaPositionSample;
        began: number;
        at: number;
      };
      let pending: Promise<Feedback> | null = null;
      let queue: { group: Group; at: number }[] = [];
      let speeds: readonly [number, number] = [12, 6];
      let activeSpeeds = speeds;
      let velocity = { pan: 0, tilt: 0, zoom: 0 };
      let tracker: FramingTracker | null = null;
      while (performance.now() < deadline) {
        const time = performance.now();
        const job: Job | null = active.job;
        const prediction = sent ? estimator?.predict(time) : undefined;
        const fresh = time - lastFeedback < 250 && (!prediction || prediction.ageMs < 250);

        if (job !== dispatched && (!job || fresh)) {
          queue = [];
          tracker = null;
          stable = 0;
          dispatched = job;
          if (job) {
            const schedule = sent
              ? selectReplacement(
                  prediction?.pose ?? pose,
                  prediction?.velocity ?? velocity,
                  expected,
                  job.target,
                  activeSpeeds,
                  this.projection,
                )
              : job.initialSchedule(pose, job.target);
            if (!schedule) {
              job.finish(null);
              return;
            }
            if (this.tracking && estimator && this.projection) {
              const estimate = prediction ?? estimator.predict(time);
              if (
                this.projection.covers(estimate.pose) &&
                this.projection.covers(job.target) &&
                this.projection.covers(expected)
              ) {
                const forecast = forecastRetarget(
                  estimate.pose,
                  estimate.velocity,
                  expected,
                  job.target,
                  schedule,
                  activeSpeeds,
                );
                if (forecast && forecast.arrival >= 0.8)
                  tracker = new FramingTracker(
                    this.projection,
                    estimate.pose,
                    estimate.velocity,
                    job.target,
                    time,
                    forecast.arrival + 0.125,
                  );
              }
            }
            const [pan, tilt, offset] = schedule;
            speeds = [pan, tilt];
            deadline = time + 12000;
            const groups: Group[] = offset < 0 ? ["zoom", "pan-tilt"] : ["pan-tilt", "zoom"];
            queue = groups
              .filter((group) =>
                group === "zoom"
                  ? job.target.zoom !== expected.zoom
                  : job.target.pan !== expected.pan || job.target.tilt !== expected.tilt,
              )
              .map((group, index) => ({ group, at: time + index * Math.abs(offset) }));
          }
        }
        const next = queue[0];
        if (next && job && job === dispatched && fresh && time >= next.at) {
          const moving = next.group === "zoom" ? (["zoom"] as const) : (["pan", "tilt"] as const);
          for (const axis of moving) {
            min[axis] = Math.min(min[axis], job.target[axis]);
            max[axis] = Math.max(max[axis], job.target[axis]);
          }
          lastPacket = performance.now();
          await hardware.send(next.group, job.target, speeds);
          estimator?.sent(next.group, job.target, speeds, lastPacket);
          if (next.group === "pan-tilt") activeSpeeds = speeds;
          for (const axis of moving) expected[axis] = job.target[axis];
          queue.shift();
          sent = true;
          continue;
        }
        if (!next && fresh && prediction && job && job === dispatched && time - lastPacket >= 350) {
          const correction = tracker?.update(time, prediction, activeSpeeds);
          if (correction) {
            lastPacket = performance.now();
            await hardware.send("pan-tilt", job.target, correction);
            estimator?.sent("pan-tilt", job.target, correction, lastPacket);
            activeSpeeds = correction;
            stable = 0;
            continue;
          }
        }
        if (!job && !sent) return;
        if (!pending) {
          const began = performance.now();
          pending = hardware.readSample
            ? hardware.readSample().then(
                (sample) => ({ pose: sample.pose, sample, began, at: performance.now() }),
                () => ({ pose: null, began, at: performance.now() }),
              )
            : hardware
                .read()
                .catch(() => null)
                .then((value) => ({
                  pose: value,
                  began,
                  at: performance.now(),
                }));
        }
        const wake = new Promise<null>((resolve) => {
          active.wake = () => resolve(null);
        });
        const wait = fresh && next && next.at > time ? Math.min(45, next.at - time) : 45;
        const reading = await Promise.race([pending, wake, sleep(wait, null)]);
        delete active.wake;
        if (!reading) continue;
        pending = null;
        if (reading.sample)
          estimator?.observe(
            reading.sample.pose,
            reading.sample.sampledAt,
            reading.sample.uncertaintyMs,
          );
        if (reading.pose) {
          const dt = (reading.at - lastFeedback) / 1000;
          if (dt >= 0.025 && dt <= 0.4) {
            for (const axis of axes) {
              velocity[axis] =
                0.55 * velocity[axis] + (0.45 * (reading.pose[axis] - pose[axis])) / dt;
            }
          } else if (dt > 0.4) {
            velocity = { pan: 0, tilt: 0, zoom: 0 };
          }
          pose = reading.pose;
          lastFeedback = reading.at;
          if (axes.some((axis) => pose[axis] < min[axis] - 16 || pose[axis] > max[axis] + 16))
            throw new Error("Camera left the coordinated recall motion envelope");
        }
        stable =
          reading.pose &&
          reading.began >= lastPacket &&
          near(reading.pose, expected) &&
          !queue.length &&
          active.job === dispatched
            ? stable + 1
            : 0;
        if (stable >= 3) {
          active.job?.finish("recalled");
          return;
        }
        // Keep a single inquiry in flight and avoid hammering the camera.
        const spacing = new Promise<null>((resolve) => {
          active.wake = () => resolve(null);
        });
        await Promise.race([spacing, sleep(45)]);
        delete active.wake;
      }
      throw new Error("Could not verify coordinated recall. Check the preview.");
    } catch (error) {
      active.job?.fail(error);
    } finally {
      hardware?.close();
    }
  }
}
