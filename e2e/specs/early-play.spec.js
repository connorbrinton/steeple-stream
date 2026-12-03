import { test, expect } from "@playwright/test";

for (const clickPlay of [true, false]) {
  test(
    clickPlay ? "Play works before media negotiation" : "The broadcaster preview autoplays muted",
    async ({ page }) => {
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let requestedState = false;
      await page.route("**/api/state", async (route) => {
        requestedState = true;
        await gate;
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            broadcast: {
              status: "offline",
              mode: "chapel",
              startedAt: null,
              expiresAt: null,
              playback: null,
            },
            capabilities: { broadcastControls: false, sceneControls: false },
            source: { type: "ndi", ndi: { sourceName: "synthetic-ndi" } },
            cameraControlSource: null,
            preview: {
              hlsUrl: "/hls/live/index.m3u8",
              webrtcUrl: "/webrtc/live-webrtc/whep",
            },
            ptz: { presets: [], coordinatedRecall: true },
          }),
        });
      });
      await page.goto("/broadcasts/stakecenter/broadcaster");
      await expect.poll(() => requestedState).toBe(true);
      const play = page.getByRole("button", { name: "Play camera preview" });
      await expect(play).toBeVisible();
      if (clickPlay) {
        await play.click();
        expect(await page.evaluate(() => window.SteepleEarlyPlay.requested)).toBe(true);
        expect(await page.locator("#preview-play-message").textContent()).toContain("Connecting");
      } else {
        await page.evaluate(() =>
          localStorage.setItem("steeple-stream:audio", JSON.stringify({ volume: 1, muted: false })),
        );
      }
      release();
      await expect
        .poll(
          () =>
            page
              .locator("#admin-preview video")
              .first()
              .evaluate((element) => element.currentTime),
          {
            timeout: 20000,
          },
        )
        .toBeGreaterThan(0.3);
      await expect(page.locator("#preview-start")).toBeHidden();
      await expect(page.locator("#broadcaster-status")).toBeHidden();
      expect(
        await page
          .locator("#admin-preview video")
          .first()
          .evaluate((video) => video.muted),
      ).toBe(true);
      expect(await page.evaluate(() => window.SteepleEarlyPlay.requested)).toBe(clickPlay);
      if (!clickPlay) {
        const preview = page.locator("#admin-preview");
        const video = preview.locator("media-controller video");
        const protocol = page.locator("#preview-connection-status");
        const reframe = page.getByRole("button", { name: "Reframe Shot" });
        const controls = preview.locator(".player-bar");
        await expect(
          preview.locator(
            "media-play-button, media-pip-button, media-time-range, media-volume-range",
          ),
        ).toHaveCount(0);
        await expect(video).toHaveAttribute("disablepictureinpicture", "");
        await video.click();
        await expect.poll(() => video.evaluate((element) => element.paused)).toBe(false);
        await video.evaluate((element) => element.pause());
        await expect.poll(() => video.evaluate((element) => element.paused)).toBe(false);
        await video.hover();
        await expect(protocol).toHaveCSS("opacity", "1");
        await expect(reframe).toHaveCSS("opacity", "1");
        await expect(controls).toHaveCSS("opacity", "1");
        await page.locator("header").hover();
        await expect(protocol).toHaveCSS("opacity", "1");
        await expect(reframe).toHaveCSS("opacity", "1");
        await expect(protocol).toHaveCSS("opacity", "0");
        await expect(reframe).toHaveCSS("opacity", "0");
        await expect(controls).toHaveCSS("opacity", "0");
        await video.dispatchEvent("waiting");
        await video.dispatchEvent("playing");
        await expect(protocol).toHaveCSS("opacity", "0");
        await expect(reframe).toHaveCSS("opacity", "0");
        await expect(controls).toHaveCSS("opacity", "0");
      }
      await expect(
        page.locator("#admin-preview .playback-status").getByText("Ready to watch"),
      ).toHaveCount(0);
    },
  );
}
