// Can #36411 (Option B): a person moves people's threads, and an agent's thread only when all it carries is theirs to
// move too; the Hub refuses one with another person's message in it (antigravity-benchmark #36903). The room's ⋯ still
// offered "Move thread…" on such a thread, and so did its first message's ⋯ in the room (only that message loaded
// there): the person picked a room and got the Hub's error. Every Move thread… now asks the Hub (GET …/move-thread
// `refused`), is disabled with its reason, and the window says it and keeps Move thread disabled.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let alpha: { id: string; connection: BusConnection };
beforeAll(async () => {
  hub = startHub({ humans: ["umit", "uma"] });
  alpha = await connectAgent(hub, "alpha");
});
afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub.stop();
});

const say = (from: string, body: Record<string, unknown>) => post(hub, "/api/messages", from, { wake: [], ...body, from });

/**
 * #here-<tag> (Ümit, uma, alpha) with two threads alpha began: "The delivery came", answered by Ümit (his to move),
 * and "The till is short", answered by uma (the Hub refuses it to him); #away-<tag>, another room of his.
 */
async function rooms(tag: string) {
  await post(hub, "/api/settings", "umit", { from: "umit", key: "threads", value: true });
  const here = (await say("umit", { to: `#here-${tag}`, text: "Here room" })).conversation.id;
  await say("uma", { conversationId: here, text: "hi" });
  await post(hub, `/api/conversations/${here}/members`, "umit", { from: "umit", ids: [alpha.id] });
  const away = (await say("umit", { to: `#away-${tag}`, text: "Away room" })).conversation.id;
  const write = async (text: string) => (await alpha.connection.write({ to: `#here-${tag}` }, text, { wake: [] })).message.seq;
  const plain = await write("The delivery came");
  await say("umit", { replyToSeq: plain, text: "Which boxes?" });
  const asked = await write("The till is short");
  const hers = (await say("uma", { replyToSeq: asked, text: "I counted twice" })).message.seq;
  const reason = `The thread #${asked} would take #${hers} along, and #${hers} is @uma's; you move only your own messages, the copies you forwarded and agents'`;
  return { here, away, plain, asked, hers, reason };
}

/** The Hub's answer to the page's GET …/move-thread of thread `root`, once it came. */
const hubAnswered = (page: Page, root: number) =>
  page.waitForResponse((res) => res.url().endsWith(`/api/messages/${root}/move-thread`) && res.request().method() === "GET", { timeout: 10_000 });

/** Where message `seq` is now, as the Hub says. */
async function roomOf(seq: number): Promise<string> {
  const res = await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("umit") });
  return ((await res.json()) as { message: { conversationId: string } }).message.conversationId;
}

browserTest("in an agent's thread holding uma's answer, the room's ⋯ shows Move thread… disabled with the Hub's reason; in an agent's thread answered by me it is offered (Can #36411)", async () => {
  const { here, plain, asked, reason } = await rooms("a");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${asked}` });
  try {
    const scroll = page.locator("#message-scroll");
    await scroll.getByText("I counted twice").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").click();
    await page.locator(".name-menu .entry-menu-item:disabled", { hasText: "Move thread…" }).waitFor({ timeout: 10_000 });
    expect(await page.getByRole("menuitem", { name: "Move thread…" }).getAttribute("title")).toBe(reason);
    await page.keyboard.press("Escape");
    await page.evaluate((hash) => (location.hash = hash), `#/c/${here}/t/${plain}`);
    await scroll.getByText("Which boxes?").waitFor({ timeout: 10_000 });
    const answered = hubAnswered(page, plain);
    await page.locator("#conv-more-btn").click();
    await answered;
    expect(await page.getByRole("menuitem", { name: "Move thread…" }).isDisabled()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("in the room, where only a thread's first message is loaded, the ⋯ of an agent's thread holding uma's answer shows Move thread disabled with the Hub's reason; an agent's thread answered by me is offered (Can #36411)", async () => {
  const { here, plain, asked, reason } = await rooms("c");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}` });
  try {
    const scroll = page.locator("#message-scroll");
    const first = scroll.locator(`.msg[data-seq="${asked}"]`);
    await first.locator(".thread-bar", { hasText: "1 reply" }).waitFor({ timeout: 10_000 });
    await first.hover();
    await page.getByRole("button", { name: `More buttons for message #${asked}` }).click();
    await first.locator(".msg-move-btn:disabled").waitFor({ timeout: 10_000 });
    expect(await first.getByRole("button", { name: `Move thread #${asked} (2 messages)` }).getAttribute("title")).toBe(reason);
    const other = scroll.locator(`.msg[data-seq="${plain}"]`);
    await other.hover();
    const answered = hubAnswered(page, plain);
    await page.getByRole("button", { name: `More buttons for message #${plain}` }).click();
    await answered;
    expect(await other.getByRole("button", { name: `Move thread #${plain} (2 messages)` }).isDisabled()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread's window opened on that thread before the Hub answered says why the Hub does not move it and keeps Move thread disabled, the thread staying in its room (Can #36411)", async () => {
  const { here, asked, reason } = await rooms("b");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${asked}` });
  try {
    // The ⋯'s own question held back, so its Move thread… is still there to click.
    let first = true;
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    await page.route(`**/api/messages/${asked}/move-thread`, async (route) => {
      if (route.request().method() === "GET" && first) {
        first = false;
        await held;
      }
      await route.continue().catch(() => undefined);
    });
    await page.locator("#message-scroll").getByText("I counted twice").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Move thread…" }).click();
    const dialog = page.getByRole("dialog", { name: "Move thread" });
    await dialog.waitFor();
    const summary = dialog.locator(".move-thread-summary");
    await summary.filter({ hasText: "Not movable" }).waitFor({ timeout: 10_000 });
    expect(await summary.textContent()).toBe(`Not movable: ${reason}`);
    await dialog.locator(".forward-choice", { has: page.locator(".forward-label", { hasText: /^#?away-b$/ }) }).click();
    expect(await summary.textContent()).toBe(`Not movable: ${reason}`);
    expect(await dialog.getByRole("button", { name: "Move thread", exact: true }).isDisabled()).toBe(true);
    // Enter in the room search moves once a room is picked: not this thread.
    await dialog.getByLabel("Move to").press("Enter");
    expect(await dialog.locator(".composer-error").isVisible()).toBe(false);
    expect(await roomOf(asked)).toBe(here);
    release();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… the Hub refused is enabled again when the ⋯ opens after uma's answer moved out of the thread (Codex #37430)", async () => {
  const { here, asked, hers, reason } = await rooms("e");
  // Ümit's own answer keeps it a thread once uma's has gone.
  await say("umit", { replyToSeq: asked, text: "Me too" });
  const hersNow = (await say("uma", { to: "#uma-e", text: "Uma's room" })).conversation.id;
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}` });
  try {
    const first = page.locator(`#message-scroll .msg[data-seq="${asked}"]`);
    await first.locator(".thread-bar", { hasText: "2 replies" }).waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });
    await first.hover();
    const more = page.getByRole("button", { name: `More buttons for message #${asked}` });
    await more.click();
    const move = first.locator(".msg-move-thread-btn");
    await first.locator(".msg-move-thread-btn:disabled").waitFor({ timeout: 10_000 });
    expect(await move.getAttribute("title")).toBe(reason);
    // Uma takes her answer to a room of her own; the room is drawn again with ⋯ still open, Move thread… still refused:
    // as the thread is counted again, and as the Hub's "conversations" frame a moment later reloads the state.
    const stateLoaded = page.waitForResponse((res) => res.url().endsWith("/api/state"), { timeout: 10_000 });
    await post(hub, `/api/messages/${hers}/move`, "uma", { from: "uma", toConversationId: hersNow });
    await first.locator(".thread-bar", { hasText: "1 reply" }).waitFor({ timeout: 10_000 });
    await stateLoaded;
    await page.evaluate(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      return promise;
    });
    expect(await move.isDisabled()).toBe(true);
    // Closed and opened again: the Hub moves it now.
    await more.click();
    const answered = hubAnswered(page, asked);
    await more.click();
    await answered;
    await first.locator(".msg-move-thread-btn:enabled").waitFor({ timeout: 10_000 });
    expect(await move.getAttribute("title")).toBe("Move thread… (2 messages)");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
