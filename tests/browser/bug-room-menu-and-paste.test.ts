// A room's ⋯ menu leads to its bugs (Ümit #44161), and Paste in the New bug form on a phone (Ümit #44162): one tap fills in
// the title and the description.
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
      expect(await page.getByRole("button", { name: "Paste", exact: true }).count()).toBe(phone ? 2 : 0);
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

/** The New bug form on a phone whose clipboard holds what `paste` gives it; null: the person refused. */
async function openForm() {
  const site = await openSite(hub, { phone: true, hash: `#/c/${shop}` });
  const { page } = site;
  await page.evaluate(() => {
    const w = window as unknown as { held: string | null; during: unknown[] };
    w.during = [];
    navigator.clipboard.readText = () => {
      // Read in the tap's own event, as an iPhone wants it.
      w.during.push([navigator.userActivation.isActive, window.event !== undefined]);
      return w.held === null ? Promise.reject(new DOMException("no", "NotAllowedError")) : Promise.resolve(w.held);
    };
  });
  await openMenu(page);
  await page.getByRole("menuitem", { name: "New bug…" }).tap();
  await title(page).waitFor({ timeout: 5000 });
  const paste = async (into: "Title" | "Description", text: string | null) => {
    await page.evaluate((held) => void ((window as unknown as { held: string | null }).held = held), text);
    await page.locator(".bug-field", { has: page.getByLabel(into, { exact: true }) }).getByRole("button", { name: "Paste", exact: true }).tap({ timeout: 5000 });
    await page.waitForTimeout(100);
    return [await title(page).inputValue(), await description(page).inputValue()];
  };
  const clear = async (t = "", d = "") => {
    await title(page).fill(t);
    await description(page).fill(d);
  };
  return { ...site, paste, clear };
}

browserTest("Paste with an empty title: the first line is the title, the rest the description, by either button", async () => {
  const { page, context, errors, paste, clear } = await openForm();
  try {
    for (const into of ["Title", "Description"] as const) {
      await clear();
      expect(await paste(into, "\n# Title: The cart is empty\r\n\r\n\r\nOpen it.\r\n\r\n  Then look.\n")).toEqual(["The cart is empty", "Open it.\n\n  Then look."]);
      // What is written there stays, the rest after it.
      await clear("", "Seen on my iPhone.");
      expect(await paste(into, "- The cart is empty\nOpen it.")).toEqual(["The cart is empty", "Seen on my iPhone.\n\nOpen it."]);
      await clear();
      const long = `${"a long line ".repeat(20)}\nOpen it.`;
      expect(await paste(into, long)).toEqual(["", long]);
      await page.getByText("The first line is too long for a title").waitFor({ timeout: 2000 });
    }
    await clear();
    expect(await paste("Title", "#shop is closed\nSince noon.")).toEqual(["#shop is closed", "Since noon."]);
    // One line goes where it was pasted.
    await clear();
    expect(await paste("Title", "The cart is empty\n")).toEqual(["The cart is empty", ""]);
    await clear();
    expect(await paste("Description", "Open it.")).toEqual(["", "Open it."]);
    expect(await page.evaluate(() => (window as unknown as { during: unknown[] }).during.every((d) => JSON.stringify(d) === "[true,true]"))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("Paste with a title goes to the cursor, in place of a selection only; empty or refused, one line says so and all stays", async () => {
  const { page, context, errors, paste, clear } = await openForm();
  try {
    await clear("The cart", "Before after");
    await description(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(7, 7));
    expect(await paste("Description", "one\ntwo ")).toEqual(["The cart", "Before one\ntwo after"]);
    await description(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 6));
    expect(await paste("Description", "Then")).toEqual(["The cart", "Then one\ntwo after"]);
    await title(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 8));
    expect(await paste("Title", "shop\nwindow")).toEqual(["The shop window", "Then one\ntwo after"]);
    // Longer than a title may be: nothing is cut.
    expect(await paste("Title", "x".repeat(190))).toEqual(["The shop window", `Then one\ntwo after\n\n${"x".repeat(190)}`]);
    await page.getByText("Too long for the title: it is in the description.").waitFor({ timeout: 2000 });

    // In a title too the spaces of what is pasted count, also for its length (Codex #44234).
    await clear("Red blue");
    await title(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4));
    expect(await paste("Title", "green ")).toEqual(["Red green blue", ""]);
    await clear("Red blue");
    await title(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4));
    const over = `${"x".repeat(192)} `;
    expect(await paste("Title", over)).toEqual(["Red blue", over.trim()]);

    // Undo gives back what was selected, or all that was written (Codex #44234).
    for (const [from, to, after] of [[7, 13, "before X after"], [0, 19, "X"]] as const) {
      await clear("Kept");
      await description(page).pressSequentially("before Target after");
      await description(page).evaluate((el: HTMLTextAreaElement, [from, to]) => el.setSelectionRange(from, to), [from, to] as const);
      expect(await paste("Description", "X")).toEqual(["Kept", after]);
      await description(page).focus();
      await page.keyboard.press("Control+z");
      expect(await description(page).inputValue()).toBe("before Target after");
    }

    await clear("Kept", "Kept too");
    const dialogs = await page.locator("dialog[open]").count();
    expect(await paste("Title", "")).toEqual(["Kept", "Kept too"]);
    await page.getByText("There is no text to paste.").waitFor({ timeout: 2000 });
    expect(await paste("Description", null)).toEqual(["Kept", "Kept too"]);
    await page.getByText("Nothing was pasted.").waitFor({ timeout: 2000 });
    expect(await page.locator("dialog[open]").count()).toBe(dialogs);
    // The line goes with the next paste that works.
    await paste("Description", " now");
    expect(await page.getByText("Nothing was pasted.").count()).toBe(0);

    for (const into of ["Title", "Description"]) {
      const field = page.locator(".bug-field", { has: page.getByLabel(into, { exact: true }) });
      // A line under the box, as of the last paste, moves neither onto the text.
      await paste(into as "Title", null);
      const [one, mic] = [(await field.getByRole("button", { name: "Paste", exact: true }).boundingBox())!, (await field.getByRole("button", { name: /^Talk instead/ }).boundingBox())!];
      expect([into, one.width, one.height, mic.width, mic.height, one.y === mic.y, one.x + one.width <= mic.x]).toEqual([into, 44, 44, 44, 44, true, true]);
      const text = await page.getByLabel(into, { exact: true }).evaluate((el: HTMLTextAreaElement) => ({ top: el.getBoundingClientRect().top + el.clientHeight, bottom: el.getBoundingClientRect().bottom }));
      expect([into, one.y >= text.top, one.y + one.height <= text.bottom + 0.5]).toEqual([into, true, true]);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
