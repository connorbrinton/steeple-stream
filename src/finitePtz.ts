import dgram from "node:dgram";
import { setTimeout as sleep } from "node:timers/promises";
import type { PtzPosition, PtzPreset } from "./domain.js";

const choir = { pan: -1116, tilt: -98, zoom: 5797 };
const pulpit = { pan: -1060, tilt: -70, zoom: 13696 };
const axes = ["pan", "tilt", "zoom"] as const;
const near = (actual: PtzPosition, expected: PtzPosition, tolerance: PtzPosition) =>
  axes.every((axis) => Math.abs(actual[axis] - expected[axis]) <= tolerance[axis]);
const entryTolerance = { pan: 3, tilt: 3, zoom: 16 };
const arrivalTolerance = { pan: 2, tilt: 2, zoom: 2 };

export function verifiedFiniteTarget(preset: PtzPreset, start: PtzPosition): PtzPosition | null {
  const toPulpit = preset.id === "pulpit" && preset.ndiPreset === 18;
  const toChoir = preset.id === "choir" && preset.ndiPreset === 1;
  if (!preset.position || (!toPulpit && !toChoir)) return null;
  const target = toPulpit ? pulpit : choir;
  const expectedStart = toPulpit ? choir : pulpit;
  return near(start, expectedStart, entryTolerance) && near(preset.position, target, entryTolerance)
    ? target
    : null;
}

const nibbles = (value: number) => [12, 8, 4, 0].map((shift) => (value >> shift) & 15);
type Event = (string | number)[];

export async function moveFinitePtz({
  host,
  port,
  start,
  target,
  signal,
  read,
  trace,
}: {
  host: string;
  port: number;
  start: PtzPosition;
  target: PtzPosition;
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
  const deadline = performance.now() + 6500;
  try {
    trace(["visca-pan-tilt", target.pan, target.tilt, 3, 1]);
    await send([0x81, 1, 6, 2, 3, 1, ...nibbles(target.pan), ...nibbles(target.tilt), 0xff]);
    await sleep(50);
    // A superseding command waits for the already dispatched finite move to
    // settle. It must not interleave with this move's second command.
    const zoomDispatched = !signal.aborted && !failure;
    if (zoomDispatched) {
      trace(["visca-zoom", target.zoom]);
      await send([0x81, 1, 4, 0x47, ...nibbles(target.zoom), 0xff]);
    }
    const expected = { ...target, zoom: zoomDispatched ? target.zoom : start.zoom };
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
