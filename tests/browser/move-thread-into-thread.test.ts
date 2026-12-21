// Ümit #34192: a thread moves into another thread, not only to another room. ⋯ → Move thread…, pick the room (this
// one too), then under Where "Existing thread" one of its titled threads: the moved thread becomes its sub-thread, and
// that thread opens. Ümit #34609: laid out as Forward, the rooms then Where, always there, in Forward's words ("Choose
// room", "New thread", "Existing thread"), Existing thread listing the room's threads newest first, with a search; a
// titled thread goes into a newer thread too, an untitled one sees why it does not.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "uma"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const say = (from: string, body: Record<string, unknown>) => post(hub, "/api/messages", from, { wake: [], ...body, from });

/** Existing thread's threads as shown, "✓ " on the picked one; once they have loaded. */
async function intoRows(page: Page): Promise<string[]> {
  const list = page.locator("dialog.move-thread-dialog .forward-thread-list");
  await page.waitForFunction(() => {
    const rows = document.querySelector("dialog.move-thread-dialog .forward-thread-list");
    return !!rows && rows.children.length > 0 && !rows.textContent?.includes("Loading threads…");
  });
  return list.locator(".threads-item .threads-title").allTextContents();
}

/** Where's radios as shown: ◉ on the checked one, "(not here)" on one that cannot be picked. */
const whereRows = (page: Page): Promise<string[]> =>
  page.locator("dialog.move-thread-dialog .forward-where-choice").evaluateAll((rows) =>
    rows.map((row) => {
      const input = row.querySelector("input") as HTMLInputElement;
      return `${input.checked ? "◉" : "○"} ${row.textContent?.trim()}${input.disabled ? " (not here)" : ""}`;
    })
  );

browserTest("Move thread… into a titled thread of the same room: it becomes that thread's sub-thread", async () => {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const room = (await say("carol", { to: "#launch", text: "Launch room" })).conversation.id;
  await say("uma", { conversationId: room, text: "hi" });
  const plan = (await say("carol", { conversationId: room, text: "The launch plan" })).message.seq;
  await post(hub, `/api/messages/${plan}/title`, "carol", { from: "carol", title: "Launch plan" });
  const prices = (await say("carol", { conversationId: room, text: "What do we charge?" })).message.seq;
  await post(hub, `/api/messages/${prices}/title`, "carol", { from: "carol", title: "Prices" });
  await say("uma", { replyToSeq: prices, text: "Ten euros a month" });
  await say("carol", { to: "#launch-side", text: "Side room" });

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${prices}` });
  try {
    await page.locator("#message-scroll").getByText("Ten euros a month").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Move thread…" }).click();
    const dialog = page.locator("dialog.move-thread-dialog");
    await dialog.waitFor();
    // This room first, marked so; picked, only Existing thread, which lists its other titled thread (not "Prices"
    // itself): it is a thread of its own here already.
    await dialog.getByText("this room", { exact: true }).click();
    expect(await whereRows(page)).toEqual(["○ Choose room (not here)", "○ New thread (not here)", "◉ Existing thread"]);
    expect(await dialog.getByText("It is in this room already").isVisible()).toBe(true);
    expect(await intoRows(page)).toEqual(["Launch plan"]);
    await dialog.locator(".threads-item", { hasText: "Launch plan" }).click();
    expect(await intoRows(page)).toEqual(["✓ Launch plan"]);
    // Another room after a thread was picked here: still Existing thread, no thread picked there, and Move asks for
    // one rather than moving it there as a thread of its own (Codex #34857).
    await dialog.locator(".forward-choice", { has: page.locator(".forward-label", { hasText: /^#?launch-side$/ }) }).click();
    expect(await whereRows(page)).toEqual(["○ Choose room", "○ New thread", "◉ Existing thread"]);
    expect(await intoRows(page)).toEqual([]);
    await dialog.getByRole("button", { name: "Move thread" }).click();
    expect(await dialog.locator(".composer-error").textContent()).toBe("Pick the thread to move it into.");
    expect(await dialog.isVisible()).toBe(true);
    await dialog.getByText("this room", { exact: true }).click();
    await dialog.locator(".threads-item", { hasText: "Launch plan" }).click();
    expect(await intoRows(page)).toEqual(["✓ Launch plan"]);
    await dialog.getByRole("button", { name: "Move thread" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    // "Launch plan" opens, with "Prices" inside it as a sub-thread.
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), plan, { timeout: 10_000 });
    const threads = (await (await fetch(`${hub.url}/api/conversations/${room}/threads`, { headers: hub.as("carol") })).json()) as {
      threads: { seq: number; parent?: number }[];
    };
    expect(threads.threads.find((t) => t.seq === prices)).toMatchObject({ parent: plan });
    await page.locator("#message-scroll").getByText("Prices").first().waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… waits for Into: no move while a room's threads load, and a late answer for another room is ignored", async () => {
  const room = (await say("carol", { to: "#release", text: "Release room" })).conversation.id;
  await say("uma", { conversationId: room, text: "hi" });
  const side = (await say("carol", { to: "#side", text: "Side room" })).conversation.id;
  const plan = (await say("carol", { conversationId: room, text: "The release plan" })).message.seq;
  await post(hub, `/api/messages/${plan}/title`, "carol", { from: "carol", title: "Release plan" });
  const notes = (await say("carol", { conversationId: room, text: "Release notes draft" })).message.seq;
  await post(hub, `/api/messages/${notes}/title`, "carol", { from: "carol", title: "Release notes" });
  await say("uma", { replyToSeq: notes, text: "Looks good" });

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${notes}` });
  try {
    // #side's threads answer late (3 s); this room's at once. Moves are counted.
    let moves = 0;
    await page.route(/\/api\/conversations\/[^/]+\/threads(\?|$)/, async (route) => {
      if (route.request().url().includes(encodeURIComponent(side))) await Bun.sleep(3000);
      await route.continue().catch(() => undefined);
    });
    await page.route("**/move-thread", async (route) => {
      // The moves sent, not the window counting the thread (GET; Codex #36947).
      if (route.request().method() === "POST") moves++;
      await route.continue();
    });
    await page.locator("#message-scroll").getByText("Looks good").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Move thread…" }).click();
    const dialog = page.locator("dialog.move-thread-dialog");
    await dialog.waitFor();
    await dialog.getByText("#side").click();
    const send = dialog.getByRole("button", { name: "Move thread" });
    expect(await send.isDisabled()).toBe(true);
    await send.click({ force: true });
    await dialog.getByLabel("Move to").press("Enter");
    // This room while #side's answer is still on its way: Into is this room's, and stays so after it lands.
    await dialog.getByText("this room", { exact: true }).click();
    expect(await intoRows(page)).toEqual(["Release plan"]);
    await Bun.sleep(3500);
    expect(await intoRows(page)).toEqual(["Release plan"]);
    expect(moves).toBe(0);
    expect(await send.isDisabled()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

const NEWER_REASON = "Give this thread a title to move it into a newer thread";

/**
 * As Ümit's (#34609): #decision-model-loads`tag` with carol's titled thread "v3" (uma answered) and an untitled one;
 * #bench-upgrades`tag` with "Bench plan" begun before them and two threads begun after.
 */
async function benchRooms(tag: string) {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const titled = async (conversationId: string, text: string): Promise<number> => {
    const seq = (await say("carol", { conversationId, text })).message.seq;
    await post(hub, `/api/messages/${seq}/title`, "carol", { from: "carol", title: text });
    return seq;
  };
  const bench = (await say("carol", { to: `#bench-upgrades${tag}`, text: "Bench room" })).conversation.id;
  await say("uma", { conversationId: bench, text: "hi" });
  const plan = await titled(bench, "Bench plan");
  const decision = (await say("carol", { to: `#decision-model-loads${tag}`, text: "Decision room" })).conversation.id;
  await say("uma", { conversationId: decision, text: "hi" });
  const v3 = await titled(decision, "v3");
  await say("uma", { replyToSeq: v3, text: "v3 loads fine" });
  const loose = (await say("carol", { conversationId: decision, text: "what about the old loads?" })).message.seq;
  await say("uma", { replyToSeq: loose, text: "they stay as they are" });
  const models = await titled(bench, "v3medium and big models");
  await titled(bench, "Room bench upgrades");
  return { bench, decision, plan, v3, loose, models };
}

/** ⋯ → Move thread… in the open thread, then the room `name` picked. */
async function moveTo(page: Page, name: string) {
  await page.locator("#conv-more-btn").click();
  await page.getByRole("menuitem", { name: "Move thread…" }).click();
  const dialog = page.locator("dialog.move-thread-dialog");
  await dialog.waitFor();
  await dialog.locator(".forward-choice", { has: page.locator(".forward-label", { hasText: new RegExp(`^#?${name}$`) }) }).click();
  return dialog;
}

browserTest("Move thread…'s Existing thread lists the room's threads newest first with a search; a titled thread goes into a newer one as its sub-thread", async () => {
  const { decision, v3, models } = await benchRooms("");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${decision}/t/${v3}` });
  try {
    await page.locator("#message-scroll").getByText("v3 loads fine").waitFor({ timeout: 10_000 });
    const dialog = await moveTo(page, "bench-upgrades");
    // Another room: Choose room (a thread of its own there) as before; Existing thread lists every titled thread, newer
    // ones too.
    expect(await whereRows(page)).toEqual(["◉ Choose room", "○ New thread", "○ Existing thread"]);
    expect(await dialog.getByLabel("Find a thread").isVisible()).toBe(false);
    await dialog.getByRole("radio", { name: "Existing thread" }).check();
    expect(await intoRows(page)).toEqual(["Room bench upgrades", "v3medium and big models", "Bench plan"]);
    await dialog.getByLabel("Find a thread").fill("medium");
    expect(await intoRows(page)).toEqual(["v3medium and big models"]);
    await dialog.locator(".threads-item", { hasText: "v3medium and big models" }).click();
    expect(await intoRows(page)).toEqual(["✓ v3medium and big models"]);
    expect(await dialog.getByText(NEWER_REASON).isVisible()).toBe(false);
    await dialog.getByRole("button", { name: "Move thread" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    // The thread it went into opens, "v3" inside it as a sub-thread with its reply.
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), models, { timeout: 10_000 });
    const bar = page.locator("#message-scroll .thread-bar-sub", { hasText: "↳ v3" });
    await bar.waitFor({ timeout: 10_000 });
    expect(await bar.textContent()).toContain("1 reply");
    await bar.click();
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), v3, { timeout: 10_000 });
    await page.locator("#message-scroll").getByText("v3 loads fine").waitFor({ timeout: 10_000 });
    expect(await page.locator(".thread-back").textContent()).toBe("‹ Back to v3medium and big models");
    // Threads… nests it under that thread.
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Threads…" }).click();
    const list = page.getByRole("dialog").filter({ hasText: "↳ v3" });
    await list.waitFor({ timeout: 10_000 });
    expect(await list.locator(".threads-item .threads-title").allTextContents()).toEqual(["Room bench upgrades", "v3medium and big models", "↳ v3", "Bench plan"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… of an untitled thread shows the newer threads greyed, with why, and goes into an older one", async () => {
  const { loose, decision, plan } = await benchRooms("-2");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${decision}/t/${loose}` });
  try {
    await page.locator("#message-scroll").getByText("they stay as they are").waitFor({ timeout: 10_000 });
    const dialog = await moveTo(page, "bench-upgrades-2");
    await dialog.getByRole("radio", { name: "Existing thread" }).check();
    expect(await intoRows(page)).toEqual(["Room bench upgrades", "v3medium and big models", "Bench plan"]);
    const row = (title: string) => dialog.locator(".threads-item", { hasText: title });
    expect(await row("Room bench upgrades").isDisabled()).toBe(true);
    expect(await row("v3medium and big models").isDisabled()).toBe(true);
    expect(await row("Bench plan").isDisabled()).toBe(false);
    expect(await dialog.getByText(NEWER_REASON).isVisible()).toBe(true);
    await row("v3medium and big models").click({ force: true });
    expect(await intoRows(page)).toEqual(["Room bench upgrades", "v3medium and big models", "Bench plan"]);
    await row("Bench plan").click();
    await dialog.getByRole("button", { name: "Move thread" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), plan, { timeout: 10_000 });
    await page.locator("#message-scroll").getByText("they stay as they are").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… does not move into a thread its search hides, and a room picked again lists all its threads", async () => {
  const { decision, v3 } = await benchRooms("-3");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${decision}/t/${v3}` });
  try {
    let moves = 0;
    await page.route("**/move-thread", async (route) => {
      // The moves sent, not the window counting the thread (GET; Codex #36947).
      if (route.request().method() === "POST") moves++;
      await route.continue();
    });
    await page.locator("#message-scroll").getByText("v3 loads fine").waitFor({ timeout: 10_000 });
    const dialog = await moveTo(page, "bench-upgrades-3");
    await dialog.getByRole("radio", { name: "Existing thread" }).check();
    await dialog.locator(".threads-item", { hasText: "Bench plan" }).click();
    expect(await intoRows(page)).toEqual(["Room bench upgrades", "v3medium and big models", "✓ Bench plan"]);
    // Codex #34735: the search hides "Bench plan", so nothing is picked any more, and Move asks for a pick it can see
    // instead of moving the thread into "Bench plan" unseen.
    const find = dialog.getByLabel("Find a thread");
    await find.fill("medium");
    expect(await intoRows(page)).toEqual(["v3medium and big models"]);
    await dialog.getByRole("button", { name: "Move thread" }).click();
    expect(await dialog.locator(".composer-error").textContent()).toBe("Pick the thread to move it into.");
    await find.fill("nothing like it");
    expect(await intoRows(page)).toEqual([]);
    await dialog.getByRole("button", { name: "Move thread" }).click();
    // Picking the room again (another, then back) clears the search: all its threads, none picked, Existing thread kept
    // as the person chose it.
    await find.fill("medium");
    await dialog.locator(".forward-choice", { hasText: "this room" }).click();
    expect(await find.inputValue()).toBe("");
    await dialog.locator(".forward-choice", { has: page.locator(".forward-label", { hasText: /^#?bench-upgrades-3$/ }) }).click();
    expect(await find.inputValue()).toBe("");
    expect(await whereRows(page)).toEqual(["○ Choose room", "○ New thread", "◉ Existing thread"]);
    expect(await intoRows(page)).toEqual(["Room bench upgrades", "v3medium and big models", "Bench plan"]);
    expect(moves).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… on a phone shows Where under a long list of rooms from the start, without scrolling, in Forward's words", async () => {
  const { decision, v3 } = await benchRooms("-4");
  // A long list, as Ümit's (#34609): many rooms beside these.
  for (let i = 0; i < 14; i++) await say("carol", { to: `#more-rooms-${i}`, text: "Another room" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${decision}/t/${v3}`, phone: true });
  try {
    await page.locator("#message-scroll").getByText("v3 loads fine").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Move thread…" }).click();
    const dialog = page.locator("dialog.move-thread-dialog");
    await dialog.waitFor();
    // Before any room is picked: Where under the rooms, its three choices on the screen as the dialog opens.
    expect(await dialog.locator(".forward-where legend").textContent()).toBe("Where");
    expect(await whereRows(page)).toEqual(["◉ Choose room", "○ New thread", "○ Existing thread"]);
    const rooms = (await dialog.locator(".forward-choices").boundingBox())!;
    const screen = page.viewportSize()!;
    const actions = (await dialog.locator(".dialog-actions").boundingBox())!;
    for (const name of ["Choose room", "New thread", "Existing thread"]) {
      const box = (await dialog.locator(".forward-where-choice", { hasText: name }).boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(rooms.y + rooms.height);
      expect(box.y + box.height).toBeLessThanOrEqual(Math.min(screen.height, actions.y));
    }
    expect(await dialog.locator(".forward-choice").count()).toBeGreaterThan(14);
    // Existing thread with no room yet asks for one.
    await dialog.getByRole("radio", { name: "Existing thread" }).check();
    expect(await intoRows(page)).toEqual([]);
    expect(await dialog.locator(".forward-thread-list").textContent()).toBe("Pick a room first.");
    // This room: only into one of its threads.
    await dialog.getByText("this room", { exact: true }).click();
    expect(await whereRows(page)).toEqual(["○ Choose room (not here)", "○ New thread (not here)", "◉ Existing thread"]);
    expect(await dialog.getByText("It is in this room already").isVisible()).toBe(true);
    expect(await intoRows(page)).toEqual([]);
    // Another room: Existing thread stays, as the person chose it, with that room's threads.
    await dialog.locator(".forward-choice", { has: page.locator(".forward-label", { hasText: /^#?bench-upgrades-4$/ }) }).click();
    expect(await whereRows(page)).toEqual(["○ Choose room", "○ New thread", "◉ Existing thread"]);
    expect(await dialog.getByText("It is in this room already").isVisible()).toBe(false);
    expect(await intoRows(page)).toEqual(["Room bench upgrades", "v3medium and big models", "Bench plan"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… with another room picked first offers Choose room; New thread moves it there under the title in its box", async () => {
  const { bench, decision, v3 } = await benchRooms("-5");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${decision}/t/${v3}` });
  try {
    await page.locator("#message-scroll").getByText("v3 loads fine").waitFor({ timeout: 10_000 });
    const dialog = await moveTo(page, "bench-upgrades-5");
    expect(await whereRows(page)).toEqual(["◉ Choose room", "○ New thread", "○ Existing thread"]);
    const name = dialog.getByLabel("New thread name");
    expect(await name.isVisible()).toBe(false);
    await dialog.getByRole("radio", { name: "New thread" }).check();
    // Its own title to begin with, to keep or change.
    expect(await name.inputValue()).toBe("v3");
    await name.fill("v3 loads");
    await dialog.getByRole("button", { name: "Move thread" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), v3, { timeout: 10_000 });
    await page.locator("#message-scroll").getByText("v3 loads fine").waitFor({ timeout: 10_000 });
    const threads = (await (await fetch(`${hub.url}/api/conversations/${bench}/threads`, { headers: hub.as("carol") })).json()) as {
      threads: { seq: number; title: string; parent?: number }[];
    };
    const moved = threads.threads.find((t) => t.seq === v3);
    expect(moved?.title).toBe("v3 loads");
    expect(moved?.parent).toBeUndefined();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/** The room's (or open thread's) messages as listed, top to bottom, by number. */
const listed = (page: Page): Promise<number[]> =>
  page.locator("#message-list > li[data-seq]").evaluateAll((items) => items.map((li) => Number((li as HTMLElement).dataset.seq)));

/** Carol's message `text` in `room`, titled so: a thread from the start. */
async function titledThread(room: string, text: string): Promise<number> {
  const seq = (await say("carol", { conversationId: room, text })).message.seq;
  await post(hub, `/api/messages/${seq}/title`, "carol", { from: "carol", title: text });
  return seq;
}

browserTest("a thread that took in a sub-thread from before it began stays at its own place in the room: as it comes in, after a reload, and after it is opened", async () => {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const room = (await say("carol", { to: "#feed", text: "Feed room" })).conversation.id;
  await say("uma", { conversationId: room, text: "hi" });
  // Codex #34735, as it was put: "Old plan" (its last reply before the room's note), the note, then "New plan" with no
  // reply of its own; "Old plan" goes into "New plan".
  const old = await titledThread(room, "Old plan");
  await say("uma", { replyToSeq: old, text: "Old plan reply" });
  const note = (await say("uma", { conversationId: room, text: "A room note between them" })).message.seq;
  const plan = await titledThread(room, "New plan");

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    const scroll = page.locator("#message-scroll");
    // "New plan" below the note (it began after it), its sub-thread's start counted as its reply.
    const below = async (): Promise<void> => {
      await scroll.locator(".thread-bar", { hasText: "↳ New plan" }).filter({ hasText: "1 reply" }).waitFor({ timeout: 10_000 });
      const order = await listed(page);
      expect(order.indexOf(note)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(plan)).toBeGreaterThan(order.indexOf(note));
      expect(order).not.toContain(old);
    };
    await scroll.getByText("A room note between them").waitFor({ timeout: 10_000 });
    // Moved while the room is open: placed from what the page holds, then by the Hub's count, asked again at once (its
    // bar's count too, as for any move into a thread).
    await post(hub, `/api/messages/${old}/move-thread`, "carol", { from: "carol", toConversationId: room, intoThread: plan });
    await page.locator(`#message-list > li[data-seq="${old}"]`).waitFor({ state: "detached", timeout: 10_000 });
    const live = await listed(page);
    expect(live.indexOf(note)).toBeGreaterThanOrEqual(0);
    expect(live.indexOf(plan)).toBeGreaterThan(live.indexOf(note));
    // Loaded afresh: from what the Hub says of it, its messages not loaded.
    await page.reload();
    await below();
    // Opened, its sub-thread loaded with it, and back in the room.
    await page.evaluate(([id, seq]) => (location.hash = `#/c/${id}/t/${seq}`), [room, plan] as const);
    await scroll.locator(".thread-bar-sub", { hasText: "↳ Old plan" }).waitFor({ timeout: 10_000 });
    await page.evaluate((id) => (location.hash = `#/c/${id}`), room);
    await scroll.getByText("A room note between them").waitFor({ timeout: 10_000 });
    await below();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a thread that took in a sub-thread from before the room's first page opens with all of it, and the room still loads its earlier messages", async () => {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const room = (await say("carol", { to: "#deep", text: "Deep room" })).conversation.id;
  await say("uma", { conversationId: room, text: "hi" });
  // @antigravity-benchmark #34734: "Early sub" far further up than the room's first page (30 items) loads.
  const early = await titledThread(room, "Early sub");
  await say("uma", { replyToSeq: early, text: "Early sub answer" });
  for (let i = 0; i < 40; i++) await say("uma", { conversationId: room, text: `Filler ${i}` });
  const late = await titledThread(room, "Late plan");
  await say("uma", { replyToSeq: late, text: "Late plan answer" });
  await post(hub, `/api/messages/${early}/move-thread`, "carol", { from: "carol", toConversationId: room, intoThread: late });

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${late}` });
  try {
    const scroll = page.locator("#message-scroll");
    await scroll.getByText("Late plan answer").waitFor({ timeout: 10_000 });
    // Its first message first, then its sub-thread (older) and its reply; nothing of the room's.
    const sub = scroll.locator(".thread-bar-sub", { hasText: "↳ Early sub" });
    await sub.waitFor({ timeout: 10_000 });
    expect(await sub.textContent()).toContain("1 reply");
    const inThread = await listed(page);
    expect(inThread[0]).toBe(late);
    expect(inThread).toContain(early);
    expect(await scroll.getByText("Filler 39", { exact: true }).count()).toBe(0);
    expect(await page.locator("#load-earlier").isVisible()).toBe(false);
    // The sub-thread opens whole, and leads back.
    await sub.click();
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), early, { timeout: 10_000 });
    await scroll.getByText("Early sub answer").waitFor({ timeout: 10_000 });
    expect(await page.locator(".thread-back").textContent()).toBe("‹ Back to Late plan");
    await page.locator(".thread-back").click();
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), late, { timeout: 10_000 });
    await scroll.getByText("Late plan answer").waitFor({ timeout: 10_000 });
    // The room: "Late plan" at its place, the sub-thread not loose in it, and its earlier page loads above what is
    // shown, which stays where it was.
    await page.evaluate((id) => (location.hash = `#/c/${id}`), room);
    await scroll.getByText("Filler 39", { exact: true }).waitFor({ timeout: 10_000 });
    const room1 = await listed(page);
    expect(room1).not.toContain(early);
    expect(room1.indexOf(late)).toBeGreaterThan(0);
    expect(await scroll.getByText("Filler 0", { exact: true }).count()).toBe(0);
    const top = page.locator(`#message-list > li[data-seq="${room1[0]}"]`);
    const button = page.locator("#load-earlier-btn");
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await scroll.getByText("Filler 0", { exact: true }).waitFor({ timeout: 10_000 });
    // What was at the top stays in sight, the earlier messages above it.
    const view = (await scroll.boundingBox())!;
    const kept = (await top.boundingBox())!;
    expect(kept.y).toBeGreaterThanOrEqual(view.y);
    expect(kept.y + kept.height).toBeLessThanOrEqual(view.y + view.height);
    expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    const room2 = await listed(page);
    expect(room2).not.toContain(early);
    expect(room2.slice(-room1.length)).toEqual(room1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);
