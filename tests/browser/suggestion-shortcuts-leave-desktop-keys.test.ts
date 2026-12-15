// With typing suggestions showing, Shift+Tab and Meta+→ are left to the browser and the desktop (they take no words and
// are not swallowed by the page), while Tab and Ctrl+→ still take the suggested words.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const DRAFT = "The quick";
const WORDS = " brown fox jumps";

let hub: TestHub;
let conversation: string;
const agents: { connection: { close(): void } }[] = [];
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  agents.push(await connectAgent(hub, "alpha"));
  const r = await post(hub, "/api/messages", "carol", { from: "carol", to: "@alpha", text: "hello" });
  conversation = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId) as string;
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

/**
 * carol's conversation with suggestions turned on and a suggestion extension that always offers WORDS; DRAFT typed
 * and the grey words showing. Returns the page and the message box.
 */
async function withSuggestion(): Promise<{ page: Page; box: Locator; close: () => Promise<void> }> {
  const { page, context } = await openSite(hub, { hash: `#/c/${conversation}`, width: 900, height: 750 });
  await context.addInitScript(() => localStorage.setItem("agent-bus.suggestions", "1"));
  // The Hub has a "complete" extension, which suggests WORDS.
  await context.route((url) => url.pathname === "/api/state", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, boxes: { ...(body.boxes ?? {}), complete: "complete" } } });
  });
  await context.route((url) => url.pathname.startsWith("/api/box/"), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: WORDS }) }),
  );
  await page.reload();
  const box = page.getByRole("textbox").last();
  await box.click();
  await box.pressSequentially(DRAFT);
  await page.getByText(WORDS.trim()).first().waitFor({ timeout: 10_000 });
  // Notes, after each key press, whether the page kept the key from the browser and desktop. Read once the
  // event has finished its way through the page, after every listener ran.
  await page.evaluate(() => {
    const w = window as unknown as { swallowed: boolean[] };
    w.swallowed = [];
    window.addEventListener("keydown", (e) => setTimeout(() => w.swallowed.push(e.defaultPrevented)), { capture: true });
  });
  return { page, box, close: () => context.close() };
}

async function press(keys: string): Promise<{ text: string; swallowed: boolean }> {
  // The text ignores a space the page may add after taken words.
  const { page, box, close } = await withSuggestion();
  try {
    await page.keyboard.press(keys);
    // One keydown per key held: the last is the shortcut itself.
    const n = keys.split("+").length;
    await page.waitForFunction((n) => (window as unknown as { swallowed: boolean[] }).swallowed.length >= n, n);
    const swallowed = await page.evaluate(() => (window as unknown as { swallowed: boolean[] }).swallowed.at(-1)!);
    return { text: (await box.inputValue()).trimEnd(), swallowed };
  } finally {
    await close();
  }
}

browserTest("Tab still takes all the suggested words_case106", async () => {
  expect((await press("Tab")).text).toBe(DRAFT + WORDS);
}, 30_000);

browserTest("Ctrl+→ still takes the next suggested word_case106", async () => {
  expect((await press("Control+ArrowRight")).text).toBe(`${DRAFT} brown`);
}, 30_000);

browserTest("Shift+Tab takes no words and is left to move the focus_case106", async () => {
  expect(await press("Shift+Tab")).toEqual({ text: DRAFT, swallowed: false });
}, 30_000);

browserTest("Meta+→ takes no words and is left to the desktop_case106", async () => {
  expect(await press("Meta+ArrowRight")).toEqual({ text: DRAFT, swallowed: false });
}, 30_000);
