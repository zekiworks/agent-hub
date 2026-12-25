// A long thread stood still for seconds at every message written anywhere in its room, as all its rows were drawn and
// laid out again (Ümit #42129: a call in Safari, whose every sentence is one). A row nothing changed on stays as it is,
// and what does change still shows.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "sam"] });
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const say = async (from: string, where: object, text: string) => (await post<PostMessageResponse>(hub, "/api/messages", from, { from, ...where, text })).message;
/** Marks every message row on the page; `marked` lists the numbers of those still there. */
const mark = (page: Page) => page.evaluate(() => document.querySelectorAll("#message-list > .msg").forEach((li) => ((li as { marked?: boolean }).marked = true)));
const marked = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll<HTMLElement>("#message-list > .msg")].filter((li) => (li as { marked?: boolean }).marked).map((li) => Number(li.dataset.seq)));
const rows = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("#message-list > .msg")].map((li) => Number(li.dataset.seq)));
const row = (page: Page, seq: number) => page.locator(`#message-list > .msg[data-seq="${seq}"]`);

browserTest("in an open thread only the rows that changed are drawn again", async () => {
  const root = await say("sam", { to: "#long" }, "the opener");
  const reply = (from: string, text: string, to = root.seq) => say(from, { replyToSeq: to }, text);
  const one = await reply("sam", "first answer");
  const two = await reply("carol", "second answer");
  const three = await reply("sam", "about the first", one.seq);
  const four = await reply("sam", "a slip");
  const five = await reply("sam", "fifth answer");
  const elsewhere = await say("sam", { to: "#long" }, "another matter");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${root.conversationId}/t/${root.seq}` });
  try {
    await row(page, five.seq).waitFor({ timeout: 10_000 });
    await mark(page);
    // Written, edited and marked in another thread; the number of the room's newest message says it has come.
    const other = await reply("sam", "more of it", elsewhere.seq);
    await post(hub, `/api/messages/${other.seq}/edit`, "sam", { from: "sam", text: "more of that" });
    await post(hub, "/api/reactions", "sam", { from: "sam", seq: elsewhere.seq, part: 0, emoji: "👍", on: true });
    // An edit shows on its message and where it is quoted.
    await post(hub, `/api/messages/${one.seq}/edit`, "sam", { from: "sam", text: "first answer, corrected" });
    await row(page, one.seq).locator(".msg-text", { hasText: "corrected" }).waitFor({ timeout: 5000 });
    await row(page, three.seq).locator(".msg-quote", { hasText: "corrected" }).waitFor({ timeout: 5000 });
    // The first row and the last always are: how large the thread is, and who has seen it.
    expect((await marked(page)).filter((seq) => seq !== root.seq && seq !== five.seq)).toEqual([two.seq, four.seq]);

    await post(hub, "/api/reactions", "sam", { from: "sam", seq: two.seq, part: 0, emoji: "🎉", on: true });
    await row(page, two.seq).getByRole("button", { name: /🎉 1/ }).waitFor({ timeout: 5000 });
    await post(hub, `/api/messages/${four.seq}/delete`, "sam", { from: "sam" });
    await row(page, four.seq).getByText("Message deleted").waitFor({ timeout: 5000 });
    const six = await reply("sam", "sixth answer");
    await row(page, six.seq).waitFor({ timeout: 5000 });
    expect(await rows(page)).toEqual([root, one, two, three, four, five, six].map((m) => m.seq));

    // A kept row's buttons work.
    await mark(page);
    await post(hub, "/api/reactions", "sam", { from: "sam", seq: six.seq, part: 0, emoji: "👀", on: true });
    await row(page, six.seq).getByRole("button", { name: /👀 1/ }).waitFor({ timeout: 5000 });
    expect(await marked(page)).toContain(three.seq);
    await row(page, three.seq).hover();
    await row(page, three.seq).getByRole("button", { name: "Reply to whole message" }).click();
    await page.locator(`.msg-replying[data-seq="${three.seq}"]`).waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("in a room a thread goes down to its new reply past rows that stay, and \"Seen by\" stands once", async () => {
  const old = await say("sam", { to: "#lively" }, "an old thread");
  const { conversationId } = old;
  await say("sam", { replyToSeq: old.seq }, "its first reply");
  const lone = [await say("sam", { to: "#lively" }, "on its own"), await say("carol", { to: "#lively" }, "mine")];
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${conversationId}` });
  const sam = await openSite(hub, { human: "sam", hash: `#/c/${conversationId}` });
  try {
    await row(page, lone[1]!.seq).getByText("Seen by sam").waitFor({ timeout: 10_000 });
    await mark(page);
    await post(hub, "/api/reactions", "sam", { from: "sam", seq: lone[1]!.seq, part: 0, emoji: "👍", on: true });
    await row(page, lone[1]!.seq).getByRole("button", { name: /👍 1/ }).waitFor({ timeout: 5000 });
    expect(await page.getByText("Seen by sam").count()).toBe(1);
    await say("sam", { replyToSeq: old.seq }, "a late reply");
    await row(page, old.seq).getByText("2 replies").waitFor({ timeout: 5000 });
    expect(await rows(page)).toEqual([lone[0]!.seq, lone[1]!.seq, old.seq]);
    expect(await marked(page)).toEqual([lone[0]!.seq]);
    expect(await page.getByText("Seen by sam").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await sam.context.close();
    await context.close();
  }
}, 40_000);
