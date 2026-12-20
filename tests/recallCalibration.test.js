import test from "node:test";
import assert from "node:assert/strict";
import { recallPan, recallDestination, matchesReference } from "../src/recallCalibration.js";
import { rl500Presets } from "../src/rl500Schedules.js";
test("apply fixed pan calibration once to every verified shot without editing learned poses", () => {
  for (const entry of rl500Presets) {
    const preset = { ...entry, ndiPreset: entry.number };
    const original = { ...entry.position };
    const target = recallDestination(preset, 92);
    assert.deepEqual(target, { ...original, pan: original.pan + 92 });
    assert.ok(matchesReference(target, original, 92));
    assert.ok(!matchesReference(original, original, 92));
    assert.deepEqual(preset.position, original);
    assert.equal(recallDestination({ ...preset, ndiPreset: 99 }, 92), null);
    assert.equal(recallDestination(preset, 0), entry.position);
  }
  for (const value of ["151", "-151", "1.5", "bad", undefined]) assert.equal(recallPan(value), 0);
  assert.equal(recallPan("92"), 92);
});
