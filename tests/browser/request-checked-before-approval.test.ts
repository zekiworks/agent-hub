// A request for my yes says what another agent says of it (Ümit #50046): that it is being checked, then "Review approved
// by @codex", under the request in the room and in my Inbox, also after I approved; an answer I am writing meanwhile stays.
// Who checks is chosen in the room's settings.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let checkers = ["codex"];
const review = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/review") return Response.json({ reviewers: [], ...(((await req.json()) as { asks?: string[] }).asks ? { checkers } : {}) });
    if (pathname === "/settings") {
      if (req.method === "POST") checkers = ((await req.json()) as { checkers?: string[] }).checkers ?? checkers;
      return Response.json({ reviewers: [], models: [], checkers, available: [] });
    }
    return Response.json({ set: false, labels: [] });
  },
});
const needs = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => (new URL(req.url).pathname === "/needs" ? Response.json({ verdicts: { d1: { needs: true, p: 0.9 } } }) : new Response("no", { status: 404 })),
});
let dataDir: string;
let tasks: TaskExtension;
let hub: TestHub;
let alpha: Awaited<ReturnType<typeof connectAgent>>;
let codex: Awaited<ReturnType<typeof connectAgent>>;
let room: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "checked-"));
  writeFileSync(path.join(dataDir, "attention-people.txt"), "maya\n");
  tasks = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["maya", "bob"], dataDir, taskExtension: tasks.url, boxes: { reviewbox: { url: `http://127.0.0.1:${review.port}`, role: "review" }, needsbox: { url: `http://127.0.0.1:${needs.port}`, role: "needs" } } });
  alpha = await connectAgent(hub, "alpha");
  codex = await connectAgent(hub, "codex");
  room = (await post(hub, "/api/messages", "maya", { from: "maya", to: "@@shop", text: "start" })).message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "maya", { from: "maya", ids: [alpha.id, codex.id] });
  checkers = [codex.id];
});

afterAll(async () => {
  alpha?.connection.close();
  codex?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await tasks?.stop();
  review.stop(true);
  needs.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

for (const phone of [false, true]) {
  browserTest(`a request for my yes shows its check in the room and the Inbox (${phone ? "phone" : "desktop"})`, async () => {
    const ask = (await alpha.connection.write({ to: "@@shop" }, "@maya **the poster is ready.** May I print 200 of them tonight?", { wake: [], task: { type: "approval" } })).message.seq;
    const { page, context, errors } = await openSite(hub, { human: "maya", phone, hash: `#/c/${room}` });
    try {
      const row = page.locator(`#message-list > .msg[data-seq="${ask}"]`);
      await row.getByText(`@${codex.id} is checking this request`).waitFor({ timeout: 10_000 });
      await row.getByRole("button", { name: "✕ Deny" }).click();
      const mine = row.getByLabel(/^Why\?/);
      await mine.fill("only 50");
      await codex.connection.write({ replyToSeq: ask }, "✓ Review approved: the file prints cleanly.\n\nChecked at 300 dpi.", { wake: [] } as never);
      const verdict = row.getByText(`Review approved by @${codex.id}: the file prints cleanly.`);
      await verdict.waitFor({ timeout: 5000 });
      expect(await mine.inputValue()).toBe("only 50");
      // The notice that asked codex is not for me.
      const notice = page.locator("#message-list > .msg", { hasText: "asks maya for a yes" }).last();
      expect(await notice.innerText()).toMatch(/woke codex/);
      expect(await notice.innerText()).not.toMatch(/· for maya/);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/check-${phone ? "phone" : "desktop"}.png` });

      if (!phone) {
        await page.locator('.ws-tool[aria-label^="Your inbox"]').click();
        await page.locator(".inbox-item", { hasText: "the poster is ready" }).getByText(/Review approved by/).waitFor({ timeout: 10_000 });
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/check-inbox.png` });
      }
      // Her reason still open, there is no Approve until she cancels it (Ümit #51373).
      expect(await row.getByRole("button", { name: "✓ Approve" }).count()).toBe(0);
      await row.getByRole("button", { name: "Cancel" }).click();
      await row.getByRole("button", { name: "✓ Approve" }).click();
      await row.getByText("@maya: approved").waitFor({ timeout: 5000 });
      await row.getByRole("button", { name: /Approve/ }).waitFor({ state: "detached", timeout: 5000 });
      expect(await verdict.isVisible()).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("who checks requests is chosen in the room's settings", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}` });
  try {
    await page.locator("#conv-more-btn").click({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: /settings/i }).or(page.getByRole("button", { name: /People and agents, settings/i })).first().click();
    const section = page.locator(".review-settings");
    await section.getByRole("combobox", { name: "An agent to check requests for a yes" }).selectOption(alpha.id);
    if (process.env.SHOTS) {
      await section.getByRole("button", { name: "Add checker" }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.SHOTS}/check-settings.png` });
    }
    await section.getByRole("button", { name: "Add checker" }).click();
    await section.getByTitle(`@${alpha.id} no longer checks requests here`).waitFor({ timeout: 5000 });
    expect(checkers).toEqual([codex.id, alpha.id]);
    await section.getByTitle(`@${alpha.id} no longer checks requests here`).click();
    await section.getByTitle(`@${alpha.id} no longer checks requests here`).waitFor({ state: "detached", timeout: 5000 });
    expect(checkers).toEqual([codex.id]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
