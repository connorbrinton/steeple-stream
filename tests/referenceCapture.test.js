import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReferenceCapture } from "../src/referenceCapture.js";
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "reference-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const optics = join(dir, "optics");
  writeFileSync(optics, "{}");
  const open = () => new ReferenceCapture("camera", dir, undefined, optics, async () => {});
  const refs = open();
  const presets = [1, 2, 3, 4].map((id) => ({
    id: String(id),
    ndiPreset: id,
    position: { pan: id * 100, tilt: 10, zoom: 100 },
  }));
  let pose;
  const moves = [];
  const camera = {
    read: async () => pose,
    focus: async () => 1234,
    covers: () => true,
    photo: async () => ({ reference: "image", thumbnail: "thumb" }),
    move: async (target) => {
      moves.push(target.pan);
      pose = target;
    },
  };
  async function anchor(index, offset) {
    const preset = presets[index];
    pose = { ...preset.position, pan: preset.position.pan + offset };
    await refs.start(preset.id, presets, [], camera);
    const token = refs.snapshot(presets, []).presets[index].candidate.token;
    refs.decide(token, true, presets);
    assert.throws(() => refs.decide(token, true, presets));
  }
  return { open, refs, camera, presets, moves, anchor };
}
test("automatic photos are reviewed individually, persist and never rewrite preset positions", async (t) => {
  const { open, refs, camera, presets, moves, anchor } = setup(t);
  await anchor(0, 40);
  assert.throws(() => refs.start(null, presets, [], camera));
  await anchor(1, 42);
  await refs.start(null, presets, [], camera);
  assert.deepEqual(moves, [341, 441, 242]);
  assert.equal(presets[2].position.pan, 300);
  const next = open();
  const state = next.snapshot(presets, []);
  assert.equal(state.presets[2].approved, undefined);
  next.decide(state.presets[2].candidate.token, true, presets);
  next.decide(state.presets[3].candidate.token, false, presets);
  const final = open().snapshot(presets, []);
  assert.equal(final.presets[2].approved, "thumb");
  assert.equal(final.presets[3].candidate, undefined);
});
test("disagreement blocks movement and unstable focus prevents saving", async (t) => {
  const { refs, camera, presets, moves, anchor } = setup(t);
  await anchor(0, 20);
  await anchor(1, 50);
  assert.throws(() => refs.start(null, presets, [], camera));
  assert.deepEqual(moves, []);
  let f = 10;
  camera.focus = async () => (f += 50);
  await refs.start("3", presets, [], camera);
  assert.equal(refs.snapshot(presets, []).presets[2].candidate, undefined);
});
test("cancel restores start, emergency stop overrides restoration", async (t) => {
  for (const stop of [false, true]) {
    const { refs, camera, presets, moves, anchor } = setup(t);
    await anchor(0, 40);
    await anchor(1, 40);
    camera.photo = async () => {
      refs.cancel(stop);
      return {};
    };
    await refs.start(null, presets, [], camera);
    assert.deepEqual(moves, stop ? [340] : [340, 240]);
    assert.equal(refs.snapshot(presets, []).presets[2].candidate, undefined);
  }
});
