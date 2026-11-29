#!/usr/bin/env python3
"""Fit a delayed first-order PTZ velocity model from Steeple Stream JSONL traces."""

import argparse
import json
from collections import defaultdict

import numpy as np
from scipy.optimize import least_squares
from scipy.signal import lfilter


STEP = 0.02


def read_moves(path):
    grouped = defaultdict(list)
    with open(path, encoding="utf-8") as source:
        for line in source:
            event = json.loads(line)
            grouped[event["owner"]].append(event)
    for events in grouped.values():
        if any(event["event"] == "ptz-stop-dispatched" for event in events):
            yield events


def samples(events, axis):
    position = [e for e in events if e["event"] == "ptz-position"]
    commands = [e for e in events if e["event"] == "ptz-velocity-dispatched"]
    if len(position) < 8 or not commands:
        return None
    origin = position[0]["atMs"]
    t = np.array([(e["atMs"] - origin) / 1000 for e in position])
    q = np.array([e["value"][axis] for e in position])
    if np.ptp(q) < 10:
        return None
    command_t = np.array([(e["atMs"] - origin) / 1000 for e in commands])
    command = np.array([e["value"][axis] for e in commands])
    grid = np.arange(0, t[-1] + STEP, STEP)
    return t, q, command_t, command, grid


def model_velocity(parameters, sample):
    positive, negative, dead_zone, lag, delay, speed_limit = parameters
    _, _, time, command, grid = sample
    # Interpolate the applied command grid so delay is differentiable when fitting.
    held = command[np.maximum(0, np.searchsorted(time, grid, side="right") - 1)]
    held[grid < time[0]] = 0
    u = np.interp(grid - delay, grid, held, left=0)
    speed = np.sign(u) * np.maximum(np.abs(u) - dead_zone, 0)
    speed *= np.where(u >= 0, positive, negative)
    speed = np.clip(speed, -speed_limit, speed_limit)
    decay = np.exp(-STEP / lag)
    return lfilter([1 - decay], [1, -decay], speed)


def velocity_errors(parameters, sample):
    t, position, _, _, grid = sample
    predicted = np.interp(t, grid, np.cumsum(model_velocity(parameters, sample)) * STEP)
    dt = np.diff(t)
    usable = (dt >= 0.04) & (dt <= 0.5)
    return (np.diff(predicted)[usable] - np.diff(position)[usable]) / dt[usable]


def fit(moves, axis, rate):
    data = [sample for move in moves if (sample := samples(move, axis)) is not None]
    if len(data) < 3:
        raise ValueError(f"Need at least three moves with measurable {axis} motion")
    train, held_out = data[:-2], data[-2:]
    result = least_squares(
        lambda p: np.concatenate([velocity_errors(p, sample) for sample in train]),
        [rate, rate, 0.03, 0.15, 0.06, rate * 0.55],
        bounds=(
            [rate / 5, rate / 5, 0, 0.02, 0, rate / 5],
            [rate * 4, rate * 4, 0.14, 0.8, 0.5, rate * 2],
        ),
        loss="soft_l1",
        f_scale=rate * 0.08,
    )
    error = np.concatenate([velocity_errors(result.x, sample) for sample in held_out])
    return {
        **dict(zip(("positiveRate", "negativeRate", "deadZone", "lagSeconds", "delaySeconds", "speedLimit"), result.x)),
        "trainingMoves": len(train),
        "heldOutMoves": len(held_out),
        "heldOutVelocityMae": float(np.mean(np.abs(error))),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", help="JSONL with ptz-position and ptz-velocity-dispatched events")
    options = parser.parse_args()
    moves = list(read_moves(options.trace))
    print(json.dumps({axis: fit(moves, axis, rate) for axis, rate in
                      (("pan", 360), ("tilt", 227), ("zoom", 6484))}, indent=2))


if __name__ == "__main__":
    main()
