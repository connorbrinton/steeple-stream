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
