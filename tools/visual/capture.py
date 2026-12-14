"""Select a well-lit still from a short burst of the local program feed."""
import base64
import json
import subprocess
import sys

import cv2 as cv
import numpy as np


def select(frames):
    def score(image):
        gray = cv.cvtColor(image, cv.COLOR_BGR2GRAY)
        if np.percentile(gray[::8, ::8], 90) < 45:
            return 0
        return cv.Laplacian(gray, cv.CV_32F).var()

    image = max(frames, key=score)
    if score(image) < 8:
        return {"error": "Insufficient light or detail. Check lighting and focus."}

    def encode(frame):
        return base64.b64encode(cv.imencode(".jpg", frame, [cv.IMWRITE_JPEG_QUALITY, 92])[1]).decode()

    return {"reference": encode(image), "thumbnail": encode(cv.resize(
        image, (320, 180), interpolation=cv.INTER_AREA))}


if __name__ == "__main__":
    cv.setNumThreads(1)
    data = subprocess.check_output([
        "ffmpeg", "-nostdin", "-loglevel", "error", "-rtsp_transport", "tcp",
        "-threads", "1", "-i", sys.argv[1], "-an", "-vf", "fps=4,tile=1x5",
        "-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-vcodec", "png", "-"
    ], timeout=9)
    stack = cv.imdecode(np.frombuffer(data, np.uint8), cv.IMREAD_COLOR)
    if abs(stack.shape[1] * 5 / stack.shape[0] - 16 / 9) > .01:
        raise ValueError("Unexpected preview dimensions")
    print(json.dumps(select(np.vsplit(stack, 5))))
