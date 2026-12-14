import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPresetReferences } from "../src/presetReferences.js";

test("reference thumbnails are scoped to a camera, preset and NDI slot", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "steeple-reference-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "library.json");
  const preset = { protocol: "ndi", ndiPreset: 18, id: "pulpit" };
  writeFileSync(
    file,
    JSON.stringify({
      host: "camera",
      references: [{ id: preset.id, number: 18, thumbnail: "/9j/2Q==" }],
    }),
  );
  const lookup = loadPresetReferences(file);
  assert.match(lookup("camera", preset).url, /^\/api\/ptz\/reference\/[a-f0-9]{64}$/);
  assert.equal(lookup("other", preset), undefined);
  assert.equal(lookup("camera", { ...preset, ndiPreset: 2 }), undefined);
  assert.equal(lookup("camera", { ...preset, id: "choir" }), undefined);
  assert.equal(loadPresetReferences(undefined)("camera", preset), undefined);
});
