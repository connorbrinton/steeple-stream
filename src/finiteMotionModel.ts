export const motionAxes = ["pan", "tilt", "zoom"] as const;
export type MotionAxis = (typeof motionAxes)[number];

const parameters = {
  pan: { gain: 12.27, exponent: 1.335, lag: 0.29, braking: 19009 },
  tilt: { gain: 22.29, exponent: 0.73, lag: 0.095, braking: 8214 },
  zoom: { gain: 4023.1, exponent: 0, lag: 0.117, braking: 8626 },
} as const;

export function finiteAxisStep(
  axis: MotionAxis,
  position: number,
  velocity: number,
  target: number,
  speed: number,
  seconds: number,
) {
  const model = parameters[axis];
  const cap = model.gain * speed ** model.exponent;
  const rate = axis === "zoom" ? cap * Math.exp(-0.925 * (position / 16384 - 0.5)) : cap;
  const error = target - position;
  const requested =
    Math.sign(error) * Math.min(rate, Math.sqrt(2 * model.braking * Math.abs(error)));
  const updated = velocity + (requested - velocity) * (1 - Math.exp(-seconds / model.lag));
  const step = updated * seconds;
  return error * step > 0 && Math.abs(step) >= Math.abs(error)
    ? { position: target, velocity: 0 }
    : { position: position + step, velocity: updated };
}
