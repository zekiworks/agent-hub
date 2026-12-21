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
    await page.getByRole("textbox", { name: "Message" }).tap({ timeout: 10_000 });
    const notice = page.getByRole("alert").filter({ hasText: /nobody|only you/i, visible: true });
    await notice.waitFor({ timeout: 10_000 });
    const shape = await notice.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.bottom))).size;
      return { lines, height: el.getBoundingClientRect().height };
    });
    expect(shape.lines).toBeLessThanOrEqual(2);
    expect(shape.height).toBeLessThanOrEqual(height / 6);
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
    // A room's name shows with "#" first, titled rooms too (rooms show # before their names).
    const label = page.getByText(`This conversation (#${UNBROKEN})`);
    await label.waitFor({ timeout: 5_000 });
    const edge = await label.evaluate((el) => ({ right: el.getBoundingClientRect().right, screen: innerWidth }));
    expect(edge.right).toBeLessThanOrEqual(edge.screen);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
