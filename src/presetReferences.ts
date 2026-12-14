import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { PtzPreset } from "./domain.js";

export function loadPresetReferences(file: string | undefined) {
  const images = new Map<string, { number: number; thumbnail: Buffer; url: string }>();
  let host: string | undefined;
  if (file) {
    try {
      const library = JSON.parse(readFileSync(file, "utf8"));
      for (const entry of library.references) {
        const thumbnail = Buffer.from(entry.thumbnail, "base64");
        if (
          !Number.isInteger(entry.number) ||
          typeof entry.id !== "string" ||
          thumbnail.length > 128000 ||
          thumbnail.readUInt16BE(0) !== 0xffd8
        )
          throw new Error("Invalid preset thumbnail");
        const digest = createHash("sha256").update(thumbnail).digest("hex");
        images.set(entry.id, {
          number: entry.number,
          thumbnail,
          url: "/api/ptz/reference/" + digest,
        });
      }
      host = library.host;
    } catch {
      images.clear();
      console.warn("Camera reference library unavailable. Using text preset controls.");
    }
  }
  return (camera: string | null | undefined, preset: PtzPreset) => {
    if (!camera || camera !== host || preset.protocol !== "ndi") return;
    const entry = images.get(preset.id);
    return entry?.number === preset.ndiPreset ? entry : undefined;
  };
}
