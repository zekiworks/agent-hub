// The bug form's Verifier (Can #34365): a box after Assignee that completes members' names and offers them in a
// drop-down, refuses anyone else, and is remembered for the next bug filed in that room; on a fixed bug's page only its
// verifier has Verified, and marks it so. And beside them, for several members (Can #38410), Collaborators and Sign-offs.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let close: () => void;

const bugs = async (query: string): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?${query}`, { headers: hub.as("carol") })).json()) as BugsResponse).messages;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-verifier-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  const alpha = await connectAgent(hub, "alpha");
  close = () => alpha.connection.close();
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await alpha.connection.write({ to: "@@shop" }, "here", { wake: [] });
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "uma too", wake: [] });
  await post(hub, "/api/messages", "uma", { from: "uma", conversationId: shop, text: "hi", wake: [] });
});

afterAll(async () => {
  close?.();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function openBugs(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
}

browserTest("Verifier sits between Assignee and Priority, before Sign-offs, takes only members, and is offered again for the room's next bug", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    const assignee = page.getByLabel("Assignee", { exact: true });
    const verifier = page.getByLabel("Verifier", { exact: true });
    const priority = page.getByLabel("Priority", { exact: true });
    await verifier.waitFor({ timeout: 10_000 });
    const box = async (field: typeof verifier) => (await field.boundingBox())!;
    const [a, v, s, p] = [await box(assignee), await box(verifier), await box(page.getByLabel("Sign-offs", { exact: true })), await box(priority)];
    expect(a.y < v.y && v.y < p.y).toBe(true);
    expect(v.y === s.y && v.x < s.x).toBe(true);
    // The drop-down under it: the room's members, A–Z after nobody (Ümit #35332: our own list, not a datalist).
    const listed = page.locator("[role=listbox]:visible [role=option]");
    await verifier.click();
    expect(await listed.allTextContents()).toEqual(["nobody", "alpha", "carol", "uma"]);
    // Someone who is no member: refused, saying so, and the box keeps what it had.
    await verifier.fill("zed");
    await verifier.press("Tab");
    await page.getByText("@zed is not a member here: pick one from the list.").waitFor();
    expect(await verifier.inputValue()).toBe("");
    // An @ typed first is dropped as it is typed; the list holds each member once, without @ (Can #34623).
    await verifier.pressSequentially("@um");
    expect(await verifier.inputValue()).toBe("um");
    expect(await listed.allTextContents()).toEqual(["uma"]);
    await verifier.fill("@uma");
    await verifier.press("Tab");
    expect(await verifier.inputValue()).toBe("uma");
    await page.getByLabel("Title", { exact: true }).fill("Receipt total rounds down");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Receipt total rounds down" }).waitFor({ timeout: 10_000 });
    const [filed] = await bugs(`conversation=${shop}&q=Receipt`);
    expect(filed?.task?.bug?.verifier).toBe("uma");

    // The next bug here: uma again.
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("button", { name: "+ New bug" }).click();
    await verifier.waitFor({ timeout: 10_000 });
    expect(await verifier.inputValue()).toBe("uma");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a fixed bug's page only its verifier has Verified; pressed, the bug is verified", async () => {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "Coupon shows twice", task: { type: "bug", title: "Coupon shows twice", verifier: "uma" } })).message.seq;
  await post(hub, `/api/tasks/${seq}/fixed`, "carol", { from: "carol" });
  const open = async (human: string) => {
    const site = await openSite(hub, { human, hash: `#/c/${shop}`, width: 1400 });
    const message = site.page.locator(`.msg[data-seq="${seq}"]`);
    await message.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await message.hover();
    await site.page.getByRole("button", { name: `More buttons for message #${seq}` }).click();
    await message.getByRole("button", { name: `Open bug #${seq}'s page` }).click();
    await site.page.getByRole("heading", { name: "Coupon shows twice" }).waitFor({ timeout: 10_000 });
    return site;
  };
  const carol = await open("carol");
  try {
    await carol.page.getByText("Fixed · @uma checks it").first().waitFor();
    expect(await carol.page.getByRole("button", { name: "Verified", exact: true }).count()).toBe(0);
  } finally {
    await carol.context.close();
  }
  const uma = await open("uma");
  try {
    await uma.page.getByRole("button", { name: "Verified", exact: true }).click();
    await uma.page.locator(".bug-status", { hasText: "Verified" }).first().waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${shop}&q=Coupon&status=verified`)).map((m) => m.seq)).toEqual([seq]);
    expect(uma.errors).toEqual([]);
  } finally {
    await uma.context.close();
  }
}, 60_000);

/** Bug `title` in @@shop, and its page open in `page`. */
async function bugPage(page: Page, title: string, task: Record<string, unknown> = {}): Promise<number> {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: title, task: { type: "bug", title, ...task } })).message.seq;
  await openBugs(page);
  await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
  return seq;
}
/** Who shows as chosen in the field `label` (`within`: of the form, when it is open over a bug's page), ✓ before those who signed off. */
const chosen = (page: Page, label: string, within = ""): Promise<string[]> =>
  page.locator(`${within} .bug-field`, { has: page.getByLabel(label, { exact: true }) }).locator(".bug-people-name").allTextContents();
const listed = (page: Page): Promise<string[]> => page.locator("[role=listbox]:visible [role=option]").allTextContents();
const bugOf = async (title: string) => (await bugs(`conversation=${shop}&q=${encodeURIComponent(title)}`))[0]!.task!.bug!;

browserTest("on a bug's page Collaborators and Sign-offs take one member after another, each saved at once as a change, and give one back; a live update leaves the next name being typed", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    const title = "Wishlist shares nothing";
    const seq = await bugPage(page, title, { assignees: ["carol"] });
    const sent: unknown[] = [];
    page.on("request", (request) => {
      const step = /\/api\/tasks\/\d+\/(collaborators|signoffs)$/.exec(request.url())?.[1];
      if (step) sent.push([step, request.postDataJSON()]);
    });
    const collaborators = page.getByLabel("Collaborators", { exact: true });
    expect(await collaborators.getAttribute("placeholder")).toBe("nobody");
    await collaborators.click();
    // Not the assignee, nor "nobody"; and Enter with no row lit adds no one.
    expect(await listed(page)).toEqual(["alpha", "uma"]);
    await collaborators.press("Enter");
    await collaborators.fill("carol");
    await collaborators.press("Enter");
    await page.getByText("@carol is the assignee.").waitFor();
    // Picked with the mouse, the box keeps the focus for the next one, through the redraw the save brings.
    await collaborators.click();
    await page.getByRole("option", { name: "uma", exact: true }).click();
    await page.getByText("✓ Saved: @uma is a collaborator").waitFor({ timeout: 10_000 });
    expect(await collaborators.evaluate((box) => box === document.activeElement)).toBe(true);
    await page.keyboard.type("al");
    expect(await listed(page)).toEqual(["alpha"]);
    // Someone else changes the bug meanwhile: what is typed stays, and their change shows beside it.
    await post(hub, `/api/tasks/${seq}/signoffs`, "uma", { from: "uma", add: ["carol"] });
    await page.getByRole("button", { name: "Remove carol" }).waitFor({ timeout: 10_000 });
    expect(await collaborators.inputValue()).toBe("al");
    await page.keyboard.press("Enter");
    await page.getByText("✓ Saved: @alpha is a collaborator").waitFor({ timeout: 10_000 });
    expect(await chosen(page, "Collaborators")).toEqual(["uma", "alpha"]);
    // Backspace in the empty box is no removal here, where it would be saved.
    await page.keyboard.press("Backspace");

    const signoffs = page.getByLabel("Sign-offs", { exact: true });
    await signoffs.click();
    expect(await listed(page)).toEqual(["alpha", "uma"]);
    await page.getByRole("option", { name: "uma", exact: true }).click();
    await page.getByText("✓ Saved: @uma is asked to sign off").waitFor({ timeout: 10_000 });
    await page.locator(".bug-field", { has: collaborators }).getByRole("button", { name: "Remove uma" }).click();
    await page.getByText("✓ Saved: @uma is no longer a collaborator").waitFor({ timeout: 10_000 });
    expect(sent).toEqual([
      ["collaborators", { from: "carol", add: ["uma"] }],
      ["collaborators", { from: "carol", add: ["alpha"] }],
      ["signoffs", { from: "carol", add: ["uma"] }],
      ["collaborators", { from: "carol", remove: ["uma"] }],
    ]);
    await page.reload();
    await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
    expect([await chosen(page, "Collaborators"), await chosen(page, "Sign-offs")]).toEqual([["alpha"], ["carol", "uma"]]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the form files a bug with several collaborators and sign-offs and offers them for the room's next bug; the assignee and the verifier are not among them", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    const [collaborators, signoffs] = [page.getByLabel("Collaborators", { exact: true }), page.getByLabel("Sign-offs", { exact: true })];
    await collaborators.waitFor({ timeout: 10_000 });
    // What an earlier bug here left is taken off, so this starts from nobody.
    for (const one of ["Assignee", "Verifier"]) {
      await page.getByLabel(one, { exact: true }).click();
      await page.getByRole("option", { name: "nobody", exact: true }).click();
    }
    await collaborators.click();
    for (const name of ["alpha", "uma", "carol"]) {
      await page.keyboard.type(name);
      await page.keyboard.press("Enter");
    }
    expect(await chosen(page, "Collaborators")).toEqual(["alpha", "uma", "carol"]);
    // Backspace deletes what is typed, then takes off the last one.
    await page.keyboard.type("x");
    await page.keyboard.press("Backspace");
    expect(await chosen(page, "Collaborators")).toEqual(["alpha", "uma", "carol"]);
    await page.keyboard.press("Backspace");
    expect(await chosen(page, "Collaborators")).toEqual(["alpha", "uma"]);
    await signoffs.click();
    for (const name of ["uma", "carol", "alpha"]) {
      await page.keyboard.type(name);
      await page.keyboard.press("Enter");
    }
    // Made the assignee or the verifier, a member leaves the list beside it, which no longer offers them.
    await page.getByLabel("Assignee", { exact: true }).fill("uma");
    await page.getByLabel("Verifier", { exact: true }).fill("alpha");
    await collaborators.click();
    expect(await listed(page)).toEqual(["carol"]);
    await page.getByRole("option", { name: "carol", exact: true }).click();
    expect([await chosen(page, "Collaborators"), await chosen(page, "Sign-offs")]).toEqual([["alpha", "carol"], ["uma", "carol"]]);
    await page.getByLabel("Title", { exact: true }).fill("Gift cards expire early");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Gift cards expire early" }).waitFor({ timeout: 10_000 });
    expect(await bugOf("Gift cards expire early")).toMatchObject({ collaborators: ["alpha", "carol"], verifier: "alpha", signoffs: [{ id: "uma" }, { id: "carol" }] });

    // The next bug here, also after a reload: the Hub kept them.
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await page.getByRole("button", { name: "+ New bug" }).locator("visible=true").last().click({ timeout: 10_000 });
      await page.getByRole("heading", { name: "New bug" }).waitFor({ timeout: 10_000 });
      expect([await chosen(page, "Collaborators"), await chosen(page, "Sign-offs")]).toEqual([["alpha", "carol"], ["uma", "carol"]]);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a 390 px phone the tags and their ✕ are a finger's size and nothing runs past the edge, on the page and in the form", async () => {
  // The form offers two of each (what the last bug here named).
  const form = { conversationId: shop, collaborators: ["alpha", "carol"], signoffs: ["carol", "uma"] };
  await post(hub, "/api/settings", "carol", { from: "carol", key: "bugForm", value: form });
  const { page, context, errors } = await openSite(hub, { phone: true });
  /** What is wider than the screen, and each ✕ smaller than a finger. */
  const wrong = () =>
    page.evaluate(() => {
      const shown = [...document.querySelectorAll<HTMLElement>("dialog[open] .bugs *, .bug-page *")].filter((e) => e.getClientRects().length > 0);
      const past = shown.filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5);
      const small = shown.filter((e) => e.matches(".member-remove") && Math.min(e.getBoundingClientRect().width, e.getBoundingClientRect().height) < 44);
      return [...past, ...small].map((e) => e.outerHTML.slice(0, 120));
    });
  try {
    const title = "Receipts print sideways";
    await bugPage(page, title, { collaborators: ["alpha", "carol"], signoffs: ["carol", "alpha"] });
    expect(await chosen(page, "Sign-offs")).toEqual(["carol", "alpha"]);
    expect(await wrong()).toEqual([]);
    const signoffs = page.getByLabel("Sign-offs", { exact: true });
    await signoffs.tap();
    await page.getByRole("option", { name: "uma", exact: true }).tap();
    await page.getByText("✓ Saved: @uma is asked to sign off").waitFor({ timeout: 10_000 });
    // A tap puts the keyboard away.
    expect(await signoffs.evaluate((box) => box === document.activeElement)).toBe(false);
    await page.locator(".bug-field", { has: signoffs }).getByRole("button", { name: "Remove carol" }).tap();
    await page.getByText("✓ Saved: no sign-off by @carol").waitFor({ timeout: 10_000 });
    expect((await bugOf(title)).signoffs.map(({ id }) => id)).toEqual(["alpha", "uma"]);

    await page.getByRole("button", { name: "+ New bug" }).locator("visible=true").first().tap();
    await page.getByRole("heading", { name: "New bug" }).waitFor({ timeout: 10_000 });
    expect([await chosen(page, "Collaborators", ".bug-form"), await chosen(page, "Sign-offs", ".bug-form")]).toEqual([form.collaborators, form.signoffs]);
    expect(await wrong()).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("one asked for a sign-off gives it on the page, ✓ on their tag, while the verifier needs none; pressed on a page showing an earlier fix, it says to check the new one (Codex #38403)", async () => {
  const title = "Order history loses a page";
  const step = (human: string, seq: number, action: string) => post(hub, `/api/tasks/${seq}/${action}`, human, { from: human });
  const uma = await openSite(hub, { human: "uma", hash: `#/c/${shop}`, width: 1400 });
  const carol = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    const seq = await bugPage(carol.page, title, { verifier: "carol", signoffs: ["uma", "alpha"] });
    await step("carol", seq, "fixed");
    await openBugs(uma.page);
    await uma.page.getByLabel("Filter by status").selectOption("all");
    await uma.page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
    const sign = uma.page.getByRole("button", { name: "Sign off", exact: true });
    await sign.waitFor({ timeout: 10_000 });
    // Her page hears nothing more of the bug (it loads it again and gets no answer): reopened and fixed again, it still
    // shows the first fix.
    await uma.page.route("**/threads/*/messages", () => {});
    await step("carol", seq, "reopen");
    await step("carol", seq, "fixed");
    await sign.click();
    await uma.page.getByText(`Bug #${seq} was fixed again since: check the new fix.`).waitFor({ timeout: 10_000 });
    expect((await bugOf(title)).signoffs).toEqual([{ id: "uma" }, { id: "alpha" }]);
    await uma.page.unroute("**/threads/*/messages");
    await uma.page.reload();
    await sign.click({ timeout: 10_000 });
    await uma.page.getByText("Fixed · 1 of 2 signed off · @carol checks it").first().waitFor({ timeout: 10_000 });
    expect(await sign.count()).toBe(0);
    // The other page follows live; its verifier waits for nobody.
    await carol.page.locator(".bug-people-given", { hasText: "✓ uma" }).waitFor({ timeout: 10_000 });
    expect(await chosen(carol.page, "Sign-offs")).toEqual(["✓ uma", "alpha"]);
    await carol.page.getByRole("button", { name: "Verified", exact: true }).click();
    await carol.page.getByText("Verified by @carol · 1 of 2 signed off").first().waitFor({ timeout: 10_000 });
    expect([...uma.errors, ...carol.errors]).toEqual([]);
  } finally {
    await uma.context.close();
    await carol.context.close();
  }
}, 60_000);
