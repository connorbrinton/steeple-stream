import { matchPrecache, precache } from "workbox-precaching";

// Workbox handles revisions, atomic installation, and obsolete entry cleanup.
// Do not add a global precache route: legacy camera administration pages still receive
// network HTML and must not mix it with a different cached build.
// oxlint-disable-next-line no-underscore-dangle -- Workbox injection point is required.
precache(self.__WB_MANIFEST);

// Activate only after Workbox has successfully precached the complete shell.
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

// Let the existing page continue running and use the new shell on its next navigation.
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") void self.skipWaiting();
  if (event.data?.type === "GET_VERSION") {
    event.ports?.[0]?.postMessage({
      commit: __STEEPLE_BUILD_COMMIT__,
    });
  }
});

function isPublicAppPath(pathname) {
  return pathname === "/" || /^\/broadcasts\/[^/]+(?:\/\d{4}-\d{2}-\d{2})?$/.test(pathname);
}

function isBroadcasterPath(pathname) {
  return /^\/broadcasts\/[^/]+\/broadcaster$/.test(pathname);
}

function isCameraAdminPath(pathname) {
  return /^\/broadcasts\/[^/]+\/admin$/.test(pathname);
}

function isManagementPath(pathname) {
  return /^\/admin(?:\/(?:units|schedules|people))?\/?$/.test(pathname);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (
    request.mode === "navigate" &&
    (isPublicAppPath(url.pathname) ||
      isBroadcasterPath(url.pathname) ||
      isCameraAdminPath(url.pathname) ||
      isManagementPath(url.pathname) ||
      url.pathname === "/broadcaster")
  ) {
    event.respondWith(
      (async () => {
        const shell = await matchPrecache("/app-shell");
        if (!shell) return fetch(request);
        const channel = shell.headers.get("x-steeple-channel");
        const publicViewer = shell.headers.get("x-steeple-public-viewer");
        if (!channel || publicViewer === null) return fetch(request);
        if (url.pathname === "/broadcaster" || (url.pathname === "/" && publicViewer === "false"))
          return Response.redirect(new URL("/broadcasts/" + channel + "/broadcaster", url).href);
        if (isManagementPath(url.pathname)) return shell;
        if (isCameraAdminPath(url.pathname))
          return url.pathname === "/broadcasts/" + channel + "/admin" ? shell : fetch(request);
        if (isBroadcasterPath(url.pathname))
          return url.pathname === "/broadcasts/" + channel + "/broadcaster"
            ? shell
            : fetch(request);
        if (publicViewer !== "true") return fetch(request);
        if (/^\/broadcasts\/[^/]+$/.test(url.pathname) && url.pathname !== "/broadcasts/" + channel)
          return fetch(request);
        return shell;
      })(),
    );
    return;
  }

  if (url.pathname.startsWith("/build/") || url.pathname === "/vendor/hls.min.js") {
    event.respondWith(
      (async () => {
        // Only routes served from a cached shell may use its cached assets.
        // All API and media traffic remains network-only.
        const client = event.clientId ? await self.clients.get(event.clientId) : null;
        // Chromium can omit clientId while loading a newly navigated offline page.
        // Prefer the referrer when present; if neither is available, serve the
        // already-precached file rather than making an impossible network request.
        const pageUrl =
          client?.url ||
          (request.referrer.startsWith(self.location.origin) ? request.referrer : "");
        if (pageUrl) {
          const pathname = new URL(pageUrl).pathname;
          if (
            !isBroadcasterPath(pathname) &&
            !isPublicAppPath(pathname) &&
            !isCameraAdminPath(pathname) &&
            !isManagementPath(pathname)
          )
            return fetch(request);
        }
        return (await matchPrecache(url.pathname)) || fetch(request);
      })(),
    );
  }
});
