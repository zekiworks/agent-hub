// Approving where the message is (Ümit #49552): an agent's message that asks me for a yes has ✓ Approve… and ✕ Deny…
// under it, in its room and in my Inbox; they write my answer, which I send and which wakes the agent. An approval filed
// as a task is decided there too, in one tap.
// The Inbox shows a message with the same icons as its room, in sight (Ümit #49553).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessagesResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const box = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => (new URL(req.url).pathname === "/needs" ? Response.json({ verdicts: { d1: { needs: true, p: 0.9 } } }) : new Response("no", { status: 404 })),
});
let dataDir: string;
let tasks: TaskExtension;
let hub: TestHub;
let alpha: Awaited<ReturnType<typeof connectAgent>>;
let room: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "approve-here-"));
  writeFileSync(path.join(dataDir, "attention-people.txt"), "maya\n");
  tasks = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["maya", "bob"], dataDir, taskExtension: tasks.url, boxes: { needsbox: { url: `http://127.0.0.1:${box.port}`, role: "needs" } } });
  alpha = await connectAgent(hub, "alpha");
  room = (await post(hub, "/api/messages", "maya", { from: "maya", to: "@@shop", text: "start" })).message.conversationId;
  await post(hub, "/api/messages", "bob", { from: "bob", to: "@@shop", text: "here" });
});

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await tasks?.stop();
  box.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const ask = async (text: string, extra: Record<string, unknown> = {}) => (await alpha.connection.write({ to: "@@shop" }, text, { wake: [], ...extra } as never)).message.seq;
const row = (page: Page, seq: number) => page.locator(`#message-list > .msg[data-seq="${seq}"]`);
const messages = async () => ((await (await fetch(`${hub.url}/api/conversations/${room}/messages`, { headers: hub.as("maya") })).json()) as MessagesResponse).messages;
const answers = async (seq: number) => (await messages()).filter((m) => m.quote?.seq === seq && m.from === "maya").map((m) => m.text);

for (const phone of [false, true]) {
  browserTest(`a message that asks for my yes is approved or denied right there (${phone ? "phone" : "desktop"})`, async () => {
    const publish = await ask(`@maya **the test page is ready.** ${phone ? "May I publish it tonight?" : "May I send the link to @bob?"}`);
    const spend = await ask(`@maya the full run costs about $19. ${phone ? "I start after your yes." : "It waits for @maya's approval."}`);
    const told = await ask("@maya the page is published, as you approved. Nothing is waiting for you.");
    // Two questions at once: my answer is mine to write (Codex #49709).
    const two = await ask("@maya May I ship? May I spend $500?");
    const both = await ask("@bob the queue is stuck.\n\n@maya may I restart it?");
    const nothing = [
      "@maya I already have your approval. No action needed.",
      "@maya please confirm which date you meant.",
      "@maya please tell @bob. @bob may I publish?",
      "@maya the queue is fine.\n\n@bob may I restart it?",
      "@maya the page is ready. I wait for @bob's go-ahead.",
      "@maya the page is ready. It needs approval from @bob.",
    ];
    const quiet: number[] = [told];
    for (const text of nothing) quiet.push(await ask(text));
    const others = await ask("@bob may I restart the queue?");
    const { page, context, errors } = await openSite(hub, { human: "maya", phone, hash: `#/c/${room}` });
    try {
      await row(page, others).waitFor({ timeout: 10_000 });
      const buttons = (seq: number) => row(page, seq).getByRole("button", { name: /^(✓ Approve|✕ Deny)…$/ });
      expect(await Promise.all([publish, spend, two, both].map((seq) => buttons(seq).count()))).toEqual([2, 2, 2, 2]);
      expect(await Promise.all([...quiet, others].map((seq) => buttons(seq).count()))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/approve-${phone ? "phone" : "desktop"}.png` });
      const answer = (seq: number) => row(page, seq).getByLabel("Your answer to @", { exact: false });
      const send = (seq: number) => row(page, seq).getByRole("button", { name: "Send", exact: true });
      await row(page, two).getByRole("button", { name: "✓ Approve…" }).click();
      expect(await answer(two).inputValue()).toBe("Approved.");
      await answer(two).fill("Ship it. Not the $500");
      // Half written, it stays when another message comes, and nothing is sent yet.
      await post(hub, "/api/messages", "bob", { from: "bob", to: "@@shop", text: `by the way, ${two}` });
      await page.getByText(`by the way, ${two}`).waitFor({ timeout: 5000 });
      expect([await answer(two).inputValue(), await answers(two)]).toEqual(["Ship it. Not the $500", []]);
      await send(two).click();
      await answer(two).waitFor({ state: "detached", timeout: 5000 });
      expect(await answers(two)).toEqual(["Ship it. Not the $500"]);

      await row(page, publish).getByRole("button", { name: "✓ Approve…" }).click();
      await send(publish).click();
      await buttons(publish).first().waitFor({ state: "detached", timeout: 5000 });
      expect(await answers(publish)).toEqual(["Approved."]);
      expect((await messages()).find((m) => m.quote?.seq === publish)?.wake).toEqual([alpha.id]);

      // Denied, with why; Cancel first brings both buttons back and sends nothing.
      await row(page, spend).getByRole("button", { name: "✕ Deny…" }).click();
      await row(page, spend).getByRole("button", { name: "Cancel" }).click();
      expect(await buttons(spend).count()).toBe(2);
      await row(page, spend).getByRole("button", { name: "✕ Deny…" }).click();
      await page.keyboard.type("at most $10");
      await send(spend).click();
      await answer(spend).waitFor({ state: "detached", timeout: 5000 });
      expect(await answers(spend)).toEqual(["Not approved: at most $10"]);

      // Answered in my own words, from anywhere: nothing left to press, also after a reload.
      const later = await ask("@maya shall I delete the old page?");
      await buttons(later).first().waitFor({ timeout: 5000 });
      await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: later, text: "yes, but keep a copy" });
      await buttons(later).first().waitFor({ state: "detached", timeout: 5000 });
      await page.reload();
      await row(page, later).waitFor({ timeout: 10_000 });
      expect([await buttons(later).count(), await buttons(publish).count(), await buttons(spend).count()]).toEqual([0, 0, 0]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("a yes typed into the room answers the question before it; a bare Approved answers only what it replies to (Can #50207)", async () => {
  const old = await ask("@maya may I paint the door?");
  const open = async (thread: number, text: string) => (await alpha.connection.write({ replyToSeq: thread }, text, { wake: [] } as never)).message.seq;
  const next = await open(old, "@maya may I paint the window, too?");
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}` });
  try {
    const approve = (seq: number) => row(page, seq).getByRole("button", { name: "✓ Approve…" });
    await approve(next).waitFor({ timeout: 10_000 });
    const say = (text: string, extra: Record<string, unknown> = {}) => post(hub, "/api/messages", "maya", { from: "maya", ...(extra.replyToSeq ? {} : { to: "@@shop" }), text, ...extra });
    await say("Approved.", { replyToSeq: old });
    await approve(old).waitFor({ state: "hidden", timeout: 5000 });
    expect(await approve(next).isVisible()).toBe(true);

    const first = await ask("@maya may I order the paint?");
    const second = await ask("@maya may I order brushes?");
    await approve(second).waitFor({ timeout: 5000 });
    // Not answers to it: for somebody else, no decision, a decision on what bob asks.
    await say("@bob yes, at six");
    await say("OK, @bob, see you at six.");
    await say("No errors in the logs.");
    expect(await approve(second).isVisible()).toBe(true);
    const yes = (await say("yes. so it comes tomorrow?")).message.seq;
    const said = row(page, second).getByText("You wrote “yes. so it comes tomorrow?”");
    for (const again of [false, true]) {
      if (again) await page.reload();
      await said.waitFor({ timeout: 10_000 });
      expect(await row(page, second).getByText(`#${yes}`).count()).toBe(1);
      expect([await approve(second).isVisible(), await approve(first).isVisible(), await approve(next).isVisible()]).toEqual([false, true, true]);
    }
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/loose.png` });
    await row(page, second).getByRole("button", { name: "Answer again" }).click();
    await approve(second).click({ timeout: 5000 });
    await row(page, second).getByRole("button", { name: "Send", exact: true }).click();
    await approve(second).waitFor({ state: "detached", timeout: 5000 });
    expect(await answers(second)).toEqual(["Approved."]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("only a yes right below a request answers it without a reply, and only while it is there (Codex #50223)", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}` });
  try {
    const approve = (seq: number) => row(page, seq).getByRole("button", { name: "✓ Approve…" });
    const wrote = (seq: number) => row(page, seq).getByText("You wrote");
    const say = async (from: string, text: string, extra: Record<string, unknown> = {}) =>
      (await post(hub, "/api/messages", from, { from, ...(extra.replyToSeq ? {} : { to: "@@shop" }), text, ...extra })).message.seq as number;
    const here = (seq: number) => row(page, seq).waitFor({ timeout: 5000 });
    const change = async (seq: number, what: string, body: Record<string, unknown> = {}) =>
      expect((await fetch(`${hub.url}/api/messages/${seq}/${what}`, { method: "POST", headers: { ...hub.as("maya"), "Content-Type": "application/json" }, body: JSON.stringify({ from: "maya", ...body }) })).status).toBe(200);

    // Somebody asks something else in between: my "yes" may be for them, unless it names the agent.
    const spend = await ask("@maya may I spend $500?");
    await approve(spend).waitFor({ timeout: 10_000 });
    await say("bob", "@maya any errors in the logs?");
    await here(await say("maya", "No, none."));
    await here(await say("maya", "ok"));
    expect([await approve(spend).isVisible(), await wrote(spend).count()]).toEqual([true, 0]);
    const named = await say("maya", "@alpha yes, go ahead");
    await wrote(spend).waitFor({ timeout: 5000 });

    // Edited into something else, or deleted, it answers nothing any more.
    await change(named, "edit", { text: "@alpha wait, hold on" });
    await approve(spend).waitFor({ timeout: 5000 });
    expect(await wrote(spend).count()).toBe(0);
    const sell = await ask("@maya may I sell the old chairs?");
    const ok = await say("maya", "ok");
    await wrote(sell).waitFor({ timeout: 5000 });
    await change(ok, "delete");
    await approve(sell).waitFor({ timeout: 5000 });
    expect(await wrote(sell).count()).toBe(0);
    // Brought back by "Answer again", the buttons stay, also when the room is drawn again.
    await say("maya", "yes");
    await row(page, sell).getByRole("button", { name: "Answer again" }).click({ timeout: 5000 });
    await here(await say("maya", "Thanks for the list."));
    expect([await approve(sell).isVisible(), await wrote(sell).count()]).toEqual([true, 0]);

    // A bare answer to a message that asked nothing is no answer to the request below it.
    const found = await ask("I found the paint.");
    const buy = (await alpha.connection.write({ replyToSeq: found }, "@maya may I buy 1,000 litres?", { wake: [] } as never)).message.seq;
    await approve(buy).waitFor({ timeout: 5000 });
    const said = await say("maya", "Approved.", { replyToSeq: found });
    for (const again of [false, true]) {
      if (again) await page.reload();
      await row(page, said).waitFor({ timeout: 10_000 });
      expect(await approve(buy).isVisible()).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an answer on its way is the only one: nothing to press in the room or the Inbox until it is sent or has failed", async () => {
  const seq = await ask("@maya shall I archive the old orders?");
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}` });
  try {
    const inRoom = row(page, seq).locator(".msg-decide");
    const card = page.locator(`.inbox-item[data-seq="${seq}"]`);
    await inRoom.getByRole("button", { name: "✓ Approve…" }).click({ timeout: 10_000 });
    const inbox = page.locator('.ws-tool[aria-label^="Your inbox"]');
    await inbox.click();
    await card.getByRole("button", { name: "✕ Deny…" }).click({ timeout: 10_000 });
    let posts = 0;
    let go = Promise.withResolvers<"fail" | "send">();
    await context.route("**/api/messages", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts += 1;
      return (await go.promise) === "fail" ? route.abort() : route.continue();
    });
    const live = async () => (await page.locator(`.msg-decide[data-decide="${seq}"] :is(button, input):enabled`).count());
    const drawn = await live();
    const send = inRoom.getByRole("button", { name: "Send", exact: true });
    await send.click();
    await inRoom.getByText("Sending…").waitFor({ timeout: 5000 });
    expect(await live()).toBe(0);
    // Drawn anew meanwhile, the card is off as well.
    await inbox.click();
    await card.waitFor({ state: "hidden", timeout: 5000 });
    await inbox.click();
    await card.waitFor({ timeout: 10_000 });
    expect(await live()).toBe(0);
    // Failed: what I wrote is still there, to send again.
    go.resolve("fail");
    await inRoom.getByText(/^Not sent/).waitFor({ timeout: 5000 });
    expect([await inRoom.getByRole("textbox").inputValue(), (await live()) > 0, drawn > 0, await answers(seq)]).toEqual(["Approved.", true, true, []]);
    go = Promise.withResolvers();
    await send.click();
    await inRoom.getByText("Sending…").waitFor({ timeout: 5000 });
    expect(await live()).toBe(0);
    go.resolve("send");
    await inRoom.waitFor({ state: "detached", timeout: 5000 });
    await card.waitFor({ state: "detached", timeout: 10_000 });
    expect([await answers(seq), posts]).toEqual([["Approved."], 2]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an approval filed as a task is decided under its message", async () => {
  const yes = await ask("@maya May I ship 3.1?", { task: { type: "approval" } });
  const no = await ask("@maya May I drop the index?", { task: { type: "approval" } });
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}` });
  try {
    await row(page, yes).getByRole("button", { name: "✓ Approve" }).click({ timeout: 10_000 });
    await row(page, yes).getByText("@maya: approved").waitFor({ timeout: 5000 });
    expect(await row(page, yes).getByRole("button", { name: /Approve|Deny/ }).count()).toBe(0);
    // A reason half written stays while another message comes.
    await row(page, no).getByRole("button", { name: "✕ Deny" }).click();
    const why = row(page, no).getByLabel(/^Why\?/);
    await why.fill("it is still");
    await post(hub, "/api/messages", "bob", { from: "bob", to: "@@shop", text: "one more thing" });
    await page.getByText("one more thing").waitFor({ timeout: 5000 });
    expect(await why.inputValue()).toBe("it is still");
    // Nor do the Inbox's cards take the room's buttons, open or closed again (Codex #49709).
    const third = await ask("@maya May I add an index?", { task: { type: "approval" } });
    const approve = row(page, third).getByRole("button", { name: "✓ Approve" });
    await approve.waitFor({ timeout: 5000 });
    const inbox = page.locator('.ws-tool[aria-label^="Your inbox"]');
    const card = page.locator(".inbox-item", { hasText: "May I add an index?" });
    await inbox.click();
    await card.getByRole("button", { name: "✓ Approve" }).waitFor({ timeout: 10_000 });
    expect([await approve.count(), await why.inputValue()]).toEqual([1, "it is still"]);
    // Once, though the model says as well that it waits for my answer.
    await page.waitForFunction((seq) => fetch(`/api/needs?from=maya`, { headers: { Authorization: `Bearer ${localStorage.getItem("agent-bus.session")}` } }).then((r) => r.json()).then((n) => n.items.some((i: { message: { seq: number } }) => i.message.seq === seq)), third, { timeout: 10_000 });
    await Bun.sleep(500);
    expect(await card.count()).toBe(1);
    await inbox.click();
    await card.waitFor({ state: "hidden", timeout: 5000 });
    expect([await approve.count(), await why.inputValue()]).toEqual([1, "it is still"]);
    await why.fill("it is still used");
    await row(page, no).locator(".inbox-reason").getByRole("button", { name: "✕ Deny" }).click();
    await row(page, no).getByText("@maya: denied (it is still used)").waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

for (const phone of [false, true]) {
  browserTest(`the Inbox shows a message with its room's icons, and approves it (${phone ? "phone" : "desktop"})`, async () => {
    const seq = await ask(`@maya the ${phone ? "blue" : "red"} poster is ready. Shall I print it?`);
    const { page, context, errors } = await openSite(hub, { human: "maya", phone, hash: `#/c/${room}` });
    try {
      await row(page, seq).waitFor({ timeout: 10_000 });
      const names = async (scope: ReturnType<Page["locator"]>) =>
        (await scope.locator(".msg-actions button").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label") ?? (b as HTMLElement).title))).filter((n) => !/sub-thread|Name a thread|Move/.test(n)).sort();
      const inRoom = await names(row(page, seq));
      if (phone) {
        await page.locator("#back-btn").click();
        await page.getByRole("button", { name: /inbox/i }).locator("visible=true").first().click({ timeout: 5000 });
      } else await page.locator('.ws-tool[aria-label^="Your inbox"]').click();
      const card = page.locator(`.inbox-item[data-seq="${seq}"]`);
      await card.waitFor({ timeout: 10_000 });
      expect(await names(card)).toEqual(inRoom);
      for (const name of ["Copy the whole message", "Mark this message as read", "Reply to whole message"]) expect(await card.getByRole("button", { name }).isVisible()).toBe(true);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/inbox-${phone ? "phone" : "desktop"}.png` });
      await card.getByRole("button", { name: "Copy the whole message" }).click();
      await card.locator(".copy-confirmed").waitFor({ timeout: 5000 });
      // Its icons do not open the room.
      expect(await card.isVisible()).toBe(true);
      await card.getByRole("button", { name: "✓ Approve…" }).click();
      await card.getByRole("button", { name: "Send", exact: true }).click();
      await card.waitFor({ state: "detached", timeout: 10_000 });
      expect(await answers(seq)).toEqual(["Approved."]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}
