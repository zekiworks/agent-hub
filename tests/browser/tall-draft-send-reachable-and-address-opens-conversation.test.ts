// A long draft on a short screen leaves Send on screen and clickable, and on a phone a conversation's address opened
// directly shows that conversation even when the tab was last on the conversation list (only a reload goes back to it).
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let dm: string;
let plans: string;
const conversationOf = (r: { conversation?: { id: string }; message?: { conversationId: string }; conversationId?: string }): string =>
  (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "carol"] });
  dm = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text: "hi carol" }));
  plans = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: "@@plans", text: "plans start" }));
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

async function lastText(conversation: string): Promise<string | undefined> {
  const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(conversation)}/messages`, { headers: hub.as("maya") });
  return ((await res.json()) as { messages: { text: string }[] }).messages.at(-1)?.text;
}

/** The page has loaded the conversation whose first message is `text` and stopped fetching. */
async function settled(page: Page, text: string): Promise<void> {
  await page.getByText(text).first().waitFor({ state: "attached" });
  await page.waitForLoadState("networkidle");
}

// A phone with its keyboard up, and a short desktop window.
for (const screen of [
  { name: "a phone with the keyboard up", width: 390, height: 420, phone: true },
  { name: "a short desktop window", width: 1200, height: 380, phone: false },
]) {
  browserTest(`a 40-line draft leaves Send on screen and clickable on ${screen.name}_case076`, async () => {
    const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}`, ...screen });
    try {
      await settled(page, "hi carol");
      const draft = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
      await page.getByRole("textbox", { name: /^Message/ }).fill(draft);
      // Let the box take its new height.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      // Its name is "Send", on some screens after an arrow drawn in front of it.
      const send = page.getByRole("button", { name: /^\W*Send$/ });
      const where = await send.evaluate((el) => {
        const b = el.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, vw: innerWidth, vh: innerHeight, onTop: !!hit && el.contains(hit) };
      });
      expect(where.top).toBeGreaterThanOrEqual(0);
      expect(where.bottom).toBeLessThanOrEqual(where.vh);
      expect(where.left).toBeGreaterThanOrEqual(0);
      expect(where.right).toBeLessThanOrEqual(where.vw);
      expect(where.onTop).toBe(true);
      await send.click({ timeout: 5_000 });
      for (let i = 0; i < 50 && (await lastText(dm)) !== draft; i++) await page.waitForTimeout(100);
      expect(await lastText(dm)).toBe(draft);
    } finally {
      await context.close();
    }
  }, 30_000);
}

browserTest("on a phone a conversation's address opens it, though the tab was last on the list_case076", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${encodeURIComponent(dm)}` });
  try {
    const box = page.getByRole("textbox", { name: /^Message/ });
    await settled(page, "hi carol");
    expect(await box.isVisible()).toBe(true);
    // ← to the conversation list; a reload keeps the list.
    await page.getByTitle("Conversations", { exact: true }).click();
    await box.waitFor({ state: "hidden" });
    await page.reload();
    await settled(page, "hi carol");
    expect(await box.isVisible()).toBe(false);
    // Somewhere else, then another conversation's address typed into the same tab: that conversation shows.
    await page.goto("about:blank");
    await page.goto(`${hub.url}/#/c/${encodeURIComponent(plans)}`);
    await settled(page, "plans start");
    expect(await box.isVisible()).toBe(true);
    expect(await page.getByText("plans start").first().isVisible()).toBe(true);
    // Reloaded there, it stays in that conversation.
    await page.reload();
    await settled(page, "plans start");
    expect(await box.isVisible()).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);
