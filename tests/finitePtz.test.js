import assert from "node:assert/strict";
import dgram from "node:dgram";
import { test } from "node:test";
import { rl500Presets } from "../src/rl500Schedules.js";
import { moveFinitePtz, verifiedFinitePlan } from "../src/finitePtz.js";

const choir = { pan: -1116, tilt: -98, zoom: 5797 };
const pulpit = { pan: -1060, tilt: -70, zoom: 13696 };

test("finite recall requires the tested pairing and matching stored pose", () => {
  const preset = { id: "pulpit", ndiPreset: 18, position: pulpit };
  assert.deepEqual(verifiedFinitePlan(preset, choir).target, pulpit);
  assert.equal(verifiedFinitePlan(preset, pulpit), null);
  assert.equal(verifiedFinitePlan({ ...preset, position: null }, choir), null);
  assert.equal(verifiedFinitePlan({ ...preset, ndiPreset: 2 }, choir), null);
  assert.equal(verifiedFinitePlan(preset, { ...choir, zoom: 3200 }), null);
  assert.deepEqual(
    verifiedFinitePlan({ id: "choir", ndiPreset: 1, position: choir }, pulpit).target,
    choir,
  );
});

test("every directed catalog transition has a verified schedule", () => {
  for (const from of rl500Presets) {
    for (const to of rl500Presets) {
      const plan = verifiedFinitePlan({ ...to, ndiPreset: to.number }, from.position);
      if (from === to) assert.equal(plan, null);
      else assert.deepEqual(plan.target, to.position);
    }
  }
});

test("finite recall sends two absolute commands and verifies three feedback samples", async (t) => {
  const camera = dgram.createSocket("udp4");
  const commands = [];
  camera.on("message", (packet) => commands.push([...packet]));
  await new Promise((resolve) => camera.bind(0, "127.0.0.1", resolve));
  t.after(() => camera.close());
  let reads = 0;
  const traceEvents = [];
  await moveFinitePtz({
    host: "127.0.0.1",
    port: camera.address().port,
    start: choir,
    plan: { start: choir, target: pulpit, schedule: [3, 1, 50] },
    signal: new AbortController().signal,
    read: async () => {
      reads++;
      return pulpit;
    },
    trace: (event) => traceEvents.push(event),
  });
  assert.equal(reads, 3);
  assert.deepEqual(commands[0].slice(0, 6), [0x81, 1, 6, 2, 3, 1]);
  assert.deepEqual(commands[1].slice(0, 4), [0x81, 1, 4, 0x47]);
  assert.deepEqual(traceEvents, [
    ["visca-pan-tilt", -1060, -70, 3, 1],
    ["visca-zoom", 13696],
  ]);
});

test("a cancelled zoom lead drains its bounded move and never dispatches pan/tilt", async (t) => {
  const camera = dgram.createSocket("udp4");
  await new Promise((resolve) => camera.bind(0, "127.0.0.1", resolve));
  t.after(() => camera.close());
  const signal = new AbortController();
  const commands = [];
  camera.on("message", (packet) => {
    commands.push([...packet]);
    signal.abort();
  });
  const expected = { ...pulpit, zoom: choir.zoom };
  await assert.rejects(
    moveFinitePtz({
      host: "127.0.0.1",
      port: camera.address().port,
      start: pulpit,
      plan: { start: pulpit, target: choir, schedule: [20, 6, -925] },
      signal: signal.signal,
      read: async () => expected,
      trace: () => {},
    }),
    { name: "AbortError" },
  );
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].slice(0, 4), [0x81, 1, 4, 0x47]);
});
