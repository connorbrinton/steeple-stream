import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassiveCalibration } from "../src/passiveCalibration.js";

test("observe stable presets only and discard a result when the camera moved away and back", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "steeple-passive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "observations.sqlite");
  const candidate = { id: "pulpit", activity: 0, pose: { pan: 10, tilt: 2, zoom: 100 } };
  const read = async () => candidate;
  const calls = [];
  const model = new PassiveCalibration(file, "rtsp://localhost:8554/test", async (input) => {
    calls.push(JSON.parse(input));
    if (calls.length === 1) candidate.activity++;
    return { epoch: "test", status: "accepted", estimate: 7, variance: 1 };
  });
  await model.poll(read, 0);
  await model.poll(read, 1000);
  assert.equal(calls.length, 0);
  await model.poll(read, 2000);
  await model.poll(read, 4000);
  await model.poll(read, 62000);
  await model.poll(read, 64000);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].prior, undefined);
  candidate.id = "chapel";
  await model.poll(read, 66000);
  await model.poll(read, 68000);
  assert.equal(calls[2].prior.estimate, 7);
  const db = new DatabaseSync(file);
  assert.deepEqual(
    db
      .prepare("SELECT time FROM observations ORDER BY time")
      .all()
      .map((r) => r.time),
    [62000, 68000],
  );
  db.close();
});
