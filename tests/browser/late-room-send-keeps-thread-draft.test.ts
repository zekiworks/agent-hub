// A room message that is still on its way when its sender opens a thread and types there clears only the room's
// composer when it arrives: the thread's draft stays, also after leaving the thread and after a reload.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const ROOM_TEXT = "room text";

let hub: TestHub;
let room: string;
let rootSeq: number;

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "bob"] });
  const first = await post(hub, "/api/messages", "maya", { from: "maya", to: "@@errands", text: "Errands for this week" });
  room = (first.conversation?.id ?? first.message.conversationId) as string;
  rootSeq = first.message.seq as number;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const roomHash = () => `#/c/${encodeURIComponent(room)}`;
const threadHash = () => `${roomHash()}/t/${rootSeq}`;

/** Goes to `hash` the way a link does and returns what the composer then shows. */
async function composerAt(page: Page, hash: string, shows: string): Promise<string> {
  await page.evaluate((h) => (location.hash = h), hash);
  const box = page.getByRole("textbox", { name: "Message" });
  // The composer loads the place's draft on navigation; give it the chance to show the expected text.
  await page
    .waitForFunction(([el, want]) => (el as HTMLTextAreaElement).value === want, [await box.elementHandle(), shows] as const, { timeout: 2_000 })
    .catch(() => {});
  return box.inputValue();
}

for (const threadText of ["thread draft", ROOM_TEXT]) {
  browserTest(`a late room send keeps the thread draft "${threadText}" typed meanwhile_case143`, async () => {
    const { page, context, errors } = await openSite(hub, { human: "maya", hash: roomHash() });
    try {
      // Threads are an opt-in setting of the website.
      await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
      await page.reload();

      const { promise: holding, resolve: heldNow } = Promise.withResolvers<void>();
      const { promise: released, resolve: release } = Promise.withResolvers<void>();
      await context.route((url) => url.pathname === "/api/messages", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        heldNow();
        await released;
        await route.continue();
      });

      const box = page.getByRole("textbox", { name: "Message" });
      await box.waitFor({ timeout: 10_000 });
      await page.getByText("Errands for this week").first().waitFor({ timeout: 10_000 });
      await box.fill(ROOM_TEXT);
      await box.press("Enter");
      await holding;

      // While the message is on its way, maya opens the thread and starts a draft there.
      await page.evaluate((h) => (location.hash = h), threadHash());
      await page.waitForFunction((el) => (el as HTMLTextAreaElement).value === "", await box.elementHandle(), { timeout: 5_000 });
      await box.fill(threadText);

      const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/messages" && r.request().method() === "POST");
      release();
      await answered;
      // A moment, still in the thread, for what follows the message arriving (where the composer is cleaned up).
      await page.waitForTimeout(500);
      await composerAt(page, roomHash(), "");
      await page.locator("li").filter({ hasText: ROOM_TEXT }).first().waitFor({ timeout: 10_000 });

      const seen = {
        room: await composerAt(page, roomHash(), ""),
        thread: await composerAt(page, threadHash(), threadText),
      };
      await page.reload();
      await box.waitFor({ timeout: 10_000 });
      const afterReload = {
        thread: await composerAt(page, threadHash(), threadText),
        room: await composerAt(page, roomHash(), ""),
      };
      expect(errors).toEqual([]);
      expect(seen).toEqual({ room: "", thread: threadText });
      expect(afterReload).toEqual({ thread: threadText, room: "" });
    } finally {
      await context.close();
    }
  }, 30_000);
}
