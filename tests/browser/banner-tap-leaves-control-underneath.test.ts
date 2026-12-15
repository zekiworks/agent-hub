// On a phone, tapping a message's notification banner opens the message without also clicking whatever lies under
// the banner, and a later tap on that spot clicks as usual.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

declare global {
  interface Window {
    // What reached the page, in order (set up by the test in the page).
    __log: string[];
  }
}

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("a tap on a notification opens the message and does not click what lies under it_case092", async () => {
  const { page, context } = await openSite(hub, { human: "carol", phone: true, width: 390, height: 750 });
  try {
    await page.waitForLoadState("networkidle");
    // Every press and every click that reaches the page, in the order they happen.
    await page.evaluate(() => {
      const log: string[] = [];
      window.__log = log;
      window.addEventListener("pointerdown", () => log.push("down"), { capture: true });
      window.addEventListener("click", (e) => log.push(`click on ${(e.target as Element).textContent?.trim().split("\n")[0]}`));
    });
    await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text: "the build is done" });
    // The notification, found by its message text.
    const banner = page.getByText("the build is done", { exact: true }).first();
    await banner.waitFor({ timeout: 10_000 });
    const box = (await banner.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const startHash = await page.evaluate(() => location.hash);

    // A real finger tap: the browser makes the touch, pointer and mouse events and its click itself.
    await page.touchscreen.tap(x, y);
    await page.waitForFunction((h) => location.hash !== h, startHash, { timeout: 5_000 });
    // The message itself is shown.
    await page.getByText("the build is done").filter({ visible: true }).first().waitFor({ timeout: 5_000 });

    // A second, deliberate tap on the same spot. Its click arrives after any click the first tap produced, so once it
    // has come, everything the first tap did has been seen.
    await page.touchscreen.tap(x, y);
    await page.waitForFunction(() => {
      const log = window.__log;
      return log.filter((e) => e === "down").length >= 2 && log.at(-1)!.startsWith("click");
    }, undefined, { timeout: 5_000 });
    const log = await page.evaluate(() => window.__log);
    const second = log.lastIndexOf("down");
    // The first tap's click reached nothing; the second tap clicked once.
    expect(log.slice(0, second)).toEqual(["down"]);
    expect(log.slice(second).filter((e) => e.startsWith("click"))).toHaveLength(1);
  } finally {
    await context.close();
  }
}, 30_000);
