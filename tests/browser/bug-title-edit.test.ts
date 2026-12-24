// A bug sent already can still be changed whole (Ümit #40776): its title with the pencil beside it, by anyone in its room,
// its description by its writer; both stand on its page under its room (Ümit #40921), before the other fields.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-title-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#shop", text: "the shop" })).conversation.id;
  await post(hub, `/api/conversations/${shop}/members`, "carol", { from: "carol", ids: ["uma"] });
  // Room shows once there is another one to choose.
  await post(hub, "/api/messages", "carol", { from: "carol", to: "#stock", text: "the stock" });
});
afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const file = async (from: string, title: string, text = title): Promise<number> =>
  (await post<PostMessageResponse>(hub, "/api/messages", from, { from, conversationId: shop, text, task: { type: "bug", title, assignees: ["uma"] } })).message.seq;
const stored = async (seq: number): Promise<Message> => ((await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") })).json()) as { message: Message }).message;
async function openBugs(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
}
/** From the list of bugs. */
async function bugPage(page: Page, title: string): Promise<void> {
  await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
}

for (const phone of [false, true]) {
  const on = phone ? "phone" : "computer";
  browserTest(`on a ${on}, a sent bug's title and description are changed from the top of its page`, async () => {
    const seq = await file("carol", `Cart totl wrong ${on}`, "It adds the tax twice.");
    const { page, context, errors } = await openSite(hub, { human: "carol", ...(phone ? { phone: true } : { hash: `#/c/${shop}`, width: 1280 }) });
    try {
      await openBugs(page);
      await bugPage(page, `Cart totl wrong ${on}`);
      const at = async (selector: string): Promise<number> => (await page.locator(`.bug-page ${selector}`).first().boundingBox())!.y;
      const tops = [await at(".bug-room"), await at(".bug-heading"), await at(".bug-text"), await at(".bug-own"), await at(".bug-controls")];
      expect(tops).toEqual([...tops].sort((a, b) => a - b));

      await page.getByRole("button", { name: "Change the title" }).click();
      const box = page.locator(".bug-title-form").getByLabel("Title", { exact: true });
      expect(await box.inputValue()).toBe(`Cart totl wrong ${on}`);
      // A reply redraws the page: what is typed stays.
      await box.fill(`Cart total is wrong ${on}`);
      await post(hub, "/api/messages", "uma", { from: "uma", replyToSeq: seq, text: "Looking." });
      await page.locator(".bug-comments").getByText("Looking.").waitFor({ timeout: 10_000 });
      expect(await box.inputValue()).toBe(`Cart total is wrong ${on}`);
      await box.press("Enter");
      await page.getByRole("heading", { name: `Cart total is wrong ${on}` }).waitFor({ timeout: 10_000 });
      expect((await stored(seq)).threadTitle).toBe(`Cart total is wrong ${on}`);

      // Empty is refused; Cancel keeps it. The banner of uma's reply, over the page's top on a phone, is let through.
      await page.addStyleTag({ content: ".answer-toasts, .answer-toasts * { pointer-events: none !important }" });
      await page.getByRole("button", { name: "Change the title" }).click();
      await box.fill(" ");
      await page.getByRole("button", { name: "Save title" }).click();
      await page.getByText("A bug needs a title.").waitFor({ timeout: 5000 });
      await page.locator(".bug-title-form").getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("heading", { name: `Cart total is wrong ${on}` }).waitFor({ timeout: 5000 });

      await page.locator(".bug-own").getByRole("button", { name: "Edit" }).click();
      await page.locator(".bug-text textarea").fill("It adds the tax twice, in euros only.");
      await page.locator(".bug-text").getByRole("button", { name: "Save" }).click();
      await page.locator(".bug-text").getByText("in euros only.").waitFor({ timeout: 10_000 });
      expect((await stored(seq)).text).toBe("It adds the tax twice, in euros only.");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("a bug filed with a title alone shows no old title as its description, and one written meanwhile is not lost; another's bug gets its title from anyone in the room, its description only from its writer", async () => {
  const mine = await file("carol", "Buton is grey");
  const umas = await file("uma", "Prices jump", "On every refresh.");
  const inks = await file("uma", "Ink is out");
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${shop}`, width: 1280 });
  const retitle = async (from: string, to: string): Promise<void> => {
    await bugPage(page, from);
    await page.getByRole("button", { name: "Change the title" }).click();
    await page.locator(".bug-title-form").getByLabel("Title", { exact: true }).fill(to);
    await page.getByRole("button", { name: "Save title" }).click();
    await page.getByRole("heading", { name: to }).waitFor({ timeout: 10_000 });
  };
  try {
    await openBugs(page);
    await retitle("Buton is grey", "Button is grey");
    await page.locator(".bug-text").getByText("No description.").waitFor({ timeout: 5000 });
    // Its writer's words stay as they were written.
    expect((await stored(mine)).text).toBe("Buton is grey");
    await page.getByRole("button", { name: "← Bugs" }).click();
    await retitle("Prices jump", "Prices jump on refresh");
    // Retitled by someone else, a title-only bug of hers gets no description either.
    await page.getByRole("button", { name: "← Bugs" }).click();
    await retitle("Ink is out", "The ink is out");
    await page.locator(".bug-text").getByText("No description.").waitFor({ timeout: 5000 });
    // A description added elsewhere while the title is being changed stays.
    await page.getByRole("button", { name: "Change the title" }).click();
    await post(hub, `/api/messages/${inks}/edit`, "uma", { from: "uma", text: "The black one, since Monday." });
    await page.locator(".bug-text").getByText("The black one, since Monday.").waitFor({ timeout: 10_000 });
    await page.locator(".bug-title-form").getByLabel("Title", { exact: true }).fill("The black ink is out");
    await page.getByRole("button", { name: "Save title" }).click();
    await page.getByRole("heading", { name: "The black ink is out" }).waitFor({ timeout: 10_000 });
    await page.locator(".bug-text").getByText("The black one, since Monday.").waitFor({ timeout: 5000 });
    expect((await stored(inks)).text).toBe("The black one, since Monday.");
    expect(await stored(umas)).toMatchObject({ threadTitle: "Prices jump on refresh", text: "On every refresh." });
    expect(await page.locator(".bug-page").getByRole("button", { name: "Edit", exact: true }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
