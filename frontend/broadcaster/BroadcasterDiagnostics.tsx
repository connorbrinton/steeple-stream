import { useLayoutEffect, useRef, useState } from "react";
import {
  cacheDiagnostics,
  clientCommit,
  shortCommit,
  workerCommit,
} from "../../public/assets/application-updates.ts";

const fields = [
  ["Loaded UI commit", "diag-ui-commit"],
  ["Live server commit", "diag-server-commit"],
  ["Browser network signal", "diag-online"],
  ["Service worker registration", "diag-registration"],
  ["Service worker controlling page", "diag-controller"],
  ["Active service worker commit", "diag-worker-commit"],
  ["Waiting update commit", "diag-waiting-commit"],
  ["Offline control cache", "diag-cache"],
] as const;

type Field = (typeof fields)[number][1];

const initial: Record<Field, string> = {
  "diag-ui-commit": clientCommit,
  "diag-server-commit": "Checking…",
  "diag-online": "—",
  "diag-registration": "Checking…",
  "diag-controller": "—",
  "diag-worker-commit": "—",
  "diag-waiting-commit": "—",
  "diag-cache": "Checking…",
};

export function BroadcasterDiagnostics() {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const alive = useRef(false);
  const [values, setValues] = useState(initial);
  const [copyStatus, setCopyStatus] = useState("");
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current?.abort();
    };
  }, []);

  async function recheck() {
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    const { signal } = current;
    setValues({
      ...initial,
      "diag-online": navigator.onLine ? "Online (browser signal)" : "Offline",
    });
    const registration =
      "serviceWorker" in navigator
        ? await navigator.serviceWorker.getRegistration().catch(() => undefined)
        : undefined;
    if (signal.aborted) return;
    setValues((previous) => ({
      ...previous,
      "diag-registration": registration
        ? `Registered (active: ${registration.active?.state ?? "none"}; installing: ${registration.installing?.state ?? "none"})`
        : "Not registered",
      "diag-controller": navigator.serviceWorker?.controller ? "Yes" : "No",
    }));
    const results = await Promise.allSettled([
      fetch("/api/version", {
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      }).then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload: unknown = await response.json();
        if (
          typeof payload !== "object" ||
          payload === null ||
          !("commit" in payload) ||
          typeof payload.commit !== "string"
        )
          throw new Error("Unexpected response");
        return payload.commit;
      }),
      workerCommit(registration?.active ?? null),
      workerCommit(registration?.waiting ?? null),
      cacheDiagnostics(),
    ]);
    if (signal.aborted) return;
    const ids = [
      "diag-server-commit",
      "diag-worker-commit",
      "diag-waiting-commit",
      "diag-cache",
    ] as const;
    setValues((previous) => {
      const next = { ...previous };
      ids.forEach((id, index) => {
        const result = results[index]!;
        next[id] =
          result.status === "fulfilled"
            ? result.value
            : index === 0
              ? "Unreachable / older server"
              : "Unavailable";
      });
      return next;
    });
  }

  async function copy() {
    setCopyStatus("");
    try {
      await navigator.clipboard.writeText(
        fields.map(([label, id]) => `${label}: ${values[id]}`).join("\n"),
      );
      if (alive.current) setCopyStatus("Diagnostics copied");
    } catch (error) {
      if (!alive.current) return;
      console.warn("Could not copy diagnostic report", error);
      setCopyStatus("Copy failed; you can select the values above");
    }
  }

  return (
    <>
      <footer className="broadcaster-footer">
        <button
          className="diagnostics-link"
          id="diagnostics-open"
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            dialog.current?.showModal();
            void recheck();
          }}
        >
          Build <code id="app-revision">{shortCommit(clientCommit)}</code> · Diagnostics
        </button>
      </footer>
      <dialog
        ref={dialog}
        className="diagnostics-dialog"
        id="diagnostics-dialog"
        aria-labelledby="diagnostics-title"
      >
        <h2 id="diagnostics-title">Broadcaster diagnostics</h2>
        <p>Versions and offline-cache status for this device. No login details are included.</p>
        <dl className="diagnostics-grid">
          {fields.map(([label, id]) => (
            <DiagnosticField key={id} label={label} id={id} value={values[id]} />
          ))}
        </dl>
        <div className="diagnostics-actions">
          <button
            className="button"
            id="diagnostics-recheck"
            type="button"
            onClick={() => void recheck()}
          >
            Recheck
          </button>
          <button
            className="button"
            id="diagnostics-copy"
            type="button"
            onClick={() => void copy()}
          >
            Copy diagnostics
          </button>
          <button
            className="button primary"
            id="diagnostics-close"
            type="button"
            onClick={() => dialog.current?.close()}
          >
            Close
          </button>
        </div>
        <p id="diagnostics-copy-status" className="meta" role="status" hidden={!copyStatus}>
          {copyStatus}
        </p>
      </dialog>
    </>
  );
}

function DiagnosticField({ label, id, value }: { label: string; id: Field; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd id={id}>{value}</dd>
    </>
  );
}
