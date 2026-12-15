// On a phone whose browser scrolls despite touch-action (as Safari does), a finger drag on the message box grip resizes
// the box both ways without scrolling the page and without the drag being cancelled.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let room = "general";
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dan"] });
  // Enough messages that the conversation can scroll.
  for (let i = 0; i < 40; i++) {
    const sent = await post<{ conversationId?: string; message?: { conversationId?: string } }>(hub, "/api/messages", "carol", { from: "carol", to: "#general", text: `line ${i}\nmore of ${i}` });
    room = sent.conversationId ?? sent.message?.conversationId ?? room;
  }
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("finger drag on the message box grip resizes it without scrolling the page or being dropped_case117", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, width: 390, height: 750, hash: `#/c/${room}` });
  try {
    const grip = page.getByRole("separator", { name: "Message box height" });
    const box = page.getByRole("textbox", { name: "Message" });
    await grip.waitFor({ state: "visible", timeout: 10_000 });
    await page.getByText("line 39").first().waitFor({ timeout: 10_000 });
    // Safari ignores touch-action on the grip: let the browser pan from it, as Safari does.
    await grip.evaluate((el: HTMLElement) => {
      el.style.setProperty("touch-action", "auto", "important");
      const w = window as unknown as { __cancels: number };
      w.__cancels = 0;
      el.addEventListener("pointercancel", () => w.__cancels++);
    });
    const cdp = await context.newCDPSession(page);
    const drag = async (dy: number) => {
      const r = (await grip.boundingBox())!;
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const before = (await box.boundingBox())!.height;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
      for (let i = 1; i <= 16; i++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + (dy * i) / 16, id: 1 }] });
        await page.evaluate(() => {
          const { promise, resolve } = Promise.withResolvers<void>();
          requestAnimationFrame(() => resolve());
          return promise;
        });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.evaluate(() => {
        const { promise, resolve } = Promise.withResolvers<void>();
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        return promise;
      });
      const after = (await box.boundingBox())!.height;
      const seen = await page.evaluate(() => {
        const w = window as unknown as Record<string, number>;
        return { cancels: w.__cancels, winY: window.scrollY + (visualViewport?.offsetTop ?? 0) };
      });
      return { grew: after - before, ...seen };
    };
    const up = await drag(-160);
    expect(up.grew).toBeGreaterThanOrEqual(120);
    expect({ cancels: up.cancels, winY: up.winY }).toEqual({ cancels: 0, winY: 0 });
    const down = await drag(120);
    expect(down.grew).toBeLessThanOrEqual(-90);
    expect({ cancels: down.cancels, winY: down.winY }).toEqual({ cancels: 0, winY: 0 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
