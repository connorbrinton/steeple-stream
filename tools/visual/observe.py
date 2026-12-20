"""Read one local preview frame. Only measurements leave this process."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import cv2 as cv
import numpy as np

from registration import PanBias, register


def observe(request, library, optics, frame):
    entry = next((e for e in library["references"]
                  if e["id"] == request["id"] and e["number"] == request["number"]), None)
    if library["host"] != request["host"] or entry is None:
        return {"status": "wrong-camera"}
    target = entry["pose"]
    pose = request["pose"]
    expected = dict(target, pan=target["pan"] + request.get("appliedPan", 0))
    if any(abs(expected[key] - pose[key]) > limit
           for key, limit in (("pan", 4), ("tilt", 4), ("zoom", 32))):
        return {"status": "wrong-pose"}
    if frame is None:
        return {"status": "no-video"}
    if np.percentile(frame[::8, ::8], 95) < 25:
        return {"status": "dark"}
    ref = cv.imdecode(np.frombuffer(base64.b64decode(entry["reference"]), np.uint8),
                      cv.IMREAD_GRAYSCALE)
    if ref is None:
        return {"status": "invalid-reference"}
    height, width = ref.shape
    if abs(frame.shape[1] / frame.shape[0] - width / height) > .01:
        return {"status": "wrong-aspect"}
    frame = cv.resize(frame, (width, height), interpolation=cv.INTER_AREA)
    match = register(ref, frame, target, optics)
    if match is None:
        return {"status": "low-confidence"}
    # This is a shadow estimate only. Variance is in squared pan units per hour.
    model = PanBias(1)
    prior = request.get("prior")
    if prior and prior["epoch"] == request["epoch"]:
        model.mean = prior["estimate"]
        model.variance = prior["variance"]
        model.last_hour = prior["time"] / 3600000
    accepted = model.observe(request["time"] / 3600000, match, pose["pan"] - target["pan"])
    return {"status": "accepted" if accepted else "outlier",
            "inliers": match.inliers, "spread": match.spread_units,
            "correction": match.pan_units + pose["pan"] - target["pan"],
            "estimate": model.mean, "variance": model.variance}


def main():
    cv.setNumThreads(1)
    request = json.loads(sys.argv[1])
    library = Path(os.environ["STEEPLE_PRESET_REFERENCES_FILE"]).read_bytes()
    optics = Path(os.environ["STEEPLE_PTZ_FRAMING_CALIBRATION"]).read_bytes()
    request["epoch"] = hashlib.sha256(library + optics).hexdigest()
    frame = None
    try:
        png = subprocess.run([
            "ffmpeg", "-nostdin", "-loglevel", "error", "-rtsp_transport", "tcp",
            "-threads", "1", "-i", request["url"], "-an", "-frames:v", "1",
            "-pix_fmt", "gray", "-threads", "1", "-f", "image2pipe", "-vcodec", "png", "-"
        ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=6, check=True).stdout
        if png:
            frame = cv.imdecode(np.frombuffer(png, np.uint8), cv.IMREAD_GRAYSCALE)
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
        pass
    result = observe(request, json.loads(library), json.loads(optics), frame)
    print(json.dumps(dict(result, epoch=request["epoch"]), allow_nan=False))


if __name__ == "__main__":
    main()
