import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const pose = { pan: -110, tilt: -90, zoom: 4000 };
const calibration = {
  panPerUnit: 0.001,
  tiltPerUnit: -0.001,
  aspectRatio: 16 / 9,
  wideFocalLength: 0.9,
  zoomSamples: [
    { zoom: 0, width: 1 },
    { zoom: 10000, width: 0.25 },
  ],
  panRange: [-300, 300],
  tiltRange: [-300, 300],
};

for (const phone of [false, true]) {
  test.describe(phone ? "phone shot framing" : "desktop shot framing", () => {
    test.use({
      hasTouch: phone,
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    });
    test("composes a shot locally and moves only on confirmation", async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName !== "chromium",
        "Pinch simulation uses Chromium’s touch input protocol",
      );
      const moves = [];
      let editorOpenAtMove;
      await page.route("**/api/state", async (route) => {
        const original = await route.fetch();
        const state = await original.json();
        state.ptz.coordinatedRecall = true;
        await route.fulfill({ json: state });
      });
      await page.route("**/api/ptz/frame", async (route) => {
        if (route.request().method() === "GET") {
          await route.fulfill({ json: { pose, calibration } });
        } else {
          editorOpenAtMove = await page
            .locator("#frame-shot-dialog")
            .evaluate((element) => element.open);
          moves.push(route.request().postDataJSON());
          await route.fulfill({ json: { moved: true } });
        }
      });
      await page.goto("/broadcasts/stakecenter/broadcaster");
      const open = page.getByRole("button", { name: "Reframe Shot", exact: true });
      await expect(open).toBeHidden();
      const reveal = async () => {
        await page.locator(".preview-panel").dispatchEvent("pointerdown", {
          pointerType: phone ? "touch" : "mouse",
        });
        await expect(open).toHaveCSS("opacity", "1");
      };
      await page.evaluate(async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 360;
        const ctx = canvas.getContext("2d");
        const draw = () => {
          ctx.fillStyle = "#afbfda";
          ctx.fillRect(0, 0, 640, 360);
          ctx.fillStyle = "#474c49";
          ctx.fillRect(0, 220, 640, 140);
          ctx.fillStyle = "#a56132";
          ctx.fillRect(265, 145, 110, 115);
          ctx.fillStyle = "#e8dad0";
          for (let x = 24; x < 640; x += 75) ctx.fillRect(x, 275, 36, 40);
        };
        const video = document.querySelector("#admin-preview video");
        video.srcObject = canvas.captureStream(15);
        video.muted = true;
        draw();
        const timer = setInterval(draw, 66);
        await video.play();
        clearInterval(timer);
      });
      await expect(open).toBeVisible();
      await reveal();
      await open.click();
      const dialog = page.getByRole("dialog", { name: "Reframe Shot" });
      const stage = dialog.locator(".frame-shot-stage");
      const image = stage.locator(".frame-shot-image");
      await expect(image).toBeVisible();
      const original = await image.evaluate((element) => element.style.transform);
      expect(
        await image.evaluate(
          (element) => new DOMMatrix(getComputedStyle(element).transform).isIdentity,
        ),
      ).toBe(true);
      const box = await stage.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      if (phone) {
        const touch = await page.context().newCDPSession(page);
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [
            { id: 1, x: x - 36, y },
            { id: 2, x: x + 36, y },
          ],
        });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            { id: 1, x: x - 75, y },
            { id: 2, x: x + 56, y },
          ],
        });
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        const anchor = { x: 95, y: -45 };
        await page.mouse.move(x + anchor.x, y + anchor.y);
        await page.mouse.wheel(0, -80);
        await expect
          .poll(() => image.evaluate((element) => element.style.transform))
          .not.toBe(original);
        const projected = await image.evaluate((element, point) => {
          const mapped = new DOMMatrix(getComputedStyle(element).transform).transformPoint(
            new DOMPoint(point.x, point.y),
          );
          return { x: mapped.x / mapped.w, y: mapped.y / mapped.w };
        }, anchor);
        expect(Math.hypot(projected.x - anchor.x, projected.y - anchor.y)).toBeLessThan(1);
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x - 80, y + 20, { steps: 5 });
        await page.mouse.up();
        await page.mouse.wheel(0, 45);
      }
      await expect
        .poll(() => image.evaluate((element) => element.style.transform))
        .not.toBe(original);
      expect(moves).toHaveLength(0);
      const confirm = dialog.getByRole("button", { name: "Move Camera" });
      await expect(confirm).toBeInViewport();
      await test
        .info()
        .attach("framed shot", { body: await dialog.screenshot(), contentType: "image/png" });
      await confirm.click();
      await expect(dialog).not.toBeVisible();
      await expect.poll(() => moves.length).toBe(1);
      expect(editorOpenAtMove).toBe(false);
      expect(moves[0].start).toEqual(pose);
      expect(moves[0].target.zoom).not.toBe(pose.zoom);
      await reveal();
      await open.click();
      await expect(image).toBeVisible();
      const previewBeforeLimit = await stage.boundingBox();
      for (let i = 0; i < 35; i++) await stage.press("ArrowRight");
      await expect(dialog.getByRole("status")).toHaveText(
        "Reached the framing limit in this direction.",
      );
      expect(await stage.boundingBox()).toEqual(previewBeforeLimit);
      await expect(dialog.getByRole("status")).toBeHidden();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      expect(moves).toHaveLength(1);

      const playerChrome = await page.locator("#admin-preview").evaluateHandle((preview) => {
        const chrome = document.createElement("div");
        chrome.className = "broadcaster-chrome";
        return preview.appendChild(chrome);
      });
      await expect(open).toHaveCSS("opacity", "1");
      await playerChrome.evaluate((controller) => controller.setAttribute("data-hidden", ""));
      await expect(open).toHaveCSS("opacity", "0");
    });
  });
}
