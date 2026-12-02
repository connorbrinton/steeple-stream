// npm run build:server before running. Trace rows contain a bounded move's
// start/target, schedule [pan speed, tilt speed, offset], command events and reads.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { FinitePoseEstimator } from "../src/finitePoseEstimator.js";
import { FramingProjection } from "../src/framingPath.js";
import { motionAxes as axes } from "../src/finiteMotionModel.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "pan-tilt-age-ms": { type: "string", default: "0" } },
});
const [calibration, ...paths] = positionals;
const age = Number(values["pan-tilt-age-ms"]);
if (!calibration || !paths.length || !Number.isFinite(age) || age < 0)
  throw new Error(
    "Usage: node scripts/replay-pose-estimator.mjs [--pan-tilt-age-ms N] CALIBRATION TRACE…",
  );

const config = JSON.parse(readFileSync(calibration, "utf8"));
const projection = new FramingProjection(config);
const modes = ["lastRead", "velocityExtrapolation", "modelOnly", "filtered"];
const totals = Object.fromEntries(
  modes.map((mode) => [mode, { pan: 0, tilt: 0, zoom: 0, frame: 0, longGapFrame: 0 }]),
);
let count = 0;
let longGapCount = 0;
let runs = 0;
for (const file of paths) {
  for (const line of readFileSync(file, "utf8").trim().split("\n").filter(Boolean)) {
    const run = JSON.parse(line);
    if (!run.verified) continue;
    runs++;
    const filter = new FinitePoseEstimator(run.start, -100);
    const model = new FinitePoseEstimator(run.start, -100);
    const events = run.events.filter((event) => event.group);
    let event = 0;
    let latest = run.start;
    let last = -100;
    const velocity = { pan: 0, tilt: 0, zoom: 0 };
    const wide = projection.project({ ...run.start, zoom: config.zoomSamples[0].zoom });
    for (const { ms, pose } of run.samples) {
      if (!pose) continue;
      while (event < events.length && events[event].ms <= ms) {
        const command = events[event++];
        for (const estimator of [filter, model])
          estimator.sent(
            command.group,
            command.target || run.target,
            command.speeds || run.schedule,
            command.ms,
          );
      }
      // Older traces only record inquiry completion. Offset pan/tilt as a
      // sensitivity check because zoom is queried after pan/tilt on this camera.
      const time = { pan: ms - age, tilt: ms - age, zoom: ms };
      const elapsed = (ms - last) / 1000;
      const at = (estimator) =>
        Object.fromEntries(axes.map((axis) => [axis, estimator.predict(time[axis]).pose[axis]]));
      const forecasts = {
        lastRead: latest,
        velocityExtrapolation: Object.fromEntries(
          axes.map((axis) => [axis, latest[axis] + Math.min(elapsed, 0.4) * velocity[axis]]),
        ),
        modelOnly: at(model),
        filtered: at(filter),
      };
      count++;
      const longGap = elapsed >= 0.25;
      if (longGap) longGapCount++;
      const observed = projection.project(pose);
      for (const mode of modes) {
        const forecast = forecasts[mode];
        const total = totals[mode];
        for (const axis of axes) total[axis] += Math.abs(forecast[axis] - pose[axis]);
        const frame = projection.project(forecast);
        const error =
          Math.max(...frame.map((edge, i) => Math.abs(edge - observed[i]))) / (wide[1] - wide[0]);
        total.frame += error;
        if (longGap) total.longGapFrame += error;
      }
      filter.observe(pose, time);
      for (const axis of axes)
        velocity[axis] =
          elapsed < 0.4
            ? 0.55 * velocity[axis] + (0.45 * (pose[axis] - latest[axis])) / elapsed
            : 0;
      latest = pose;
      last = ms;
    }
  }
}

console.log(
  JSON.stringify(
    {
      runs,
      samples: count,
      samplesAfterGapsOf250ms: longGapCount,
      meanAbsoluteError: Object.fromEntries(
        modes.map((mode) => [
          mode,
          Object.fromEntries(
            Object.entries(totals[mode]).map(([metric, value]) => [
              metric,
              value / (metric === "longGapFrame" ? longGapCount : count),
            ]),
          ),
        ]),
      ),
    },
    null,
    2,
  ),
);
