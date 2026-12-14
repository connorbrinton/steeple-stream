"""Build an immutable private reference bundle or evaluate archived frames."""
import argparse
import base64
import json
from dataclasses import asdict
from pathlib import Path

import cv2 as cv
import numpy as np

from registration import PanBias, register


def build(manifest, output):
    library = json.loads(manifest.read_text())
    seen = set()
    for entry in library["references"]:
        if entry["id"] in seen:
            raise ValueError("Duplicate preset")
        seen.add(entry["id"])
        source = manifest.parent / entry.pop("path")
        image = cv.imread(str(source))
        if image is None:
            raise ValueError("Missing reference image")
        for name, pixels in [
            ("reference", image),
            ("thumbnail", cv.resize(image, (320, round(320 * image.shape[0] / image.shape[1])),
                                    interpolation=cv.INTER_AREA)),
        ]:
            ok, encoded = cv.imencode(".jpg", pixels, [cv.IMWRITE_JPEG_QUALITY, 95])
            if not ok:
                raise ValueError("JPEG encoding failed")
            entry[name] = base64.b64encode(source.read_bytes() if name == "reference" else encoded).decode("ascii")
    with output.open("x") as stream:
        json.dump(library, stream)


def benchmark(bundle, calibration, observations, variance_per_hour=None):
    model = PanBias(variance_per_hour) if variance_per_hour is not None else None
    references = {e["id"]: e for e in json.loads(bundle.read_text())["references"]}
    optics = json.loads(calibration.read_text())
    for line in observations.read_text().splitlines():
        observation = json.loads(line)
        entry = references[observation["id"]]
        if observation["pose"] != entry["pose"]:
            raise ValueError("Expected matching reported poses")
        pixels = np.frombuffer(base64.b64decode(entry["reference"]), np.uint8)
        ref = cv.imdecode(pixels, cv.IMREAD_GRAYSCALE)
        frame = cv.imread(str(observations.parent / observation["path"]), cv.IMREAD_GRAYSCALE)
        if frame is None:
            raise ValueError("Missing observation")
        result = register(ref, frame, entry["pose"], optics)
        report = {"id": entry["id"], "measurement": asdict(result) if result else None}
        if model is not None:
            report["accepted"] = model.observe(observation["hour"], result)
            report["next_pan_correction"] = model.mean
            report["variance"] = model.variance
        print(json.dumps(report))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(required=True)
    for function, args in [(build, ["manifest", "output"]),
                           (benchmark, ["bundle", "calibration", "observations"])]:
        command = commands.add_parser(function.__name__)
        command.set_defaults(run=function)
        if function is benchmark:
            command.add_argument("--variance-per-hour", type=float)
        for arg in args:
            command.add_argument(arg, type=Path)
    options = vars(parser.parse_args())
    options.pop("run")(**options)
