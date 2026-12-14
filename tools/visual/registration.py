"""Offline PTZ measurements. Positive pan correction aims farther right."""
from dataclasses import dataclass
import math

import cv2 as cv
import numpy as np


@dataclass(frozen=True)
class Measurement:
    pan_units: float
    spread_units: float
    inliers: int


def register(reference, frame, pose, calibration):
    """Match two settled views at the same reported pose, or abstain."""
    if frame.shape != reference.shape or min(frame.shape) < 128:
        return None
    height, width = frame.shape
    samples = calibration["zoomSamples"]
    if not samples[0]["zoom"] <= pose["zoom"] <= samples[-1]["zoom"]:
        return None
    relative_width = np.exp(np.interp(
        pose["zoom"], [s["zoom"] for s in samples], np.log([s["width"] for s in samples])
    ))
    focal = width * calibration["wideFocalLength"] / relative_width
    pitch = pose["tilt"] * calibration["tiltPerUnit"]

    def yaw(points):
        x, y = (points - [width / 2, height / 2]).T
        return np.arctan2(x, focal * math.cos(pitch) - y * math.sin(pitch))

    sift = cv.SIFT_create(nfeatures=4000)
    left, a = sift.detectAndCompute(reference, None)
    right, b = sift.detectAndCompute(frame, None)
    if min(len(left), len(right)) < 20:
        return None
    matcher = cv.BFMatcher()
    reverse = matcher.match(b, a)
    pairs = matcher.knnMatch(a, b, k=2)
    matches = [m for m, n in pairs if m.distance < 0.78 * n.distance and reverse[m.trainIdx].trainIdx == m.queryIdx]
    if len(matches) < 20:
        return None
    src = np.float32([left[m.queryIdx].pt for m in matches])
    dst = np.float32([right[m.trainIdx].pt for m in matches])
    transform, mask = cv.findHomography(src, dst, cv.RANSAC, width * 0.003)
    if transform is None:
        return None
    keep = mask.ravel().astype(bool)
    count = int(keep.sum())
    if count < max(20, len(matches) * 0.45):
        return None
    # Reject localized clusters, e.g. a moving person or a single chair.
    for points in (src[keep], dst[keep]):
        if cv.contourArea(cv.convexHull(points)) < width * height * 0.035:
            return None
    offsets = (yaw(dst[keep]) - yaw(src[keep])) / calibration["panPerUnit"]
    median = float(np.median(offsets))
    spread = float(1.4826 * np.median(np.abs(offsets - median)))
    if spread > 5 or abs(median) > 150:
        return None
    return Measurement(median, spread, count)


class PanBias:
    """Measurement-only scalar random-walk Kalman filter. One instance per camera/epoch."""

    def __init__(self, variance_per_hour):
        if not math.isfinite(variance_per_hour) or variance_per_hour < 0:
            raise ValueError("Expected nonnegative process variance")
        self.variance_per_hour = variance_per_hour
        self.mean = None
        self.variance = None
        self.last_hour = None

    def observe(self, hour, measurement, applied=0):
        if self.last_hour is not None and hour < self.last_hour:
            raise ValueError("Observations must be chronological")
        if self.mean is not None:
            self.variance += self.variance_per_hour * (hour - self.last_hour)
        self.last_hour = hour
        if measurement is None:
            return False
        # Restore the correction already applied before updating the absolute bias.
        observed = measurement.pan_units + applied
        noise = max(1, measurement.spread_units ** 2)
        if self.mean is None:
            self.mean, self.variance = observed, noise
            return True
        innovation = observed - self.mean
        total = self.variance + noise
        if innovation ** 2 > 16 * total:
            return False
        gain = self.variance / total
        self.mean += gain * innovation
        self.variance *= 1 - gain
        return True
