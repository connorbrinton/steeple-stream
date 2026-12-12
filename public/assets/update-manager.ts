export type CachePhase = "unknown" | "downloading" | "installed" | "activated";
export interface UpdateSnapshot {
  serverRevision: string | null;
  cachePhase: CachePhase;
  cacheRevision: string | null;
  refreshing: boolean;
}
export interface UpdateDependencies {
  readServer(): Promise<string | null>;
  updateCache(): Promise<void>;
  readCache(): Promise<{ phase: CachePhase; revision: string | null }>;
  activateCache(): Promise<void>;
  reload(): void;
}

export function createUpdateManager(clientRevision: string, deps: UpdateDependencies) {
  let snapshot: UpdateSnapshot = {
    serverRevision: null,
    cachePhase: "unknown",
    cacheRevision: null,
    refreshing: false,
  };
  const listeners = new Set<() => void>();
  let checking: Promise<void> | undefined;
  let queued = false;
  let generation = 0;

  function publish(patch: Partial<UpdateSnapshot>) {
    const next = { ...snapshot, ...patch };
    if (
      next.serverRevision === snapshot.serverRevision &&
      next.cachePhase === snapshot.cachePhase &&
      next.cacheRevision === snapshot.cacheRevision &&
      next.refreshing === snapshot.refreshing
    )
      return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  async function inspectCache() {
    const request = ++generation;
    try {
      const cache = await deps.readCache();
      if (request !== generation) return;
      publish({ cachePhase: cache.phase, cacheRevision: cache.revision });
    } catch {
      // Preserve last known state when a worker is temporarily unresponsive.
    }
  }

  function check(): Promise<void> {
    if (snapshot.refreshing) return Promise.resolve();
    if (checking) {
      queued = true;
      return checking;
    }
    checking = (async () => {
      do {
        queued = false;
        try {
          const revision = await deps.readServer();
          if (revision) publish({ serverRevision: revision });
        } catch {
          // Version discovery can fail offline without invalidating the cache.
        }
        try {
          await deps.updateCache();
        } catch {
          // An unsuccessful installation leaves the previous shell usable.
        }
        await inspectCache();
      } while (queued && !snapshot.refreshing);
    })().finally(() => {
      checking = undefined;
    });
    return checking;
  }

  function canRefresh() {
    return (
      snapshot.cacheRevision !== null &&
      snapshot.cacheRevision !== clientRevision &&
      (snapshot.cachePhase === "installed" || snapshot.cachePhase === "activated")
    );
  }

  async function refresh() {
    if (!canRefresh() || snapshot.refreshing) return false;
    publish({ refreshing: true });
    try {
      // Drain an outstanding update check before requesting activation.
      // Do not start new update jobs while the operator is refreshing.
      await checking;
      if (snapshot.cachePhase === "installed") await deps.activateCache();
      await inspectCache();
      if (snapshot.cachePhase !== "activated" || !canRefresh())
        throw new Error("The new application is not active yet");
      deps.reload();
      return true;
    } catch (error) {
      console.warn("Application refresh failed", error);
      return false;
    } finally {
      publish({ refreshing: false });
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    check,
    inspectCache,
    canRefresh,
    refresh,
  };
}
