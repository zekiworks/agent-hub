// On a phone, the "only you are here" notice of a room with a long name stays a short strip above the message box, and
// Search's "This conversation (…)" label for such a room stays on the screen.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
// A room named in words, and one whose name has no place to break (a name pasted from code or a file).
let wordsRoom = "";
let unbrokenRoom = "";
const UNBROKEN = "SpeechRecognitionEvaluationForTurkishAndEnglishVoiceMessages2026";

const conversationOf = (r: { conversation?: { id: string }; message?: { conversationId: string }; conversationId?: string }): string =>
  (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;

/** A room only maya is in, shown under `title`. */
async function roomAlone(slug: string, title: string): Promise<string> {
  const id = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: `@@${slug}`, text: "notes for later" }));
  await post(hub, `/api/conversations/${encodeURIComponent(id)}/room`, "maya", { from: "maya", room: true });
  await post(hub, `/api/conversations/${encodeURIComponent(id)}/project`, "maya", { from: "maya", title });
  return id;
}

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "sam"] });
  wordsRoom = await roomAlone("speech-eval", "Speech recognition evaluation for Turkish and English voice messages");
  unbrokenRoom = await roomAlone("speech-eval-code", UNBROKEN);
}, 30_000);

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

// 390 × 400: a phone with the on-screen keyboard up, when the notice and the messages share what is left.
browserTest("only-you notice of a long-named room stays a short strip on a phone with the keyboard up_case077", async () => {
  const height = 400;
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, height, hash: `#/c/${encodeURIComponent(wordsRoom)}` });
  try {
    const input = page.getByRole("textbox", { name: "Message" });
    await input.tap({ timeout: 10_000 });
    const notice = page.getByRole("main").getByRole("alert").filter({ visible: true });
    await notice.waitFor({ timeout: 10_000 });
    expect((await notice.innerText()).trim()).not.toBe("");
    const shape = await notice.evaluate((el) => {
      const bar = el.getBoundingClientRect();
      const messages = document.getElementById("message-scroll")!.getBoundingClientRect();
      return {
        onScreen: bar.top >= 0 && bar.bottom <= innerHeight && bar.left >= 0 && bar.right <= innerWidth,
        notice: bar.height,
        // Only count space above the notice that's actually available to read the conversation.
        readable: Math.min(messages.bottom, bar.top) - Math.max(0, messages.top),
      };
    });
    expect(shape.onScreen).toBe(true);
    expect(shape.notice).toBeGreaterThan(0);
    // The notice shouldn't take more of the remaining room than the messages themselves.
    expect(shape.readable).toBeGreaterThanOrEqual(shape.notice);
    expect(await input.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("Search's This conversation label for a long-named room stays on a phone screen_case077", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${encodeURIComponent(unbrokenRoom)}` });
  try {
    await page.getByRole("textbox", { name: "Message" }).waitFor({ timeout: 10_000 });
    // Back to the list, then Search, as a person on a phone gets there.
    await page.getByTitle("Conversations", { exact: true }).filter({ visible: true }).tap({ timeout: 5_000 });
    await page.getByRole("button", { name: /^\W*Search$/ }).tap({ timeout: 5_000 });
    const label = page.getByRole("radiogroup").locator("label").filter({ has: page.locator('input[value="here"]') });
    await label.waitFor({ timeout: 5_000 });
    const scope = await label.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let readable = false;
      let overflow = false;
      while (nodes.nextNode()) {
        const text = nodes.currentNode;
        if (!text.textContent?.trim()) continue;
        const parent = text.parentElement!;
        if (!parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        // A Range reports glyphs beyond a shrunken flex item, including text that CSS intentionally
        // clips. Respect truncation inside the label, but not clipping by the pane or phone itself.
        let left = -Infinity;
        let right = Infinity;
        for (let p: Element | null = parent; p; p = p.parentElement) {
          const style = getComputedStyle(p);
          if (style.display !== "inline" && ["hidden", "clip"].includes(style.overflowX)) {
            const clip = p.getBoundingClientRect();
            left = Math.max(left, clip.left);
            right = Math.min(right, clip.right);
          }
          if (p === el) break;
        }
        range.selectNodeContents(text);
        for (const rect of range.getClientRects()) {
          const start = Math.max(left, rect.left);
          const end = Math.min(right, rect.right);
          if (end <= start || rect.height <= 0) continue;
          if (start < box.left - 1 || end > box.right + 1 || start < 0 || end > innerWidth) overflow = true;
        }
        // Even an ellipsized, single-word room name should show a readable prefix, not a sliver.
        for (const word of text.textContent.matchAll(/[\p{L}\p{N}]+/gu)) {
          range.setStart(text, word.index);
          range.setEnd(text, word.index + Math.min(3, word[0].length));
          const parts = [...range.getClientRects()];
          if (parts.length && parts.every((r) => r.width > 0 && r.height > 0 && r.left >= left && r.right <= right)) {
            readable = true;
            break;
          }
        }
      }
      return { readable, overflow, onScreen: box.left >= 0 && box.right <= innerWidth };
    });
    expect(scope).toEqual({ readable: true, overflow: false, onScreen: true });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
