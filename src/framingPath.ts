import type { PtzPosition } from "./domain.js";

export type Frame = readonly [left: number, right: number, top: number, bottom: number];
type ZoomSample = { zoom: number; width: number };
export interface FramingCalibration {
  panPerUnit: number;
  tiltPerUnit: number;
  aspectRatio: number;
  zoomSamples: ZoomSample[];
  /** Wide-view focal length in the same reference-width units as zoomSamples. */
  wideFocalLength?: number;
  panRange?: readonly [min: number, max: number];
  tiltRange?: readonly [min: number, max: number];
  reframePanRange?: readonly [min: number, max: number];
  reframeTiltRange?: readonly [min: number, max: number];
}

function interpolate(a: number, b: number, progress: number) {
  return a + (b - a) * progress;
}

export class FramingProjection {
  constructor(private calibration: FramingCalibration) {
    const { panPerUnit, tiltPerUnit, aspectRatio, zoomSamples } = calibration;
    if (
      !Number.isFinite(panPerUnit) ||
      panPerUnit === 0 ||
      !Number.isFinite(tiltPerUnit) ||
      tiltPerUnit === 0 ||
      !Number.isFinite(aspectRatio) ||
      aspectRatio <= 0 ||
      (calibration.wideFocalLength !== undefined &&
        (!Number.isFinite(calibration.wideFocalLength) || calibration.wideFocalLength <= 0)) ||
      [calibration.panRange, calibration.tiltRange].some(
        (range) =>
          range && (range.length !== 2 || !range.every(Number.isFinite) || range[0] > range[1]),
      ) ||
      zoomSamples.length < 2 ||
      zoomSamples.some((sample, i) => {
        const prior = zoomSamples[i - 1];
        return (
          !Number.isFinite(sample.zoom) ||
          !Number.isFinite(sample.width) ||
          sample.width <= 0 ||
          (!!prior && (sample.zoom <= prior.zoom || sample.width >= prior.width))
        );
      })
    )
      throw new Error("Invalid camera framing calibration");
  }

  project(pose: PtzPosition): Frame {
    const { panPerUnit, tiltPerUnit, aspectRatio, zoomSamples } = this.calibration;
    const linearHalfWidth = this.interpolateZoom(pose.zoom, zoomSamples) / 2;
    const focalLength = this.calibration.wideFocalLength;
    const halfWidth = focalLength ? Math.atan(linearHalfWidth / focalLength) : linearHalfWidth;
    const halfHeight = focalLength
      ? Math.atan(linearHalfWidth / (focalLength * aspectRatio))
      : halfWidth / aspectRatio;
    const x = pose.pan * panPerUnit;
    const y = pose.tilt * tiltPerUnit;
    return [x - halfWidth, x + halfWidth, y - halfHeight, y + halfHeight];
  }

  poseAt(frame: Frame): PtzPosition {
    const [left, right, top, bottom] = frame;
    const { panPerUnit, tiltPerUnit, zoomSamples } = this.calibration;
    const focalLength = this.calibration.wideFocalLength;
    const width = focalLength ? 2 * focalLength * Math.tan((right - left) / 2) : right - left;
    const logWidth = Math.log(width);
    const index = zoomSamples.findIndex((sample) => Math.log(sample.width) <= logWidth);
    const last = zoomSamples.at(-1)!;
    const first = zoomSamples[0]!;
    const high = zoomSamples[index];
    const low = zoomSamples[index - 1];
    const zoom =
      high && low
        ? interpolate(
            low.zoom,
            high.zoom,
            (logWidth - Math.log(low.width)) / Math.log(high.width / low.width),
          )
        : index === 0
          ? first.zoom
          : last.zoom;
    return {
      pan: (left + right) / (2 * panPerUnit),
      tilt: (top + bottom) / (2 * tiltPerUnit),
      zoom,
    };
  }

  covers(pose: PtzPosition) {
    const samples = this.calibration.zoomSamples;
    const { panRange, tiltRange } = this.calibration;
    return (
      pose.zoom >= samples[0]!.zoom &&
      pose.zoom <= samples.at(-1)!.zoom &&
      (!panRange || (pose.pan >= panRange[0] && pose.pan <= panRange[1])) &&
      (!tiltRange || (pose.tilt >= tiltRange[0] && pose.tilt <= tiltRange[1]))
    );
  }

  private interpolateZoom(zoom: number, samples: ZoomSample[]) {
    const index = samples.findIndex((sample) => sample.zoom >= zoom);
    const high = samples[index];
    const low = samples[index - 1];
    if (!high) return samples.at(-1)!.width;
    if (!low) return high.width;
    const ratio = (zoom - low.zoom) / (high.zoom - low.zoom);
    return low.width * Math.exp(Math.log(high.width / low.width) * ratio);
  }
}

export function interpolateFrame(from: Frame, to: Frame, progress: number): Frame {
  return [
    interpolate(from[0], to[0], progress),
    interpolate(from[1], to[1], progress),
    interpolate(from[2], to[2], progress),
    interpolate(from[3], to[3], progress),
  ];
}

export function easedProgress(phase: number) {
  const t = Math.min(1, Math.max(0, phase));
  return t ** 3 * (10 - 15 * t + 6 * t ** 2);
}

export function easedFrame(from: Frame, to: Frame, phase: number): Frame {
  return interpolateFrame(from, to, easedProgress(phase));
}

/** Symmetric difference normalized by the desired shot, for equal weighting in time. */
export function frameAreaDisagreement(actual: Frame, desired: Frame): number {
  const intersection =
    Math.max(0, Math.min(actual[1], desired[1]) - Math.max(actual[0], desired[0])) *
    Math.max(0, Math.min(actual[3], desired[3]) - Math.max(actual[2], desired[2]));
  const actualArea = (actual[1] - actual[0]) * (actual[3] - actual[2]);
  const desiredArea = (desired[1] - desired[0]) * (desired[3] - desired[2]);
  return Math.max(0, (actualArea + desiredArea - 2 * intersection) / desiredArea);
}

/** Mean squared optical-flow difference over a normalized image for the
 * affine crop model. Pan/tilt supply translation and zoom supplies scale. */
export function screenFlowErrorSquared(
  previous: Frame,
  actual: Frame,
  desiredPrevious: Frame,
  desired: Frame,
) {
  let error = 0;
  for (const i of [0, 2]) {
    const extent = actual[i + 1]! - actual[i]!;
    const desiredExtent = desired[i + 1]! - desired[i]!;
    const translation =
      ((previous[i]! + previous[i + 1]!) / 2 - (actual[i]! + actual[i + 1]!) / 2) / extent;
    const desiredTranslation =
      ((desiredPrevious[i]! + desiredPrevious[i + 1]!) / 2 - (desired[i]! + desired[i + 1]!) / 2) /
      desiredExtent;
    const scale = (previous[i + 1]! - previous[i]!) / extent;
    const desiredScale = (desiredPrevious[i + 1]! - desiredPrevious[i]!) / desiredExtent;
    // Uniform coordinates centered at zero have mean zero and variance 1/12.
    error += (translation - desiredTranslation) ** 2 + (scale - desiredScale) ** 2 / 12;
  }
  return error;
}

/** One clock for every candidate. A redirect keeps the initial velocity
 * component along the new framing path and eases to rest at the destination. */
export function timedFramingPath(from: Frame, to: Frame, duration: number, frameVelocity?: Frame) {
  const width = Math.max(from[1] - from[0], to[1] - to[0]);
  const height = Math.max(from[3] - from[2], to[3] - to[2]);
  const scale = [width, width, height, height];
  const delta = to.map((edge, i) => (edge - from[i]!) / scale[i]!);
  const distance = delta.reduce((sum, edge) => sum + edge ** 2, 0);
  const along =
    frameVelocity?.reduce((sum, speed, i) => sum + (speed * delta[i]!) / scale[i]!, 0) ?? 0;
  const slope = distance ? Math.max(-0.35, Math.min(1.5, (duration * along) / distance)) : 0;
  return (frame: Frame, seconds: number) => {
    const t = Math.min(1, Math.max(0, seconds / duration));
    const progress = easedProgress(t) + slope * t * (1 - t) ** 3 * (1 + 3 * t);
    const reference = interpolateFrame(from, to, progress);
    const errors = frame.map((edge, i) => (edge - reference[i]!) / scale[i]!);
    return {
      reference,
      peak: Math.max(...errors.map(Math.abs)),
      squared: errors.reduce((sum, error) => sum + error ** 2, 0) / errors.length,
    };
  };
}

/** Score the nearest point on the box path independently of travel speed. */
export function framingPath(from: Frame, to: Frame) {
  const change = to.map((edge, i) => edge - from[i]!);
  const distance = change.reduce((sum, edge) => sum + edge ** 2, 0);
  const width = from[1] - from[0];
  const height = from[3] - from[2];
  const x = (to[0] + to[1]) / 2;
  const y = (to[2] + to[3]) / 2;
  const keepCenterVisible = x >= from[0] && x <= from[1] && y >= from[2] && y <= from[3];
  return (frame: Frame) => {
    const along = frame.reduce((sum, edge, i) => sum + (edge - from[i]!) * change[i]!, 0);
    const progress = distance ? Math.max(0, Math.min(1, along / distance)) : 1;
    const intended = interpolateFrame(from, to, progress);
    const edgeError = Math.max(
      Math.abs(frame[0] - intended[0]) / width,
      Math.abs(frame[1] - intended[1]) / width,
      Math.abs(frame[2] - intended[2]) / height,
      Math.abs(frame[3] - intended[3]) / height,
    );
    const visibilityError = keepCenterVisible
      ? Math.max(
          0,
          (frame[0] - x) / width,
          (x - frame[1]) / width,
          (frame[2] - y) / height,
          (y - frame[3]) / height,
        )
      : 0;
    return { progress, edgeError, visibilityError };
  };
}
