import type { PtzPosition, PtzPreset } from "./domain.js";
import { calibratedDestination } from "./finitePtz.js";

export function recallPan(value: string | undefined) {
  const units = Number(value);
  return Number.isInteger(units) && Math.abs(units) <= 150 ? units : 0;
}

export function recallDestination(preset: PtzPreset, units: number) {
  const target = calibratedDestination(preset);
  if (!target || !units) return target;
  return { ...target, pan: target.pan + units };
}

export function matchesReference(pose: PtzPosition, base: PtzPosition, units: number) {
  return (
    Math.abs(pose.pan - base.pan - units) <= 2 &&
    Math.abs(pose.tilt - base.tilt) <= 2 &&
    Math.abs(pose.zoom - base.zoom) <= 2
  );
}
