import type { PtzPosition } from "./domain.js";
import { finiteAxisStep, motionAxes, type MotionAxis } from "./finiteMotionModel.js";

type Command = { effectiveAt: number; target: number; speed: number };
type State = {
  at: number;
  position: number;
  velocity: number;
  pp: number;
  pv: number;
  vv: number;
  command: Command;
};
type AxisHistory = { posterior: State; commands: Command[] };

const noise = {
  pan: { measurement: 4, acceleration: 800, delayMs: 45 },
  tilt: { measurement: 4, acceleration: 450, delayMs: 45 },
  zoom: { measurement: 140, acceleration: 3600, delayMs: 25 },
};

function propagate(axis: MotionAxis, state: State, at: number) {
  while (state.at < at) {
    const next = Math.min(at, state.at + 50);
    const dt = (next - state.at) / 1000;
    const step = (p: number, v: number) =>
      finiteAxisStep(axis, p, v, state.command.target, state.command.speed, dt);
    const nominal = step(state.position, state.velocity);
    // Local Jacobian of the same nonlinear dynamics used to plan finite moves.
    const p = step(state.position + 1, state.velocity);
    const v = step(state.position, state.velocity + 1);
    const a = p.position - nominal.position;
    const b = v.position - nominal.position;
    const c = p.velocity - nominal.velocity;
    const d = v.velocity - nominal.velocity;
    const q = noise[axis].acceleration ** 2;
    const { pp, pv, vv } = state;
    state.pp = a * a * pp + 2 * a * b * pv + b * b * vv + (q * dt ** 3) / 3;
    state.pv = a * c * pp + (a * d + b * c) * pv + b * d * vv + (q * dt ** 2) / 2;
    state.vv = c * c * pp + 2 * c * d * pv + d * d * vv + q * dt;
    Object.assign(state, nominal, { at: next });
  }
}

function predict(axis: MotionAxis, history: AxisHistory, at: number) {
  const state = { ...history.posterior };
  for (const cmd of history.commands) {
    if (cmd.effectiveAt > at) break;
    if (cmd.effectiveAt >= state.at) {
      propagate(axis, state, cmd.effectiveAt);
      state.command = cmd;
    }
  }
  propagate(axis, state, at);
  return state;
}

/** Encoder-state estimate at an arbitrary time on the command clock. */
export class FinitePoseEstimator {
  private history: Record<MotionAxis, AxisHistory>;

  constructor(initial: PtzPosition, at: number) {
    const state = (axis: MotionAxis): AxisHistory => ({
      posterior: {
        at,
        position: initial[axis],
        velocity: 0,
        pp: noise[axis].measurement ** 2,
        pv: 0,
        vv: 0,
        command: { effectiveAt: at, target: initial[axis], speed: 1 },
      },
      commands: [],
    });
    this.history = { pan: state("pan"), tilt: state("tilt"), zoom: state("zoom") };
  }

  sent(
    group: "pan-tilt" | "zoom",
    target: PtzPosition,
    speeds: readonly [number, number],
    at: number,
  ) {
    const axes = group === "zoom" ? (["zoom"] as const) : (["pan", "tilt"] as const);
    for (const axis of axes)
      this.history[axis].commands.push({
        effectiveAt: at + noise[axis].delayMs,
        target: target[axis],
        speed: axis === "zoom" ? 1 : axis === "pan" ? speeds[0] : speeds[1],
      });
  }

  observe(pose: PtzPosition, sampledAt: PtzPosition, uncertaintyMs?: PtzPosition) {
    for (const axis of motionAxes) {
      const at = sampledAt[axis];
      const history = this.history[axis];
      if (at <= history.posterior.at) continue;
      const state = predict(axis, history, at);
      const timingError = (state.velocity * (uncertaintyMs?.[axis] ?? 0)) / 1000;
      const variance = state.pp + noise[axis].measurement ** 2 + timingError ** 2;
      const kp = state.pp / variance;
      const kv = state.pv / variance;
      const residual = pose[axis] - state.position;
      state.position += kp * residual;
      state.velocity += kv * residual;
      state.vv = Math.max(0, state.vv - kv * state.pv);
      state.pv *= 1 - kp;
      state.pp *= 1 - kp;
      history.posterior = state;
      history.commands = history.commands.filter((cmd) => cmd.effectiveAt > at);
    }
  }

  predict(at: number) {
    const states = {
      pan: predict("pan", this.history.pan, at),
      tilt: predict("tilt", this.history.tilt, at),
      zoom: predict("zoom", this.history.zoom, at),
    };
    return {
      pose: { pan: states.pan.position, tilt: states.tilt.position, zoom: states.zoom.position },
      velocity: {
        pan: states.pan.velocity,
        tilt: states.tilt.velocity,
        zoom: states.zoom.velocity,
      },
      sigma: {
        pan: Math.sqrt(states.pan.pp),
        tilt: Math.sqrt(states.tilt.pp),
        zoom: Math.sqrt(states.zoom.pp),
      },
      ageMs: Math.max(...motionAxes.map((axis) => at - this.history[axis].posterior.at)),
    };
  }
}
