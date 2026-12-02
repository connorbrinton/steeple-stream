import type { PtzPosition } from "./domain.js";
import {
  framingPath,
  timedFramingPath,
  type Frame,
  type FramingProjection,
} from "./framingPath.js";

const axes = ["pan", "tilt", "zoom"] as const;
// RL500 finite-move identification, fitted independently of retarget trials.
const parameters = [
  { gain: 12.27, exponent: 1.335, lag: 0.29, braking: 19009 },
  { gain: 22.29, exponent: 0.73, lag: 0.095, braking: 8214 },
  { gain: 4023.1, exponent: 0, lag: 0.117, braking: 8626 },
] as const;
const dt = 0.05;
const scale = [128, 128, 1024] as const;
const usable = [12, 12, 64] as const;

type Schedule = readonly [panSpeed: number, tiltSpeed: number, zoomOffsetMs: number];

// A shorter axis cannot earn credit by arriving early. The integral of
// remaining shared progress distinguishes a slow crawl from an eased move
// while the instantaneous spread limits how far any axis gets ahead.
export function sharedProgress(progress: readonly number[]) {
  const shared = Math.min(...progress);
  return { shared, gap: Math.max(...progress) - shared };
}

export function forecastRetarget(
  pose: PtzPosition,
  velocity: PtzPosition,
  previous: PtzPosition,
  target: PtzPosition,
  schedule: Schedule,
  activeSpeeds?: readonly [number, number],
  projection?: FramingProjection,
  referenceDuration?: number,
) {
  let arrival = 0;
  let acceleration = 0;
  let jerk = 0;
  const tracks: number[][] = [];
  const positions: number[][] = [];
  const changePanTilt = target.pan !== previous.pan || target.tilt !== previous.tilt;
  const changeZoom = target.zoom !== previous.zoom;
  for (const [i, axis] of axes.entries()) {
    const model = parameters[i]!;
    const both = changePanTilt && changeZoom;
    const launch = both
      ? (i === 2 ? Math.max(0, schedule[2]) : Math.max(0, -schedule[2])) / 1000
      : 0;
    const speed = i === 2 ? 1 : schedule[i]!;
    const cap = model.gain * speed ** model.exponent;
    const ongoingCap = i === 2 ? cap : model.gain * (activeSpeeds?.[i] ?? speed) ** model.exponent;
    let p = pose[axis],
      v = velocity[axis],
      a = 0;
    const lower = Math.min(p, previous[axis], target[axis]) - 16;
    const upper = Math.max(p, previous[axis], target[axis]) + 16;
    let lastOutside = 0;
    const travel = target[axis] - p;
    const progress: number[] = [];
    const position: number[] = [];
    for (let t = 0; t < 9; t += dt) {
      const ongoing = t < launch || !(i === 2 ? changeZoom : changePanTilt);
      const destination = ongoing ? previous[axis] : target[axis];
      const error = destination - p;
      const rate =
        i === 2 ? cap * Math.exp(-0.925 * (p / 16384 - 0.5)) : ongoing ? ongoingCap : cap;
      const requested =
        Math.sign(error) * Math.min(rate, Math.sqrt(2 * model.braking * Math.abs(error)));
      let updated = v + (requested - v) * (1 - Math.exp(-dt / model.lag));
      const step = updated * dt;
      if (error * step > 0 && Math.abs(step) >= Math.abs(error)) {
        p = destination;
        updated = 0;
      } else p += step;
      if (p < lower || p > upper) return null;
      const nextAcceleration = (updated - v) / (dt * scale[i]!);
      acceleration = Math.max(acceleration, Math.abs(nextAcceleration));
      jerk = Math.max(jerk, Math.abs(nextAcceleration - a) / dt);
      a = nextAcceleration;
      v = updated;
      if (Math.abs(p - target[axis]) > usable[i]!) lastOutside = t + dt;
      if (projection) position.push(p);
      if (Math.abs(travel) > usable[i]!)
        progress.push(Math.min(1, Math.max(0, (p - pose[axis]) / travel)));
    }
    if (lastOutside > 8.9) return null;
    arrival = Math.max(arrival, lastOutside);
    if (progress.length) tracks.push(progress);
    if (projection) positions.push(position);
  }
  let peakGap = 0;
  let cumulativeGap = 0;
  let incomplete = 0;
  for (let i = 0; i < (tracks[0]?.length ?? 0); i++) {
    const { shared, gap } = sharedProgress(tracks.map((track) => track[i]!));
    peakGap = Math.max(peakGap, gap);
    cumulativeGap += gap * dt;
    incomplete += (1 - shared) * dt;
  }
  let framing;
  if (projection) {
    const from = projection.project(pose);
    const to = projection.project(target);
    const geometry = framingPath(from, to);
    const extrapolated = projection.project({
      pan: pose.pan + dt * velocity.pan,
      tilt: pose.tilt + dt * velocity.tilt,
      zoom: pose.zoom + dt * velocity.zoom,
    });
    const frameVelocity: Frame = [
      (extrapolated[0] - from[0]) / dt,
      (extrapolated[1] - from[1]) / dt,
      (extrapolated[2] - from[2]) / dt,
      (extrapolated[3] - from[3]) / dt,
    ];
    const duration = Math.max(dt, referenceDuration ?? arrival);
    const timed = timedFramingPath(from, to, duration, frameVelocity);
    let peakEdgeError = 0;
    let peakVisibilityError = 0;
    let peakTimedError = 0;
    let sumSquared = 0;
    // Score through the same elapsed interval for each candidate on this move.
    // The extra half-second also scores schedules that arrive behind the reference.
    const count = Math.min(positions[0]!.length, Math.ceil((duration + 0.5) / dt));
    for (let i = 0; i < count; i++) {
      const sample = { pan: positions[0]![i]!, tilt: positions[1]![i]!, zoom: positions[2]![i]! };
      const frame = projection.project(sample);
      const { edgeError, visibilityError } = geometry(frame);
      const { peak, squared } = timed(frame, (i + 1) * dt);
      peakEdgeError = Math.max(peakEdgeError, edgeError);
      peakVisibilityError = Math.max(peakVisibilityError, visibilityError);
      peakTimedError = Math.max(peakTimedError, peak);
      sumSquared += squared;
    }
    framing = {
      peakEdgeError,
      peakVisibilityError,
      peakTimedError,
      rmsTimedError: Math.sqrt(sumSquared / count),
    };
  }
  return { schedule, arrival, acceleration, jerk, peakGap, cumulativeGap, incomplete, framing };
}

function cost(choice: NonNullable<ReturnType<typeof forecastRetarget>>) {
  return choice.incomplete + choice.cumulativeGap + 0.025 * Math.log1p(choice.jerk);
}

function framingCost(choice: NonNullable<ReturnType<typeof forecastRetarget>>) {
  const framing = choice.framing!;
  return framing.rmsTimedError + 0.5 * framing.peakTimedError;
}

export function selectReplacement(
  pose: PtzPosition,
  velocity: PtzPosition,
  previous: PtzPosition,
  target: PtzPosition,
  activeSpeeds?: readonly [number, number],
  projection?: FramingProjection,
): Schedule {
  const framing =
    projection?.covers(pose) && projection.covers(target) && projection.covers(previous)
      ? projection
      : undefined;
  const baseline = framing
    ? selectReplacement(pose, velocity, previous, target, activeSpeeds)
    : undefined;
  const baselineArrival = baseline
    ? forecastRetarget(pose, velocity, previous, target, baseline, activeSpeeds)?.arrival
    : undefined;
  const duration = baselineArrival === undefined ? undefined : baselineArrival + 0.125;
  const choices: NonNullable<ReturnType<typeof forecastRetarget>>[] = [];
  const offsets = framing ? [-125, -50, 50, 125] : [-250, -125, -50, 50, 125, 250];
  for (const pan of framing ? [1, 3, 4, 5, 6, 7, 9, 12, 16, 20] : [1, 3, 4, 5, 6, 9, 12, 16, 20]) {
    for (const tilt of [1, 2, 3, 6]) {
      for (const offset of offsets) {
        const choice = forecastRetarget(
          pose,
          velocity,
          previous,
          target,
          [pan, tilt, offset],
          activeSpeeds,
          framing,
          duration,
        );
        if (choice) choices.push(choice);
      }
    }
  }
  const fastest = Math.min(...choices.map((choice) => choice.arrival));
  const reasonable = choices.filter(
    (choice) => choice.arrival <= fastest + Math.max(0.5, fastest * 0.25),
  );
  if (framing) {
    const baselineForecast =
      baseline &&
      forecastRetarget(pose, velocity, previous, target, baseline, activeSpeeds, framing, duration);
    const alternatives = baselineForecast
      ? [
          ...reasonable.filter((choice) => choice.arrival <= baselineForecast.arrival + 0.25),
          baselineForecast,
        ]
      : reasonable;
    return (
      alternatives.toSorted(
        (a, b) =>
          framingCost(a) - framingCost(b) ||
          a.framing!.peakVisibilityError - b.framing!.peakVisibilityError ||
          a.jerk - b.jerk ||
          a.arrival - b.arrival,
      )[0]?.schedule ?? [12, 6, 50]
    );
  }
  const coordinated = reasonable.filter((choice) => choice.peakGap <= 0.25);
  const bestGap = Math.min(...reasonable.map((choice) => choice.peakGap));
  const candidates = coordinated.length
    ? coordinated
    : reasonable.filter((choice) => choice.peakGap <= bestGap + 0.02);
  return (
    candidates.toSorted((a, b) => {
      return (
        cost(a) - cost(b) ||
        a.jerk - b.jerk ||
        a.acceleration - b.acceleration ||
        a.arrival - b.arrival
      );
    })[0]?.schedule ?? [12, 6, 50]
  );
}
