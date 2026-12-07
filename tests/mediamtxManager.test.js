import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MediaMtxManager } from "../src/mediamtxManager.js";

test("writes MediaMTX config into Steeple Stream data paths", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "steeple-mediamtx-test-"));
  const manager = new MediaMtxManager({
    autoStart: false,
    runtime: "auto",
    nixPackage: "nixpkgs#mediamtx",
    binaryPath: null,
    version: "v1.19.2",
    cacheDir: path.join(dir, "bin"),
    configPath: path.join(dir, "mediamtx.yml"),
    recordingsDir: path.join(dir, "recordings"),
  });

  await manager.writeConfig();

  const config = await fs.readFile(path.join(dir, "mediamtx.yml"), "utf8");
  assert.match(config, /api: yes/);
  assert.match(config, /hlsVariant: lowLatency/);
  assert.match(config, /stakecenter:/);
  assert.match(config, /recordFormat: fmp4/);
});

test("resolves forced Nix runtime to nix shell command", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "steeple-nix-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const nix = path.join(dir, "nix");
  await fs.writeFile(nix, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  process.env.PATH = dir;
  const manager = new MediaMtxManager({
    autoStart: false,
    runtime: "nix",
    nixPackage: "nixpkgs#mediamtx",
    binaryPath: null,
    version: "v1.19.2",
    cacheDir: "/tmp/unused",
    configPath: "/tmp/unused/mediamtx.yml",
    recordingsDir: "/tmp/unused/recordings",
  });

  const command = await manager.resolveCommand();
  assert.equal(command.runtime, "nix");
  assert.equal(command.command, nix);
  assert.deepEqual(command.args, ["shell", "nixpkgs#mediamtx", "--command", "mediamtx"]);
});

test("writes WebRTC preview config without HLS or playback", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "steeple-mediamtx-test-"));
  const manager = new MediaMtxManager({
    autoStart: false,
    runtime: "auto",
    nixPackage: "nixpkgs#mediamtx",
    binaryPath: null,
    version: "v1.19.2",
    cacheDir: path.join(dir, "bin"),
    configPath: path.join(dir, "mediamtx.yml"),
    recordingsDir: path.join(dir, "recordings"),
    hls: false,
    playback: false,
  });

  await manager.writeConfig();

  const config = await fs.readFile(path.join(dir, "mediamtx.yml"), "utf8");
  assert.match(config, /hls: no/);
  assert.match(config, /hlsAlwaysRemux: no/);
  assert.match(config, /webrtc: yes/);
  assert.match(config, /playback: no/);
  await assert.rejects(fs.access(path.join(dir, "recordings")));
});
