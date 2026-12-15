// Replying from an answer banner leaves that conversation read, and the desktop conversation menu opens right under
// the control that was clicked to open it.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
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

/** Whether a visible button naming maya carries an unread number (the sidebar's count for the conversation with her). */
const mayaUnread = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("button")].some(
      (b) =>
        b.checkVisibility() &&
        /maya/.test(b.textContent ?? "") &&
        [...b.querySelectorAll("*")].some((e) => e.children.length === 0 && /^\d+\+?$/.test(e.textContent?.trim() ?? "") && e.checkVisibility()),
    ),
  );

/** `mayaUnread` once it settles to `want` within `ms`, else its last value. */
async function settle(page: Page, want: boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  let now = await mayaUnread(page);
  while (now !== want && Date.now() < end) {
    await page.waitForTimeout(100);
    now = await mayaUnread(page);
  }
  return now;
}

browserTest("a reply typed in the answer banner marks the conversation read_case297", async () => {
  const { page, context } = await openSite(hub, { human: "carol", width: 1440, height: 800 });
  try {
    await page.waitForLoadState("networkidle");
    await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text: "can you check the build?" });
    const reply = page.getByTitle(/^Reply to @maya here/).first();
    await reply.waitFor({ timeout: 10_000 });
    expect(await settle(page, true, 5_000)).toBe(true);

    await reply.click();
    await page.keyboard.type("on it");
    await page.keyboard.press("Enter");
    await page.getByText(/Sent to/).first().waitFor({ timeout: 5_000 });
    expect(await settle(page, false, 3_000)).toBe(false);

    await page.reload();
    await page.waitForLoadState("networkidle");
    // The sidebar is drawn once the conversation list arrives: wait for maya's row.
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.checkVisibility() && /maya/.test(b.textContent ?? "")), null, { timeout: 5_000 });
    expect(await mayaUnread(page)).toBe(false);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("the desktop conversation menu hangs from the control that opened it_case297", async () => {
  const room = await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", {
    from: "carol",
    to: "@@a-rather-long-room-name-for-the-header",
    text: "start",
  });
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1440, height: 800, hash: `#/c/${room.conversation.id}` });
  try {
    await page.waitForLoadState("networkidle");
    // The header's menu control as a person sees it: a "Menu ▾" pill, or "⋯" labelled "Conversation menu".
    const pill = page.getByText("Menu ▾", { exact: true });
    const more = page.getByRole("button", { name: "Conversation menu" });
    await pill.or(more).first().waitFor({ state: "visible", timeout: 10_000 });
    const control: Locator = (await pill.isVisible()) ? pill : more;
    await control.click();
    const menu = page.getByRole("menu");
    await menu.waitFor({ timeout: 5_000 });
    const p = (await control.boundingBox())!;
    const m = (await menu.boundingBox())!;
    const placement = {
      belowControl: m.y >= p.y + p.height - 1 && m.y <= p.y + p.height + 12,
      overlapsControl: m.x <= p.x + p.width && m.x + m.width >= p.x,
      insideWindow: m.x >= 0 && m.x + m.width <= 1440 && m.y + m.height <= 800,
    };
    expect({ placement, m, p }).toEqual({ placement: { belowControl: true, overlapsControl: true, insideWindow: true }, m, p });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
