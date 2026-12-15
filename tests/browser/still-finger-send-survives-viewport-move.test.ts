// On a phone, a tap on Send with a still finger sends the draft once, even when the view moves under the finger before
// it lifts (the keyboard refitting the page), so the lift is hit-tested on something other than Send.
import { afterAll, beforeAll, expect } from "bun:test";
import type { CDPSession, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/**
 * iPhone Safari's rule, which Chromium does not follow by itself: a finger's pointer is not held by the element it went
 * down on, so the pointerup goes to whatever is under the finger when it lifts.
 */
function safariTouchPointerRule(): void {
  window.addEventListener("pointerdown", (e) => ((window as unknown as { pressed?: EventTarget | null }).pressed = e.target), { capture: true });
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType !== "touch") return;
      const target = e.target as Element | null;
      if (target?.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId);
    },
    { capture: true },
  );
}

const point = (x: number, y: number) => [{ x, y, id: 1, radiusX: 5, radiusY: 5, force: 1 }];

async function phoneWithDraft(): Promise<{ page: Page; cdp: CDPSession; posts: string[]; close: () => Promise<void> }> {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, hash: "#/c/all", height: 750 });
  await context.addInitScript(safariTouchPointerRule);
  await page.reload({ waitUntil: "networkidle" });
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/messages") posts.push(r.postData() ?? "");
  });
  const input = page.getByRole("textbox", { name: /^Message/ });
  await input.waitFor({ timeout: 10_000 });
  await input.focus();
  await page.keyboard.type("hello there");
  // The page is ready to send: the draft is in the box and Send is enabled (signed in; slow on a busy machine).
  await page.waitForFunction(() => (document.activeElement as HTMLTextAreaElement | null)?.value === "hello there", null, { timeout: 10_000 });
  const send = page.getByRole("button", { name: "Send", exact: true });
  await send.waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForFunction((el) => !(el as HTMLButtonElement).disabled, await send.elementHandle(), { timeout: 20_000 });
  const cdp = await context.newCDPSession(page);
  return { page, cdp, posts, close: () => context.close() };
}

async function sendCentre(page: Page): Promise<{ x: number; y: number }> {
  const box = await page.getByRole("button", { name: "Send", exact: true }).boundingBox();
  if (!box) throw new Error("Send is not shown");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function settle(page: Page): Promise<void> {
  await page
    .waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/messages", { timeout: 10_000 })
    .catch(() => {});
  // Room for a second, unwanted send to show.
  await page.waitForTimeout(800);
}

browserTest("a still-finger tap on Send sends the draft once_case160", async () => {
  const { page, cdp, posts, close } = await phoneWithDraft();
  try {
    const { x, y } = await sendCentre(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(x, y) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await settle(page);
    expect(posts.length).toBe(1);
    expect(posts[0]).toContain("hello there");
  } finally {
    await close();
  }
}, 30_000);

browserTest("a still-finger tap on Send sends once when the view moves under the finger_case160", async () => {
  const { page, cdp, posts, close } = await phoneWithDraft();
  try {
    const { x, y } = await sendCentre(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(x, y) });
    // The finger is down on Send.
    const send = await page.getByRole("button", { name: "Send", exact: true }).elementHandle();
    await page.waitForFunction((el) => { const p = (window as unknown as { pressed?: Node | null }).pressed; return !!p && !!el?.contains(p); }, send, { timeout: 5_000 });
    // While the finger rests, the moved view puts something else under that screen point.
    const under = await page.evaluate(([px, py]) => {
      const cover = document.createElement("div");
      cover.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:transparent";
      document.body.append(cover);
      return document.elementFromPoint(px, py) === cover;
    }, [x, y] as const);
    expect(under).toBe(true);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await settle(page);
    expect(posts.length).toBe(1);
    expect(posts[0]).toContain("hello there");
  } finally {
    await close();
  }
}, 30_000);
