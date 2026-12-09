import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import "../../public/assets/app.css";
import { startConnectionMonitor } from "../../public/assets/connection.ts";
import { BroadcasterPage } from "../broadcaster/BroadcasterPage.tsx";
import { App } from "../landing/App.tsx";
import { OccurrencePage } from "../landing/OccurrencePage.tsx";
import { ViewerPage } from "../landing/ViewerPage.tsx";
import { AdminApp, Overview, People, Schedules, Units } from "../manage/AdminApp.tsx";
import { CameraAdminPage } from "../manage/CameraAdminPage.tsx";

if ("serviceWorker" in navigator) {
  void navigator.serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .catch((error: unknown) => console.warn("Offline shell could not be installed", error));
}

startConnectionMonitor();

const root = document.querySelector("#root");
if (!root) throw new Error("Application root element was not found");

const router = createBrowserRouter([
  { path: "/", element: <App /> },
  { path: "/broadcasts/:channelId/admin", element: <CameraAdminPage /> },
  { path: "/broadcasts/:channelId/broadcaster", element: <BroadcasterPage /> },
  { path: "/broadcasts/:channelId", element: <ViewerPage /> },
  { path: "/broadcasts/:publicId/:localDate", element: <OccurrencePage /> },
  {
    path: "/admin",
    element: <AdminApp />,
    children: [
      { index: true, element: <Overview /> },
      { path: "units", element: <Units /> },
      { path: "schedules", element: <Schedules /> },
      { path: "people", element: <People /> },
    ],
  },
]);

createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
