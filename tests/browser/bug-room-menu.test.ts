// A room's ⋯ menu leads to its bugs (Ümit #44161), and to the New bug form, where a pasted picture is seen at once.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let plain: TestHub;
let shop: string;
let lobby: string;
let theirs: string;
const say = async (to: string, on = hub, who = "carol") => (await post<PostMessageResponse>(on, "/api/messages", who, { from: who, to, text: `hello ${to}` })).message.conversationId;
beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-room-menu-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  plain = startHub({ humans: ["carol"] });
  [lobby, shop, theirs] = [await say("#lobby"), await say("#shop"), await say("#theirs", hub, "uma")];
  for (const [conversationId, title] of [[shop, "Cart is empty"], [lobby, "Door is shut"]] as const)
    await post(hub, "/api/messages", "carol", { from: "carol", conversationId, text: title, task: { type: "bug", title } });
});
afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await plain?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const items = (page: Page) => page.locator(".name-menu .entry-menu-item:not([hidden])");
const openMenu = async (page: Page) => {
  await page.locator("#conv-more-btn").click({ timeout: 10_000 });
  return items(page).allTextContents();
};
const title = (page: Page) => page.locator(".bug-form").getByLabel("Title", { exact: true });
const description = (page: Page) => page.locator(".bug-form").getByLabel("Description", { exact: true });

for (const phone of [true, false]) {
  browserTest(`on a ${phone ? "phone" : "computer"}, a room's ⋯ files a bug there and shows its bugs`, async () => {
    const { page, context, errors } = await openSite(hub, { phone, hash: `#/c/${shop}` });
    try {
      const menu = await openMenu(page);
      const at = menu.indexOf("Files ▸");
      expect(menu.slice(at, at + 3)).toEqual(["Files ▸", "New bug…", "Bugs"]);
      expect(menu.indexOf("Threads…")).toBeGreaterThan(at + 2);
      await page.getByRole("menuitem", { name: "New bug…" }).click();
      const form = page.getByRole("dialog").locator(".bug-form");
      await form.waitFor({ timeout: 5000 });
      expect(await form.getByLabel("Room", { exact: true }).inputValue()).toBe(shop);
      expect([await title(page).inputValue(), await description(page).inputValue()]).toEqual(["", ""]);
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();

      await openMenu(page);
      await page.getByRole("menuitem", { name: "Bugs", exact: true }).click();
      const bug = page.locator("#pane .bug-title");
      await bug.filter({ hasText: "Cart is empty" }).click({ trial: true, timeout: 10_000 });
      expect(await bug.count()).toBe(1);
      if (phone) await page.locator("#pane-close").click();

      // In a room I only read, its list alone; none in direct messages.
      await page.goto(`${hub.url}/#/c/${theirs}`);
      await page.locator("#message-list").getByText("hello #theirs").waitFor({ timeout: 10_000 });
      expect((await openMenu(page)).filter((label) => /bug/i.test(label))).toEqual(["Bugs"]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}

browserTest("a Hub without bugs, and direct messages, have neither in ⋯", async () => {
  for (const [on, id, text] of [[plain, await say("#shop", plain), "hello #shop"], [hub, await say("uma"), "hello uma"]] as const) {
    const { page, context } = await openSite(on, { hash: `#/c/${id}` });
    try {
      await page.locator("#message-list").getByText(text).waitFor({ timeout: 10_000 });
      expect((await openMenu(page)).filter((label) => /bug/i.test(label))).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 40_000);

for (const [width, above] of [[390, 430], [320, 330]] as const) browserTest(`on a phone ${width} px wide with its keyboard up, a picture pasted into the New bug form is in sight, not behind the bar with Create (Ümit #45325)`, async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, width, height: 800, hash: `#/c/${shop}` });
  try {
    await openMenu(page);
    await page.getByRole("menuitem", { name: "New bug…" }).click();
    const form = page.getByRole("dialog").locator(".bug-form");
    await form.waitFor({ timeout: 5000 });
    await description(page).fill("The cart is empty after signing in");
    await description(page).focus();
    await page.evaluate((height) => {
      Object.defineProperty(visualViewport!, "height", { configurable: true, get: () => height });
      visualViewport!.dispatchEvent(new Event("resize"));
    }, above);
    await page.locator("html.keyboard-up").waitFor({ timeout: 5000 });
    for (const count of [1, 2]) {
      await description(page).evaluate(async (box) => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 390, height: 844 });
        canvas.getContext("2d")!.fillRect(0, 0, 390, 844);
        const data = new DataTransfer();
        data.items.add(new File([await new Promise<Blob>((done) => canvas.toBlob((blob) => done(blob!)))], "image.png", { type: "image/png" }));
        box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      });
      const file = form.locator(".new-thread-files li").nth(count - 1);
      await file.locator("img").evaluate((img: HTMLImageElement) => img.decode());
      // It stays there when the page fits itself above the keyboard once more (Codex #45351).
      await page.evaluate(() => void visualViewport!.dispatchEvent(new Event("scroll")));
      await Bun.sleep(300);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/pasted-${count}.png` });
      const [at, bar, dialog] = [(await file.boundingBox())!, (await form.locator(".bug-form-row").boundingBox())!, (await page.getByRole("dialog").boundingBox())!];
      expect([count, at.height > 30, at.y >= dialog.y, at.y + at.height <= bar.y]).toEqual([count, true, true, true]);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
