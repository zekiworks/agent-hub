// A person deletes or moves an agent's message as their own (Can #36411: "Move and delete makes sense; edit requires
// more justification"): on an agent's message in a room I am in, 🗑 in its row beside ↩ and ⋯ → Move…, no ✎; on
// another person's, Move… alone (Ümit #40716). Deleted, it reads "Message deleted by @carol" for everyone; moved, it says who moved
// it where it is now (Codex #36475).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let hub: TestHub;
let shop: string;
let alpha: { id: string; connection: BusConnection };

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "moderate-agents-"));
  hub = startHub({ humans: ["carol", "uma"], dataDir });
  alpha = await connectAgent(hub, "alpha");
  // Move… is for threads (Ümit #24785).
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await post(hub, `/api/conversations/${shop}/members`, "carol", { from: "carol", ids: ["uma", alpha.id] });
});

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** The message's buttons, those in its ⋯ included, shown as the mouse moves over it. */
async function buttonsOf(page: Page, seq: number): Promise<string[]> {
  const msg = page.locator(`.msg[data-seq="${seq}"]`);
  await msg.waitFor({ timeout: 10_000 });
  await msg.hover({ position: { x: 20, y: 10 } });
  return msg.locator(".msg-actions button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") ?? ""));
}

/** The buttons in message `seq`'s row, outside ⋯. */
const rowOf = (page: Page, seq: number): Promise<string[]> =>
  page.locator(`.msg[data-seq="${seq}"] > .msg-actions > button`).evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") ?? ""));

browserTest("an agent's message has 🗑 beside ↩ and Move… in ⋯, another person's only Move…; deleting it shows \"Message deleted by @carol\"", async () => {
  const hers = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", conversationId: shop, text: "I restocked the paper" })).message.seq;
  const its = (await alpha.connection.write({ to: "@@shop" }, "Paper count: 40 reams", { wake: [] })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1280 });
  try {
    const agents = await buttonsOf(page, its);
    expect(agents).toEqual(expect.arrayContaining([`Delete @${alpha.id}'s message #${its}`, `Move message #${its}`]));
    expect(agents).not.toContain(`Edit message #${its}`);
    expect(await rowOf(page, its)).toEqual(expect.arrayContaining(["Reply to whole message", `Delete @${alpha.id}'s message #${its}`]));
    expect((await buttonsOf(page, hers)).filter((b) => /^(Edit|Delete|Move) /.test(b))).toEqual([`Move message #${hers}`]);

    // ⋯ → Move… opens the move window for it, as for my own.
    const msg = page.locator(`.msg[data-seq="${its}"]`);
    await msg.hover({ position: { x: 20, y: 10 } });
    await page.getByRole("button", { name: `More buttons for message #${its}` }).click({ timeout: 5_000 });
    await msg.getByRole("button", { name: `Move message #${its}` }).click({ timeout: 5_000 });
    const dialog = page.getByRole("dialog", { name: "Move message" });
    await dialog.waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 5_000 });

    await msg.hover({ position: { x: 20, y: 10 } });
    await page.getByRole("button", { name: `Delete @${alpha.id}'s message #${its}` }).click({ timeout: 5_000 });
    const ask = page.getByRole("group", { name: `Delete message #${its}?` });
    await ask.getByText(`Delete @${alpha.id}'s message? It will show as deleted by you.`).waitFor({ timeout: 5_000 });
    await ask.getByRole("button", { name: "Delete", exact: true }).click({ timeout: 5_000 });
    const gone = page.locator(`.msg[data-seq="${its}"] .msg-deleted-text`);
    await gone.waitFor({ timeout: 5_000 });
    expect(await gone.textContent()).toBe("Message deleted by @carol");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("an agent's message moved into a thread by a person says \"Moved here by @uma\" there; my own moved message says nothing", async () => {
  const root = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "Paper orders" })).message.seq;
  await post(hub, `/api/messages/${root}/title`, "carol", { from: "carol", title: "Paper orders" });
  const its = (await alpha.connection.write({ to: "@@shop" }, "Ordered 20 reams", { wake: [] })).message.seq;
  const mine = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "And envelopes" })).message.seq;
  await post(hub, `/api/messages/${its}/move`, "uma", { from: "uma", intoThread: root });
  await post(hub, `/api/messages/${mine}/move`, "carol", { from: "carol", intoThread: root });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}/t/${root}`, width: 1280 });
  try {
    const moved = page.locator(`.msg[data-seq="${its}"] .msg-moved`);
    await moved.waitFor({ timeout: 10_000 });
    expect(await moved.textContent()).toBe("Moved here by @uma");
    await page.locator(`.msg[data-seq="${mine}"]`).waitFor({ timeout: 5_000 });
    expect(await page.locator(`.msg[data-seq="${mine}"] .msg-moved`).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
