import dgram from "node:dgram";
import { setTimeout as sleep } from "node:timers/promises";
import type { PtzPosition, PtzPreset } from "./domain.js";
import type { RetargetHardware } from "./retargetRecall.js";
import { rl500Presets, rl500Schedules } from "./rl500Schedules.js";

const axes = ["pan", "tilt", "zoom"] as const;
const near = (actual: PtzPosition, expected: PtzPosition, tolerance: PtzPosition) =>
  axes.every((axis) => Math.abs(actual[axis] - expected[axis]) <= tolerance[axis]);
const entryTolerance = { pan: 3, tilt: 3, zoom: 16 };
const arrivalTolerance = { pan: 2, tilt: 2, zoom: 2 };

export function verifiedFinitePlan(preset: PtzPreset, start: PtzPosition) {
  if (!preset.position) return null;
  const origins = rl500Presets.filter((p) => near(start, p.position, entryTolerance));
  if (origins.length !== 1) return null;
  const from = rl500Presets.indexOf(origins[0]!);
  const stored = preset.position;
  const to = rl500Presets.findIndex(
    (p) =>
      p.id === preset.id &&
      p.number === preset.ndiPreset &&
      near(stored, p.position, entryTolerance),
  );
  const schedule = rl500Schedules[from]?.[to];
  if (!schedule) return null;
  return { target: rl500Presets[to]!.position, start: origins[0]!.position, schedule };
}

const nibbles = (value: number) => [12, 8, 4, 0].map((shift) => (value >> shift) & 15);
type Event = (string | number)[];
type Plan = NonNullable<ReturnType<typeof verifiedFinitePlan>>;

export async function moveFinitePtz({
  host,
  port,
  start,
  plan,
  signal,
  read,
  trace,
}: {
  host: string;
  port: number;
  start: PtzPosition;
  plan: Plan;
  signal: AbortSignal;
  read: () => Promise<PtzPosition>;
  trace: (event: Event) => void;
}) {
  signal.throwIfAborted();
  const socket = dgram.createSocket("udp4");
  let failure: Error | undefined;
  socket.on("error", (error) => {
    failure = error;
  });
  socket.on("message", (reply, remote) => {
    if (remote.address !== host || remote.port !== port || reply[0] !== 0x90) return;
    if ((reply[1]! & 0xf0) === 0x60)
      failure = new Error("Camera rejected a VISCA positioning command");
  });
  const send = (packet: number[]) =>
    new Promise<void>((resolve, reject) =>
      socket.send(Buffer.from(packet), port, host, (error) => (error ? reject(error) : resolve())),
    );
  const { target } = plan;
  const [panSpeed, tiltSpeed, zoomOffset] = plan.schedule;
  const expected = { ...start };
  const began = performance.now();
  const deadline = began + 12000;
  async function dispatch(group: "pan-tilt" | "zoom", at: number) {
    if (group === "pan-tilt" && plan.start.pan === target.pan && plan.start.tilt === target.tilt)
      return;
    if (group === "zoom" && plan.start.zoom === target.zoom) return;
    if (at)
      await sleep(Math.max(0, at - (performance.now() - began)), undefined, { signal }).catch(
        (error: unknown) => {
          if (!signal.aborted) throw error;
        },
      );
    if (signal.aborted || failure) return;
    if (group === "pan-tilt") {
      trace(["visca-pan-tilt", target.pan, target.tilt, panSpeed, tiltSpeed]);
      await send([
        0x81,
        1,
        6,
        2,
        panSpeed,
        tiltSpeed,
        ...nibbles(target.pan),
        ...nibbles(target.tilt),
        0xff,
      ]);
      Object.assign(expected, { pan: target.pan, tilt: target.tilt });
    } else {
      trace(["visca-zoom", target.zoom]);
      await send([0x81, 1, 4, 0x47, ...nibbles(target.zoom), 0xff]);
      expected.zoom = target.zoom;
    }
  }
  try {
    const both =
      plan.start.zoom !== target.zoom &&
      (plan.start.pan !== target.pan || plan.start.tilt !== target.tilt);
    try {
      if (zoomOffset < 0) {
        await dispatch("zoom", 0);
        await dispatch("pan-tilt", both ? -zoomOffset : 0);
      } else {
        await dispatch("pan-tilt", 0);
        await dispatch("zoom", both ? zoomOffset : 0);
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    // Verify the commands already sent before a superseding operation can move
    // the camera. A finite command may continue to its destination on cancel.
    let stable = 0;
    let outside = false;
    while (performance.now() < deadline && stable < 3) {
      const pose = await read().catch(() => null);
      if (
        pose &&
        axes.some(
          (axis) =>
            pose[axis] < Math.min(start[axis], expected[axis]) - 16 ||
            pose[axis] > Math.max(start[axis], expected[axis]) + 16,
        )
      )
        outside = true;
      stable = pose && near(pose, expected, arrivalTolerance) ? stable + 1 : 0;
      if (stable < 3) await sleep(65);
    }
    signal.throwIfAborted();
    if (failure) throw failure;
    if (outside || stable < 3)
      throw new Error("Could not verify coordinated recall. Check the preview.");
  } finally {
    socket.close();
  }
}

export function calibratedDestination(preset: PtzPreset): PtzPosition | null {
  const stored = preset.position;
  return stored
    ? (rl500Presets.find(
        (p) =>
          p.id === preset.id &&
          p.number === preset.ndiPreset &&
          near(stored, p.position, entryTolerance),
      )?.position ?? null)
    : null;
}

export function openRetargetHardware(
  host: string,
  port: number,
  read: () => Promise<PtzPosition>,
  trace: (event: Event) => void,
  readSample?: RetargetHardware["readSample"],
): RetargetHardware {
  const socket = dgram.createSocket("udp4");
  let failure: Error | undefined;
  socket.on("error", (error) => {
    failure = error;
  });
  socket.on("message", (reply, remote) => {
    if (
      remote.address === host &&
      remote.port === port &&
      reply[0] === 0x90 &&
      (reply[1]! & 0xf0) === 0x60
    )
      failure = new Error("Camera rejected a VISCA positioning command");
  });
  return {
    read,
    readSample,
    async send(group, target, [pan, tilt]) {
      if (failure) throw failure;
      const packet =
        group === "zoom"
          ? [0x81, 1, 4, 0x47, ...nibbles(target.zoom), 0xff]
          : [0x81, 1, 6, 2, pan, tilt, ...nibbles(target.pan), ...nibbles(target.tilt), 0xff];
      trace(
        group === "zoom"
          ? ["visca-zoom", target.zoom]
          : ["visca-pan-tilt", target.pan, target.tilt, pan, tilt],
      );
      await new Promise<void>((resolve, reject) =>
        socket.send(Buffer.from(packet), port, host, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      if (failure) throw failure;
    },
    close() {
      socket.close();
    },
  };
}
