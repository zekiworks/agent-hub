// A bug's Room on its page (Ümit #40609: "names cant be changed after but asigness and ither things can … add the room"):
// the rooms of New bug in a drop-down; another one asks first, then the bug and its comments are there.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, PostMessageResponse } from "@agent-bus/protocol";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let lobby: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-room-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma", "eda"], dataDir, taskExtension: taskExt.url });
  const room = async (name: string, ids: string[]): Promise<string> => {
    const { id } = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: name, text: `the ${name.slice(1)}` })).conversation;
    await post(hub, `/api/conversations/${id}/members`, "carol", { from: "carol", ids });
    return id;
  };
  shop = await room("#shop", ["uma", "eda"]);
  lobby = await room("#lobby", ["eda"]);
});
afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const whereIs = async (seq: number): Promise<string> =>
  ((await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") })).json()) as { message: Message }).message.conversationId;

for (const phone of [false, true]) {
  browserTest(`on a ${phone ? "phone" : "computer"}, a bug's Room moves it to another room with its comments, once confirmed`, async () => {
    const title = `Cart total is wrong ${phone ? "phone" : "computer"}`;
    // On the phone one just filed, with nothing said on it yet.
    const { seq } = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: title, task: { type: "bug", assignees: ["uma"] } })).message;
    const comment = phone ? undefined : (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", replyToSeq: seq, text: "Seen on mine too." })).message.seq;
    const { page, context, errors } = await openSite(hub, { human: "carol", ...(phone ? { phone: true } : { hash: `#/c/${shop}`, width: 1280 }) });
    try {
      await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
      await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
      const room = page.locator(".bug-page").getByLabel("Room", { exact: true });
      await room.waitFor({ timeout: 10_000 });
      expect(await room.locator("option").allTextContents()).toEqual(["#lobby", "#shop"]);
      expect(await room.inputValue()).toBe(shop);

      const ask = page.getByRole("dialog").filter({ hasText: "Move this bug to #lobby?" });
      await room.selectOption(lobby);
      await ask.getByText("Not in #lobby: @uma.").waitFor({ timeout: 5000 });
      await ask.getByRole("button", { name: "Cancel" }).click();
      expect(await room.inputValue()).toBe(shop);
      expect(await whereIs(seq)).toBe(shop);

      await room.selectOption(lobby);
      await ask.getByRole("button", { name: "Move", exact: true }).click({ timeout: 5000 });
      await page.getByText("✓ Saved: moved to #lobby").waitFor({ timeout: 10_000 });
      await page.locator(".bug-meta", { hasText: "in #lobby" }).waitFor({ timeout: 10_000 });
      expect(await room.inputValue()).toBe(lobby);
      expect(await whereIs(seq)).toBe(lobby);
      if (comment) {
        expect(await whereIs(comment)).toBe(lobby);
        await page.locator(".bug-page").getByText("Seen on mine too.").waitFor({ timeout: 5000 });
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}
