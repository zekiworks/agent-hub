// Ümit #40716: "moving the messages from one room and thread to another room and thread icon is not here. this should
// exist for every agent's message and for a human's message". An agent's message inside a thread, answered three times
// (once by her), had no Move. It has one, on a computer and on a phone, and its window asks whether the answers go too.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let jack: { id: string; connection: BusConnection };
beforeAll(async () => {
  hub = startHub({ humans: ["umit", "uma"] });
  jack = await connectAgent(hub, "jack");
  await post(hub, "/api/settings", "umit", { from: "umit", key: "threads", value: true });
});
afterAll(async () => {
  jack?.connection.close();
  await closeBrowser();
  await hub.stop();
});

const say = (from: string, body: Record<string, unknown>) => post(hub, "/api/messages", from, { wake: [], ...body, from });
const its = async (replyToSeq: number, text: string): Promise<number> => (await jack.connection.write({ replyToSeq }, text, { wake: [] })).message.seq;

/** #away-<tag>, and #here-<tag> with the threads "Older" and "Long one"; in that, jack's answer with three replies, the last uma's or jack's. */
async function rooms(tag: string, lastBy: "uma" | "jack" = "jack") {
  const away = (await say("umit", { to: `#away-${tag}`, text: "Away room" })).conversation.id;
  const here = (await say("umit", { to: `#here-${tag}`, text: "Here room" })).conversation.id;
  await say("uma", { conversationId: here, text: "hi" });
  await post(hub, `/api/conversations/${here}/members`, "umit", { from: "umit", ids: [jack.id] });
  const older = (await say("umit", { conversationId: here, text: "Older topic" })).message.seq;
  await post(hub, `/api/messages/${older}/title`, "umit", { from: "umit", title: "Older" });
  const root = (await say("umit", { conversationId: here, text: "Long topic" })).message.seq;
  await post(hub, `/api/messages/${root}/title`, "umit", { from: "umit", title: "Long one" });
  const question = (await say("uma", { replyToSeq: root, text: "Which key?" })).message.seq;
  const answer = await its(question, "The blue key opens the vault");
  const hers = (await say("umit", { replyToSeq: answer, text: "Thanks for that" })).message.seq;
  const second = await its(answer, "It is in the drawer");
  const third = lastBy === "uma" ? ((await say("uma", { replyToSeq: answer, text: "Found the drawer" })).message.seq as number) : await its(answer, "Found the drawer");
  return { away, here, older, root, question, answer, hers, second, third };
}

/** Message `seq`'s ⋯ → Move…; the window, once the Hub said what answers it. */
async function openMove(page: Page, seq: number) {
  const message = page.locator(`.msg[data-seq="${seq}"]`);
  // At its start: on a computer its buttons come up over the end of a short one.
  await message.locator(".msg-text").click({ position: { x: 8, y: 8 }, timeout: 10_000 });
  await page.getByRole("button", { name: `More buttons for message #${seq}` }).click();
  await message.getByRole("button", { name: `Move message #${seq}` }).click();
  const dialog = page.getByRole("dialog", { name: "Move message" });
  await dialog.waitFor();
  return dialog;
}

const pick = (page: Page, name: string) =>
  page.getByRole("dialog").locator(".forward-choice", { has: page.locator(".forward-label", { hasText: new RegExp(`^(✓ )?#?${name}$`) }) }).click();

async function where(seq: number): Promise<{ conversationId: string; threadId?: number }> {
  const res = await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("umit") });
  return ((await res.json()) as { message: { conversationId: string; threadId?: number } }).message;
}

for (const phone of [false, true]) {
  const on = phone ? "on a phone" : "on a computer";

  browserTest(`${on}, an agent's message answered in a thread moves alone to another room; its answers stay and say so, on uma's open page too`, async () => {
    const { away, here, root, answer, hers, second, third } = await rooms(`a${phone}`, "uma");
    const { page, context, errors } = await openSite(hub, { human: "umit", phone, hash: `#/c/${here}/t/${root}` });
    const uma = await openSite(hub, { human: "uma", hash: `#/c/${here}` });
    try {
      await page.locator("#message-scroll").getByText("Found the drawer").waitFor({ timeout: 10_000 });
      const dialog = await openMove(page, answer);
      const only = dialog.getByRole("radio", { name: "Only this message" });
      await only.waitFor({ timeout: 10_000 });
      expect(await only.isChecked()).toBe(true);
      expect(await dialog.getByRole("radio", { name: "With its answers (4 messages)" }).isChecked()).toBe(false);
      expect(await dialog.locator(".forward-preview").textContent()).toBe(`@${jack.id}: The blue key opens the vault`);
      await uma.page.locator(`.msg[data-seq="${hers}"], .msg[data-seq="${root}"]`).first().waitFor({ timeout: 10_000 });
      await uma.page.evaluate((hash) => (location.hash = hash), `#/c/${here}/t/${root}`);
      await uma.page.locator(`.msg[data-seq="${answer}"]`).waitFor({ timeout: 10_000 });
      await pick(page, `away-a${phone}`);
      await dialog.getByRole("button", { name: "Move", exact: true }).click();
      await dialog.waitFor({ state: "detached", timeout: 10_000 });
      await page.locator(`.msg[data-seq="${answer}"] .msg-moved`).waitFor({ timeout: 10_000 });
      expect(await where(answer)).toMatchObject({ conversationId: away });
      for (const seq of [hers, second, third]) expect(await where(seq)).toMatchObject({ conversationId: here, threadId: root });

      const quote = uma.page.locator(`.msg[data-seq="${hers}"] .msg-quote`, { hasText: "moved to another room" });
      await quote.waitFor({ timeout: 10_000 });
      expect(await quote.textContent()).toBe(`${jack.id}(message #${answer}, moved to another room)`);
      expect(await uma.page.locator(`.msg[data-seq="${answer}"]`).count()).toBe(0);
      expect(await uma.page.locator("#message-list").textContent()).not.toContain("blue key");
      expect([...errors, ...uma.errors]).toEqual([]);
    } finally {
      await context.close();
      await uma.context.close();
    }
  }, 60_000);

  browserTest(`${on}, "With its answers" says how many go and moves them all, uma's too, into another thread of the room`, async () => {
    const { here, older, root, question, answer, hers, second, third } = await rooms(`b${phone}`, "uma");
    const { page, context, errors } = await openSite(hub, { human: "umit", phone, hash: `#/c/${here}/t/${root}` });
    try {
      await page.locator("#message-scroll").getByText("Found the drawer").waitFor({ timeout: 10_000 });
      const dialog = await openMove(page, answer);
      await dialog.getByRole("radio", { name: "With its answers (4 messages)" }).check({ timeout: 10_000 });
      await dialog.getByText(`Moves #${answer} and the 3 messages under it, as the Hub counts them now.`).waitFor({ timeout: 5_000 });
      await pick(page, `here-b${phone}`);
      await dialog.locator(".threads-item", { hasText: "Older" }).click();
      // An answer written meanwhile: nothing moves until the new count is confirmed.
      const late = await its(third, "And locked it again");
      const send = dialog.getByRole("button", { name: "Move", exact: true });
      await send.click();
      await dialog.locator(".composer-error", { hasText: "Press Move again to move it all." }).waitFor({ timeout: 10_000 });
      expect(await dialog.getByRole("radio", { name: "With its answers (5 messages)" }).isChecked()).toBe(true);
      expect(await where(answer)).toMatchObject({ threadId: root });
      await send.click();
      await dialog.waitFor({ state: "detached", timeout: 10_000 });
      await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), older, { timeout: 10_000 });
      for (const seq of [answer, hers, second, third, late]) expect(await where(seq)).toMatchObject({ conversationId: here, threadId: older });
      expect(await where(question)).toMatchObject({ threadId: root });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("moved alone into another thread of the room, a click on an answer's quote finds it there; another person's message has Move too, without a choice when nobody answered it (Can #40910)", async () => {
  const { here, older, root, answer, hers, third } = await rooms("c", "uma");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("Found the drawer").waitFor({ timeout: 10_000 });
    expect(await page.locator(`.msg.msg-movable[data-seq="${third}"]`).count()).toBe(1);
    const dialog = await openMove(page, third);
    // Counted, so that nothing answers it is known, before the choice is looked for.
    await dialog.locator(".btn-primary:enabled").waitFor({ timeout: 10_000 });
    expect(await dialog.getByRole("radio", { name: /Only this message|With its answers/ }).count()).toBe(0);
    await page.keyboard.press("Escape");
    await post(hub, `/api/messages/${answer}/move`, "uma", { from: "uma", intoThread: older, withAnswers: false });
    const quote = page.locator(`.msg[data-seq="${hers}"] .msg-quote`, { hasText: "moved to another thread" });
    await quote.click({ timeout: 10_000 });
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), older, { timeout: 10_000 });
    await page.locator(`.msg[data-seq="${answer}"]`).getByText("The blue key opens the vault").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

for (const phone of [false, true]) {
  browserTest(`in a direct message ${phone ? "on a phone" : "on a computer"}, another person's message has no Move and is not dragged, and mine that they answered goes only alone, the window saying why (Can #40910)`, async () => {
    const dm = (await say("umit", { to: "@uma", text: "Hi uma" })).conversation.id;
    const root = (await say("umit", { conversationId: dm, text: "Our plans" })).message.seq;
    await post(hub, `/api/messages/${root}/title`, "umit", { from: "umit", title: "Plans" });
    const mine = (await say("umit", { replyToSeq: root, text: "What do you think?" })).message.seq;
    const hers = (await say("uma", { replyToSeq: mine, text: "Between us, no" })).message.seq;
    const { page, context, errors } = await openSite(hub, { human: "umit", phone, hash: `#/c/${dm}/t/${root}` });
    try {
      const umas = page.locator(`.msg[data-seq="${hers}"]`);
      await umas.getByText("Between us, no").waitFor({ timeout: 10_000 });
      expect(await umas.locator(".msg-overflow-btn").count()).toBe(1);
      expect(await umas.locator(".msg-move-btn").count()).toBe(0);
      expect(await page.locator(".msg:is(.msg-movable, .msg-holdable)").evaluateAll((all) => all.map((m) => Number((m as HTMLElement).dataset.seq)))).toEqual([mine]);
      const dialog = await openMove(page, mine);
      const along = dialog.getByRole("radio", { name: "With its answers (2 messages)" });
      await along.waitFor({ timeout: 10_000 });
      expect(await along.isDisabled()).toBe(true);
      expect(await dialog.getByText("Its answers stay: ").textContent()).toContain(`#${mine} would take #${hers} along, and #${hers} is @uma's, in a direct message`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("on a phone, a move the Hub refuses still has its item, and the window says why: answers under a system notice, an agent's thread holding uma's message", async () => {
  const { here, root, answer, second } = await rooms("d");
  // jack naming a thread that has its title: @system notes it under his message.
  await jack.connection.titleThread(second, "Drawers").catch(() => undefined);
  const start = (await jack.connection.write({ to: "#here-d" }, "The till is short", { wake: [] })).message.seq;
  await say("uma", { replyToSeq: start, text: "I counted twice" });
  const { page, context, errors } = await openSite(hub, { human: "umit", phone: true, hash: `#/c/${here}/t/${root}` });
  try {
    await page.locator("#message-scroll").getByText("Found the drawer").waitFor({ timeout: 10_000 });
    const dialog = await openMove(page, answer);
    await dialog.getByText("Its answers stay: ").waitFor({ timeout: 10_000 });
    expect(await dialog.getByText("Its answers stay: ").textContent()).toContain("@system's notices are not moved by hand");
    expect(await dialog.getByRole("radio", { name: /With its answers/ }).isDisabled()).toBe(true);
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.evaluate((hash) => (location.hash = hash), `#/c/${here}/t/${start}`);
    await page.locator("#message-scroll").getByText("I counted twice").waitFor({ timeout: 10_000 });
    const first = page.locator(`.msg[data-seq="${start}"]`);
    await first.locator(".msg-text").click();
    const answered = page.waitForResponse((res) => res.url().endsWith(`/api/messages/${start}/move-thread`), { timeout: 10_000 });
    await page.getByRole("button", { name: `More buttons for message #${start}` }).click();
    await answered;
    await first.getByRole("button", { name: `Move thread #${start} (2 messages)` }).click();
    await page.getByRole("dialog", { name: "Move thread" }).getByText("Not movable: ").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
