import type { PtzPosition } from "./domain.js";
import {
  canExploreZoomCruise,
  nextZoomCruiseCommand,
  type ZoomCruiseProfile,
} from "./zoomCruise.js";

export interface PtzVelocity {
  pan: number;
  tilt: number;
  zoom: number;
}

export interface AxisModel {
  positiveRate: number;
  negativeRate: number;
  deadZone: number;
  lagSeconds: number;
  delaySeconds: number;
  speedLimit: number;
}

export interface SmoothMotionOptions {
  target: PtzPosition;
  readPosition(): Promise<PtzPosition>;
  sendVelocity(velocity: PtzVelocity): Promise<void>;
  stop(): Promise<void>;
  signal: AbortSignal;
  sampleMs?: number;
  timeoutMs?: number;
  panPolarity?: number;
  tiltPolarity?: number;
  zoomPolarity?: number;
  zoomBraking?: Map<number, number>;
  axisModel?: Record<keyof PtzPosition, AxisModel>;
  zoomCruise?: {
    profile(direction: number): ZoomCruiseProfile;
    record(direction: number, speed: number | null): void;
  };
}

const axes = ["pan", "tilt", "zoom"] as const;
const tolerance: PtzPosition = { pan: 12, tilt: 12, zoom: 20 };
// The RL500 can travel more than 100 units in a single low-speed zoom pulse.
// Keep the braking target tight, and allow a settled error below half a percent
// of full travel before asking the lens to make another visible adjustment.
export const rl500PresetMatchTolerance: PtzPosition = { ...tolerance, zoom: 64 };
const stopped: PtzVelocity = { pan: 0, tilt: 0, zoom: 0 };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function synchronizedVelocity(
  start: PtzPosition,
  now: PtzPosition,
  target: PtzPosition,
  polarity: PtzVelocity = { pan: 1, tilt: 1, zoom: 1 },
): PtzVelocity {
  const moving = axes.filter((axis) => Math.abs(target[axis] - start[axis]) > tolerance[axis]);
  if (!moving.length) return { ...stopped };
  const progress = (axis: (typeof axes)[number]) =>
    (now[axis] - start[axis]) / (target[axis] - start[axis]);
  const unfinished = moving.filter((axis) => Math.abs(target[axis] - now[axis]) > tolerance[axis]);
  if (!unfinished.length) return { ...stopped };
  // Track the slowest axis: faster axes wait rather than pan away before zoom has caught up.
  const common = clamp(Math.min(...unfinished.map(progress)), 0, 1);
  const envelope = 0.16 + 0.84 * Math.sin(Math.PI * common);
  const command: PtzVelocity = { ...stopped };
  for (const axis of unfinished) {
    const distance = target[axis] - now[axis];
    const direction = Math.sign(distance) * Math.sign(polarity[axis]);
    // If the motor coasts past its destination, reverse slowly rather than
    // waiting forever for an impossible positive-progress target.
    if (progress(axis) > 1) {
      command[axis] = direction * 0.12;
      continue;
    }
    // Allow a small look-ahead so the slowest axis can keep moving.
    // An axis that outruns the slowest one receives a zero-speed command.
    const lag = common + 0.07 - progress(axis);
    const magnitude = Math.min(0.65, Math.max(0, lag * 5.5 * envelope));
    command[axis] = direction * magnitude;
  }
  return command;
}

export async function runSynchronizedMove(options: SmoothMotionOptions): Promise<void> {
  const {
    readPosition,
    sendVelocity,
    stop,
    signal,
    target,
    sampleMs = 140,
    timeoutMs = 45000,
    panPolarity = 1,
    tiltPolarity = 1,
    zoomPolarity = 1,
    zoomBraking,
    axisModel,
    zoomCruise,
  } = options;
  const start = await readPosition();
  const startedAt = performance.now();
  let last = start;
  const changedAt: PtzPosition = {
    pan: startedAt,
    tilt: startedAt,
    zoom: startedAt,
  };
  const polarity = { pan: panPolarity, tilt: tiltPolarity, zoom: zoomPolarity };
  let previousAt = startedAt;
  let zoomSpeed = 0;
  let zoomDirection = Math.sign(target.zoom - start.zoom);
  const cruiseDirection = zoomDirection;
  const cruiseProfile = axisModel && zoomCruise?.profile(cruiseDirection);
  const promotedCruise = cruiseProfile && cruiseProfile.command > 0.54 ? cruiseProfile : null;
  const trialCommand = cruiseProfile ? nextZoomCruiseCommand(cruiseProfile) : null;
  let trialAt: number | null = null;
  let trialSample: { at: number; position: number } | null = null;
  let trialSpeed: number | null = null;
  let trialEnded = false;
  let completed = false;
  let brake: { position: number; speed: number; at: number } | null = null;
  let correction = false;
  let correctionStartedAt = 0;
  let settledAnchor: PtzPosition | null = null;
  let settledSince = 0;
  const duration = axisModel
    ? Math.max(
        0.5,
        ...axes.map(
          (axis) =>
            Math.abs(target[axis] - start[axis]) /
            (axis === "zoom" && promotedCruise
              ? Math.max(promotedCruise.speed, axisModel[axis].speedLimit)
              : axisModel[axis].speedLimit),
        ),
      )
    : 0;
  try {
    while (true) {
      if (signal.aborted) throw new Error("Smooth camera movement was interrupted");
      const now = await readPosition();
      if (signal.aborted) throw new Error("Smooth camera movement was interrupted");
      const sampledAt = performance.now();
      const elapsed = sampledAt - startedAt;
      if (elapsed > timeoutMs)
        throw new Error("Smooth camera movement exceeded its safety timeout");
      const velocity = synchronizedVelocity(start, now, target, polarity);
      if (axisModel) {
        for (const axis of axes) {
          const model = axisModel[axis];
          const remaining = target[axis] - now[axis];
          const travel = target[axis] - start[axis];
          if (Math.abs(remaining) <= tolerance[axis] || Math.abs(travel) <= tolerance[axis])
            continue;
          const direction = Math.sign(remaining);
          const rate =
            axis === "zoom" && promotedCruise
              ? promotedCruise.speed / promotedCruise.command
              : direction > 0
                ? model.positiveRate
                : model.negativeRate;
          const ramp = clamp(elapsed / 350, 0.2, 1);
          const approachSeconds =
            model.delaySeconds + model.lagSeconds + (axis === "zoom" ? 0.33 : 0.18);
          const desiredSpeed = Math.min(
            (Math.abs(travel) / duration) * ramp,
            Math.abs(remaining) / approachSeconds,
          );
          velocity[axis] =
            direction *
            polarity[axis] *
            clamp(
              model.deadZone + desiredSpeed / rate,
              0.015,
              axis === "zoom" && promotedCruise ? promotedCruise.command : 0.88,
            );
        }
      }
      const dt = Math.max((sampledAt - previousAt) / 1000, 0.001);
      const measuredSpeed = (now.zoom - last.zoom) / dt;
      const speedWeight = axisModel ? 1 - Math.exp(-dt / 0.1) : 0.5;
      zoomSpeed += speedWeight * (measuredSpeed - zoomSpeed);
      previousAt = sampledAt;
      const remainingZoom = (target.zoom - now.zoom) * zoomDirection;
      const coastSeconds =
        zoomBraking?.get(zoomDirection) ??
        (axisModel
          ? axisModel.zoom.delaySeconds + axisModel.zoom.lagSeconds
          : zoomBraking
            ? 0.16
            : 0);
      const lookahead = axisModel ? Math.min(dt, 0.2) * 0.45 : 0;
      const stoppingDistance = Math.max(0, zoomSpeed * zoomDirection) * (coastSeconds + lookahead);
      // The wide-end limit already bounds travel. Predictive braking here can
      // strand zoom short of the stop and create an avoidable second pulse.
      const approachingWideLimit = axisModel && target.zoom === 0 && zoomDirection < 0;
      const brakeDistance = approachingWideLimit
        ? tolerance.zoom
        : Math.max(tolerance.zoom, stoppingDistance);
      if (
        !brake &&
        (remainingZoom <= brakeDistance ||
          (correction && sampledAt - correctionStartedAt >= (axisModel ? 110 : 350)))
      ) {
        brake = { position: now.zoom, speed: zoomSpeed, at: sampledAt };
      }
      if (brake) velocity.zoom = 0;
      else if (correction)
        velocity.zoom = zoomDirection * zoomPolarity * (axisModel ? 0.025 : 0.07);
      else if (velocity.zoom * zoomPolarity * zoomDirection < 0) velocity.zoom = 0;
      if (trialCommand !== null && !trialEnded && !brake && !correction) {
        const baselineCommand = cruiseProfile ? cruiseProfile.command : 0.54;
        const eligible =
          Math.abs(target.zoom - start.zoom) >= 10000 &&
          Math.abs(velocity.zoom) >= baselineCommand * 0.92 &&
          canExploreZoomCruise(remainingZoom, zoomSpeed * cruiseDirection, dt, coastSeconds);
        if (eligible) {
          trialAt ??= sampledAt;
          const heldMs = sampledAt - trialAt;
          if (heldMs >= 1000 && trialSample) {
            trialSpeed =
              ((now.zoom - trialSample.position) * cruiseDirection * 1000) /
              (sampledAt - trialSample.at);
            trialEnded = true;
          } else {
            if (heldMs >= 400) trialSample ??= { at: sampledAt, position: now.zoom };
            velocity.zoom = trialCommand * zoomPolarity * cruiseDirection;
          }
        } else if (trialAt !== null) {
          trialEnded = true;
        }
      }
      if (
        brake &&
        (["pan", "tilt"] as const).every(
          (axis) => Math.abs(target[axis] - now[axis]) <= tolerance[axis],
        )
      ) {
        velocity.pan = velocity.tilt = 0;
        if (!settledAnchor || axes.some((axis) => Math.abs(now[axis] - settledAnchor![axis]) > 2)) {
          settledAnchor = now;
          settledSince = sampledAt;
        }
        if (sampledAt - settledSince >= 450 && sampledAt - brake.at >= 450) {
          const coast = (now.zoom - brake.position) * zoomDirection;
          const speed = brake.speed * zoomDirection;
          if (!correction && zoomBraking && speed >= 40 && coast >= 0) {
            const observed = clamp(coast / speed, 0, 0.6);
            zoomBraking.set(zoomDirection, 0.75 * coastSeconds + 0.25 * observed);
          }
          const zoomTolerance = axisModel ? rl500PresetMatchTolerance.zoom : tolerance.zoom;
          if (Math.abs(target.zoom - now.zoom) <= zoomTolerance) {
            completed = true;
            return;
          }
          if (correction)
            throw new Error(`Camera settled at zoom ${now.zoom}; target was ${target.zoom}.`);
          correction = true;
          correctionStartedAt = sampledAt;
          zoomDirection = Math.sign(target.zoom - now.zoom);
          brake = null;
          settledAnchor = null;
          velocity.zoom = zoomDirection * zoomPolarity * (axisModel ? 0.025 : 0.07);
        }
      } else {
        settledAnchor = null;
      }
      for (const axis of axes) {
        if (Math.abs(now[axis] - last[axis]) > 1) changedAt[axis] = performance.now();
        const planned = Math.abs(target[axis] - start[axis]) > tolerance[axis];
        const away = (now[axis] - start[axis]) * Math.sign(target[axis] - start[axis]);
        if (planned && away < -2 * tolerance[axis])
          throw new Error("Camera feedback moved opposite the expected " + axis + " direction");
        if (Math.abs(velocity[axis]) > 0.12 && performance.now() - changedAt[axis] > 5000)
          throw new Error("Camera " + axis + " made no measurable progress");
      }
      last = now;
      await sendVelocity(velocity);
      await new Promise((resolve) => setTimeout(resolve, sampleMs));
    }
  } finally {
    // Always release motion, including transport failure, interruption, and timeout.
    await stop();
    if (trialSpeed !== null && !signal.aborted)
      zoomCruise?.record(cruiseDirection, completed && !correction ? trialSpeed : null);
  }
}
