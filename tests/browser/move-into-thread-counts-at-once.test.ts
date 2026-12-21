// "Move into" (a message or a thread moved into another thread, Ümit #24785, #34192, #36115) left the bars of the
// thread it joined and the one it left with their old reply counts until a reload: a bar counts what the Hub said as
// the room loaded and the replies loaded since, so a reply moved in older than the thread's newest, or out of a thread
// whose replies were not loaded, changed nothing on it; a sub-thread made a thread of its own too. The move's frames
// now say it moved, and every open page asks the Hub to count that room's threads again: the mover's and another
// person's.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["umit", "uma"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const say = (from: string, body: Record<string, unknown>) => post(hub, "/api/messages", from, { wake: [], ...body, from });

/** A room of Ümit's with uma in it, threads on for both. */
async function room(name: string): Promise<string> {
  for (const human of ["umit", "uma"]) await post(hub, "/api/settings", human, { from: human, key: "threads", value: true });
  const id = (await say("umit", { to: `#${name}`, text: `${name} room` })).conversation.id;
  await say("uma", { conversationId: id, text: "hi" });
  return id;
}

/** Ümit's message `text` in room `id`, titled so: a thread from the start. */
async function titled(id: string, text: string): Promise<number> {
  const seq = (await say("umit", { conversationId: id, text })).message.seq;
  await post(hub, `/api/messages/${seq}/title`, "umit", { from: "umit", title: text });
  return seq;
}

/** Waits until thread `title`'s bar in the open room says `count` ("1 reply", "2 replies"). */
const bar = (page: Page, title: string, count: string) =>
  page.locator("#message-scroll .thread-bar", { hasText: `↳ ${title}` }).filter({ hasText: count }).waitFor({ timeout: 10_000 });

/** Waits until the page's own connection is up: a move's frames before that never reach it (Codex #37430). */
const live = (page: Page) => page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });

browserTest("a reply moved with Move… into a thread of another room is counted at once in that thread's bar on uma's open page, and no longer in its old thread's bar when the mover goes back", async () => {
  const to = await room("plans-a");
  const plans = await titled(to, "Plans");
  const from = await room("misc-a");
  const misc = await titled(from, "Misc");
  const cake = (await say("uma", { replyToSeq: misc, text: "Who brings the cake?" })).message.seq;
  const budget = (await say("umit", { replyToSeq: cake, text: "The budget is ten thousand" })).message.seq;
  // Answered after it: "The budget…" goes in older than this thread's newest reply.
  await say("uma", { replyToSeq: plans, text: "Plans are due Friday" });

  const other = await openSite(hub, { human: "uma", hash: `#/c/${to}` });
  const mover = await openSite(hub, { human: "umit", hash: `#/c/${from}/t/${misc}` });
  try {
    await bar(other.page, "Plans", "1 reply");
    await live(other.page);
    await live(mover.page);
    const scroll = mover.page.locator("#message-scroll");
    const message = scroll.locator(`.msg[data-seq="${budget}"]`);
    await message.getByText("The budget is ten thousand").waitFor({ timeout: 10_000 });
    await message.hover();
    await mover.page.getByRole("button", { name: `More buttons for message #${budget}` }).click();
    await message.getByRole("button", { name: `Move message #${budget}` }).click();
    const dialog = mover.page.getByRole("dialog", { name: "Move message" });
    await dialog.locator(".forward-choice", { has: mover.page.locator(".forward-label", { hasText: /^#?plans-a$/ }) }).click();
    await dialog.getByText("Existing thread", { exact: true }).click();
    await dialog.locator(".threads-item", { hasText: "Plans" }).click();
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await mover.page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), plans, { timeout: 10_000 });

    // uma's page, without a reload: "Plans" has both replies.
    await bar(other.page, "Plans", "2 replies");
    // Ümit back in the room it left: "Misc" has uma's question only.
    await mover.page.evaluate((hash) => (location.hash = hash), `#/c/${from}`);
    await bar(mover.page, "Misc", "1 reply");
    expect(other.errors).toEqual([]);
    expect(mover.errors).toEqual([]);
  } finally {
    await other.context.close();
    await mover.context.close();
  }
}, 60_000);

browserTest("a thread moved into another thread of the room leaves uma's open room, and that thread's bar counts it at once, as it does after a reload", async () => {
  const id = await room("feed-b");
  const notes = await titled(id, "Old notes");
  await say("uma", { replyToSeq: notes, text: "Note one" });
  const plans = await titled(id, "Plans");
  await say("uma", { replyToSeq: plans, text: "Plans are due Friday" });

  const { page, context, errors } = await openSite(hub, { human: "uma", hash: `#/c/${id}` });
  try {
    await bar(page, "Old notes", "1 reply");
    await bar(page, "Plans", "1 reply");
    await live(page);
    // Ümit moves "Old notes" into "Plans" (Move thread…, Existing thread): it becomes its sub-thread.
    await post(hub, `/api/messages/${notes}/move-thread`, "umit", { from: "umit", toConversationId: id, intoThread: plans });
    await page.locator(`#message-list > li[data-seq="${notes}"]`).waitFor({ state: "detached", timeout: 10_000 });
    await bar(page, "Plans", "2 replies");
    await page.reload();
    await bar(page, "Plans", "2 replies");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a sub-thread made a thread of its own leaves its thread's bar on uma's open page at once, as it does after a reload (Ümit #27583)", async () => {
  const id = await room("own-c");
  const plans = await titled(id, "Plans");
  const side = (await say("uma", { replyToSeq: plans, text: "Side topic" })).message.seq;
  await say("umit", { replyToSeq: side, text: "Side reply" });
  await post(hub, `/api/messages/${side}/title`, "umit", { from: "umit", title: "Side", sub: true });
  await say("uma", { replyToSeq: plans, text: "Main reply" });

  const { page, context, errors } = await openSite(hub, { human: "uma", hash: `#/c/${id}` });
  try {
    // The sub-thread's start counts as a reply of "Plans".
    await bar(page, "Plans", "2 replies");
    await live(page);
    await post(hub, `/api/messages/${side}/own-thread`, "umit", { from: "umit" });
    await bar(page, "Side", "1 reply");
    await bar(page, "Plans", "1 reply");
    await page.reload();
    await bar(page, "Plans", "1 reply");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an untitled thread whose only person's reply moves into another thread is a message again on Ümit's open page at once: no bar, and its ⋯ moves it as a message (Codex #37430)", async () => {
  const id = await room("lunch-d");
  const plans = await titled(id, "Plans");
  const lunch = (await say("umit", { conversationId: id, text: "Lunch at noon?" })).message.seq;
  const yes = (await say("uma", { replyToSeq: lunch, text: "Yes, at noon" })).message.seq;

  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${id}` });
  try {
    const first = page.locator(`#message-scroll .msg[data-seq="${lunch}"]`);
    await first.locator(".thread-bar", { hasText: "1 reply" }).waitFor({ timeout: 10_000 });
    await live(page);
    // Uma moves her answer into "Plans": nothing is left of the thread but its first message.
    await post(hub, `/api/messages/${yes}/move`, "uma", { from: "uma", intoThread: plans });
    await bar(page, "Plans", "1 reply");
    await first.locator(".thread-bar").waitFor({ state: "detached", timeout: 10_000 });
    await first.hover();
    await page.getByRole("button", { name: `More buttons for message #${lunch}` }).click();
    expect(await first.locator(".msg-move-btn").getAttribute("aria-label")).toBe(`Move message #${lunch}`);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a move while uma's page is still loading the room: the count the move asks for stands, and the load asked before the move, answered after, does not bring the old counts back (Codex #37430)", async () => {
  const lobby = await room("lobby-e");
  const id = await room("load-e");
  const plans = await titled(id, "Plans");
  const misc = await titled(id, "Misc");
  const cake = (await say("uma", { replyToSeq: misc, text: "Who brings the cake?" })).message.seq;
  const budget = (await say("umit", { replyToSeq: cake, text: "The budget is ten thousand" })).message.seq;
  await say("uma", { replyToSeq: plans, text: "Plans are due Friday" });

  const { page, context, errors } = await openSite(hub, { human: "uma", hash: `#/c/${lobby}` });
  try {
    await live(page);
    // The room's first load: answered by the Hub before the move, and given to the page only after the move's count.
    const { promise: fetched, resolve: answered } = Promise.withResolvers<void>();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let loads = 0;
    await page.route(
      (url) => url.pathname === `/api/conversations/${id}/messages` && url.searchParams.has("items"),
      async (route) => {
        const first = ++loads === 1;
        const response = await route.fetch();
        if (first) {
          answered();
          await held;
        }
        await route.fulfill({ response });
      }
    );
    await page.evaluate((hash) => (location.hash = hash), `#/c/${id}`);
    await fetched;
    const recounted = page
      .waitForResponse((res) => new URL(res.url()).pathname === `/api/conversations/${id}/messages`, { timeout: 5_000 })
      .catch(() => undefined);
    await post(hub, `/api/messages/${budget}/move`, "umit", { from: "umit", intoThread: plans });
    await recounted;
    await page.evaluate(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      return promise;
    });
    release();
    await bar(page, "Plans", "2 replies");
    await bar(page, "Misc", "1 reply");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
