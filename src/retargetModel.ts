import type { PtzPosition } from "./domain.js";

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

function forecast(
  pose: PtzPosition,
  velocity: PtzPosition,
  previous: PtzPosition,
  target: PtzPosition,
  schedule: readonly [number, number, number],
) {
  let arrival = 0;
  let acceleration = 0;
  let jerk = 0;
  for (const [i, axis] of axes.entries()) {
    const model = parameters[i]!;
    const launch = (i === 2 ? Math.max(0, schedule[2]) : Math.max(0, -schedule[2])) / 1000;
    const speed = i === 2 ? 1 : schedule[i]!;
    const cap = model.gain * speed ** model.exponent;
    let p = pose[axis],
      v = velocity[axis],
      a = 0;
    const lower = Math.min(p, previous[axis], target[axis]) - 16;
    const upper = Math.max(p, previous[axis], target[axis]) + 16;
    let lastOutside = 0;
    for (let t = 0; t < 9; t += dt) {
      const destination = t < launch ? previous[axis] : target[axis];
      const error = destination - p;
      const rate = i === 2 ? cap * Math.exp(-0.925 * (p / 16384 - 0.5)) : cap;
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
    }
    if (lastOutside > 8.9) return null;
    arrival = Math.max(arrival, lastOutside);
  }
  return { schedule, arrival, acceleration, jerk };
}

export function selectReplacement(
  pose: PtzPosition,
  velocity: PtzPosition,
  previous: PtzPosition,
  target: PtzPosition,
): readonly [number, number, number] {
  const choices = [];
  for (const pan of [6, 9, 12, 16, 20]) {
    for (const tilt of [3, 6]) {
      for (const offset of [-125, 50, 125]) {
        const choice = forecast(pose, velocity, previous, target, [pan, tilt, offset]);
        if (choice) choices.push(choice);
      }
    }
  }
  const fastest = Math.min(...choices.map((choice) => choice.arrival));
  return (
    choices
      .filter((choice) => choice.arrival <= fastest + 0.25)
      .toSorted(
        (a, b) => a.jerk - b.jerk || a.acceleration - b.acceleration || a.arrival - b.arrival,
      )[0]?.schedule ?? [12, 6, 50]
  );
}
