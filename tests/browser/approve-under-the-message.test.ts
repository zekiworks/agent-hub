// Approving where the message is (Ümit #49552): an approval an agent files for me has ✓ Approve and ✕ Deny under it in its
// room, as in my Inbox, and one tap decides it. Only a filed one: what a message says in words is never taken for a
// request (Can #50555: "a host with permission to …. Which path do you mean?" had the buttons).
// A task for me has ✓ Done and ✕ Reject there (Can #51211: "there is no approve button").
// The Inbox shows a message with the same icons as its room, in sight (Ümit #49553).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

browserTest("a question in words has no Approve and Deny, in the room or the Inbox", async () => {
  const asked: number[] = [];
  for (const text of ["@maya May I publish it tonight?", "@maya I need your yes.", "@maya one host with permission to use `NET_ADMIN` is enough. Which path do you mean?"]) asked.push(await ask(text));
  const filed = await ask("@maya May I tag 3.0?", { task: { type: "approval" } });
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}` });
  try {
    await row(page, filed).getByRole("button", { name: "✓ Approve" }).waitFor({ timeout: 10_000 });
    await page.locator('.ws-tool[aria-label^="Your inbox"]').click();
    for (const seq of asked) {
      const card = page.locator(`.inbox-item[data-seq="${seq}"]`);
      await card.waitFor({ timeout: 10_000 });
      for (const place of [row(page, seq), card]) expect([seq, await place.getByRole("button", { name: /Approve|Deny/ }).count()]).toEqual([seq, 0]);
    }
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
  browserTest(`while she writes why, only the reason's own Deny and Cancel are there, and Enter denies (Ümit #51373; ${phone ? "phone" : "desktop"})`, async () => {
    const seq = await ask(`@maya May I leave three models out${phone ? ", again" : ""}?`, { task: { type: "approval" } });
    const { page, context, errors } = await openSite(hub, { human: "maya", phone, hash: `#/c/${room}` });
    try {
      const at = row(page, seq);
      const shown = () => at.locator(".msg-decide button:visible").evaluateAll((all) => all.map((b) => b.textContent?.trim()).filter((text) => text && /[a-z]/i.test(text)));
      await at.getByRole("button", { name: "✕ Deny" }).click({ timeout: 10_000 });
      await at.getByLabel(/^Why\?/).fill("they stay in");
      expect(await shown()).toEqual(["✕ Deny", "Cancel"]);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/deny-${phone ? "phone" : "desktop"}.png` });
      await at.getByRole("button", { name: "Cancel" }).click();
      expect(await shown()).toEqual(["✓ Approve", "✕ Deny"]);
      await at.getByRole("button", { name: "✕ Deny" }).click();
      await at.getByLabel(/^Why\?/).fill("they stay in");
      await page.keyboard.press("Enter");
      await at.getByText("@maya: denied (they stay in)").waitFor({ timeout: 5000 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("while her Deny is on its way nothing else can be pressed or written, and refused it can be sent again (Codex #51387)", async () => {
  const seq = await ask("@maya May I sell the piano?", { task: { type: "approval" } });
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${room}` });
  try {
    const at = row(page, seq);
    let sent = 0;
    const held = Promise.withResolvers<void>();
    await page.route(`**/api/tasks/${seq}/reject`, async (route) => {
      if (++sent > 1) return route.continue();
      await held.promise;
      await route.fulfill({ status: 503, json: { error: "busy" } });
    });
    await at.getByRole("button", { name: "✕ Deny" }).click({ timeout: 10_000 });
    const why = at.getByLabel(/^Why\?/);
    await why.fill("she plays it");
    await page.keyboard.press("Enter");
    await page.waitForFunction((n) => document.querySelector<HTMLElement>(`.msg[data-seq="${n}"] .inbox-reason`)?.inert, seq, { timeout: 5000 });
    await page.keyboard.press("Enter");
    await page.keyboard.type("x");
    const cancel = at.locator(".inbox-reason .inbox-btn", { hasText: "Cancel" });
    expect(await cancel.isDisabled()).toBe(true);
    await cancel.click({ force: true });
    expect([sent, await at.locator(".inbox-btn:visible", { hasText: "Approve" }).count()]).toEqual([1, 0]);
    held.resolve();
    await at.getByText(/^Not saved: /).waitFor({ timeout: 5000 });
    expect(await why.inputValue()).toBe("she plays it");
    await at.locator(".inbox-reason").getByRole("button", { name: "✕ Deny" }).click();
    await at.getByText("@maya: denied (she plays it)").waitFor({ timeout: 5000 });
    expect(errors.filter((error) => !error.includes("503"))).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an approval given by mistake is taken back under its message, with why, and is denied then (Ümit #51373)", async () => {
  const seq = await ask("@maya May I leave them all out?", { task: { type: "approval" } });
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${room}` });
  try {
    const at = row(page, seq);
    await at.getByRole("button", { name: "✓ Approve" }).click({ timeout: 10_000 });
    await at.getByText("@maya: approved").waitFor({ timeout: 5000 });
    const back = at.getByRole("button", { name: "Take back", exact: true });
    await back.waitFor({ timeout: 5000 });
    expect(await at.getByText("Not tied to a commit.").count()).toBe(0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/takeback.png` });
    await back.click();
    await at.getByLabel(/^Why\?/).fill("a wrong tap");
    await at.getByRole("button", { name: "✕ Take back" }).click();
    await at.getByText("@maya: denied (a wrong tap)").waitFor({ timeout: 5000 });
    await page.locator("#message-list > .msg", { hasText: "Approval taken back by @maya. a wrong tap" }).waitFor({ timeout: 5000 });
    expect(await at.locator(".msg-decide").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a task for her is marked done or rejected under its message, one for somebody else and a bug are not (Can #51211)", async () => {
  const task = { task: { type: "task" } };
  const card = await ask("@maya please add a card at the printer's.", task);
  const pay = await ask("@maya please pay the plumber.", task);
  const his = await ask("@bob please feed the owl.", task);
  const bug = (await post(hub, "/api/messages", "bob", { from: "bob", conversationId: room, text: "The door squeaks.", task: { type: "bug", assignees: ["maya"] } })).message.seq;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}` });
  try {
    const done = row(page, card).getByRole("button", { name: "✓ Done" });
    await done.waitFor({ timeout: 10_000 });
    expect(await row(page, card).getByRole("button", { name: /Approve|Deny/ }).count()).toBe(0);
    await row(page, bug).waitFor();
    for (const seq of [his, bug]) expect([seq, await row(page, seq).locator(".msg-decide").count()]).toEqual([seq, 0]);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/task.png` });
    await done.click();
    await row(page, card).getByText("@maya: done").waitFor({ timeout: 5000 });
    expect(await row(page, card).locator(".msg-decide").count()).toBe(0);
    await row(page, pay).getByRole("button", { name: "✕ Reject" }).click();
    await row(page, pay).getByLabel(/^Why\?/).fill("Bob has paid");
    await row(page, pay).locator(".inbox-reason").getByRole("button", { name: "✕ Reject" }).click();
    await row(page, pay).getByText("@maya: rejected (Bob has paid)").waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

for (const phone of [false, true]) {
  browserTest(`the Inbox shows a message with its room's icons (${phone ? "phone" : "desktop"})`, async () => {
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
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}
