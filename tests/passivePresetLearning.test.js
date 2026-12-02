import assert from "node:assert/strict";
import test from "node:test";
import { PassivePresetLearning } from "../src/passivePresetLearning.js";

const pose = (pan) => ({ pan, tilt: 0, zoom: 0 });

function setup(positions = [null, null, null]) {
  let now = 0;
  let current = pose(0);
  const presets = positions.map((position, i) => ({
    id: String(i),
    ndiPreset: i + 1,
    position,
  }));
  const learned = [];
  const learner = new PassivePresetLearning({
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    sampleMs: 10,
    settleMs: 30,
  });
  async function prepare(index, cameraKey = "camera") {
    return learner.prepare(
      cameraKey,
      presets,
      presets[index],
      async () => current,
      learner.begin(),
      async (position) => {
        learned.push(position);
      },
    );
  }
  return {
    learner,
    learned,
    prepare,
    setPosition: (pan) => {
      current = pose(pan);
    },
    recall: async (index, pan, cameraKey) => {
      const observe = await prepare(index, cameraKey);
      current = pose(pan);
      await observe?.();
    },
  };
}

test("bootstraps from an empty catalog and requires two distinct preset origins", async () => {
  const f = setup();
  await f.recall(0, 100);
  await f.recall(1, 200);
  await f.recall(0, 100);
  await f.recall(1, 200);
  await f.recall(0, 100);
  assert.deepEqual(f.learned, []);
  await f.recall(2, 300);
  await f.recall(0, 102);
  assert.deepEqual(f.learned, [pose(102)]);
});

test("disagreement replaces the provisional observation without saving", async () => {
  const f = setup([pose(0), pose(200), null]);
  await f.recall(2, 300);
  f.setPosition(200);
  await f.recall(2, 330);
  assert.deepEqual(f.learned, []);
  f.setPosition(0);
  await f.recall(2, 331);
  assert.deepEqual(f.learned, [pose(331)]);
});

test("interruption and a different camera cannot confirm the first observation", async () => {
  const f = setup([pose(0), pose(200), null]);
  await f.recall(2, 300);
  f.setPosition(200);
  const observe = await f.prepare(2);
  f.learner.interrupt();
  f.setPosition(300);
  await assert.rejects(observe(), /cancelled/);
  f.setPosition(200);
  await f.recall(2, 300, "another camera");
  assert.deepEqual(f.learned, []);
});
