// Ümit #36864: on her phone, ⋯ on her bug #36854, the first message of the titled thread "Pinned messages button
// missing", had no Move ("we should be able to move all the messages from room to room and thread"). A thread's first
// message of mine now has "Move thread…" there, saying how many messages go (antigravity-benchmark #36875); it opens
// Move thread's window, which says the whole thread goes and where before it is pressed (Codex #36876). The Hub moves
// what that said: a reply written since, and it refuses, the window saying the thread as it is now, to be confirmed
// again (Codex #36905); it refuses a room I am no longer in. An agent's thread goes only when all of it is mine or
// agents' to move (antigravity-benchmark #36903).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let alpha: { id: string; connection: BusConnection };
// With the task extension: Ümit's thread begins with a bug of hers.
beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "move-thread-first-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["umit", "uma"], dataDir, taskExtension: taskExt.url });
  alpha = await connectAgent(hub, "alpha");
});
afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub.stop();
  await taskExt.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const say = (from: string, body: Record<string, unknown>) => post(hub, "/api/messages", from, { wake: [], ...body, from });

/**
 * #here-<tag> with Ümit's titled thread "Pinned messages button missing" (her bug with `bug`), uma's answer and Ümit's
 * reply in it; #away-<tag>, another room of hers, with its titled thread "Phone".
 */
async function rooms(tag: string, bug = false) {
  await post(hub, "/api/settings", "umit", { from: "umit", key: "threads", value: true });
  const here = (await say("umit", { to: `#here-${tag}`, text: "Here room" })).conversation.id;
  await say("uma", { conversationId: here, text: "hi" });
  const away = (await say("umit", { to: `#away-${tag}`, text: "Away room" })).conversation.id;
  await say("uma", { conversationId: away, text: "hi" });
  const phone = (await say("umit", { conversationId: away, text: "Phone layout" })).message.seq;
  await post(hub, `/api/messages/${phone}/title`, "umit", { from: "umit", title: "Phone" });
  const title = "Pinned messages button missing";
  const text = "The pinned messages button is gone";
  const root = (await say("umit", { conversationId: here, text, ...(bug ? { task: { type: "bug", title } } : {}) })).message.seq;
  await post(hub, `/api/messages/${root}/title`, "umit", { from: "umit", title });
  const answer = (await say("uma", { replyToSeq: root, text: "I see it too" })).message.seq;
  const reply = (await say("umit", { replyToSeq: answer, text: "On the phone only" })).message.seq;
  return { here, away, phone, root, answer, reply };
}

/** Message `seq`'s ⋯ opened: its row and column of buttons. */
async function actions(page: Page, seq: number) {
  const message = page.locator(`.msg[data-seq="${seq}"]`);
  await message.click({ timeout: 10_000 });
  await page.getByRole("button", { name: `More buttons for message #${seq}` }).click();
  return message;
}

/** Move thread's window, from ⋯ → Move thread… on thread `root` of `size` messages. */
async function moveThreadWindow(page: Page, root: number, size: number) {
  const message = await actions(page, root);
  const button = message.getByRole("button", { name: `Move thread #${root} (${size} messages)` });
  expect(await button.getAttribute("title")).toBe(`Move thread… (${size} messages)`);
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Move thread" });
  await dialog.waitFor();
  // Once the Hub counted it (Codex #36947).
  await dialog.locator(".move-thread-summary", { hasText: "Moves the whole" }).waitFor({ timeout: 10_000 });
  return dialog;
}

const pick = (page: Page, name: string) =>
  page
    .getByRole("dialog")
    .locator(".forward-choice", { has: page.locator(".forward-label", { hasText: new RegExp(`^(✓ )?#?${name}$`) }) })
    .click();

/** The message as the Hub has it now: its room and thread. */
async function where(seq: number): Promise<{ conversationId: string; threadId?: number }> {
  const res = await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("umit") });
  return ((await res.json()) as { message: { conversationId: string; threadId?: number } }).message;
}

browserTest("on a phone, ⋯ on my bug that begins a titled thread offers Move thread…, which moves the whole thread to another room where it opens (Ümit #36864)", async () => {
  const { here, away, root, answer, reply } = await rooms("a", true);
  const { page, context, errors } = await openSite(hub, { human: "umit", phone: true, hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("On the phone only").waitFor({ timeout: 10_000 });
    const dialog = await moveThreadWindow(page, root, 3);
    expect(await dialog.getByRole("heading").textContent()).toBe('Move "Pinned messages button missing"');
    const summary = dialog.locator(".move-thread-summary");
    expect(await summary.textContent()).toBe(`Moves the whole thread, 3 messages (#${root} and 2 replies): pick the room to move it to.`);
    await pick(page, "away-a");
    expect(await summary.textContent()).toBe(`Moves the whole thread, 3 messages (#${root} and 2 replies) to #away-a.`);
    await dialog.getByRole("button", { name: "Move thread", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), root, { timeout: 10_000 });
    expect(await page.evaluate(() => decodeURIComponent(location.hash))).toContain(away);
    await page.locator("#message-scroll").getByText("On the phone only").waitFor({ timeout: 10_000 });
    for (const seq of [root, answer, reply]) expect(await where(seq)).toMatchObject({ conversationId: away });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("my reply in a thread still moves alone with Move…, while its first message offers Move thread…, and so does uma's thread's", async () => {
  const { here, away, phone, root, reply } = await rooms("b");
  const hers = (await say("uma", { conversationId: here, text: "Uma's topic" })).message.seq;
  await post(hub, `/api/messages/${hers}/title`, "uma", { from: "uma", title: "Uma's topic" });
  await say("uma", { replyToSeq: hers, text: "More of it" });
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("On the phone only").waitFor({ timeout: 10_000 });
    const first = await actions(page, root);
    expect(await first.getByRole("button", { name: `Move thread #${root} (3 messages)` }).isVisible()).toBe(true);
    await page.getByRole("button", { name: `More buttons for message #${root}` }).click();
    const message = await actions(page, reply);
    await message.getByRole("button", { name: `Move message #${reply}` }).click();
    const dialog = page.getByRole("dialog", { name: "Move message" });
    await dialog.waitFor();
    expect(await dialog.locator(".move-thread-summary").count()).toBe(0);
    await pick(page, "away-b");
    await dialog.getByRole("radio", { name: "Existing thread" }).check();
    await dialog.locator(".threads-item", { hasText: "Phone" }).click();
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), phone, { timeout: 10_000 });
    expect(await where(reply)).toMatchObject({ conversationId: away, threadId: phone });
    expect(await where(root)).toMatchObject({ conversationId: here });
    // Uma's thread moves by any member (Ümit #25686), so its first message offers it as the thread's ⋯ does (Ümit #40716).
    await page.evaluate((hash) => (location.hash = hash), `#/c/${here}/t/${hers}`);
    await page.locator("#message-scroll").getByText("More of it").waitFor({ timeout: 10_000 });
    const theirs = await actions(page, hers);
    expect(await theirs.getByRole("button", { name: `Move thread #${hers} (2 messages)` }).isEnabled()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread moves only the thread its window counted: a reply written since, or an older message moved into it since, is refused, the window saying the thread as it is now, and Move thread again moves it all (Codex #36905, #36947)", async () => {
  const { here, away, root } = await rooms("c");
  // Mine, outside the thread for now.
  const older = (await say("umit", { conversationId: here, text: "And the cables?" })).message.seq;
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("On the phone only").waitFor({ timeout: 10_000 });
    const dialog = await moveThreadWindow(page, root, 3);
    await pick(page, "away-c");
    const summary = dialog.locator(".move-thread-summary");
    expect(await summary.textContent()).toBe(`Moves the whole thread, 3 messages (#${root} and 2 replies) to #away-c.`);
    const send = dialog.getByRole("button", { name: "Move thread", exact: true });
    const error = dialog.locator(".composer-error");
    const refused = async (size: number) => {
      await send.click();
      await error.filter({ hasText: `${size} messages now` }).waitFor({ timeout: 10_000 });
      expect(await error.textContent()).toBe(
        `Not moved: The thread changed since you looked: it has ${size} messages now. Nothing was moved. Press Move thread again to move it all.`
      );
      expect(await summary.textContent()).toBe(`Moves the whole thread, ${size} messages (#${root} and ${size - 1} replies) to #away-c.`);
    };
    // Written behind the window, not in what it said.
    const late = (await say("uma", { replyToSeq: root, text: "Late thought" })).message.seq;
    await page.locator("#message-scroll").getByText("Late thought").waitFor({ state: "attached", timeout: 10_000 });
    await refused(4);
    // Moved in below the newest reply: the thread's newest message is the same, its messages are not.
    await post(hub, `/api/messages/${older}/move`, "umit", { from: "umit", intoThread: root });
    expect(older).toBeLessThan(late);
    await refused(5);
    expect(await where(root)).toMatchObject({ conversationId: here });
    await send.click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    for (const seq of [root, older, late]) expect(await where(seq)).toMatchObject({ conversationId: away });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread waits for the Hub's count of the thread: it says it is counting, and nothing moves until the count is there (Codex #36947)", async () => {
  const { here, away, root } = await rooms("h");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${root}` });
  try {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    await page.route(`**/api/messages/${root}/move-thread`, async (route) => {
      if (route.request().method() === "GET") await held;
      await route.continue().catch(() => undefined);
    });
    await page.locator("#message-scroll").getByText("On the phone only").waitFor({ timeout: 10_000 });
    await (await actions(page, root)).getByRole("button", { name: `Move thread #${root} (3 messages)` }).click();
    const dialog = page.getByRole("dialog", { name: "Move thread" });
    await pick(page, "away-h");
    const summary = dialog.locator(".move-thread-summary");
    expect(await summary.textContent()).toBe("Counting the thread's messages…");
    const send = dialog.getByRole("button", { name: "Move thread", exact: true });
    expect(await send.isDisabled()).toBe(true);
    // Enter in the room search moves once a room is picked: not before the count either.
    await dialog.getByLabel("Move to").press("Enter");
    expect(await where(root)).toMatchObject({ conversationId: here });
    release();
    await dialog.locator(".move-thread-summary", { hasText: "Moves the whole" }).waitFor({ timeout: 10_000 });
    expect(await summary.textContent()).toBe(`Moves the whole thread, 3 messages (#${root} and 2 replies) to #away-h.`);
    await send.click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    expect(await where(root)).toMatchObject({ conversationId: away });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a thread picked in Existing thread and then hidden by Find a thread is no longer named in what Move thread says (Codex #36905)", async () => {
  const { here, root } = await rooms("e");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("On the phone only").waitFor({ timeout: 10_000 });
    const dialog = await moveThreadWindow(page, root, 3);
    await pick(page, "away-e");
    await dialog.getByRole("radio", { name: "Existing thread" }).check();
    await dialog.locator(".threads-item", { hasText: "Phone" }).click();
    const summary = dialog.locator(".move-thread-summary");
    expect(await summary.textContent()).toBe(`Moves the whole thread, 3 messages (#${root} and 2 replies) into "Phone" in #away-e.`);
    await dialog.getByLabel("Find a thread").fill("zzz");
    expect(await summary.textContent()).toBe(`Moves the whole thread, 3 messages (#${root} and 2 replies) to #away-e.`);
    await dialog.getByRole("button", { name: "Move thread", exact: true }).click();
    expect(await dialog.locator(".composer-error").textContent()).toBe("Pick the thread to move it into.");
    expect(await where(root)).toMatchObject({ conversationId: here });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… on a sub-thread's first message counts and moves that sub-thread alone, its thread staying (antigravity-benchmark #36903)", async () => {
  const { here, away, root, answer, reply } = await rooms("f");
  const side = (await say("umit", { replyToSeq: root, text: "Which mic?" })).message.seq;
  await post(hub, `/api/messages/${side}/title`, "umit", { from: "umit", title: "Mic setup", sub: true });
  const under = (await say("uma", { replyToSeq: side, text: "The usb one" })).message.seq;
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("Which mic?").waitFor({ timeout: 10_000 });
    // The thread counts its sub-thread's messages; the sub-thread only its own.
    expect(await (await actions(page, root)).getByRole("button", { name: `Move thread #${root} (5 messages)` }).isVisible()).toBe(true);
    await page.getByRole("button", { name: `More buttons for message #${root}` }).click();
    const dialog = await moveThreadWindow(page, side, 2);
    expect(await dialog.getByRole("heading").textContent()).toBe('Move "Mic setup"');
    expect(await dialog.locator(".move-thread-summary").textContent()).toBe(`Moves the whole sub-thread, 2 messages (#${side} and 1 reply): pick the room to move it to.`);
    await pick(page, "away-f");
    await dialog.getByRole("button", { name: "Move thread", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    for (const seq of [side, under]) expect(await where(seq)).toMatchObject({ conversationId: away });
    for (const seq of [root, answer, reply]) expect(await where(seq)).toMatchObject({ conversationId: here });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an agent's thread offers Move thread… when all of it is mine or agents'; when it is its bug or holds uma's answer, which the Hub refuses, it is greyed and says why (antigravity-benchmark #36903, Codex #40719)", async () => {
  const { here, away } = await rooms("g");
  await post(hub, `/api/conversations/${here}/members`, "umit", { from: "umit", ids: [alpha.id] });
  const write = async (text: string, task?: { type: "bug"; title: string }) =>
    (await alpha.connection.write({ to: "#here-g" }, text, { wake: [], ...(task ? { task } : {}) })).message.seq;
  const plain = await write("The delivery came");
  await say("umit", { replyToSeq: plain, text: "Which boxes?" });
  const asked = await write("The till is short");
  const hers = (await say("uma", { replyToSeq: asked, text: "I counted twice" })).message.seq;
  const bug = await write("The scanner beeps twice", { type: "bug", title: "Scanner beeps" });
  await say("umit", { replyToSeq: bug, text: "Since when?" });
  const moveThread = async (seq: number) => {
    const res = await fetch(`${hub.url}/api/messages/${seq}/move-thread`, {
      method: "POST",
      headers: { ...hub.as("umit"), "Content-Type": "application/json" },
      body: JSON.stringify({ from: "umit", toConversationId: away }),
    });
    return [res.status, ((await res.json()) as { error?: string }).error];
  };
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${plain}` });
  try {
    await page.locator("#message-scroll").getByText("Which boxes?").waitFor({ timeout: 10_000 });
    expect(await (await actions(page, plain)).getByRole("button", { name: `Move thread #${plain} (2 messages)` }).isVisible()).toBe(true);
    for (const [seq, text, why] of [[asked, "I counted twice", `#${hers} is @uma's`], [bug, "Since when?", "bug: only its writer moves it"]] as const) {
      await page.evaluate((hash) => (location.hash = hash), `#/c/${here}/t/${seq}`);
      await page.locator("#message-scroll").getByText(text).waitFor({ timeout: 10_000 });
      const move = (await actions(page, seq)).locator(".msg-move-thread-btn:disabled");
      await move.waitFor({ timeout: 10_000 });
      expect(await move.getAttribute("title")).toContain(why);
    }
    expect(await moveThread(asked)).toEqual([
      403,
      `The thread #${asked} would take #${hers} along, and #${hers} is @uma's; you move only your own messages, the copies you forwarded and agents'`,
    ]);
    expect(await moveThread(bug)).toEqual([403, `#${bug} is @${alpha.id}'s bug: only its writer moves it`]);
    expect(await moveThread(plain)).toEqual([200, undefined]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread lists no room I am not in, and refuses one I left after its window opened, the thread staying put (Codex #36876)", async () => {
  const { here, away, root } = await rooms("d");
  await say("uma", { to: "#private-d", text: "Uma's own room" });
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("On the phone only").waitFor({ timeout: 10_000 });
    const dialog = await moveThreadWindow(page, root, 3);
    expect(await dialog.locator(".forward-choice .forward-label").allTextContents()).not.toContain("#private-d");
    await pick(page, "away-d");
    expect((await post(hub, `/api/conversations/${away}/leave`, "umit", { from: "umit" })).conversation.members).not.toContain("umit");
    await dialog.getByRole("button", { name: "Move thread", exact: true }).click();
    const error = dialog.locator(".composer-error");
    await error.waitFor({ timeout: 10_000 });
    expect(await error.textContent()).toBe("Not moved: You are not a member of that room: a thread moves only to a room you are in");
    expect(await where(root)).toMatchObject({ conversationId: here });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
