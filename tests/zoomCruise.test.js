import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteStore } from "../src/sqliteStore.js";
import {
  canExploreZoomCruise,
  initialZoomCruise,
  nextZoomCruiseCommand,
  recordZoomCruiseTrial,
} from "../src/zoomCruise.js";

test("promotes only sustained improvements and uses the slowest qualifying observation", () => {
  let profile = initialZoomCruise;
  for (const speed of [3450, 3200]) profile = recordZoomCruiseTrial(profile, speed);
  assert.equal(profile.command, initialZoomCruise.command);
  profile = recordZoomCruiseTrial(profile, 3300);
  assert.equal(profile.speed, 3200);
  assert.equal(profile.command, nextZoomCruiseCommand(initialZoomCruise));
  assert.deepEqual(profile.observations, []);
});

test("rejects poor stops, plateaus and probes without adequate feedback or braking room", () => {
  const plateau = [3020, 3100, 3130].reduce(recordZoomCruiseTrial, initialZoomCruise);
  assert.equal(nextZoomCruiseCommand(plateau), null);
  assert.equal(nextZoomCruiseCommand(recordZoomCruiseTrial(initialZoomCruise, null)), null);
  assert.equal(canExploreZoomCruise(7000, 3000, 0.15, 0.18), true);
  assert.equal(canExploreZoomCruise(3900, 3000, 0.15, 0.18), false);
  assert.equal(canExploreZoomCruise(7000, 3000, 0.3, 0.18), false);
});

test("stores separate camera and direction profiles across reopening the database", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "steeple-zoom-cruise-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "state.sqlite");
  const store = new SqliteStore(file);
  await store.load();
  const learned = recordZoomCruiseTrial(initialZoomCruise, 3400);
  store.saveZoomCruise("camera-a", -1, learned);
  store.db.close();
  const reopened = new SqliteStore(file);
  await reopened.load();
  try {
    assert.deepEqual(reopened.getZoomCruise("camera-a", -1), learned);
    assert.deepEqual(reopened.getZoomCruise("camera-a", 1), initialZoomCruise);
    assert.deepEqual(reopened.getZoomCruise("camera-b", -1), initialZoomCruise);
  } finally {
    reopened.db.close();
  }
});
