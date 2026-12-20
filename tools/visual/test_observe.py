import base64
import unittest

import cv2 as cv
import numpy as np

from observe import observe


class ObservationTest(unittest.TestCase):
    def test_guardrails(self):
        image = np.random.default_rng(42).integers(0, 255, (480, 800), dtype=np.uint8)
        optics = dict(zoomSamples=[dict(zoom=0, width=1), dict(zoom=100, width=.1)],
                      wideFocalLength=1, panPerUnit=.001, tiltPerUnit=-.001)
        pose = dict(pan=0, tilt=0, zoom=100)
        entry = dict(id="test", number=1, pose=pose,
                     reference=base64.b64encode(cv.imencode(".png", image)[1]).decode())
        library = dict(host="camera", references=[entry])
        request = dict(host="camera", id="test", number=1, pose=pose, epoch="a", time=100)
        for frame, status in [(None, "no-video"), (image * 0, "dark"),
                              (image[:240], "wrong-aspect"), (image[::-1], "low-confidence")]:
            self.assertEqual(observe(request, library, optics, frame)["status"], status)
        request["prior"] = dict(epoch="old", estimate=-60, time=0, variance=1)
        moved = cv.warpAffine(image, np.float32([[1, 0, 220], [0, 1, 0]]), (800, 480))
        result = observe(request, library, optics, moved)
        self.assertEqual(result["status"], "accepted")
        self.assertAlmostEqual(result["estimate"], 27.5, delta=.1)
        request["prior"]["epoch"] = "a"
        self.assertEqual(observe(request, library, optics, moved)["status"], "outlier")
        corrected = dict(request, appliedPan=92, pose=dict(pose, pan=92), prior=None)
        self.assertAlmostEqual(observe(corrected, library, optics, image)["estimate"], 92, delta=.1)
        corrected["appliedPan"] = 0
        self.assertEqual(observe(corrected, library, optics, image)["status"], "wrong-pose")
