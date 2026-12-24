// Assignee and Verifier's drop-down (Ümit #35332): on her iPhone the boxes showed no list at all, and with a name in a
// box the list offered only that name. Now our own list under the box: every member A–Z on focus, narrowed by typing,
// picked by a tap or the keyboard, on the New bug form and on a bug's page; nothing saved but a pick (Codex #35339).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Locator, Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let crowd: string;
const closers: Array<() => void> = [];
/** @@crowd's twenty people besides carol, for a list longer than a phone shows (Codex #35339). */
const many = Array.from({ length: 20 }, (_, i) => `m${String(i + 1).padStart(2, "0")}`);
/** @@shop's members A–Z after "nobody": "acorn" holds "co" without starting with it. */
const SHOP = ["nobody", "acorn", "alpha", "carol", "codex", "uma"];

const bugs = async (query: string): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?${query}`, { headers: hub.as("carol") })).json()) as BugsResponse).messages;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-member-list-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma", ...many], dataDir, taskExtension: taskExt.url });
  for (const name of ["alpha", "codex", "acorn"]) {
    const agent = await connectAgent(hub, name);
    closers.push(() => agent.connection.close());
  }
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await post(hub, `/api/conversations/${shop}/members`, "carol", { from: "carol", ids: ["uma", "alpha", "codex", "acorn"] });
  crowd = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@crowd", text: "the crowd" })).conversation.id;
  await post(hub, `/api/conversations/${crowd}/members`, "carol", { from: "carol", ids: many });
});

afterAll(async () => {
  for (const close of closers) close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function openBugs(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
}

/** The New bug form, for `room`. */
async function newBug(page: Page, room = shop): Promise<void> {
  await openBugs(page);
  await page.getByRole("button", { name: "+ New bug" }).click({ timeout: 10_000 });
  await page.getByLabel("Room", { exact: true }).selectOption(room);
}

/** A bug in @@shop, assigned to alpha with uma to verify it, and its page open. */
async function bugPage(page: Page, title: string): Promise<number> {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: title, task: { type: "bug", title, assignees: ["alpha"], verifier: "uma" } })).message.seq;
  await openBugs(page);
  await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
  return seq;
}

/** The open list's rows, as shown. */
const offered = (page: Page): Promise<string[]> => page.locator("[role=listbox]:visible [role=option]").allTextContents();

/** The changes `page` sends for bug `seq`'s `action`, as they go. */
function updates(page: Page, seq: number, action: string): unknown[] {
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith(`/api/tasks/${seq}/${action}`)) sent.push(request.postDataJSON());
  });
  return sent;
}

browserTest("focusing an Assignee box that already holds a member shows every member A–Z, and typing @ still shows them all (Ümit #35332)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    await newBug(page);
    const assignee = page.getByLabel("Assignee", { exact: true });
    await assignee.fill("alpha");
    await assignee.press("Tab");
    expect(await assignee.inputValue()).toBe("alpha");
    await assignee.tap();
    expect(await assignee.getAttribute("aria-expanded")).toBe("true");
    expect(await offered(page)).toEqual(SHOP);
    // The member it holds is lit, its name selected so that typing replaces it.
    expect(await page.locator("[role=listbox]:visible [aria-selected=true]").textContent()).toBe("alpha");
    expect(await assignee.evaluate((box) => [(box as HTMLInputElement).selectionStart, (box as HTMLInputElement).selectionEnd])).toEqual([0, 5]);
    await assignee.pressSequentially("@");
    expect(await assignee.inputValue()).toBe("");
    expect(await offered(page)).toEqual(SHOP);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("typing co in Verifier lists the names starting with it, then the names holding it (Ümit #35332)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await newBug(page);
    const verifier = page.getByLabel("Verifier", { exact: true });
    await verifier.click();
    await verifier.pressSequentially("Co");
    expect(await offered(page)).toEqual(["codex", "acorn"]);
    await verifier.pressSequentially("z");
    expect(await page.locator("[role=listbox]:visible").textContent()).toBe("Nobody by that name.");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone, tapping a member in the list assigns the bug, saved once (Ümit #35332)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    const seq = await bugPage(page, "Cart badge counts twice");
    const sent = updates(page, seq, "assign");
    const assignee = page.getByLabel("Assignee", { exact: true });
    await assignee.tap();
    expect(await offered(page)).toEqual(SHOP);
    expect(await page.locator("[role=listbox]:visible [aria-selected=true]").textContent()).toBe("alpha");
    await page.getByRole("option", { name: "codex", exact: true }).tap();
    await page.getByText("✓ Saved: assigned to @codex").waitFor({ timeout: 10_000 });
    expect(sent).toEqual([{ from: "carol", to: "codex" }]);
    expect((await bugs(`conversation=${shop}&q=badge`))[0]?.task?.assignees.map((a) => a.id)).toEqual(["codex"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("after @ typed in a saved Verifier, tapping another member saves only that member, never nobody first (Codex #35339)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    const seq = await bugPage(page, "Promo banner overlaps");
    const sent = updates(page, seq, "verifier");
    const verifier = page.getByLabel("Verifier", { exact: true });
    await verifier.tap();
    await verifier.pressSequentially("@");
    await page.getByRole("option", { name: "alpha", exact: true }).tap();
    await page.getByText("✓ Saved: @alpha verifies the fix").waitFor({ timeout: 10_000 });
    expect(sent).toEqual([{ from: "carol", to: "alpha" }]);
    expect((await bugs(`conversation=${shop}&q=Promo`))[0]?.task?.bug?.verifier).toBe("alpha");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Escape, leaving the box, or leaving half a name saves nothing and the box shows the saved verifier; a non-member is refused (Codex #35339)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    const seq = await bugPage(page, "Wishlist heart flickers");
    const sent = updates(page, seq, "verifier");
    const verifier = page.getByLabel("Verifier", { exact: true });
    const listbox = page.locator("[role=listbox]:visible");
    // Escape closes the list, not the window.
    await verifier.click();
    await verifier.pressSequentially("co");
    await verifier.press("Escape");
    expect(await listbox.count()).toBe(0);
    expect(await verifier.inputValue()).toBe("uma");
    await page.getByRole("heading", { name: "Wishlist heart flickers" }).waitFor();
    // Opened and left by clicking elsewhere.
    await verifier.click();
    expect(await offered(page)).toEqual(SHOP);
    await page.getByRole("heading", { name: "Wishlist heart flickers" }).click();
    expect(await listbox.count()).toBe(0);
    // Half a name, left.
    await verifier.click();
    await verifier.pressSequentially("al");
    await verifier.press("Tab");
    await page.getByText("@al is not a member here: pick one from the list.").waitFor();
    expect(await verifier.inputValue()).toBe("uma");
    // Someone who is no member, with Enter.
    await verifier.click();
    await verifier.pressSequentially("zed");
    await verifier.press("Enter");
    await page.getByText("@zed is not a member here: pick one from the list.").waitFor();
    expect(await verifier.inputValue()).toBe("uma");
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
    expect((await bugs(`conversation=${shop}&q=Wishlist`))[0]?.task?.bug?.verifier).toBe("uma");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("in the New bug form, the arrows and Enter pick the lit member without sending the form (Ümit #35332, Codex #35339)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await newBug(page);
    await page.getByLabel("Title", { exact: true }).fill("Enter test: sizes chart");
    const verifier = page.getByLabel("Verifier", { exact: true });
    await verifier.click();
    await verifier.press("ArrowDown");
    await verifier.press("ArrowDown");
    expect(await page.locator("[role=listbox]:visible [aria-selected=true]").textContent()).toBe("alpha");
    expect(await verifier.getAttribute("aria-activedescendant")).toBe(await page.locator("[role=listbox]:visible [aria-selected=true]").getAttribute("id"));
    await verifier.press("Enter");
    expect(await verifier.inputValue()).toBe("alpha");
    expect(await page.locator("[role=listbox]:visible").count()).toBe(0);
    await page.waitForTimeout(500);
    expect(await bugs(`conversation=${shop}&q=sizes`)).toEqual([]);
    expect(await page.getByRole("heading", { name: "New bug" }).count()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("choosing another Room in New bug lists that room's members only; one of the old room's is refused (Codex #35339)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await newBug(page);
    const assignee = page.getByLabel("Assignee", { exact: true });
    await assignee.click();
    expect(await offered(page)).toEqual(SHOP);
    await assignee.press("Escape");
    await page.getByLabel("Room", { exact: true }).selectOption(crowd);
    for (const box of [assignee, page.getByLabel("Verifier", { exact: true })]) {
      await box.click();
      expect(await offered(page)).toEqual(["nobody", "carol", ...many]);
      await box.pressSequentially("um");
      expect(await page.locator("[role=listbox]:visible").textContent()).toBe("Nobody by that name.");
      await box.fill("uma");
      await box.press("Tab");
      await page.getByText("@uma is not a member here: pick one from the list.").first().waitFor();
      expect(await box.inputValue()).toBe("");
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a 390 px phone a list of 20 members stays inside the New bug window, scrolls without picking, and its last member can be tapped (Ümit #35332)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, width: 390, height: 664 });
  try {
    await newBug(page, crowd);
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    const verifier = dialog.getByLabel("Verifier", { exact: true });
    await verifier.tap();
    const listbox = dialog.locator("[role=listbox]:visible");
    expect(await offered(page)).toEqual(["nobody", "carol", ...many]);
    const inside = async (inner: Locator, outer: Locator): Promise<boolean> => {
      const [i, o] = [(await inner.boundingBox())!, (await outer.boundingBox())!];
      return i.x >= o.x - 0.5 && i.y >= o.y - 0.5 && i.x + i.width <= o.x + o.width + 0.5 && i.y + i.height <= o.y + o.height + 0.5;
    };
    // All of the list in the window's view, the window in the screen's.
    expect(await inside(listbox, dialog)).toBe(true);
    expect(await inside(dialog, page.locator("body"))).toBe(true);
    const [scrolls, shows] = await listbox.evaluate((list) => [list.scrollHeight, list.clientHeight]);
    expect(scrolls).toBeGreaterThan(shows);
    // A finger dragging up the list scrolls it and picks nothing.
    const box = (await listbox.boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const x = box.x + box.width / 2;
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
    await touch("touchStart", box.y + box.height - 20);
    for (let step = 1; step <= 10; step++) await touch("touchMove", box.y + box.height - 20 - step * 15);
    await touch("touchEnd", 0);
    await page.waitForFunction(() => (document.querySelector("[role=listbox]:not([hidden])")?.scrollTop ?? 0) > 0, undefined, { timeout: 5_000 });
    expect(await listbox.count()).toBe(1);
    expect(await verifier.inputValue()).toBe("");
    const last = dialog.getByRole("option", { name: "m20", exact: true });
    await last.scrollIntoViewIfNeeded();
    expect(await inside(last, listbox)).toBe(true);
    await last.tap();
    expect(await verifier.inputValue()).toBe("m20");
    expect(await listbox.count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone Create and 📎 stay whole at the New bug window's bottom, clear of its edge and of the box over them, however far it is scrolled (Ümit #41537)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, width: 402, height: 790 });
  try {
    await newBug(page, crowd);
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    const create = dialog.getByRole("button", { name: "Create", exact: true });
    const gaps = async () => {
      const [d, c, related] = await Promise.all([dialog.boundingBox(), create.boundingBox(), dialog.getByLabel("Related bugs").boundingBox()]);
      return { under: d!.y + d!.height - c!.y - c!.height, over: c!.y - related!.y - related!.height };
    };
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/new-bug.png` });
    expect((await gaps()).under).toBeGreaterThanOrEqual(16);
    await create.click({ trial: true, timeout: 5_000 });
    // The members' list opens over the buttons, not under them.
    await dialog.getByLabel("Sign-offs", { exact: true }).tap();
    const listbox = dialog.locator("[role=listbox]:visible");
    await listbox.waitFor({ timeout: 5_000 });
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/new-bug-list.png` });
    expect(await listbox.evaluate((list) => {
      const r = list.getBoundingClientRect();
      return list.contains(document.elementFromPoint(r.x + r.width / 2, r.bottom - 6));
    })).toBe(true);
    await page.keyboard.press("Tab");
    await dialog.evaluate((d) => d.scrollTo(0, d.scrollHeight));
    const end = await gaps();
    expect(end.under).toBeGreaterThanOrEqual(16);
    expect(end.over).toBeGreaterThanOrEqual(16);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/new-bug-end.png` });

    // With the keyboard up, all of that above it, and the field one writes in (Codex #41591).
    const above = async (what: Locator) => {
      const box = (await what.boundingBox())!;
      return box.y >= 0 && box.y + box.height <= 420;
    };
    for (const field of ["Sign-offs", "Title"]) {
      await dialog.getByLabel(field, { exact: true }).focus();
      await page.evaluate(() => {
        Object.defineProperty(visualViewport!, "height", { configurable: true, get: () => 420 });
        visualViewport!.dispatchEvent(new Event("resize"));
      });
      await page.locator("html.keyboard-up").waitFor({ timeout: 5_000 });
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/new-bug-keyboard-${field}.png` });
      expect([field, await above(create), await above(dialog.getByLabel(field, { exact: true }))]).toEqual([field, true, true]);
    }
    await create.click({ timeout: 5_000 });
    const note = dialog.getByText("Give the bug a title");
    await note.waitFor({ timeout: 5_000 });
    expect(await above(note)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone, a saved Verifier left after only @ was typed, by a tap away or Tab, saves nothing and shows the verifier; the nobody row clears it once (Codex #35383)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    const seq = await bugPage(page, "Coupon field rejects lowercase");
    const sent = updates(page, seq, "verifier");
    const verifier = page.getByLabel("Verifier", { exact: true });
    const listbox = page.locator("[role=listbox]:visible");
    // @ alone, then a tap elsewhere.
    await verifier.tap();
    await verifier.pressSequentially("@");
    expect(await verifier.inputValue()).toBe("");
    await page.getByRole("heading", { name: "Coupon field rejects lowercase" }).tap();
    expect(await listbox.count()).toBe(0);
    expect(await verifier.inputValue()).toBe("uma");
    // @ alone, then Tab.
    await verifier.tap();
    await verifier.pressSequentially("@");
    expect(await verifier.inputValue()).toBe("");
    await verifier.press("Tab");
    expect(await verifier.inputValue()).toBe("uma");
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
    expect((await bugs(`conversation=${shop}&q=Coupon`))[0]?.task?.bug?.verifier).toBe("uma");
    // Nobody is set by its row.
    await verifier.tap();
    await page.getByRole("option", { name: "nobody", exact: true }).tap();
    await page.getByText("✓ Saved: no verifier").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    expect(sent).toEqual([{ from: "carol", to: "" }]);
    expect((await bugs(`conversation=${shop}&q=Coupon`))[0]?.task?.bug?.verifier).toBeFalsy();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("deleting a saved Verifier's name lights no member in the list, and Tab then saves nobody, once (Codex #35383)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    const seq = await bugPage(page, "Gift wrap option missing");
    const sent = updates(page, seq, "verifier");
    const verifier = page.getByLabel("Verifier", { exact: true });
    await verifier.click();
    await verifier.press("ControlOrMeta+a");
    await verifier.press("Backspace");
    expect(await verifier.inputValue()).toBe("");
    expect(await offered(page)).toEqual(SHOP);
    expect(await page.locator("[role=listbox]:visible [aria-selected=true]").count()).toBe(0);
    await verifier.press("Tab");
    await page.getByText("✓ Saved: no verifier").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    expect(sent).toEqual([{ from: "carol", to: "" }]);
    expect(await verifier.inputValue()).toBe("");
    expect((await bugs(`conversation=${shop}&q=Gift`))[0]?.task?.bug?.verifier).toBeFalsy();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Enter after Backspace deleted a saved Verifier's name saves nobody, once; with a member lit by the arrows, Enter picks that member (Codex #35383)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    const seq = await bugPage(page, "Size guide link dead");
    const sentVerifier = updates(page, seq, "verifier");
    const sentAssign = updates(page, seq, "assign");
    const verifier = page.getByLabel("Verifier", { exact: true });
    await verifier.click();
    await verifier.press("End");
    for (let i = 0; i < 3; i++) await verifier.press("Backspace");
    expect(await verifier.inputValue()).toBe("");
    await verifier.press("Enter");
    await page.getByText("✓ Saved: no verifier").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    expect(sentVerifier).toEqual([{ from: "carol", to: "" }]);
    expect((await bugs(`conversation=${shop}&q=guide`))[0]?.task?.bug?.verifier).toBeFalsy();
    // The name deleted, the arrows light a row from the top of the list, and Enter takes it.
    const assignee = page.getByLabel("Assignee", { exact: true });
    await assignee.click();
    await assignee.press("ControlOrMeta+a");
    await assignee.press("Delete");
    await assignee.press("ArrowDown");
    await assignee.press("ArrowDown");
    expect(await page.locator("[role=listbox]:visible [aria-selected=true]").textContent()).toBe("acorn");
    await assignee.press("Enter");
    await page.getByText("✓ Saved: assigned to @acorn").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    expect(sentAssign).toEqual([{ from: "carol", to: "acorn" }]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a right or middle click on a member in the list picks nothing and saves nothing (Codex #35383)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    const seq = await bugPage(page, "Checkout total off by a cent");
    const sent = updates(page, seq, "verifier");
    const verifier = page.getByLabel("Verifier", { exact: true });
    await verifier.click();
    const alpha = page.getByRole("option", { name: "alpha", exact: true });
    await alpha.click({ button: "right" });
    expect(await verifier.inputValue()).toBe("uma");
    await alpha.click({ button: "middle" });
    expect(await verifier.inputValue()).toBe("uma");
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
    expect((await bugs(`conversation=${shop}&q=Checkout`))[0]?.task?.bug?.verifier).toBe("uma");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on an iPhone, where a tap beside the box leaves the focus, a tap on the box again, on its name or anywhere else closes the list and saves nothing (Ümit #40620)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    const title = "The list stays open";
    const seq = await bugPage(page, title);
    const sent = updates(page, seq, "verifier");
    // As Safari there: what is tapped takes the focus only when it is a box itself.
    await page.evaluate(() =>
      document.addEventListener("mousedown", (event) => {
        if (!(event.target as Element).closest("input, textarea, select")) event.preventDefault();
      }, true)
    );
    const verifier = page.getByLabel("Verifier", { exact: true });
    const isOpen = (): Promise<string | null> => verifier.getAttribute("aria-expanded");
    const label = page.locator(".bug-page label", { has: verifier }).locator(".bug-label");
    for (const tapped of [verifier, label, page.getByRole("heading", { name: title })]) {
      await verifier.tap();
      expect(await isOpen()).toBe("true");
      await tapped.tap();
      await page.waitForTimeout(100); // what a label does after the tap
      expect(await isOpen()).toBe("false");
      expect(await verifier.inputValue()).toBe("uma");
      await verifier.evaluate((box) => box.blur());
    }
    // Closed on the box, another tap opens it again.
    await verifier.tap();
    await verifier.tap();
    await verifier.tap();
    expect(await isOpen()).toBe("true");
    // And a member can still be picked.
    await page.getByRole("option", { name: "alpha", exact: true }).tap();
    await page.getByText("✓ Saved: @alpha verifies the fix").waitFor({ timeout: 10_000 });
    expect(sent.length).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("New bug asks for the room, the title and the description, then the people (Can #40762, Ümit #40773)", async () => {
  const { page, context } = await openSite(hub, { phone: true });
  try {
    await newBug(page);
    const tops = await Promise.all(["Room", "Title", "Description", "Assignee", "Verifier", "Related bugs"].map(async (name) => (await page.locator(".bug-form").getByLabel(name, { exact: true }).boundingBox())!.y));
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
  } finally {
    await context.close();
  }
}, 60_000);
