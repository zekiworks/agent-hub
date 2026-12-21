// Copy on a message puts exactly that message's text on the clipboard, never the labels of controls shown in it,
// also after a person has tapped one of its paragraphs.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let notes: string;
const conversationOf = (r: { conversation?: { id: string }; message?: { conversationId: string }; conversationId?: string }): string =>
  (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;

const ALPHA = "Alpha paragraph here";
const BETA = "Beta paragraph there";
const OTHER = "A different message below";

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  notes = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: `${ALPHA}\n\n${BETA}` }));
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: OTHER });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Clicks the Copy button of the message showing `text` (shown by hovering it), as a person would. */
async function clickCopyNear(page: Page, text: string): Promise<void> {
  const message = page.getByRole("listitem").filter({ has: page.getByText(text, { exact: true }) }).last();
  await message.hover();
  // Its copy button, not the ones copying the message number or a link.
  const point = await message.getByRole("button").evaluateAll((buttons) => {
    const copy = buttons.find((b) => {
      const name = `${b.getAttribute("title") ?? ""} ${b.getAttribute("aria-label") ?? ""}`;
      return /cop(y|ied)/i.test(name) && !/number|link|#\d/i.test(name) && b.getBoundingClientRect().width > 0;
    });
    const r = copy?.getBoundingClientRect();
    return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  expect(point).toBeTruthy();
  await page.mouse.click(point!.x, point!.y);
}

/** Clicks Copy near `text` and returns what reached the clipboard. */
async function copy(page: Page, text: string): Promise<string> {
  await page.evaluate(() => navigator.clipboard.writeText("(nothing copied)"));
  await clickCopyNear(page, text);
  // Asked from here until it changes: a page-side wait on an async check took its promise for a yes and read too soon.
  for (const end = Date.now() + 5_000; Date.now() < end; await Bun.sleep(50)) {
    const now = await page.evaluate(() => navigator.clipboard.readText());
    if (now !== "(nothing copied)") return now;
  }
  return "(nothing copied)";
}

const tidy = (s: string) => s.replace(/\n\s*\n/g, "\n").trim();

browserTest("Copy gives only the message's text, even with a paragraph tapped_case161", async () => {
  const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(notes)}`, width: 1200, height: 800 });
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
    await page.getByText(BETA, { exact: true }).waitFor({ timeout: 10_000 });
    // Positive control: nothing tapped.
    expect(tidy(await copy(page, ALPHA))).toBe(`${ALPHA}\n${BETA}`);

    // A person taps the second paragraph, which frames it and shows its controls.
    await page.getByText(BETA, { exact: true }).click();
    expect(tidy(await copy(page, ALPHA))).toBe(`${ALPHA}\n${BETA}`);
    // The other message's Copy still gives that message alone.
    expect(tidy(await copy(page, OTHER))).toBe(OTHER);
  } finally {
    await context.close();
  }
}, 30_000);
