// A Workspace resize drag the browser cancels ends cleanly (the page works normally afterwards), and Copy on a message
// never looks like it succeeded when the clipboard refused the text.
import { afterAll, beforeAll, expect } from "bun:test";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let notes: string;
const conversationOf = (r: { conversation?: { id: string }; message?: { conversationId: string }; conversationId?: string }): string =>
  (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;

const FIRST = "The quick brown fox jumps over the lazy dog";
const SECOND = "Pack my box with five dozen liquor jugs";

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  notes = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: FIRST }));
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: SECOND });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Maya's desktop tab on her notes, on a touch screen laptop (so the browser can cancel a touch drag). */
async function open(): Promise<{ page: Page; context: BrowserContext }> {
  const context = await (await browser()).newContext({ viewport: { width: 1300, height: 800 }, hasTouch: true });
  await context.addInitScript(
    ([s, h]) => {
      if (s) localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", h);
    },
    [hub.session("maya") ?? "", "maya"] as const,
  );
  const page = await context.newPage();
  await page.goto(`${hub.url}/#/c/${encodeURIComponent(notes)}`);
  await page.getByText(SECOND).waitFor({ timeout: 10_000 });
  return { page, context };
}

/** Triple-clicks a message's text, as a person selecting it, and returns what got selected. */
async function selectByMouse(page: Page, text: string): Promise<string> {
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await page.getByText(text).click({ clickCount: 3 });
  return page.evaluate(() => getSelection()?.toString() ?? "");
}

browserTest("a resize drag the browser cancels leaves the page usable_case045", async () => {
  const { page, context } = await open();
  try {
    // Positive control: before any drag, a person can select a message's text.
    expect(await selectByMouse(page, FIRST)).toContain(FIRST);

    // The Workspace opens beside the conversation (Your inbox in it); its edge is the resize handle.
    await page.getByRole("button", { name: /Your inbox/ }).filter({ visible: true }).first().click();
    const edge = page.getByTitle(/^Drag.*to resize;/);
    await edge.waitFor({ timeout: 10_000 });
    const box = (await edge.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    // A finger drags the edge, then the browser cancels the touch (no touchend, as when a gesture takes over).
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
    for (let i = 1; i <= 4; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - 15 * i, y, id: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    await cdp.detach();

    // The drag is over: text can be selected again, and later mouse moves do not resize the Workspace.
    expect(await selectByMouse(page, FIRST)).toContain(FIRST);
    const width = (await edge.boundingBox())!.x;
    await page.mouse.move(x - 200, y);
    await page.mouse.move(x - 250, y + 20);
    expect((await edge.boundingBox())!.x).toBe(width);
  } finally {
    await context.close();
  }
}, 30_000);

/** What a person sees and hears of a button: its content, tooltip and accessible name. */
const look = (button: Locator) =>
  button.evaluate((b) => JSON.stringify({ content: b.innerHTML, title: b.getAttribute("title"), name: b.getAttribute("aria-label") }));

/** Clicks `button` and returns every look it takes within `ms` afterwards. */
async function looksAfterClick(page: Page, button: Locator, ms: number): Promise<string[]> {
  await button.evaluate((b) => {
    const seen: string[] = [];
    Object.assign(window, { __looks: seen });
    const snap = () => seen.push(JSON.stringify({ content: b.innerHTML, title: b.getAttribute("title"), name: b.getAttribute("aria-label") }));
    new MutationObserver(snap).observe(b, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await button.click();
  await page.waitForTimeout(ms);
  return page.evaluate(() => (window as unknown as { __looks: string[] }).__looks);
}

/** The "Copy the whole message" button of the message showing `text`. */
async function copyButtonOf(page: Page, text: string): Promise<Locator> {
  const message = page.getByText(text);
  // At the text's start: the message above's buttons, shown while the mouse rests on them, reach over the right of it.
  await message.hover({ position: { x: 4, y: 4 } });
  const buttons = page.getByRole("button", { name: /^Copy the whole message/ });
  const n = await buttons.count();
  const box = (await message.boundingBox())!;
  // The one on the same message: nearest below the top of the text's message.
  let best = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < n; i++) {
    const b = await buttons.nth(i).boundingBox();
    if (!b) continue;
    const distance = Math.abs(b.y + b.height / 2 - (box.y + box.height / 2));
    if (distance < bestDistance) [best, bestDistance] = [i, distance];
  }
  return buttons.nth(best);
}

browserTest("Copy does not show success when the clipboard refuses_case045", async () => {
  const { page, context } = await open();
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
    const first = await copyButtonOf(page, FIRST);
    const idle = await look(first);

    // Positive control: with a working clipboard, Copy puts the text there and shows that it did.
    const copied = await looksAfterClick(page, first, 300);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FIRST);
    const success = copied.find((l) => l !== idle);
    expect(success).toBeDefined();

    // The browser refuses the clipboard, and the hidden-text-box way to copy fails too.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError")) },
      });
      document.execCommand = () => false;
    });
    const second = await copyButtonOf(page, SECOND);
    expect(await look(second)).toBe(idle);
    const refused = await looksAfterClick(page, second, 600);
    expect(refused).not.toContain(success!);
  } finally {
    await context.close();
  }
}, 30_000);
