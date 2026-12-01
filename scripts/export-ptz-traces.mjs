import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export async function* readPtzTraces(directory, velocity = false) {
  const episodes = new Map();
  for (const filename of await readdir(directory)) {
    const match = /^([a-f0-9-]{36})-([0-9]+)\.json\.gz$/.exec(filename);
    if (!match) continue;
    const [, id, part] = match;
    const entry = episodes.get(id) ?? [];
    entry.push({ filename, part: Number(part) });
    episodes.set(id, entry);
  }

  for (const files of episodes.values()) {
    const chunks = [];
    for (const { filename } of files.toSorted((a, b) => a.part - b.part)) {
      const chunk = JSON.parse(gunzipSync(await readFile(path.join(directory, filename))));
      if (chunk.version !== 1) throw new Error(`Unknown trace version in ${filename}`);
      chunks.push(chunk);
    }
    const first = chunks[0];
    const rows = chunks.flatMap((chunk) => chunk.rows).toSorted((a, b) => a[0] - b[0]);
    if (velocity) {
      const commands = rows
        .filter((row) => row[1] === "ndi-sdk")
        .map((row) => ({
          at: row[0] / 1000,
          zoomAt: (Number(row[7]) / 1e6 - first.monotonicBaseMs) / 1000,
          value: row.slice(4, 7),
          accepted: [row[9], row[9], row[10]],
        }));
      if (commands.length < 2) continue;
      const reads = rows
        .filter((row) => row[1] === "position" || row[1] === "read-failed")
        .map((row) => ({
          before: (row[2] - first.monotonicBaseMs) / 1000,
          after: row[0] / 1000,
          pose: row[1] === "position" ? row.slice(3, 6) : null,
        }));
      if (reads.filter(({ pose }) => pose).length < 2) continue;
      yield { id: first.episode, camera: first.camera, commands, reads };
    } else {
      const { part: _part, ...header } = first;
      yield { ...header, rows };
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [directory, mode] = process.argv.slice(2);
  if (!directory || (mode && mode !== "--velocity"))
    throw new Error("Usage: node scripts/export-ptz-traces.mjs TRACE_DIR [--velocity]");
  for await (const trace of readPtzTraces(directory, mode === "--velocity"))
    console.log(JSON.stringify(trace));
}
