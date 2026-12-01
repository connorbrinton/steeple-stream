import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { PtzTrace } from "../src/ptzTrace.js";
import { readPtzTraces } from "../scripts/export-ptz-traces.mjs";

test("stationary feedback stays in memory and external motion is persisted with pre-roll", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "steeple-ptz-test-"));
  let position = { pan: 4, tilt: 8, zoom: 12 };
  let queries = 0;
  const trace = new PtzTrace(directory, async () => {
    queries++;
    return position;
  });
  try {
    const host = "192.168.0.8";
    await Promise.all([trace.read(host, {}), trace.read(host, {})]);
    assert.equal(queries, 1);
    await trace.read(host, {});
    assert.deepEqual(trace.stablePosition(host), position);
    assert.deepEqual(await readdir(directory), []);
    position = { ...position, pan: 40 };
    trace.watch(host, 1259);
    for (let i = 0; i < 20; i++) {
      if (queries >= 3) break;
      await sleep(20);
    }
    assert.ok(queries >= 3);
    await trace.close();
    const [file, ...rest] = await readdir(directory);
    assert.equal(rest.length, 0);
    assert.match(file, /\.json\.gz$/);
    const stored = JSON.parse(gunzipSync(await readFile(path.join(directory, file))));
    assert.equal(stored.version, 1);
    assert.deepEqual(
      stored.rows.map((row) => row.slice(3)),
      [
        [4, 8, 12],
        [4, 8, 12],
        [40, 8, 12],
      ],
    );
    assert.ok(!JSON.stringify(stored).includes(host));
  } finally {
    await trace.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a command and failed inquiry survive shutdown without a position change", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "steeple-ptz-test-"));
  const trace = new PtzTrace(directory, async () => {
    throw new Error("Device unavailable");
  });
  try {
    const host = "192.168.0.9";
    trace.command(host, ["preset", "ndi", 3, 1]);
    await assert.rejects(trace.read(host, {}));
    await trace.close();
    const [file] = await readdir(directory);
    const stored = JSON.parse(gunzipSync(await readFile(path.join(directory, file))));
    assert.deepEqual(
      stored.rows.map((row) => row[1]),
      ["preset", "read-failed"],
    );
  } finally {
    await trace.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("velocity export preserves SDK values and inquiry timing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "steeple-ptz-test-"));
  const trace = new PtzTrace(directory, async () => ({ pan: 4, tilt: 8, zoom: 12 }));
  try {
    const host = "192.168.0.8";
    await trace.read(host, {});
    for (const [ordinal, pan] of [
      [1, 0.2],
      [2, 0],
    ]) {
      const at = process.hrtime.bigint();
      trace.command(
        host,
        ["ndi-sdk", "command", ordinal, pan, 0, 0, at.toString(), at.toString(), true, true],
        Number(at) / 1e6,
      );
    }
    await trace.read(host, {});
    await trace.close();
    const { value: episode } = await readPtzTraces(directory, true).next();
    assert.deepEqual(
      episode.commands.map(({ value }) => value),
      [
        [0.2, 0, 0],
        [0, 0, 0],
      ],
    );
    assert.ok(episode.reads.every(({ before, after }) => before <= after));
    assert.deepEqual(episode.reads[0].pose, [4, 8, 12]);
  } finally {
    await trace.close();
    await rm(directory, { recursive: true, force: true });
  }
});
