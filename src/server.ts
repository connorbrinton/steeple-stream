import { recallPan, recallDestination, matchesReference } from "./recallCalibration.js";
import { ReferenceCapture, capturePhoto } from "./referenceCapture.js";
import { readFocus } from "./viscaProbe.js";
import { execFile as runAge } from "node:child_process";
import { promisify as asyncCommand } from "node:util";
import { PassiveCalibration } from "./passiveCalibration.js";
import { loadPresetReferences } from "./presetReferences.js";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { config } from "./config.js";
import { SqliteStore } from "./sqliteStore.js";
import { MediaMtxBackend, type MediaBackendHealth } from "./mediaBackend.js";
import { MediaMtxManager } from "./mediamtxManager.js";
import { BroadcastService, cameraControlSourceFor, presetCameraKey } from "./broadcastService.js";
import { IngestManager } from "./ingestManager.js";
import { RtmpsForwarding } from "./rtmpsForwarding.js";
import { PtzController } from "./ptzController.js";
import { rl500PresetMatchTolerance } from "./smoothPtz.js";
import { moveFinitePtz, openRetargetHardware, verifiedFinitePlan } from "./finitePtz.js";
import { rl500Presets } from "./rl500Schedules.js";
import { FramingProjection, type FramingCalibration } from "./framingPath.js";
import { selectReplacement } from "./retargetModel.js";
import { RetargetRecall } from "./retargetRecall.js";
import { PresetCaptureBatch } from "./presetCaptureBatch.js";
import { PassivePresetLearning } from "./passivePresetLearning.js";
import {
  configuredCameraHost,
  probeVisca,
  readViscaPosition,
  readViscaPositionSample,
} from "./viscaProbe.js";
import { PtzTrace } from "./ptzTrace.js";
import { ManualPtz, cameraVelocity } from "./manualPtz.js";
import { parseJson, proxyHttp, sendJson, sendStatic } from "./httpUtils.js";
import { SourceDiscoveryService } from "./sourceDiscoveryService.js";
import { LocationCommandCoordinator } from "./commandCoordinator.js";
import { AuthService, safeReturnPath } from "./authService.js";
import { ObsEndpointManager } from "./obsEndpointManager.js";
import { buildSourceCatalog } from "./sourceCatalog.js";
import { AppRateLimiter, clientIp } from "./rateLimit.js";
import { ScheduleService } from "./scheduleService.js";
import { AdminCatalogService } from "./adminCatalogService.js";
import { AccessService } from "./accessService.js";
import { BroadcastStartResolver } from "./broadcastStartResolver.js";
import type { Actor, PlaybackSession, PtzPosition, SceneMode } from "./domain.js";

const finiteCameraHost =
  process.env.STEEPLE_PTZ_FINITE_RECALL === "1"
    ? process.env.STEEPLE_PTZ_FINITE_CAMERA_HOST
    : undefined;
const publicDir = path.resolve(import.meta.dirname, "..", "public");

const store = new SqliteStore(config.databasePath, { legacyPath: config.storePath });
const mediamtxManager = new MediaMtxManager(config.mediamtx);
const mediaBackend = new MediaMtxBackend(config.mediamtx);
const ptzTrace = new PtzTrace(
  process.env.STEEPLE_PTZ_TRACE_DIR === "0"
    ? null
    : process.env.STEEPLE_PTZ_TRACE_DIR || path.join(config.dataDir, "ptz-traces"),
  readViscaPositionSample,
  () => probeRunning,
);
function traceHost(source: Parameters<typeof configuredCameraHost>[0]) {
  try {
    return config.ptz.host && config.ptz.transport === "visca-udp"
      ? config.ptz.host
      : configuredCameraHost(source);
  } catch {
    return null;
  }
}
const manualPtz = new ManualPtz(
  config.ptz,
  undefined,
  ptzTrace.enabled
    ? (source, event, at) => {
        const host = traceHost(source);
        if (host) ptzTrace.command(host, event, at);
      }
    : undefined,
);
const retargetCamera =
  finiteCameraHost && process.env.STEEPLE_PTZ_RETARGET === "1" ? finiteCameraHost : null;
const references =
  retargetCamera && process.env.STEEPLE_PTZ_FRAMING_CALIBRATION
    ? new ReferenceCapture(
        retargetCamera,
        config.dataDir,
        process.env.STEEPLE_PRESET_REFERENCES_FILE,
        process.env.STEEPLE_PTZ_FRAMING_CALIBRATION,
      )
    : null;
if (references) process.env.STEEPLE_PRESET_REFERENCES_FILE = references.file;
let referenceFor = loadPresetReferences(process.env.STEEPLE_PRESET_REFERENCES_FILE);
const calibration = new PassiveCalibration(
  path.join(config.dataDir, "visual-calibration.sqlite"),
  config.ingest.webrtcRtspUrl,
);
async function operatorSummary() {
  const state = await service.summary();
  const host = traceHost(state.cameraControlSource || state.source);
  return {
    ...state,
    ptz: {
      ...state.ptz,
      presets: state.ptz.presets.map((preset) => {
        const reference = referenceFor(host, preset);
        return reference ? { ...preset, thumbnail: reference.url } : preset;
      }),
    },
  };
}

const framePanoramaFile =
  process.env.STEEPLE_FRAME_PANORAMA_FILE || path.join(config.dataDir, "frame-panorama.png");
const framingCalibrationFile = process.env.STEEPLE_PTZ_FRAMING_CALIBRATION;
const framingCalibration: FramingCalibration | undefined =
  retargetCamera && framingCalibrationFile
    ? JSON.parse(readFileSync(framingCalibrationFile, "utf8"))
    : undefined;
// Freeze the measured offset for this deployment. Observations never trigger moves.
const panBias =
  retargetCamera && framingCalibration?.reframePanRange
    ? recallPan(process.env.STEEPLE_PTZ_PAN_BIAS)
    : 0;
if (panBias) console.info("Preset recall pan correction", panBias);
const range = framingCalibration?.panRange;
const framingProjection = framingCalibration
  ? new FramingProjection({
      ...framingCalibration,
      panRange: range && [range[0] + panBias, range[1] + panBias],
    })
  : undefined;

const reframeCalibration = framingCalibration && {
  ...framingCalibration,
  panRange: framingCalibration.reframePanRange ?? framingCalibration.panRange,
  tiltRange: framingCalibration.reframeTiltRange ?? framingCalibration.tiltRange,
};
const reframeProjection = reframeCalibration
  ? new FramingProjection(reframeCalibration)
  : undefined;

const sameFramingPose = (a: PtzPosition, b: PtzPosition) =>
  Math.abs(a.pan - b.pan) <= 2 && Math.abs(a.tilt - b.tilt) <= 2 && Math.abs(a.zoom - b.zoom) <= 2;
function framingPose(value: unknown): PtzPosition {
  if (
    value &&
    typeof value === "object" &&
    "pan" in value &&
    "tilt" in value &&
    "zoom" in value &&
    typeof value.pan === "number" &&
    Number.isSafeInteger(value.pan) &&
    typeof value.tilt === "number" &&
    Number.isSafeInteger(value.tilt) &&
    typeof value.zoom === "number" &&
    Number.isSafeInteger(value.zoom)
  )
    return { pan: value.pan, tilt: value.tilt, zoom: value.zoom };
  throw Object.assign(new Error("Invalid framing position"), { status: 400 });
}

const retarget = retargetCamera
  ? new RetargetRecall(
      async () => {
        await manualPtz.stop();
        const port = config.ptz.ndiFeedbackPort;
        return openRetargetHardware(
          retargetCamera,
          port,
          () => ptzTrace.read(retargetCamera, { port, timeoutMs: 220 }),
          (event) => ptzTrace.command(retargetCamera, event),
          process.env.STEEPLE_PTZ_POSE_ESTIMATOR !== "0"
            ? () => ptzTrace.readSample(retargetCamera, { port, timeoutMs: 220 })
            : undefined,
        );
      },
      (start, target) => {
        const preset = rl500Presets.find((entry) => entry.position === target);
        // Corrected recalls can start at an uncorrected native preset or a manual shot.
        const verified = panBias
          ? reframeProjection?.covers(start) && reframeProjection.covers(target)
          : preset &&
            verifiedFinitePlan(
              {
                id: preset.id,
                name: preset.id,
                group: "",
                protocol: "ndi",
                ndiPreset: preset.number,
                position: target,
              },
              start,
            );
        return verified
          ? selectReplacement(
              start,
              { pan: 0, tilt: 0, zoom: 0 },
              start,
              target,
              undefined,
              framingProjection,
            )
          : null;
      },
      framingProjection,
      process.env.STEEPLE_PTZ_FRAMING_TRACKER !== "0",
    )
  : null;
const ptzController = new PtzController({
  config: config.ptz,
  retarget: retarget
    ? {
        recall: (preset, source) => {
          const target =
            traceHost(source) === retargetCamera ? recallDestination(preset, panBias) : null;
          if (!target || !retargetCamera) return null;
          ptzTrace.command(retargetCamera, [
            "retarget-request",
            preset.id,
            target.pan,
            target.tilt,
            target.zoom,
          ]);
          return retarget.recall(target).then((result) => {
            if (!result && panBias)
              throw Object.assign(
                new Error("Unable to confirm a safe corrected recall. Check the camera preview."),
                { status: 409 },
              );
            return result;
          });
        },
        interrupt: () => retarget.interrupt(),
      }
    : undefined,
  trace: (source, action) => {
    const host =
      action.host ?? (source ? traceHost(source as Parameters<typeof traceHost>[0]) : null);
    if (host)
      ptzTrace.command(host, ["preset", action.transport, action.preset, action.speed ?? null]);
  },
  stopManual: () => manualPtz.stop(),
  smoothRunner: async ({ preset, source, signal }) => {
    const host = traceHost(source);
    if (retarget || !host || host !== finiteCameraHost) return false;
    const port = config.ptz.ndiFeedbackPort;
    const read = () => ptzTrace.read(host, { port, timeoutMs: 350 });
    const start = await read().catch(() => null);
    signal.throwIfAborted();
    if (!start) return false;
    const plan = verifiedFinitePlan(preset, start);
    if (!plan) return false;
    const second = await read().catch(() => null);
    signal.throwIfAborted();
    if (
      !second ||
      second.pan !== start.pan ||
      second.tilt !== start.tilt ||
      second.zoom !== start.zoom
    )
      return false;
    await moveFinitePtz({
      host,
      port,
      start,
      plan,
      read,
      signal,
      trace: (event) => ptzTrace.command(host, event),
    });
    return true;
  },
});
const service = new BroadcastService({
  store,
  mediaBackend,
  config: { ...config, finiteCameraHost },
  ptzController,
});
const schedules = new ScheduleService(store);
const adminCatalog = new AdminCatalogService(store, config.channelId);
const access = new AccessService(store, config.auth);
const broadcastStarts = new BroadcastStartResolver(store, access, schedules, config.channelId);
const sourceDiscovery = new SourceDiscoveryService({ intervalMs: config.discovery.ndiIntervalMs });
const ingestManager = new IngestManager({
  config: config.ingest,
  ndiDiscovery: async (source) => sourceDiscovery.listNdiSources(source),
});
const rtmpsForwarding = new RtmpsForwarding({
  store,
  apiBaseUrl: config.mediamtx.apiBaseUrl,
  channelId: config.channelId,
});
const coordinator = new LocationCommandCoordinator({
  service,
  ingestManager,
  mediaManager: mediamtxManager,
  rtmpsOutput: rtmpsForwarding,
});
const passivePresetLearning = new PassivePresetLearning();
const presetCaptureBatch = new PresetCaptureBatch({
  plan: async () => {
    const state = await store.read();
    if (state.broadcast.status === "live")
      throw Object.assign(new Error("Cannot capture presets during a live broadcast"), {
        status: 409,
      });
    if (config.ptz.transport !== "ndi")
      throw Object.assign(new Error("Automatic preset capture requires NDI control"), {
        status: 409,
      });
    const source =
      state.cameraControlSource?.type === "ndi" ? state.cameraControlSource : state.source;
    const host = configuredCameraHost(source);
    return {
      presets: state.ptz.presets,
      readPosition: () => ptzTrace.read(host, { port: config.ptz.ndiFeedbackPort }),
    };
  },
  recall: async (id, actor) => {
    await coordinator.recallPreset(id, actor, "native");
  },
  capture: async (id, position, actor) => {
    await service.savePresetPosition(id, position, actor);
    coordinator.emit("changed");
  },
});
const auth = new AuthService({ store, config: config.auth, roleResolver: access });
const rateLimiter = new AppRateLimiter();
const obsEndpoints = new ObsEndpointManager({ store, service, coordinator, host: config.obsHost });
let latestBackendHealth: MediaBackendHealth | null = null;
let probeRunning = false;
let currentCameraPreset: string | null = null;
let positionPollRunning = false;
let presetRecallsRunning = 0;
let presetRecallGeneration = 0;
const recallResults = new Map<string, { email: string; error: string | null; status: string }>();
async function recallOperatorPreset(
  presetId: string,
  actor: Actor,
  mode: "native" | "smooth",
  signal: AbortSignal,
) {
  const state = await store.read();
  const target = state.ptz.presets.find((preset) => preset.id === presetId);
  const source = cameraControlSourceFor(state);
  const host = traceHost(source);
  const cameraKey = presetCameraKey(source);
  const observe =
    config.ptz.transport === "ndi" && host && target && !target.position
      ? await passivePresetLearning
          .prepare(
            cameraKey,
            state.ptz.presets,
            target,
            () => ptzTrace.read(host, { port: config.ptz.ndiFeedbackPort, timeoutMs: 350 }),
            signal,
            async (position) => {
              if (await service.saveLearnedPresetPosition(target, position, cameraKey, signal)) {
                coordinator.emit("changed");
              }
            },
          )
          .catch(() => undefined)
      : undefined;
  if (signal.aborted)
    throw Object.assign(new Error("Preset recall was superseded by another camera command"), {
      status: 409,
    });
  references?.assertInactive();
  presetCaptureBatch.assertInactive();
  const result = await coordinator.recallPreset(
    presetId,
    actor,
    target?.position ? mode : "native",
  );
  if (observe && !signal.aborted && result.transport.movement === "ndi-preset") {
    // Passive feedback must not hold open the recall request or turn a successful
    // native recall into an operator error.
    void observe().catch(() => {});
  }
  return result;
}

function setCurrentCameraPreset(presetId: string | null) {
  if (currentCameraPreset === presetId) return;
  currentCameraPreset = presetId;
  coordinator.emit("camera-preset-changed");
}

setInterval(() => {
  if (positionPollRunning || presetRecallsRunning) return;
  const generation = presetRecallGeneration;
  positionPollRunning = true;
  void pollCurrentCameraPreset()
    .then((presetId) => {
      if (generation === presetRecallGeneration) setCurrentCameraPreset(presetId);
    })
    .catch(() => {
      if (generation === presetRecallGeneration) setCurrentCameraPreset(null);
    })
    .finally(() => {
      positionPollRunning = false;
    });
}, 2000).unref();

async function pollCurrentCameraPreset() {
  const state = await store.read();
  const host = traceHost(state.cameraControlSource || state.source);
  ptzTrace.watch(host, config.ptz.ndiFeedbackPort);
  if (
    !host ||
    references?.active ||
    presetCaptureBatch.active ||
    probeRunning ||
    !state.ptz.presets.some(({ position }) => position)
  )
    return null;
  let position = ptzTrace.stablePosition(host);
  if (!ptzTrace.enabled) {
    const options = { port: config.ptz.ndiFeedbackPort };
    const first = await readViscaPosition(host, options);
    const second = await readViscaPosition(host, options);
    if (first.pan === second.pan && first.tilt === second.tilt && first.zoom === second.zoom)
      position = second;
  }
  if (!position) return null;
  const { pan, tilt, zoom } = position;
  const matches = state.ptz.presets.filter((preset) => {
    const target =
      (host === retargetCamera && panBias && recallDestination(preset, panBias)) || preset.position;
    return (
      target &&
      Math.abs(target.pan - pan) <= rl500PresetMatchTolerance.pan &&
      Math.abs(target.tilt - tilt) <= rl500PresetMatchTolerance.tilt &&
      Math.abs(target.zoom - zoom) <= rl500PresetMatchTolerance.zoom
    );
  });
  return matches.length === 1 ? matches[0]!.id : null;
}
if (
  process.env.STEEPLE_PASSIVE_CALIBRATION === "1" &&
  process.env.STEEPLE_PRESET_REFERENCES_FILE &&
  ptzTrace.enabled &&
  framingCalibration
) {
  const url = config.ingest.webrtcRtspUrl;
  if (/^rtsp:\/\/(127\.0\.0\.1|localhost):\d+\/[a-zA-Z0-9_-]+$/.test(url)) {
    const candidate = async () => {
      const state = await store.read();
      const host = traceHost(cameraControlSourceFor(state));
      if (
        !host ||
        state.source.type !== "ndi" ||
        traceHost(state.source) !== host ||
        presetRecallsRunning ||
        references?.active ||
        presetCaptureBatch.active ||
        probeRunning ||
        state.broadcast.mode !== "chapel"
      )
        return null;
      const pose = ptzTrace.stablePosition(host);
      const activity = ptzTrace.lastActivity(host);
      const preset = state.ptz.presets.find((p) => p.id === currentCameraPreset);
      if (
        !pose ||
        activity === undefined ||
        !preset?.position ||
        !matchesReference(pose, preset.position, host === retargetCamera ? panBias : 0) ||
        !referenceFor(host, preset)
      )
        return null;
      return {
        host,
        id: preset.id,
        number: preset.ndiPreset,
        pose,
        activity,
        appliedPan: host === retargetCamera ? panBias : 0,
      };
    };
    setInterval(() => {
      void calibration
        .poll(candidate)
        .catch(() => console.warn("Passive calibration sample failed"));
    }, 2000).unref();
  }
}
let lastProbeAt = 0;

const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
  try {
    applySecurityHeaders(res);
    await route(req, res);
  } catch (error) {
    const finalError = await rateLimitedError(req, error);
    const status = finalError.status || 500;
    const headers: Record<string, string> = finalError.retryAfter
      ? { "retry-after": String(finalError.retryAfter) }
      : {};
    sendJson(res, status, { error: finalError.message }, headers);
  }
});

await auth.initialize();
if (config.capabilities.obsControl) await obsEndpoints.reload();
// Regenerated MediaMTX configurations must regain their live forwarding destination.
let mediaMtxInitiallyStarted = false;
mediamtxManager.on("started", () => {
  if (!mediaMtxInitiallyStarted || !config.capabilities.broadcastControls) return;
  void service
    .summary()
    .then((state) => rtmpsForwarding.mediaRestart(state.broadcast.status === "live"))
    .catch(() => console.error("Could not restore RTMPS forwarding after MediaMTX restart"));
});
await mediamtxManager.start();
mediaMtxInitiallyStarted = true;
await sourceDiscovery.start({ waitForInitial: true });
await ingestManager.startForState(await service.summary());
if (config.capabilities.broadcastControls) {
  const state = await service.summary();
  await rtmpsForwarding.sync(state.broadcast.status === "live").catch(console.error);
}

server.listen(config.port, config.host, () => {
  console.log(`Steeple Stream listening on http://${config.host}:${config.port}`);
  console.log(`Profile: ${config.profile}`);
  if (config.capabilities.obsControl)
    console.log(`OBS WebSocket unit endpoints active: ${store.listObsCredentials().length}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    server.close();
    references?.cancel(true);
    passivePresetLearning.interrupt();
    await ptzController.interruptMotion();
    await manualPtz.stop();
    await ptzTrace.close();
    await ingestManager.stop();
    await rtmpsForwarding.stop();
    sourceDiscovery.stop();
    await mediamtxManager.stop();
    await obsEndpoints.stop();
    process.exit(0);
  });
}

setInterval(
  () => {
    if (config.capabilities.recording) {
      service.cleanupExpired().catch((error) => console.error("retention cleanup failed", error));
    }
    if (config.capabilities.publicViewer) {
      try {
        store.aggregatePlaybackSessions();
      } catch (error) {
        console.error("metrics aggregation failed", error);
      }
    }
  },
  5 * 60 * 1000,
).unref();

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const method = req.method || "GET";

  // Version is intentionally unauthenticated and network-only. It exposes
  // no user/session information and lets cached clients distinguish stale UI
  // from an outdated live appliance.
  if (method === "GET" && url.pathname === "/api/version") {
    sendJson(res, 200, { commit: process.env.STEEPLE_BUILD_COMMIT || "development" });
    return;
  }

  // The shell has no user data. API calls still require authentication.
  if (method === "GET" && url.pathname === "/app-shell") {
    await sendStatic(res, publicDir, "/index.html", {
      "x-steeple-channel": encodeURIComponent(config.channelId),
      "x-steeple-public-viewer": String(config.capabilities.publicViewer),
    });
    return;
  }

  if (method === "GET" && url.pathname === "/sw.js") {
    await sendStatic(res, publicDir, "/build/sw.js", {
      "cache-control": "no-cache, must-revalidate",
      "service-worker-allowed": "/",
    });
    return;
  }

  if (method === "GET" && ["/auth/login", "/auth/google"].includes(url.pathname)) {
    if (config.auth.mode === "trusted-proxy") {
      auth.authorize(req, "operator");
      res.writeHead(302, { location: `/broadcasts/${config.channelId}/broadcaster` });
      res.end();
      return;
    }
    const returnTo =
      url.searchParams.get("returnTo") || `/broadcasts/${config.channelId}/broadcaster`;
    if (url.pathname === "/auth/login" && auth.authenticate(req)) {
      res.writeHead(302, { location: safeReturnPath(returnTo, config.channelId) });
      res.end();
      return;
    }
    await rateLimiter.authStartFor(req, config.auth);
    const target = await auth.begin(returnTo);
    res.writeHead(302, { location: target.href });
    res.end();
    return;
  }

  if (method === "GET" && url.pathname === "/auth/google/callback") {
    await rateLimiter.authCallbackFor(req, config.auth);
    const result = await auth.complete(new URL(req.url || "/", config.publicBaseUrl).href);
    res.writeHead(302, {
      location: result.returnTo,
      "set-cookie": auth.sessionCookie(result.token),
    });
    res.end();
    return;
  }

  if (method === "POST" && url.pathname === "/auth/logout") {
    auth.authorize(req, "operator", { csrfRequired: true });
    auth.logout(req);
    res.writeHead(204, { "set-cookie": auth.clearCookie() });
    res.end();
    return;
  }

  if (method === "GET" && url.pathname === "/api/session") {
    const principal = auth.authenticate(req);
    sendJson(
      res,
      principal ? 200 : 401,
      principal || { error: "Authentication required", loginUrl: "/auth/login" },
    );
    return;
  }

  if (method === "GET" && url.pathname === "/api/health") {
    auth.authorize(req, "operator");
    sendJson(res, 200, await healthSummary());
    return;
  }

  if (method === "GET" && url.pathname === "/api/state") {
    auth.authorize(req, "operator");
    sendJson(res, 200, await operatorSummary());
    return;
  }

  if (method === "GET" && url.pathname === "/api/events") {
    const actor = auth.authorize(req, "operator");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    const sendState = async () =>
      res.write(`event: state\ndata: ${JSON.stringify(await operatorSummary())}\n\n`);
    const sendHealth = async (options: HealthOptions) =>
      res.write(`event: health\ndata: ${JSON.stringify(await healthSummary(options))}\n\n`);
    const stateListener = () => sendState().catch(() => {});
    const healthListener = () => sendHealth({ refreshBackend: false }).catch(() => {});
    const sendCameraPreset = () =>
      res.write(
        `event: camera-preset\ndata: ${JSON.stringify({ presetId: currentCameraPreset })}\n\n`,
      );
    const sendRecallResult = (operationId: string) => {
      const result = recallResults.get(operationId);
      if (result && result.email === actor.email)
        res.write(
          `event: preset-recall-result\ndata: ${JSON.stringify({ operationId, error: result.error, status: result.status })}\n\n`,
        );
    };
    coordinator.on("changed", stateListener);
    coordinator.on("health-changed", healthListener);
    coordinator.on("camera-preset-changed", sendCameraPreset);
    coordinator.on("preset-recall-result", sendRecallResult);
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15000);
    req.on("close", () => {
      clearInterval(heartbeat);
      coordinator.off("changed", stateListener);
      coordinator.off("health-changed", healthListener);
      coordinator.off("camera-preset-changed", sendCameraPreset);
      coordinator.off("preset-recall-result", sendRecallResult);
    });
    res.write(
      `event: version\ndata: ${JSON.stringify({ commit: process.env.STEEPLE_BUILD_COMMIT || "development" })}\n\n`,
    );
    sendCameraPreset();
    for (const operationId of recallResults.keys()) sendRecallResult(operationId);
    await sendState();
    await sendHealth({ refreshBackend: true });
    return;
  }

  if (method === "GET" && url.pathname === "/api/public-state") {
    const publicState = await service.publicSummary();
    const activeOccurrenceKey = publicState.broadcast.association?.occurrenceKey;
    sendJson(res, 200, {
      ...publicState,
      upcoming: schedules
        .upcoming({ channelId: config.channelId })
        .filter((occurrence) => occurrence.key !== activeOccurrenceKey),
    });
    return;
  }

  if (method === "GET" && url.pathname === "/api/admin/catalog") {
    auth.authorize(req, "administrator");
    sendJson(res, 200, adminCatalog.list());
    return;
  }

  if (method === "POST" && url.pathname === "/api/admin/units") {
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(res, 201, adminCatalog.saveUnit(await parseJson(req)));
    return;
  }

  const adminUnitMatch = /^\/api\/admin\/units\/([^/]+)$/.exec(url.pathname);
  if (method === "PUT" && adminUnitMatch) {
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(
      res,
      200,
      adminCatalog.saveUnit(await parseJson(req), decodeURIComponent(adminUnitMatch[1] || "")),
    );
    return;
  }

  if (method === "POST" && url.pathname === "/api/admin/schedules") {
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(res, 201, adminCatalog.saveSchedule(await parseJson(req)));
    return;
  }

  if (method === "GET" && url.pathname === "/api/admin/access") {
    auth.authorize(req, "administrator");
    sendJson(res, 200, { people: access.listPeople() });
    return;
  }

  if (method === "POST" && url.pathname === "/api/admin/people") {
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(res, 201, access.save(await parseJson(req)));
    return;
  }

  const adminPersonMatch = /^\/api\/admin\/people\/([^/]+)$/.exec(url.pathname);
  if (method === "PUT" && adminPersonMatch) {
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(
      res,
      200,
      access.save(await parseJson(req), decodeURIComponent(adminPersonMatch[1] || "")),
    );
    return;
  }

  const adminScheduleMatch = /^\/api\/admin\/schedules\/([^/]+)$/.exec(url.pathname);
  if (method === "PUT" && adminScheduleMatch) {
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(
      res,
      200,
      adminCatalog.saveSchedule(
        await parseJson(req),
        decodeURIComponent(adminScheduleMatch[1] || ""),
      ),
    );
    return;
  }

  const occurrenceMatch = /^\/api\/public-occurrences\/([^/]+)\/(\d{4}-\d{2}-\d{2})$/.exec(
    url.pathname,
  );
  if (method === "GET" && occurrenceMatch) {
    const occurrence = schedules.occurrence(
      decodeURIComponent(occurrenceMatch[1] || ""),
      occurrenceMatch[2] || "",
    );
    sendJson(res, occurrence ? 200 : 404, occurrence || { error: "Broadcast not found" });
    return;
  }

  if (url.pathname === "/api/broadcast/rtmps") {
    requireCapability("broadcastControls");
    if (method === "GET") {
      auth.authorize(req, "operator");
      sendJson(res, 200, await rtmpsForwarding.summary());
      return;
    }
    if (method === "PUT") {
      auth.authorize(req, "operator", { csrfRequired: true });
      sendJson(res, 200, await rtmpsForwarding.configure(await parseJson(req)));
      return;
    }
  }

  if (method === "POST" && url.pathname === "/api/broadcast/start") {
    requireCapability("broadcastControls");
    const actor = auth.authorize(req, "operator", { csrfRequired: true });
    references?.assertInactive();
    presetCaptureBatch.assertInactive();
    const current = await service.summary();
    if (current.broadcast.status === "live") {
      sendJson(res, 200, await coordinator.start(actor));
      return;
    }
    const body = await parseJson(req);
    const resolution = broadcastStarts.resolve(
      actor,
      typeof body.unitId === "string" ? body.unitId : undefined,
    );
    if (resolution.status === "unit-selection-required") {
      sendJson(res, 409, {
        error: "Choose the unit that is broadcasting",
        code: "unit-selection-required",
        units: resolution.units,
      });
      return;
    }
    sendJson(res, 200, await coordinator.start(actor, resolution.association));
    return;
  }

  if (method === "POST" && url.pathname === "/api/broadcast/end") {
    requireCapability("broadcastControls");
    const actor = auth.authorize(req, "operator", { csrfRequired: true });
    sendJson(res, 200, await coordinator.end(actor));
    return;
  }

  if (method === "POST" && url.pathname === "/api/broadcast/mode") {
    requireCapability("sceneControls");
    const actor = auth.authorize(req, "operator", { csrfRequired: true });
    const body = await parseJson(req);
    sendJson(res, 200, await coordinator.setMode(sceneMode(body.mode), actor));
    return;
  }

  if (method === "PUT" && url.pathname === "/api/source") {
    const actor = auth.authorize(req, "administrator", { csrfRequired: true });
    const body = await parseJson(req);
    references?.assertInactive();
    presetCaptureBatch.assertInactive();
    passivePresetLearning.interrupt();
    await ptzController.interruptMotion();
    await manualPtz.stop();
    sendJson(res, 200, await coordinator.updateSource(body, actor));
    return;
  }

  if (method === "PUT" && url.pathname === "/api/camera-control-source") {
    const actor = auth.authorize(req, "administrator", { csrfRequired: true });
    const body = await parseJson(req);
    references?.assertInactive();
    presetCaptureBatch.assertInactive();
    passivePresetLearning.interrupt();
    await ptzController.interruptMotion();
    await manualPtz.stop();
    sendJson(res, 200, await coordinator.updateCameraControlSource(body, actor));
    return;
  }

  if (
    method === "POST" &&
    (url.pathname === "/api/sources/manual" || url.pathname === "/api/sources/configured")
  ) {
    const actor = auth.authorize(req, "administrator", { csrfRequired: true });
    const body = await parseJson(req);
    sendJson(res, 201, await coordinator.addManualSource(body, actor));
    return;
  }

  if (method === "GET" && url.pathname === "/api/sources") {
    auth.authorize(req, "administrator");
    sourceDiscovery.triggerRefresh();
    sendJson(res, 200, await sourceCatalogSummary({ refreshBackend: false }));
    return;
  }

  if (method === "GET" && url.pathname === "/api/sources/ndi") {
    auth.authorize(req, "administrator");
    sourceDiscovery.triggerRefresh();
    const catalog = await sourceCatalogSummary({ refreshBackend: false });
    sendJson(res, 200, {
      sources: catalog.sources
        .filter((source) => source.type === "ndi")
        .map((source) => ({
          name: source.source.ndi.sourceName,
          urlAddress: source.source.ndi.urlAddress,
          source: source.discoveryMethod || source.origin,
          configured: source.configured,
          available: source.available,
        })),
      discovery: catalog.discovery,
    });
    return;
  }

  if (method === "POST" && url.pathname === "/api/viewers") {
    requireCapability("publicViewer");
    const body = await parseJson(req);
    sendJson(
      res,
      200,
      await service.registerViewer({
        name: body.name,
        sessionId: body.sessionId,
        userAgent: req.headers["user-agent"],
        ip: clientIp(req, config.auth),
      }),
    );
    return;
  }

  if (method === "POST" && url.pathname === "/api/playback-sessions") {
    requireCapability("publicViewer");
    const body = await parseJson(req);
    if (!body.id || !body.viewerId || !String(body.viewerName || "").trim()) {
      sendJson(res, 400, { error: "Playback session id, viewer id, and viewer name are required" });
      return;
    }
    store.upsertPlaybackSession({
      id: String(body.id),
      viewerId: String(body.viewerId),
      viewerName: String(body.viewerName).trim().slice(0, 80),
      locationId: config.channelId,
      broadcastId: optionalString(body.broadcastId),
      transport: optionalString(body.transport),
      candidateType: optionalString(body.candidateType),
      startedAt: optionalString(body.startedAt) || undefined,
      endedAt: optionalString(body.endedAt),
      watchSeconds: optionalNumber(body.watchSeconds),
      startupMs: optionalNumber(body.startupMs),
      bufferingMs: optionalNumber(body.bufferingMs),
      bufferingCount: optionalNumber(body.bufferingCount),
      reconnectCount: optionalNumber(body.reconnectCount),
      fallbackReason: optionalString(body.fallbackReason),
      terminalError: optionalString(body.terminalError),
      ip: clientIp(req, config.auth),
      userAgent: req.headers["user-agent"] || null,
    } satisfies PlaybackSession);
    sendJson(res, 202, { accepted: true });
    return;
  }

  if (url.pathname === "/api/admin/camera/references" && (method === "GET" || method === "POST")) {
    auth.authorize(req, "administrator", { csrfRequired: method === "POST" });
    res.setHeader("cache-control", "private, no-store");
    const body = method === "POST" ? await parseJson(req) : null;
    const state = await store.read();
    if (
      !references ||
      !retargetCamera ||
      !retarget ||
      !reframeProjection ||
      traceHost(cameraControlSourceFor(state)) !== retargetCamera
    ) {
      sendJson(res, 409, { error: "Select a calibrated NDI camera first." });
      return;
    }
    const presets = state.ptz.presets.filter((p) => p.protocol === "ndi" && p.position);
    const history = calibration.history();
    const age = process.env.STEEPLE_REFERENCE_AGE;
    const recipient = process.env.STEEPLE_REFERENCE_RECIPIENT;
    if (method === "GET" && url.searchParams.has("backup") && age && recipient) {
      const { stdout } = await asyncCommand(runAge)(age, ["-r", recipient, references.file], {
        encoding: "buffer",
        maxBuffer: 64000000,
        timeout: 15000,
      });
      res.setHeader("Content-Disposition", 'attachment; filename="references.json.age"');
      res.end(stdout);
      return;
    }
    if (method === "GET" && url.searchParams.has("image")) {
      const image = references.image(url.searchParams.get("image")!);
      if (!image) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader("Content-Type", "image/jpeg");
      res.end(Buffer.from(image, "base64"));
      return;
    }
    if (body) {
      if (body.action === "cancel") references.cancel();
      else if (
        (body.action === "approve" || body.action === "reject") &&
        typeof body.token === "string"
      ) {
        references.decide(body.token, body.action === "approve", presets);
        referenceFor = loadPresetReferences(references.file);
        coordinator.emit("changed");
      } else if (
        (body.action === "capture" && typeof body.id === "string") ||
        (body.action === "sweep" && body.empty === true)
      ) {
        presetCaptureBatch.assertInactive();
        if (
          state.broadcast.status === "live" ||
          state.broadcast.mode !== "chapel" ||
          state.source.type !== "ndi" ||
          traceHost(state.source) !== retargetCamera ||
          probeRunning ||
          presetRecallsRunning
        )
          throw Object.assign(new Error("Use the idle camera feed outside a broadcast."), {
            status: 409,
          });
        passivePresetLearning.interrupt();
        const port = config.ptz.ndiFeedbackPort;
        void references.start(body.action === "sweep" ? null : String(body.id), presets, history, {
          read: () => ptzTrace.read(retargetCamera, { port, timeoutMs: 650 }),
          focus: () => readFocus(retargetCamera, port),
          photo: () => capturePhoto(config.ingest.webrtcRtspUrl),
          covers: (pose) => reframeProjection.covers(pose),
          move: async (target) => {
            const result = await retarget.recall(target, (current) =>
              selectReplacement(
                current,
                { pan: 0, tilt: 0, zoom: 0 },
                current,
                target,
                undefined,
                framingProjection,
              ),
            );
            if (result !== "recalled") throw Error("Movement incomplete");
          },
        });
      } else {
        sendJson(res, 400, { error: "Invalid reference action" });
        return;
      }
    }
    sendJson(res, 200, {
      ...references.snapshot(presets, history),
      backup: Boolean(age && recipient),
    });
    return;
  }
  if (method === "POST" && url.pathname === "/api/admin/camera/probe") {
    auth.authorize(req, "administrator", { csrfRequired: true });
    references?.assertInactive();
    if (probeRunning || Date.now() - lastProbeAt < 5000)
      throw Object.assign(new Error("Camera probe is already running or was run recently"), {
        status: 429,
      });
    const state = await store.read();
    const source =
      state.cameraControlSource?.type === "ndi" ? state.cameraControlSource : state.source;
    const host = configuredCameraHost(source);
    lastProbeAt = Date.now();
    probeRunning = true;
    try {
      sendJson(res, 200, await probeVisca(host, { port: config.ptz.port }));
    } finally {
      probeRunning = false;
    }
    return;
  }

  if (method === "GET" && url.pathname === "/api/admin/camera/capture-all") {
    auth.authorize(req, "administrator");
    sendJson(res, 200, presetCaptureBatch.snapshot());
    return;
  }

  if (method === "POST" && url.pathname === "/api/admin/camera/capture-all") {
    const actor = auth.authorize(req, "administrator", { csrfRequired: true });
    passivePresetLearning.interrupt();
    references?.assertInactive();
    sendJson(res, 202, await presetCaptureBatch.start(actor));
    return;
  }

  if (method === "POST" && url.pathname === "/api/admin/camera/capture-all/cancel") {
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(res, 200, presetCaptureBatch.cancel());
    return;
  }

  if (method === "GET" && url.pathname.startsWith("/api/ptz/reference/")) {
    auth.authorize(req, "operator");
    const state = await store.read();
    const host = traceHost(cameraControlSourceFor(state));
    const reference = state.ptz.presets
      .map((preset) => referenceFor(host, preset))
      .find((entry) => entry?.url === url.pathname);
    if (!reference) {
      sendJson(res, 404, { error: "Unknown preset reference" });
      return;
    }
    res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "private, no-store" });
    res.end(reference.thumbnail);
    return;
  }

  const framePanorama = method === "GET" && url.pathname === "/api/ptz/frame/panorama";
  if (
    framePanorama ||
    ((method === "GET" || method === "POST") && url.pathname === "/api/ptz/frame")
  ) {
    auth.authorize(req, "operator", { csrfRequired: method === "POST" });
    references?.assertInactive();
    presetCaptureBatch.assertInactive();
    const body = method === "POST" ? await parseJson(req) : null;
    const state = await store.read();
    if (
      !retarget ||
      !retargetCamera ||
      !reframeCalibration?.wideFocalLength ||
      !reframeCalibration.panRange ||
      !reframeCalibration.tiltRange ||
      !reframeProjection ||
      state.source.type !== "ndi" ||
      traceHost(state.source) !== retargetCamera ||
      traceHost(cameraControlSourceFor(state)) !== retargetCamera
    )
      throw Object.assign(new Error("Shot framing requires a calibrated preview of this camera."), {
        status: 409,
      });
    if (framePanorama) {
      await sendStatic(res, path.dirname(framePanoramaFile), path.basename(framePanoramaFile), {
        "cache-control": "private, no-store",
      });
      return;
    }
    if (presetRecallsRunning || probeRunning)
      throw Object.assign(new Error("Wait for the camera to stop, then try again."), {
        status: 409,
      });

    const options = { port: config.ptz.ndiFeedbackPort, timeoutMs: 350 };
    if (!body) {
      const first = await ptzTrace.read(retargetCamera, options);
      const pose = await ptzTrace.read(retargetCamera, options);
      if (!sameFramingPose(first, pose) || !reframeProjection.covers(pose))
        throw Object.assign(new Error("Start from a stationary shot within the framing range."), {
          status: 409,
        });
      sendJson(res, 200, { pose, calibration: reframeCalibration });
      return;
    }

    const start = framingPose(body.start);
    const target = framingPose(body.target);
    const projection = reframeProjection;
    if (!projection.covers(start) || !projection.covers(target))
      throw Object.assign(new Error("The shot is outside the allowed framing range."), {
        status: 400,
      });
    passivePresetLearning.interrupt();
    presetRecallGeneration++;
    setCurrentCameraPreset(null);
    presetRecallsRunning++;
    try {
      const result = await retarget.recall(target, (current) => {
        if (!sameFramingPose(start, current) || !projection.covers(current))
          throw Object.assign(
            new Error("The camera moved while framing. Open Reframe Shot again."),
            {
              status: 409,
            },
          );
        return selectReplacement(
          current,
          { pan: 0, tilt: 0, zoom: 0 },
          current,
          target,
          undefined,
          framingProjection,
        );
      });
      if (result !== "recalled")
        throw Object.assign(new Error("The camera did not complete the shot. Check the preview."), {
          status: 409,
        });
      sendJson(res, 200, { moved: true });
    } finally {
      presetRecallsRunning--;
    }
    return;
  }

  if (method === "POST" && url.pathname === "/api/ptz/move") {
    const actor = auth.authorize(req, "operator", { csrfRequired: true });
    const body = await parseJson(req);
    references?.assertInactive();
    presetCaptureBatch.assertInactive();
    const velocity = cameraVelocity(body);
    const session = typeof body.session === "string" ? body.session : "";
    if (!session || session.length > 100)
      throw Object.assign(new Error("Camera control session is required"), { status: 400 });
    const sequence = body.sequence;
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0)
      throw Object.assign(new Error("Camera control sequence is required"), { status: 400 });
    const state = await store.read();
    passivePresetLearning.interrupt();
    await ptzController.interruptMotion();
    await manualPtz.move(
      state.cameraControlSource || state.source,
      `${actor.email || "local"}:${session}`,
      velocity,
      sequence,
    );
    sendJson(res, 200, { accepted: true });
    return;
  }

  if (method === "POST" && url.pathname === "/api/ptz/stop") {
    auth.authorize(req, "operator", { csrfRequired: true });
    references?.cancel(true);
    presetCaptureBatch.cancel();
    passivePresetLearning.interrupt();
    await ptzController.interruptMotion();
    await manualPtz.stop();
    sendJson(res, 200, { stopped: true });
    return;
  }

  if (method === "GET" && url.pathname === "/api/ptz/current-preset") {
    auth.authorize(req, "operator");
    sendJson(res, 200, { presetId: currentCameraPreset });
    return;
  }

  const recallStatus = /^\/api\/ptz\/recall\/([a-f0-9-]{36})$/i.exec(url.pathname);
  if (method === "GET" && recallStatus) {
    const actor = auth.authorize(req, "operator");
    const result = recallResults.get(recallStatus[1]!);
    if (result && result.email === actor.email) {
      sendJson(res, 200, { error: result.error, status: result.status });
    } else {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
    }
    return;
  }

  if (method === "POST" && url.pathname === "/api/ptz/recall") {
    const actor = auth.authorize(req, "operator", { csrfRequired: true });
    const body = await parseJson(req);
    references?.assertInactive();
    presetCaptureBatch.assertInactive();
    if (body.mode !== undefined && body.mode !== "native" && body.mode !== "smooth")
      throw Object.assign(new Error("Invalid preset recall mode"), { status: 400 });
    const operationId = body.operationId;
    if (
      operationId !== undefined &&
      (body.mode !== "smooth" ||
        typeof operationId !== "string" ||
        !/^[a-f0-9-]{36}$/i.test(operationId))
    )
      throw Object.assign(new Error("Invalid recall operation ID"), { status: 400 });
    presetRecallGeneration++;
    presetRecallsRunning++;
    setCurrentCameraPreset(null);
    const presetId = String(body.presetId || "");
    const signal = passivePresetLearning.begin();
    const recall = recallOperatorPreset(presetId, actor, body.mode || "native", signal).finally(
      () => {
        presetRecallsRunning--;
      },
    );
    if (typeof operationId === "string") {
      const finish = (status: string, error: string | null) => {
        recallResults.set(operationId, { email: actor.email, error, status });
        if (recallResults.size > 32) recallResults.delete(recallResults.keys().next().value!);
        coordinator.emit("preset-recall-result", operationId);
      };
      void recall.then(
        (result) => finish(result.transport.status, null),
        (error: unknown) => finish("failed", asError(error).message),
      );
      sendJson(res, 202, { operationId });
      return;
    }
    sendJson(res, 200, await recall);
    return;
  }

  if (method === "POST" && url.pathname === "/api/ptz/capture") {
    const actor = auth.authorize(req, "administrator", { csrfRequired: true });
    const body = await parseJson(req);
    references?.assertInactive();
    presetCaptureBatch.assertInactive();
    sendJson(res, 200, await coordinator.capturePreset(String(body.presetId || ""), actor));
    return;
  }

  if (method === "POST" && url.pathname === "/api/retention/cleanup") {
    requireCapability("recording");
    auth.authorize(req, "administrator", { csrfRequired: true });
    sendJson(res, 200, await service.cleanupExpired());
    return;
  }

  if (method === "GET" && url.pathname === "/api/obs-credentials") {
    requireCapability("obsControl");
    auth.authorize(req, "administrator");
    sendJson(res, 200, {
      credentials: store.listObsCredentials().map(({ id, unitName, port, enabled, createdAt }) => ({
        id,
        unitName,
        port,
        enabled,
        createdAt,
      })),
    });
    return;
  }

  if (method === "POST" && url.pathname === "/api/obs-credentials") {
    requireCapability("obsControl");
    auth.authorize(req, "administrator", { csrfRequired: true });
    const body = await parseJson(req);
    if (
      !String(body.unitName || "").trim() ||
      !Number.isInteger(Number(body.port)) ||
      Number(body.port) < 1024 ||
      Number(body.port) > 65535
    ) {
      sendJson(res, 400, { error: "Unit name and a port from 1024 through 65535 are required" });
      return;
    }
    const credential = store.createObsCredential({
      unitName: String(body.unitName),
      port: Number(body.port),
    });
    await obsEndpoints.reload();
    sendJson(res, 201, credential);
    return;
  }

  if (
    (method === "GET" || method === "HEAD") &&
    (url.pathname === "/admin" || url.pathname.startsWith("/admin/"))
  ) {
    const principal = auth.authenticate(req);
    if (!principal) {
      res.writeHead(302, { location: `/auth/login?returnTo=${encodeURIComponent(url.pathname)}` });
      res.end();
      return;
    }
    if (principal.role !== "administrator") {
      res.writeHead(302, { location: `/broadcasts/${config.channelId}/broadcaster` });
      res.end();
      return;
    }
    await sendStatic(res, publicDir, "/index.html");
    return;
  }

  if ((method === "GET" || method === "HEAD") && url.pathname === "/broadcaster") {
    res.writeHead(302, { location: `/broadcasts/${config.channelId}/broadcaster` });
    res.end();
    return;
  }

  if (method === "GET" && url.pathname === `/broadcasts/${config.channelId}/admin`) {
    const principal = auth.authenticate(req);
    if (!principal) {
      res.writeHead(302, { location: `/auth/login?returnTo=${encodeURIComponent(url.pathname)}` });
      res.end();
      return;
    }
    if (principal.role !== "administrator") {
      res.writeHead(302, { location: `/broadcasts/${config.channelId}/broadcaster` });
      res.end();
      return;
    }
    await sendStatic(res, publicDir, "/index.html");
    return;
  }

  if (method === "GET" && url.pathname === `/broadcasts/${config.channelId}/broadcaster`) {
    if (!auth.authenticate(req)) {
      res.writeHead(302, { location: `/auth/login?returnTo=${encodeURIComponent(url.pathname)}` });
      res.end();
      return;
    }
    await sendStatic(res, publicDir, "/index.html");
    return;
  }

  if (method === "GET" && url.pathname === `/broadcasts/${config.channelId}`) {
    requireCapability("publicViewer");
    await sendStatic(res, publicDir, "/index.html");
    return;
  }

  if (method === "GET" && /^\/broadcasts\/[^/]+\/\d{4}-\d{2}-\d{2}$/.test(url.pathname)) {
    requireCapability("publicViewer");
    await sendStatic(res, publicDir, "/index.html");
    return;
  }

  if ((method === "GET" || method === "HEAD") && url.pathname.startsWith("/hls/")) {
    if (!config.capabilities.publicViewer) auth.authorize(req, "operator");
    const state = await service.summary();
    if (state.broadcast.status !== "live" && !auth.authenticate(req)) {
      sendJson(res, 404, { error: "Broadcast is not live" });
      return;
    }
    await proxyHttp(
      req,
      res,
      config.mediamtx.hlsProxyBaseUrl,
      url.pathname.replace(/^\/hls/, "") + url.search,
    );
    return;
  }

  if (
    ["POST", "PATCH", "DELETE", "OPTIONS"].includes(method) &&
    url.pathname.startsWith("/webrtc/")
  ) {
    const state = await service.summary();
    if (state.broadcast.status !== "live" && !auth.authenticate(req)) {
      sendJson(res, 404, { error: "Broadcast is not live" });
      return;
    }
    await proxyHttp(
      req,
      res,
      "http://127.0.0.1:8889",
      url.pathname.replace(/^\/webrtc/, "") + url.search,
      { locationPrefix: "/webrtc" },
    );
    return;
  }

  if ((method === "GET" || method === "HEAD") && url.pathname.startsWith("/recordings/")) {
    requireCapability("recording");
    const id = decodeURIComponent(url.pathname.slice("/recordings/".length));
    const state = await service.summary();
    const recording = state.recordings.find(
      (entry) => entry.id === id && entry.status === "available",
    );
    if (
      !recording ||
      !recording.startedAt ||
      !recording.endedAt ||
      new Date(recording.expiresAt) <= new Date()
    ) {
      sendJson(res, 404, { error: "Recording not found" });
      return;
    }
    const duration = Math.max(
      1,
      (new Date(recording.endedAt).getTime() - new Date(recording.startedAt).getTime()) / 1000,
    );
    const query = new URLSearchParams({
      path: config.channelId,
      start: recording.startedAt,
      duration: String(duration),
      format: "mp4",
    });
    await proxyHttp(req, res, config.mediamtx.playbackBaseUrl, `/get?${query}`);
    return;
  }

  if (
    method === "GET" &&
    (url.pathname.startsWith("/assets/") ||
      url.pathname.startsWith("/build/") ||
      url.pathname.startsWith("/vendor/"))
  ) {
    await sendStatic(res, publicDir, url.pathname);
    return;
  }

  if (method === "GET" && url.pathname === "/") {
    if (config.capabilities.publicViewer) {
      await sendStatic(res, publicDir, "/index.html");
    } else {
      res.writeHead(302, { location: `/broadcasts/${config.channelId}/broadcaster` });
      res.end();
    }
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

async function rateLimitedError(req: IncomingMessage, value: unknown): Promise<Error> {
  const error = asError(value);
  if (error.status !== 401 || !(req.url || "").startsWith("/api/")) return error;
  try {
    await rateLimiter.unauthenticatedApiFor(req, config.auth);
    return error;
  } catch (rateLimitError) {
    return asError(rateLimitError);
  }
}

type CapabilityName = Exclude<keyof typeof config.capabilities, "profile">;

function requireCapability(name: CapabilityName): void {
  if (config.capabilities[name]) return;
  const error = new Error(`Capability is disabled in ${config.profile} profile: ${name}`);
  error.status = 404;
  throw error;
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "same-origin");
  res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader(
    "content-security-policy",
    "default-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; style-src 'self'; script-src 'self'",
  );
}

interface HealthOptions {
  refreshBackend?: boolean;
}

async function healthSummary({ refreshBackend = true }: HealthOptions = {}) {
  let backend = latestBackendHealth;
  if (refreshBackend || !backend) {
    backend = await mediaBackend.getHealth(config.channelId);
    latestBackendHealth = backend;
  }
  return {
    ok: true,
    app: "steeple-stream",
    backend,
    ingest: ingestManager.status(),
    ...(config.capabilities.broadcastControls ? { rtmps: await rtmpsForwarding.summary() } : {}),
    discovery: sourceDiscovery.status(),
  };
}

async function sourceCatalogSummary({ refreshBackend = true }: HealthOptions = {}) {
  const state = await service.summary();
  const health = await healthSummary({ refreshBackend });
  return buildSourceCatalog({
    activeSource: state.source,
    cameraControlSource: state.cameraControlSource,
    manualSources: state.manualSources || state.configuredSources || [],
    discoveredNdiSources: sourceDiscovery.listNdiSources(),
    discoveryStatus: sourceDiscovery.status(),
    ingestStatus: health.ingest,
    backendHealth: health.backend,
  });
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function optionalString(value: unknown): string | null {
  return value === undefined || value === null || value === "" ? null : String(value);
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function sceneMode(value: unknown): SceneMode {
  if (value === "chapel" || value === "sacrament") return value;
  const error = new Error("Mode must be chapel or sacrament");
  error.status = 400;
  throw error;
}
