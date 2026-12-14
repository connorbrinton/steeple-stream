import unittest

import cv2 as cv
import numpy as np

from registration import Measurement, PanBias, register


class RegistrationTest(unittest.TestCase):
    def test_registration(self):
        rng = np.random.default_rng(8)
        image = rng.integers(0, 255, (480, 800), dtype=np.uint8)
        optics = dict(zoomSamples=[dict(zoom=0, width=1), dict(zoom=100, width=.1)],
                      wideFocalLength=1, panPerUnit=.001, tiltPerUnit=-.001)
        pose = dict(zoom=100, tilt=0)
        moved = cv.warpAffine(image, np.float32([[1, 0, 220], [0, 1, 0]]), (800, 480))
        result = register(image, moved, pose, optics)
        self.assertAlmostEqual(result.pan_units, 27.5, delta=.1)
        for unusable in (image[::-1], np.zeros_like(image)):
            self.assertIsNone(register(image, unusable, pose, optics))

    def test_replay(self):
        model = PanBias(1)
        self.assertTrue(model.observe(0, Measurement(48, 1, 80)))
        self.assertTrue(model.observe(1, Measurement(0, 1, 80), applied=48))
        self.assertFalse(model.observe(2, Measurement(-70, 1, 80)))
        self.assertFalse(model.observe(3, None))
        self.assertEqual(model.mean, 48)
        self.assertGreater(model.variance, 2)
