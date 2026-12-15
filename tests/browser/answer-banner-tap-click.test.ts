// On a phone, a tap on an answer banner opens the message and its own click goes nowhere else, while a cancelled touch
// opens nothing and no other click on the page is lost.
import { afterAll, beforeAll, expect } from "bun:test";
import type { CDPSession, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

interface Phone {
  page: Page;
  cdp: CDPSession;
  /** Middle of the banner's top row (where its sender is named). */
  at: { x: number; y: number };
  /** A spot on the page far from the banner. */
  elsewhere: { x: number; y: number };
  startHash: string;
  close(): Promise<void>;
}

/** Carol's phone on the start page, with maya's direct message to her showing as a banner. */
async function phone(text: string): Promise<Phone> {
  const { page, context } = await openSite(hub, { human: "carol", phone: true, width: 390, height: 750 });
  await page.waitForLoadState("networkidle");
  // Clicks that reach the page, counted where any click ends up, with where they landed.
  await page.evaluate(() => {
    const seen: number[][] = [];
    Object.assign(window, { __clicks: seen });
    window.addEventListener("click", (e) => seen.push([e.clientX, e.clientY]));
  });
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text });
  const banner = page.getByText("@maya").filter({ hasText: "↩" }).first();
  await banner.waitFor({ timeout: 10_000 });
  const box = (await banner.boundingBox())!;
  const at = { x: box.x + Math.min(box.width / 2, 40), y: box.y + box.height / 2 };
  const elsewhere = { x: 195, y: at.y > 375 ? 120 : 600 };
  const cdp = await context.newCDPSession(page);
  const startHash = await page.evaluate(() => location.hash);
  return { page, cdp, at, elsewhere, startHash, close: () => context.close() };
}

const clicks = (page: Page) => page.evaluate(() => (window as unknown as { __clicks: unknown[] }).__clicks.length);
// The waits below give a click that should not come (or a browser click after a tap) time to arrive: absence has no event.
const hash = (page: Page) => page.evaluate(() => location.hash);
const bannerShown = (page: Page) => page.getByText("@maya").filter({ hasText: "↩" }).count();

async function touch(p: Phone, end: "touchEnd" | "touchCancel"): Promise<void> {
  await p.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.at.x, y: p.at.y, id: 1 }] });
  await p.cdp.send("Input.dispatchTouchEvent", { type: end, touchPoints: [] });
}

browserTest("a tap on the banner opens the message and its click lands nowhere_case093", async () => {
  const p = await phone("tap me");
  try {
    await touch(p, "touchEnd");
    await p.page.waitForFunction((h) => location.hash !== h, p.startHash, { timeout: 5_000 });
    await p.page.waitForTimeout(150);
    expect(await clicks(p.page)).toBe(0);
  } finally {
    await p.close();
  }
}, 30_000);

browserTest("a cancelled touch on the banner opens nothing and the next click elsewhere works_case093", async () => {
  const p = await phone("cancel me");
  try {
    await touch(p, "touchCancel");
    await p.page.waitForTimeout(50);
    expect(await hash(p.page)).toBe(p.startHash);
    expect(await bannerShown(p.page)).toBe(1);
    await p.page.mouse.click(p.elsewhere.x, p.elsewhere.y);
    await p.page.waitForTimeout(50);
    expect(await clicks(p.page)).toBe(1);
  } finally {
    await p.close();
  }
}, 30_000);

browserTest("after a tap on the banner a click elsewhere a moment later works_case093", async () => {
  const p = await phone("tap then click");
  try {
    await touch(p, "touchEnd");
    await p.page.waitForFunction((h) => location.hash !== h, p.startHash, { timeout: 5_000 });
    await p.page.waitForTimeout(100);
    await p.page.mouse.click(p.elsewhere.x, p.elsewhere.y);
    await p.page.waitForTimeout(50);
    expect(await clicks(p.page)).toBe(1);
  } finally {
    await p.close();
  }
}, 30_000);

browserTest("a tap whose click never comes does not eat the next click elsewhere_case093", async () => {
  const p = await phone("no click");
  try {
    // The finger goes down and up on the banner, and the browser sends no click for it (as after a touch drag).
    await p.page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y)!;
      for (const type of ["pointerdown", "pointerup"]) {
        target.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y, bubbles: true }));
      }
    }, p.at);
    await p.page.waitForFunction((h) => location.hash !== h, p.startHash, { timeout: 5_000 });
    await p.page.waitForTimeout(50);
    await p.page.mouse.click(p.elsewhere.x, p.elsewhere.y);
    await p.page.waitForTimeout(50);
    expect(await clicks(p.page)).toBe(1);
  } finally {
    await p.close();
  }
}, 30_000);
