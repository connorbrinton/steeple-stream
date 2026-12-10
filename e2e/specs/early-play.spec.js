import { test, expect } from "@playwright/test";

for (const clickPlay of [true, false]) {
  test(
    clickPlay ? "Play appears only when autoplay is blocked" : "The broadcaster preview autoplays muted",
    async ({ page }) => {
      await page.addInitScript(() => {
        window.blockedPlayerStyles = [];
        document.addEventListener("securitypolicyviolation", (event) => {
          if (event.effectiveDirective === "style-src-elem") {
            window.blockedPlayerStyles.push(event.blockedURI);
          }
        });
      });
      if (clickPlay) {
        await page.addInitScript(() => {
          const play = HTMLMediaElement.prototype.play;
          const autoplay = Object.getOwnPropertyDescriptor(
            HTMLMediaElement.prototype,
            "autoplay",
          );
          Object.defineProperty(HTMLMediaElement.prototype, "autoplay", {
            ...autoplay,
            set(value) {
              autoplay.set.call(this, this.classList.contains("webrtc-prewarm") && value);
            },
          });
          HTMLMediaElement.prototype.play = function () {
            if (!window.previewUserActivated && !this.classList.contains("webrtc-prewarm"))
              return Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError"));
            return play.call(this);
          };
          document.addEventListener(
            "click",
            (event) => {
              if (event.target.closest("#preview-play")) window.previewUserActivated = true;
            },
            true,
          );
        });
      }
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
      await expect(play).toBeHidden();
      await expect(page.locator(".preview-spinner")).toBeVisible();
      if (!clickPlay) {
        await page.evaluate(() =>
          localStorage.setItem("steeple-stream:audio", JSON.stringify({ volume: 1, muted: false })),
        );
      }
      release();
      if (clickPlay) {
        await expect(play).toBeVisible();
        await expect(page.locator(".preview-spinner")).toBeHidden();
        await play.click();
      }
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
        expect(await page.evaluate(() => window.blockedPlayerStyles)).toEqual([]);
        const preview = page.locator("#admin-preview");
        const video = preview.locator(".broadcaster-player > video:not(.webrtc-prewarm)");
        const protocol = page.locator("#preview-connection-status");
        const reframe = page.getByRole("button", { name: "Reframe Shot" });
        const controls = preview.locator(".broadcaster-chrome");
        await expect(preview.locator("media-controller, svg")).toHaveCount(0);
        await expect(video).toHaveAttribute("disablepictureinpicture", "");
        await expect(
          preview.getByRole("button", { name: "Full screen", exact: true }),
        ).toBeVisible();
        await video.hover();
        const unmute = preview.getByRole("button", { name: "Unmute", exact: true });
        await unmute.click();
        await expect.poll(() => video.evaluate((element) => element.muted)).toBe(false);
        await preview.getByRole("button", { name: "Mute", exact: true }).click();
        await expect.poll(() => video.evaluate((element) => element.muted)).toBe(true);
        await video.click();
        await expect.poll(() => video.evaluate((element) => element.paused)).toBe(false);
        await video.evaluate((element) => element.pause());
        await expect.poll(() => video.evaluate((element) => element.paused)).toBe(false);
        await video.hover();
        await expect(protocol).toHaveText(/^(HLS|WebRTC)$/);
        await expect(protocol).toHaveCSS("opacity", "1");
        await expect(reframe).toHaveCSS("opacity", "1");
        await expect(controls).toHaveCSS("opacity", "1");
        await page.locator("header").hover();
        await expect(protocol).toHaveCSS("opacity", "1");
        await expect(reframe).toHaveCSS("opacity", "1");
        const muteFrames = await unmute.evaluate(async (button) => {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error("Mute bar did not begin fading")),
              5000,
            );
            button.parentElement.addEventListener(
              "transitionrun",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          const frames = [];
          for (let i = 0; i < 20; i++) {
            await new Promise(requestAnimationFrame);
            const bounds = button.getBoundingClientRect();
            frames.push({
              width: bounds.width,
              height: bounds.height,
              icons: button.querySelectorAll("svg").length,
            });
          }
          return frames;
        });
        expect(new Set(muteFrames.map((frame) => JSON.stringify(frame))).size).toBe(1);
        expect(muteFrames[0].icons).toBe(0);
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
