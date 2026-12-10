import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link } from "react-router-dom";
import "../../tools/player-ui/index.ts";
import "../../public/assets/player.ts";
import { connection } from "../../public/assets/connection.ts";
import { getJson } from "../shared/api.ts";
import { createPlaybackReporter } from "./playbackReporter.ts";

interface Broadcast {
  id: string | null;
  status: "offline" | "live" | "replay";
  mode: "chapel" | "sacrament";
  startedAt: string | null;
  expiresAt: string | null;
  playback?: { hlsUrl?: string; webrtcUrl?: string; recordingUrl?: string };
}

interface ViewerState {
  broadcast: Broadcast;
  viewerCount: number;
}

const sessionKey = "steeple.viewerSessionId";
const nameKey = "steeple.viewerName";

function labelFor(broadcast: Broadcast) {
  if (broadcast.status === "live" && broadcast.mode === "sacrament") return "Sacrament in progress";
  if (broadcast.status === "live") return "Live";
  if (broadcast.status === "replay") return "Replay available";
  return "Offline";
}

function detailsFor(broadcast: Broadcast, viewerCount: number) {
  if (broadcast.status === "offline") return "No current broadcast.";
  const started = broadcast.startedAt ? new Date(broadcast.startedAt).toLocaleString() : "unknown";
  const expires = broadcast.expiresAt ? new Date(broadcast.expiresAt).toLocaleString() : "unknown";
  return `Started ${started}. Replay expires ${expires}. Connected names recorded: ${viewerCount}.`;
}

export function ViewerPage() {
  const frame = useRef<HTMLDivElement>(null);
  const register = useRef<(name: string) => Promise<void>>(async () => {});
  const reporter = useRef<ReturnType<typeof createPlaybackReporter> | null>(null);
  const [name, setName] = useState(() => localStorage.getItem(nameKey) || "");
  const [viewerName, setViewerName] = useState("");
  const [registering, setRegistering] = useState(false);
  const [registrationError, setRegistrationError] = useState("");
  const [state, setState] = useState<ViewerState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const registeredName = useRef("");

  useEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const sessionId = localStorage.getItem(sessionKey) || crypto.randomUUID();
    localStorage.setItem(sessionKey, sessionId);
    const player = frame.current!;
    const reports = createPlaybackReporter(sessionId, () => registeredName.current);
    reporter.current = reports;
    let refreshing = false;
    let registrationPending = false;

    const refresh = async () => {
      if (refreshing || signal.aborted) return;
      refreshing = true;
      try {
        const next = await getJson<ViewerState>("/api/public-state", signal);
        if (!signal.aborted) {
          setState(next);
          setUnavailable(false);
        }
      } catch (error) {
        if (!signal.aborted) {
          setUnavailable(true);
          console.error(error);
        }
      } finally {
        refreshing = false;
      }
    };

    register.current = async (value) => {
      if (!value || registrationPending || signal.aborted) return;
      registrationPending = true;
      setRegistering(true);
      setRegistrationError("");
      try {
        const response = await fetch("/api/viewers", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: value, sessionId }),
        });
        if (!response.ok) throw new Error(`Viewer registration returned ${response.status}`);
        if (signal.aborted) return;
        localStorage.setItem(nameKey, value);
        registeredName.current = value;
        setViewerName(value);
        void refresh();
      } catch (error) {
        if (!signal.aborted) {
          setRegistrationError(
            "Could not register your name. Check your connection and try again.",
          );
          console.error(error);
        }
      } finally {
        registrationPending = false;
        if (!signal.aborted) setRegistering(false);
      }
    };
    const stored = localStorage.getItem(nameKey);
    if (stored) void register.current(stored);
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    const unsubscribe = connection.subscribe((status) => {
      if (status === "reachable") void refresh();
    });
    return () => {
      lifetime.abort();
      unsubscribe();
      clearInterval(timer);
      reports.dispose();
      reporter.current = null;
      window.SteeplePlayer.destroy(player);
      player.replaceChildren();
      delete player.dataset.broadcastId;
    };
  }, []);

  useEffect(() => {
    const player = frame.current;
    const reports = reporter.current;
    if (!player || !reports) return;
    if (unavailable) {
      if (!player.querySelector("video"))
        window.SteeplePlayer.renderSlate(
          player,
          "Unable to connect",
          "The broadcast service is temporarily unavailable. Retrying automatically.",
        );
      return;
    }
    if (!state) return;
    const { broadcast } = state;
    if (!viewerName) {
      window.SteeplePlayer.renderSlate(
        player,
        "Name Required",
        "Enter your name to watch the broadcast.",
      );
      return;
    }
    if (broadcast.status === "replay" && broadcast.playback?.recordingUrl) {
      reports.startPlaybackSession(broadcast);
      reports.updatePlayback({ transport: "recording" });
      window.SteeplePlayer.renderRecording(player, broadcast.playback.recordingUrl, {
        autoplay: true,
        onVideo: reports.observeVideo,
      });
      return;
    }
    if (broadcast.status === "live" && broadcast.playback?.hlsUrl) {
      reports.startPlaybackSession(broadcast);
      if (player.dataset.broadcastId !== broadcast.id || !player.querySelector("video")) {
        player.dataset.broadcastId = broadcast.id || "";
        const started = performance.now();
        window.SteeplePlayer.renderHybridLive(player, broadcast.playback, {
          autoplay: true,
          timelineStartAt: broadcast.startedAt,
          streamKey: broadcast.id,
          timeoutMs: 8000,
          onVideo: reports.observeVideo,
          onTransport: ({ transport, candidateType, fallbackReason }) =>
            reports.updatePlayback({
              transport,
              candidateType,
              fallbackReason,
              startupMs: Math.round(performance.now() - started),
            }),
        });
      }
      return;
    }
    window.SteeplePlayer.renderSlate(
      player,
      "Broadcast Offline",
      "The meeting broadcast is not currently active.",
    );
  }, [state, unavailable, viewerName]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void register.current(name.trim());
  };
  const broadcast = state?.broadcast;
  const label = unavailable
    ? "Connection interrupted"
    : broadcast
      ? labelFor(broadcast)
      : "Checking stream";
  const details = unavailable
    ? "Reconnecting to the broadcast service."
    : state
      ? detailsFor(state.broadcast, state.viewerCount)
      : "Loading current broadcast status.";

  return (
    <main className="shell">
      <header className="topbar">
        <Link className="brand" to="/">
          Steeple Stream
        </Link>
        <div className="status">
          <span
            id="status-dot"
            className={`dot ${broadcast?.status === "live" ? broadcast.mode : ""}`}
          />
          <span id="status-label">{label}</span>
        </div>
      </header>
      <section className="layout viewer-layout">
        <div className="video-frame" id="video-frame" ref={frame} />
        {!viewerName && (
          <div className="panel" id="name-panel">
            <h2>Viewing Broadcast</h2>
            <form className="name-form" id="name-form" onSubmit={submit}>
              <input
                id="viewer-name"
                name="name"
                autoComplete="name"
                placeholder="Your name"
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <button className="button primary" type="submit" disabled={registering}>
                Continue
              </button>
            </form>
            <p className="meta">
              Your name helps the broadcast operator understand who is connected. It is stored only
              for this broadcast system.
            </p>
            {registrationError && <p role="alert">{registrationError}</p>}
          </div>
        )}
        <div className="panel">
          <h2>Status</h2>
          <div className="meta" id="details">
            {details}
          </div>
        </div>
      </section>
    </main>
  );
}
