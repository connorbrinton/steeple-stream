import { test, expect } from "@playwright/test";

test("viewer opens and returns to the homepage without a document navigation", async ({ page }) => {
  await page.goto("/?page=landing");
  await expect(page.getByRole("heading", { name: "Watch a meeting" })).toBeVisible();
  await page.evaluate(() => {
    window.spaNavigationMarker = true;
  });
  await page.getByRole("link", { name: "Watch live" }).click();
  await expect(page).toHaveURL(/\/broadcasts\/stakecenter$/);
  await expect(page.getByRole("heading", { name: "Viewing Broadcast" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Name Required" })).toBeVisible();
  expect(await page.evaluate(() => window.spaNavigationMarker)).toBe(true);
  await page.getByRole("link", { name: "Steeple Stream" }).click();
  await expect(page.getByRole("heading", { name: "Watch a meeting" })).toBeVisible();
  expect(await page.evaluate(() => window.spaNavigationMarker)).toBe(true);
});

test("broadcaster mounts and disposes across client-side navigation", async ({ page }) => {
  await page.goto("/?page=landing");
  const link = page.getByRole("link", { name: "Broadcaster sign in" });
  await expect(link).toHaveAttribute("href", "/broadcasts/stakecenter/broadcaster");
  await page.evaluate(() => {
    window.spaNavigationMarker = true;
  });
  await link.click();
  await expect(page).toHaveURL(/\/broadcasts\/stakecenter\/broadcaster$/);
  await expect(page.getByRole("group", { name: "Pan and tilt joystick" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-control-session-ready", "true");
  expect(await page.evaluate(() => window.spaNavigationMarker)).toBe(true);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Watch a meeting" })).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-control-session-ready", "true");
  expect(await page.evaluate(() => window.SteepleEarlyPlay)).toBeUndefined();
  expect(await page.evaluate(() => window.spaNavigationMarker)).toBe(true);
  await expect(link).toHaveAttribute("href", "/broadcasts/stakecenter/broadcaster");
  await link.click();
  await expect(page.getByRole("group", { name: "Pan and tilt joystick" })).toHaveCount(1);
  await expect(page.locator("html")).toHaveAttribute("data-control-session-ready", "true");
  expect(await page.evaluate(() => window.spaNavigationMarker)).toBe(true);
});

test("camera administration opens and returns without a document navigation", async ({ page }) => {
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
  await page.evaluate(() => {
    window.spaNavigationMarker = true;
  });
  await page.getByRole("link", { name: "Video & cameras", exact: true }).click();
  await expect(page).toHaveURL(/\/broadcasts\/stakecenter\/admin$/);
  await expect(page.getByRole("heading", { name: "Camera Diagnostics" })).toBeVisible();
  await expect(page.locator("#capture-all-progress")).toHaveText("No batch capture has been run.");
  expect(await page.evaluate(() => window.spaNavigationMarker)).toBe(true);
  await page.getByRole("link", { name: "Back to administration" }).click();
  await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
  expect(await page.evaluate(() => window.spaNavigationMarker)).toBe(true);
});

test("viewer registration is reactive and persists the name across route mounts", async ({
  page,
}) => {
  const registrations = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/viewers" && response.ok())
      registrations.push(response.request().postDataJSON());
  });
  await page.goto("/broadcasts/stakecenter");
  await expect(page.getByRole("heading", { name: "Name Required" })).toBeVisible();
  await page.getByPlaceholder("Your name").fill("Test Viewer");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("#name-panel")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Broadcast Offline" })).toBeVisible();
  await page.getByRole("link", { name: "Steeple Stream" }).click();
  await page.getByRole("link", { name: "Watch live" }).click();
  await expect.poll(() => registrations.length).toBe(2);
  expect(registrations[0].name).toBe("Test Viewer");
  expect(registrations[0].sessionId).toBeTruthy();
  expect(registrations[1]).toEqual(registrations[0]);
  await expect(page.locator("#name-panel")).toHaveCount(0);
});
