// An answer banner the person dragged down the screen stays visible when the phone keyboard opens or the phone rotates,
// and goes back to where it was put once the keyboard closes.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let agent: { connection: BusConnection };
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  agent = await connectAgent(hub, "helper");
});
afterAll(async () => {
  agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

const ANSWER = "Here is the answer you asked for";

/** The page's window with the stand-in keyboard below. */
type KeyboardWindow = Window & { __keyboard: number; __setKeyboard(px: number): void };
type Box = { top: number; bottom: number; left: number; right: number };

/**
 * Headless Chrome has no on-screen keyboard. A phone's keyboard leaves the window as it is and shrinks only the visible
 * part of the page (the visual viewport), so this stands in for it: a visual viewport the size of the window, less
 * `window.__keyboard` px, firing `resize` when the keyboard or the window changes, as a phone's does.
 */
function fakeKeyboard(): void {
  const win = window as unknown as KeyboardWindow;
  const vv = new EventTarget();
  win.__keyboard = 0;
  Object.defineProperties(vv, {
    offsetTop: { value: 0 },
    offsetLeft: { value: 0 },
    pageTop: { get: () => scrollY },
    pageLeft: { get: () => scrollX },
    scale: { value: 1 },
    width: { get: () => innerWidth },
    height: { get: () => innerHeight - win.__keyboard },
  });
  Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
  window.addEventListener("resize", () => vv.dispatchEvent(new Event("resize")));
  win.__setKeyboard = (px: number) => {
    win.__keyboard = px;
    vv.dispatchEvent(new Event("resize"));
  };
}

/** The banner as a person sees it: its first line (who answered, where) down to the answer's text. */
function bannerBox(page: Page): Promise<Box | null> {
  return page.evaluate((answer) => {
    const smallest = (match: (text: string) => boolean) =>
      [...document.querySelectorAll("body *")]
        .filter((e) => match(e.textContent ?? "") && ![...e.children].some((c) => match(c.textContent ?? "")))
        .find((e) => e.getBoundingClientRect().height > 0);
    const head = smallest((t) => t.trim().startsWith("↩ @helper"));
    const text = smallest((t) => t.trim() === answer);
    if (!head || !text) return null;
    const a = head.getBoundingClientRect();
    const b = text.getBoundingClientRect();
    return { top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom), left: Math.min(a.left, b.left), right: Math.max(a.right, b.right) };
  }, ANSWER);
}

/** Waits until the banner satisfies `ok` (or 2 s pass), then returns where it is. */
async function bannerWhen(page: Page, ok: (box: Box) => boolean) {
  const deadline = Date.now() + 2_000;
  let box = await bannerBox(page);
  while (!(box && ok(box)) && Date.now() < deadline) {
    await page.evaluate(() => new Promise(requestAnimationFrame));
    box = await bannerBox(page);
  }
  return box;
}

/** A phone at 390x750 with an answer banner, dragged by its first line 500 px down the screen. */
async function draggedBanner() {
  // A signed-in phone context; its first tab started before the stand-in keyboard, so a fresh tab replaces it.
  const first = await openSite(hub, { phone: true, width: 390, height: 750 });
  const { context } = first;
  await context.addInitScript(fakeKeyboard);
  await first.page.close();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // The Hub sends the page its first frame once the page has signed in on its live connection: from then on the
  // answer reaches it as it arrives.
  const signedIn = Promise.withResolvers<void>();
  page.on("websocket", (ws) => {
    if (ws.url().includes("/ws/viewer")) ws.once("framereceived", () => signedIn.resolve());
  });
  await page.goto(`${hub.url}/`);
  await signedIn.promise;

  await agent.connection.write({ to: "@carol" }, ANSWER, { wake: [] });
  const head = page.getByText(/^↩ @helper/).first();
  await head.waitFor({ timeout: 10_000 });
  const start = (await head.boundingBox())!;
  const x = start.x + 10;
  const y = start.y + start.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x, y + 50 * i);
  await page.mouse.up();
  const moved = await bannerBox(page);
  expect(moved!.top).toBeGreaterThan(300);
  return { page, context, errors };
}

browserTest("dragged banner stays visible when the phone keyboard opens and returns when it closes_case060", async () => {
  const { page, context, errors } = await draggedBanner();

  // The keyboard takes the lower 400 px: 350 px of the page stay visible.
  await page.evaluate(() => (window as unknown as KeyboardWindow).__setKeyboard(400));
  const withKeyboard = await bannerWhen(page, (b) => b.top >= 0 && b.bottom <= 350);
  expect(withKeyboard!.top).toBeGreaterThanOrEqual(0);
  expect(withKeyboard!.bottom).toBeLessThanOrEqual(350);

  // Keyboard closed: the banner goes back where the person put it.
  await page.evaluate(() => (window as unknown as KeyboardWindow).__setKeyboard(0));
  const closed = await bannerWhen(page, (b) => b.top > 300);
  expect(closed!.top).toBeGreaterThan(300);
  expect(closed!.bottom).toBeLessThanOrEqual(750);
  expect(errors).toEqual([]);
  await context.close();
}, 30_000);

browserTest("dragged banner stays visible when the phone turns to landscape_case060", async () => {
  const { page, context, errors } = await draggedBanner();

  await page.setViewportSize({ width: 750, height: 390 });
  const landscape = await bannerWhen(page, (b) => b.top >= 0 && b.bottom <= 390 && b.left >= 0 && b.right <= 750);
  expect(landscape!.top).toBeGreaterThanOrEqual(0);
  expect(landscape!.bottom).toBeLessThanOrEqual(390);
  expect(landscape!.left).toBeGreaterThanOrEqual(0);
  expect(landscape!.right).toBeLessThanOrEqual(750);
  expect(errors).toEqual([]);
  await context.close();
}, 30_000);
