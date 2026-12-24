// Ümit #41516: "upper part of the page moves uncontrollably", on her iPhone with the keyboard up. There a drag that
// nothing takes moves the page itself. Chrome has no such page to move, so what is checked is what keeps an iPhone from
// it: the drag is not the browser's where nothing scrolls, and stays with the messages, also at their end.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { CDPSession, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const say = async (to: string, text: string): Promise<string> => (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to, text })).message.conversationId;

/** The keyboard, which leaves `height` of the screen; without it, away. */
const keyboard = (page: Page, height?: number) =>
  page.evaluate((height) => {
    Object.defineProperty(visualViewport!, "height", { configurable: true, get: () => height ?? innerHeight });
    visualViewport!.dispatchEvent(new Event("resize"));
  }, height);

/** Drags a finger from the middle of `selector` by `dx`, `dy`: whether the page kept the drag from the browser. */
async function drag(page: Page, cdp: CDPSession, selector: string, dx: number, dy: number): Promise<boolean> {
  await page.evaluate(() => {
    const w = window as { kept?: boolean };
    w.kept = false;
    document.addEventListener("touchmove", (event) => (w.kept ||= event.defaultPrevented), { passive: true });
  });
  const box = (await page.locator(selector).boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
  for (let i = 1; i <= 4; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / 4, y: y + (dy * i) / 4, id: 1 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(100);
  return page.evaluate(() => (window as { kept?: boolean }).kept!);
}

browserTest("with a phone's keyboard up a drag never moves the page, while the messages still scroll", async () => {
  const long = await say("#long", "line 0");
  for (let i = 1; i < 30; i++) await say("#long", `line ${i}`);
  const short = await say("#short", "only this");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${long}`, phone: true });
  try {
    await page.getByText("line 29", { exact: true }).waitFor({ timeout: 10_000 });
    const cdp = await context.newCDPSession(page);
    const top = () => page.locator("#message-scroll").evaluate((s) => s.scrollTop);
    expect(await drag(page, cdp, "#conv-title", 0, 60)).toBe(false); // no keyboard: the browser's, as ever

    await page.locator("#composer-input").focus();
    await keyboard(page, 420);
    await page.locator("html.keyboard-up").waitFor();
    expect(await drag(page, cdp, "#conv-title", 0, 60)).toBe(true);
    expect(await drag(page, cdp, "#conv-title", 60, 5)).toBe(false);
    const end = await top();
    expect(await drag(page, cdp, "#message-scroll", 0, 80)).toBe(false);
    expect(await top()).toBeLessThan(end - 40);
    expect(await page.locator("#message-scroll").evaluate((s) => getComputedStyle(s).overscrollBehaviorY)).toBe("contain");
    // The box one writes in: a finger moves the caret there.
    expect(await drag(page, cdp, "#composer-input", 0, 20)).toBe(false);

    // Messages that fill no screen have nothing to scroll.
    await page.evaluate((id) => (location.hash = `#/c/${id}`), short);
    await page.getByText("only this", { exact: true }).waitFor({ timeout: 10_000 });
    await page.locator("#composer-input").focus();
    await keyboard(page, 420);
    expect(await drag(page, cdp, "#message-scroll", 0, 60)).toBe(true);

    await page.locator("#composer-input").blur();
    await keyboard(page);
    await page.locator("html:not(.keyboard-up)").waitFor();
    expect(await drag(page, cdp, "#conv-title", 0, 60)).toBe(false);

    // Turned to its side with the keyboard up, which goes there (Codex #41591).
    await page.locator("#composer-input").focus();
    await keyboard(page, 420);
    await page.locator("html.keyboard-up").waitFor();
    await page.setViewportSize({ width: 840, height: 390 });
    await keyboard(page);
    await page.locator("#composer-input").blur();
    await page.locator("html:not(.keyboard-up)").waitFor({ timeout: 5_000 });
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--vvh"))).toBe("");
    expect(await drag(page, cdp, "#message-scroll", 0, 60)).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
