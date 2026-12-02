import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { RetargetRecall } from "../src/retargetRecall.js";

test("a newer goal bypasses the old scheduled command and alone claims arrival", async () => {
  const chapel = { pan: -678, tilt: -304, zoom: 0 };
  const first = { pan: -1060, tilt: -70, zoom: 13696 };
  const latest = { pan: -1116, tilt: -98, zoom: 5797 };
  const events = [];
  let pose = chapel;
  let second;
  let closed = 0;
  const owner = new RetargetRecall(
    async () => ({
      read: async () => pose,
      async send(group, goal) {
        events.push([group, goal]);
        if (group === "pan-tilt") pose = { ...pose, pan: goal.pan, tilt: goal.tilt };
        else pose = { ...pose, zoom: goal.zoom };
        if (goal === first) second = owner.recall(latest);
      },
      close() {
        closed++;
      },
    }),
    () => [20, 6, 1100],
  );
  const start = performance.now();
  assert.equal(await owner.recall(first), "superseded");
  assert.equal(await second, "recalled");
  assert.ok(performance.now() - start < 900, "old dispatch timer must not delay replacement");
  assert.deepEqual(events[0], ["pan-tilt", first]);
  assert.deepEqual(
    events.slice(1).toSorted(([a], [b]) => a.localeCompare(b)),
    [
      ["pan-tilt", latest],
      ["zoom", latest],
    ],
  );
  assert.equal(closed, 1);
});

test(
  "interruption invalidates arrival and suppresses an unsent group",
  { timeout: 2000 },
  async () => {
    const start = { pan: 0, tilt: 0, zoom: 0 };
    const goal = { pan: 100, tilt: 100, zoom: 100 };
    let pose = start;
    const sends = [];
    const owner = new RetargetRecall(
      async () => ({
        read: async () => pose,
        async send(group) {
          sends.push(group);
          pose = { ...goal, zoom: 0 };
        },
        close() {},
      }),
      () => [12, 6, 1000],
    );
    const recalled = owner.recall(goal);
    while (!sends.length) await delay(5);
    await owner.interrupt();
    assert.equal(await recalled, "superseded");
    assert.deepEqual(sends, ["pan-tilt"]);
  },
);

test(
  "a replacement does not send commands while position feedback is stale",
  { timeout: 3000 },
  async () => {
    const start = { pan: 0, tilt: 0, zoom: 0 };
    const old = { pan: 100, tilt: 0, zoom: 0 };
    const next = { pan: 80, tilt: 0, zoom: 0 };
    const commands = [];
    let pause = true;
    let pose = start;
    const owner = new RetargetRecall(
      async () => ({
        async read() {
          if (commands.length && pause) throw new Error("Dropped feedback");
          return pose;
        },
        async send(_group, target) {
          commands.push(target);
          pose = target;
        },
        close() {},
      }),
      () => [12, 6, 50],
    );
    const first = owner.recall(old);
    while (!commands.length) await delay(5);
    await delay(275);
    const newest = owner.recall(next);
    assert.equal(await first, "superseded");
    await delay(100);
    assert.deepEqual(commands, [old]);
    pause = false;
    assert.equal(await newest, "recalled");
    assert.deepEqual(commands, [old, next]);
  },
);

test(
  "fresh cached feedback permits dispatch during an outstanding inquiry",
  { timeout: 2000 },
  async () => {
    const start = { pan: 0, tilt: 0, zoom: 0 };
    const first = { pan: 100, tilt: 0, zoom: 0 };
    const next = { pan: 200, tilt: 0, zoom: 0 };
    const commands = [];
    let pose = start;
    let unblock;
    const blocked = new Promise((resolve) => {
      unblock = resolve;
    });
    const owner = new RetargetRecall(
      async () => ({
        async read() {
          if (commands.length === 1) await blocked;
          return pose;
        },
        async send(_group, target) {
          commands.push(target);
          pose = target;
        },
        close() {},
      }),
      () => [12, 6, 50],
    );
    const old = owner.recall(first);
    while (!commands.length) await delay(5);
    const latest = owner.recall(next);
    try {
      assert.equal(await old, "superseded");
      for (let i = 0; i < 20 && commands.length < 2; i++) await delay(5);
      assert.deepEqual(commands, [first, next]);
    } finally {
      unblock();
    }
    assert.equal(await latest, "recalled");
  },
);
