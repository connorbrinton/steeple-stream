import type { PtzPosition } from "./domain.js";
import { finiteAxisStep, motionAxes } from "./finiteMotionModel.js";
import {
  frameAreaDisagreement,
  screenFlowErrorSquared,
  timedFramingPath,
  type Frame,
  type FramingProjection,
} from "./framingPath.js";

type Speeds = readonly [number, number];
type Estimate = { pose: PtzPosition; velocity: PtzPosition; sigma: PtzPosition; ageMs: number };
const panSpeeds = [1, 3, 4, 5, 6, 7, 9, 12, 16, 20];
const tiltSpeeds = [1, 2, 3, 6];
const step = 0.05;
const interval = 350;

function neighbors(speeds: number[], speed: number) {
  const at = speeds.indexOf(speed);
  return at < 0 ? [speed] : speeds.slice(Math.max(0, at - 1), at + 2);
}

/** Bounded receding-horizon speed updates. All sends retain the final destination. */
export class FramingTracker {
  private reference: ReturnType<typeof timedFramingPath>;
  private nextUpdate: number;
  private updates = 0;

  constructor(
    private projection: FramingProjection,
    start: PtzPosition,
    velocity: PtzPosition,
    private target: PtzPosition,
    private startedAt: number,
    private duration: number,
  ) {
    const from = projection.project(start);
    const next = projection.project({
      pan: start.pan + step * velocity.pan,
      tilt: start.tilt + step * velocity.tilt,
      zoom: start.zoom + step * velocity.zoom,
    });
    const derivative: Frame = [
      (next[0] - from[0]) / step,
      (next[1] - from[1]) / step,
      (next[2] - from[2]) / step,
      (next[3] - from[3]) / step,
    ];
    this.reference = timedFramingPath(from, projection.project(target), duration, derivative);
    this.nextUpdate = startedAt + interval;
  }

  update(now: number, estimate: Estimate, current: Speeds): Speeds | null {
    const elapsed = (now - this.startedAt) / 1000;
    if (
      now < this.nextUpdate ||
      this.updates >= 6 ||
      elapsed >= this.duration - 0.25 ||
      estimate.ageMs >= 200 ||
      !this.projection.covers(estimate.pose) ||
      (Math.abs(estimate.pose.pan - this.target.pan) <= 12 &&
        Math.abs(estimate.pose.tilt - this.target.tilt) <= 12)
    )
      return null;
    // Avoid a new command when the predicted framing uncertainty is already large.
    const shape = this.projection.project(estimate.pose);
    const uncertainty = this.projection.project({
      pan: estimate.pose.pan + estimate.sigma.pan,
      tilt: estimate.pose.tilt + estimate.sigma.tilt,
      zoom: estimate.pose.zoom + estimate.sigma.zoom,
    });
    if (frameAreaDisagreement(uncertainty, shape) > 0.16) return null;

    this.nextUpdate = now + interval;
    const keep = this.forecast(elapsed, estimate, current, current);
    let best = keep.loss;
    let result: Speeds | null = null;
    for (const pan of neighbors(panSpeeds, current[0])) {
      for (const tilt of neighbors(tiltSpeeds, current[1])) {
        if (pan === current[0] && tilt === current[1]) continue;
        const trial = this.forecast(elapsed, estimate, current, [pan, tilt]);
        // Keep corrections from making the predicted arrival materially worse.
        if (trial.arrival > Math.max(this.duration + 0.25, keep.arrival + 0.1)) continue;
        if (trial.loss + 0.015 < best) {
          best = trial.loss;
          result = [pan, tilt];
        }
      }
    }
    if (result) this.updates++;
    return result;
  }

  private forecast(elapsed: number, state: Estimate, from: Speeds, to: Speeds) {
    const pose = { ...state.pose };
    const velocity = { ...state.velocity };
    let last = this.projection.project(pose);
    let lastReference = this.reference(last, elapsed).reference;
    let loss = 0;
    let steps = 0;
    let arrival = elapsed;
    const horizon = Math.max(this.duration + 1, elapsed + 1.25);
    for (let time = elapsed; time < horizon; time += step) {
      for (const [i, axis] of motionAxes.entries()) {
        const speed = axis === "zoom" ? 1 : (time - elapsed < step ? from : to)[i]!;
        const next = finiteAxisStep(
          axis,
          pose[axis],
          velocity[axis],
          this.target[axis],
          speed,
          step,
        );
        pose[axis] = next.position;
        velocity[axis] = next.velocity;
      }
      const at = time + step;
      if (
        Math.abs(pose.pan - this.target.pan) > 12 ||
        Math.abs(pose.tilt - this.target.tilt) > 12 ||
        Math.abs(pose.zoom - this.target.zoom) > 64
      )
        arrival = at;
      if (at - elapsed <= 1.25) {
        const frame = this.projection.project(pose);
        const desired = this.reference(frame, at).reference;
        loss +=
          frameAreaDisagreement(frame, desired) +
          (0.5 * Math.sqrt(screenFlowErrorSquared(last, frame, lastReference, desired))) / step;
        last = frame;
        lastReference = desired;
        steps++;
      }
    }
    return { loss: loss / steps, arrival };
  }
}
