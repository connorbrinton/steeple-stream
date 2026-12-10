import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import "../../public/assets/app.css";
import { startApplicationUpdates } from "../../public/assets/application-updates.ts";
import { startConnectionMonitor } from "../../public/assets/connection.ts";
import { BroadcasterPage } from "../broadcaster/BroadcasterPage.tsx";
import { App } from "../landing/App.tsx";
import { OccurrencePage } from "../landing/OccurrencePage.tsx";
import { ViewerPage } from "../landing/ViewerPage.tsx";
import { AdminApp, Overview, People, Schedules, Units } from "../manage/AdminApp.tsx";
import { CameraAdminPage } from "../manage/CameraAdminPage.tsx";
import { ApplicationStatus } from "../shared/ApplicationStatus.tsx";

startConnectionMonitor();
startApplicationUpdates();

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
    <ApplicationStatus />
    <RouterProvider router={router} />
  </StrictMode>,
);
