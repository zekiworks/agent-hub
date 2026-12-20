// ✎ and 🗑 sit in a message's row beside Reply, not at the end of ⋯ (Ümit #36114, #36244): that column had grown until
// its last buttons were off screen on a phone and under the room's bottom edge. A bug I filed has them too: its message
// is the bug's description (edited as on its page) and deleting it deletes the bug (Can #31589). Someone else's bug,
// and my other tasks (withdrawn, not deleted), have neither.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let alpha: { id: string; connection: BusConnection };

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-edit-chat-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  alpha = await connectAgent(hub, "alpha");
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await post(hub, `/api/conversations/${shop}/members`, "carol", { from: "carol", ids: ["uma", alpha.id] });
});

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function file(from: string, title: string, text: string): Promise<number> {
  return (await post<PostMessageResponse>(hub, "/api/messages", from, { from, conversationId: shop, text, task: { type: "bug", title, assignees: [alpha.id] } })).message.seq;
}

const openBugs = async (): Promise<number[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?state=open`, { headers: hub.as("carol") })).json()) as BugsResponse).messages.map((m) => m.seq);

const messageText = async (seq: number): Promise<string> =>
  ((await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") })).json()) as { message: { text: string } }).message.text;

/** `get()` once it gives what `ok` wants, within 5 s; else the last value it gave. */
async function until<T>(get: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  let value = await get();
  for (const end = Date.now() + 5_000; !ok(value) && Date.now() < end; value = await get()) await Bun.sleep(100);
  return value;
}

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

/** Clicks `name` in message `seq`'s row, shown as the mouse moves over it. */
async function inRow(page: Page, seq: number, name: string): Promise<void> {
  await page.locator(`.msg[data-seq="${seq}"]`).hover({ position: { x: 20, y: 10 } });
  await page.getByRole("button", { name }).click();
}

browserTest("on a phone, my latest message, tapped, shows ✎ and 🗑 on screen without opening ⋯", async () => {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "still missing" })).message.seq;
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${shop}` });
  try {
    const msg = page.locator(`.msg[data-seq="${seq}"]`);
    await msg.click({ position: { x: 30, y: 8 }, timeout: 10_000 });
    for (const name of [`Edit message #${seq}`, `Delete message #${seq}`]) {
      const button = page.getByRole("button", { name });
      await button.waitFor({ state: "visible", timeout: 5_000 });
      // On screen and not covered (the message box, the room's bottom edge).
      const hit = await button.evaluate((b) => {
        const r = b.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return r.bottom <= innerHeight && (at === b || b.contains(at));
      });
      expect([name, hit]).toEqual([name, true]);
    }
    expect(await rowOf(page, seq)).toEqual(expect.arrayContaining([`Edit message #${seq}`, `Delete message #${seq}`]));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("my bug in the room has ✎ and 🗑: ✎ edits its description, 🗑 asks about the bug and deletes it; others' bugs and my approvals have neither", async () => {
  const mine = await file("carol", "Till drawer sticks", "The till drawer sticks after a refund.");
  const hers = await file("uma", "Scale reads zero", "The scale reads zero.");
  const approval = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "May I reorder paper?", task: { type: "approval", assignees: ["uma"] } })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1280 });
  try {
    expect(await buttonsOf(page, mine)).toEqual(expect.arrayContaining([`Edit message #${mine}`, `Delete message #${mine}`]));
    expect(await rowOf(page, mine)).toEqual(expect.arrayContaining([`Edit message #${mine}`, `Delete message #${mine}`]));
    expect((await buttonsOf(page, hers)).filter((b) => /^(Edit|Delete) message/.test(b))).toEqual([]);
    expect((await buttonsOf(page, approval)).filter((b) => /^(Edit|Delete) message/.test(b))).toEqual([]);

    await inRow(page, mine, `Edit message #${mine}`);
    const box = page.getByRole("textbox", { name: `Edit message #${mine}` });
    await box.fill("The till drawer sticks after every refund.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(await until(() => messageText(mine), (t) => t.includes("every"))).toBe("The till drawer sticks after every refund.");

    await inRow(page, mine, `Delete message #${mine}`);
    const ask = page.getByRole("group", { name: `Delete message #${mine}?` });
    await ask.getByText(`Delete bug #${mine}?`).waitFor({ timeout: 5_000 });
    await ask.getByRole("button", { name: "Delete", exact: true }).click();
    expect(await until(openBugs, (seqs) => !seqs.includes(mine))).not.toContain(mine);
    expect(await openBugs()).toContain(hers);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("with ⋯ open, ✎ and 🗑 in the row fold it: the edit box and the delete question are not under it (Codex #36385)", async () => {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "a note to fix" })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1280 });
  try {
    const more = page.getByRole("button", { name: `More buttons for message #${seq}` });
    for (const name of [`Edit message #${seq}`, `Delete message #${seq}`]) {
      await page.locator(`.msg[data-seq="${seq}"]`).hover({ position: { x: 20, y: 10 } });
      await more.click();
      expect(await more.getAttribute("aria-expanded")).toBe("true");
      await page.getByRole("button", { name }).click();
      expect(await more.getAttribute("aria-expanded")).toBe("false");
      // What it opened takes a click: nothing of ⋯ over it.
      const target = name.startsWith("Edit")
        ? page.getByRole("button", { name: "Cancel", exact: true })
        : page.getByRole("group", { name: `Delete message #${seq}?` }).getByRole("button", { name: "Cancel", exact: true });
      await target.click({ timeout: 5_000 });
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
