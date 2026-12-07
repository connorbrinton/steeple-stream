import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError, getJson } from "../shared/api.ts";
import { formatDateTime } from "./App.tsx";
import type { UpcomingOccurrence } from "./App.tsx";

export function OccurrencePage() {
  const { publicId = "", localDate = "" } = useParams();
  const [occurrence, setOccurrence] = useState<UpcomingOccurrence | null>(null);
  const [missing, setMissing] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [active, setActive] = useState<"live" | "replay" | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setOccurrence(null);
    setMissing(false);
    setUnavailable(false);
    setActive(null);
    getJson<UpcomingOccurrence>(
      `/api/public-occurrences/${encodeURIComponent(publicId)}/${encodeURIComponent(localDate)}`,
      controller.signal,
    )
      .then(setOccurrence)
      .catch((error) => {
        if (controller.signal.aborted) return;
        console.error(error);
        if (error instanceof ApiError && error.status === 404) setMissing(true);
        else setUnavailable(true);
      });
    return () => controller.abort();
  }, [publicId, localDate]);

  useEffect(() => {
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const state = await getJson<{
          broadcast: {
            status: "offline" | "live" | "replay";
            association: { occurrenceKey: string | null } | null;
          };
        }>("/api/public-state", controller.signal);
        const key = `${publicId}/${localDate}`;
        setActive(
          state.broadcast.association?.occurrenceKey === key && state.broadcast.status !== "offline"
            ? state.broadcast.status
            : null,
        );
      } catch (error) {
        if (!controller.signal.aborted) console.error(error);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [publicId, localDate]);

  return (
    <div className="public-shell">
      <header className="public-header">
        <Link className="public-brand" to="/">
          Steeple Stream
        </Link>
      </header>
      <main className="public-main occurrence-main">
        {occurrence ? (
          <article className="occurrence-card">
            <div className={`broadcast-badge ${active || ""}`}>
              {active === "live" ? "Live" : active === "replay" ? "Replay" : "Upcoming"}
            </div>
            <p className="public-eyebrow">{occurrence.unit.name}</p>
            <h1>{occurrence.title}</h1>
            <p className="occurrence-time">
              <time dateTime={occurrence.scheduledStart}>
                {formatDateTime(occurrence.scheduledStart)}
              </time>
            </p>
            {active ? (
              <Link
                className="button primary"
                to={`/broadcasts/${encodeURIComponent(occurrence.channelId)}`}
              >
                {active === "live" ? "Watch live" : "Watch replay"}
              </Link>
            ) : (
              <>
                <p>
                  This broadcast has not started yet. This page will become available for viewing
                  when the meeting begins.
                </p>
                <Link className="button" to="/">
                  Back to broadcasts
                </Link>
              </>
            )}
          </article>
        ) : unavailable ? (
          <div className="broadcast-empty">
            <h1>Broadcast information unavailable</h1>
            <p>Check your connection and try again.</p>
            <Link className="button" to="/">
              View broadcasts
            </Link>
          </div>
        ) : missing ? (
          <div className="broadcast-empty">
            <h1>Broadcast not found</h1>
            <p>This scheduled broadcast may have been cancelled or moved.</p>
            <Link className="button" to="/">
              View broadcasts
            </Link>
          </div>
        ) : (
          <p className="meta">Loading broadcast.</p>
        )}
      </main>
    </div>
  );
}
