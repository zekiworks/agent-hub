// A message answers the reply (message or checklist item) picked when Send was pressed: a reply picked while it is
// still uploading or on its way is neither used by it nor cleared when it arrives.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page, Route } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const EARLIER = "Earlier question from bob";
const LATER = "Later question from bob";
const ITEM_A = "Buy oat milk";
const ITEM_B = "Call the plumber";

let hub: TestHub;
let room: string;
let earlierSeq: number;
let laterSeq: number;
let answers = 0;

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "bob"] });
  const first = await post(hub, "/api/messages", "maya", { from: "maya", to: "@@errands", text: "Errands for this week" });
  room = (first.conversation?.id ?? first.message.conversationId) as string;
  earlierSeq = (await post(hub, "/api/messages", "bob", { from: "bob", conversationId: room, text: EARLIER })).message.seq;
  laterSeq = (await post(hub, "/api/messages", "bob", { from: "bob", conversationId: room, text: LATER })).message.seq;
  const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(room)}/checklist`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...hub.as("maya") },
    body: JSON.stringify({ from: "maya", text: `# Errands\n- [ ] ${ITEM_A}\n- [ ] ${ITEM_B}\n` }),
  });
  if (!res.ok) throw new Error(`checklist: ${res.status} ${await res.text()}`);
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

type Pick = (page: Page) => Promise<void>;

/** Clicks Reply on bob's message saying `text` (above any reply quoting it), as a person hovering it does. */
const replyTo = (text: string): Pick => async (page) => {
  const message = page.locator("li").filter({ hasText: text }).first();
  await message.hover();
  await message.getByTitle(/^Reply to (this|the whole) message/).click();
};

/** Presses ↩ on the checklist item `text` in the open checklist. */
const replyToItem = (text: string): Pick => async (page) => {
  await page.locator("li").filter({ hasText: text }).getByRole("button", { name: "↩", exact: true }).click();
};

const replyBar = (page: Page) => page.getByText(/^Replying to /);

/**
 * Maya, in the errands conversation with its checklist open, picks `first`, types a message (with a file attached
 * when the upload is what is held) and presses Enter. While the held request (`/api/files` upload or the message's
 * own `/api/messages` POST) waits, she picks `second`; then it goes through. Returns what was posted and the reply bar
 * once the message is shown and the box is free again.
 */
async function scenario(held: "upload" | "message", first: Pick, second: Pick) {
  // Each scenario's answer is its own, so the wait below sees this one arrive.
  const answer = `Here is my answer ${++answers}`;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(room)}` });
  try {
    const { promise: holding, resolve: heldNow } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const posts: Record<string, any>[] = [];
    const hold = async (route: Route) => {
      heldNow();
      await released;
      await route.continue();
    };
    await context.route((url) => url.pathname === "/api/files", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (held === "upload") return hold(route);
      return route.continue();
    });
    await context.route((url) => url.pathname === "/api/messages", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts.push(JSON.parse(route.request().postData() ?? "{}"));
      if (held === "message") return hold(route);
      return route.continue();
    });

    await page.getByText(LATER).first().waitFor({ timeout: 10_000 });
    // The conversation header's checklist button has no text; its id is the only stable handle.
    const listButton = page.locator("#checklist-btn:not([hidden])");
    await listButton.waitFor({ timeout: 10_000 });
    await listButton.click();
    await page.locator("li").filter({ hasText: ITEM_B }).getByRole("button", { name: "↩", exact: true }).waitFor();

    await first(page);
    await replyBar(page).waitFor();
    const box = page.getByRole("textbox", { name: "Message" });
    await box.click();
    await page.keyboard.type(answer);
    if (held === "upload") {
      const chooser = page.waitForEvent("filechooser");
      await page.getByTitle(/^Attach files/).click();
      await (await chooser).setFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("a small note\n") });
    }
    await box.press("Enter");
    await holding;
    await second(page);
    await replyBar(page).waitFor();

    const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/messages" && r.request().method() === "POST");
    release();
    await answered;
    await page.locator("li").filter({ hasText: answer }).first().waitFor({ timeout: 10_000 });
    await page.waitForFunction((el) => (el as HTMLTextAreaElement).value === "", await box.elementHandle(), { timeout: 5_000 });
    // The page has a moment to finish what follows the message arriving (where the later reply was cleared).
    await page.waitForTimeout(300);
    const bar = (await replyBar(page).isVisible()) ? await replyBar(page).textContent() : "(no reply bar)";
    expect(errors).toEqual([]);
    expect(posts).toHaveLength(1);
    return { post: posts[0]!, bar };
  } finally {
    await context.close();
  }
}

for (const held of ["message", "upload"] as const) {
  const during = held === "message" ? "is on its way" : "uploads its file";
  browserTest(`a reply picked while a message ${during} is neither used nor cleared_case070`, async () => {
    const { post, bar } = await scenario(held, replyTo(EARLIER), replyTo(LATER));
    expect(post.replyToSeq).toBe(earlierSeq);
    expect(post.replyToSeq).not.toBe(laterSeq);
    expect(bar).toContain(LATER);
  }, 30_000);

  browserTest(`a checklist item picked while a message ${during} is neither used nor cleared_case070`, async () => {
    const { post, bar } = await scenario(held, replyToItem(ITEM_A), replyToItem(ITEM_B));
    expect(post.text).toStartWith(`> ${ITEM_A}`);
    expect(post.text).not.toContain(ITEM_B);
    expect(bar).toContain(ITEM_B);
  }, 30_000);
}
