import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import "../../tools/player-ui/index.ts";
import { mountViewer } from "../../public/assets/viewer.ts";

export function ViewerPage() {
  const host = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = host.current;
    if (!root) return;
    return mountViewer(root);
  }, []);

  return (
    <main className="shell" ref={host}>
      <header className="topbar">
        <Link className="brand" to="/">
          Steeple Stream
        </Link>
        <div className="status">
          <span id="status-dot" className="dot" />
          <span id="status-label">Checking stream</span>
        </div>
      </header>
      <section className="layout viewer-layout">
        <div className="video-frame" id="video-frame">
          <div className="slate">
            <div>
              <h1>Broadcast Offline</h1>
              <p>The meeting broadcast is not currently active.</p>
            </div>
          </div>
        </div>
        <div className="panel" id="name-panel">
          <h2>Viewing Broadcast</h2>
          <form className="name-form" id="name-form">
            <input
              id="viewer-name"
              name="name"
              autoComplete="name"
              placeholder="Your name"
              required
            />
            <button className="button primary" type="submit">
              Continue
            </button>
          </form>
          <p className="meta">
            Your name helps the broadcast operator understand who is connected. It is stored only
            for this broadcast system.
          </p>
        </div>
        <div className="panel">
          <h2>Status</h2>
          <div className="meta" id="details">
            Loading current broadcast status.
          </div>
        </div>
      </section>
    </main>
  );
}
