// Related bugs on a bug's page (Ümit #35344): under its fields, each related bug as "#M title · status" opening it, a ×
// that unlinks it from both, and "Add a related bug: number or words" with Add (Enter too); one the viewer cannot read shows only
// its number. A bug may be a part of a bigger bug instead (Ümit #35348), or block another (Can #35720): the Add box's
// "That bug is" says what the other bug is to this one (Related, Parent, Child, Blocker, Blocked), and both pages show it.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugFields, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let vault: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-related-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url, bugNudgeMinutes: 0 });
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "uma too", wake: [] });
  await post(hub, "/api/messages", "uma", { from: "uma", conversationId: shop, text: "hi", wake: [] });
  // A project only uma is in: carol cannot read its bugs.
  vault = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@vault", text: "the vault" })).conversation.id;
  await post(hub, `/api/conversations/${vault}/project`, "uma", { from: "uma", visibility: "private" });
});

afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const fileBug = async (title: string, who = "carol", where = shop): Promise<number> =>
  (await post<PostMessageResponse>(hub, "/api/messages", who, { from: who, conversationId: where, text: title, task: { type: "bug", title } })).message.seq;
const fields = async (seq: number): Promise<BugFields> =>
  ((await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") })).json()) as { message: Message }).message.task!.bug!;

async function openBug(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.getByRole("button", { name: new RegExp(title) }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
}

browserTest("a related bug added with Enter shows on both bug pages as a link to it, and × unlinks it from both (Ümit #35344)", async () => {
  const cart = await fileBug("Cart total wrong");
  const receipt = await fileBug("Receipt total wrong");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Cart total wrong");
    const related = page.getByRole("list", { name: "Related bugs" });
    await page.getByLabel("Add a related bug: number or words").fill(String(receipt));
    await page.getByLabel("Add a related bug: number or words").press("Enter");
    await related.getByRole("button", { name: `#${receipt} Receipt total wrong · Open` }).waitFor({ timeout: 10_000 });
    expect((await fields(receipt)).related).toEqual([cart]);

    // The link opens the other bug, whose page lists this one.
    await related.getByRole("button", { name: `#${receipt} Receipt total wrong · Open` }).click();
    await page.getByRole("heading", { name: "Receipt total wrong" }).waitFor({ timeout: 10_000 });
    await related.getByRole("button", { name: `#${cart} Cart total wrong · Open` }).waitFor({ timeout: 10_000 });

    await page.getByRole("button", { name: `Unlink bug #${cart}` }).click();
    await page.locator(".bug-links", { hasText: "Related bugs" }).getByText("none", { exact: true }).waitFor({ timeout: 10_000 });
    expect([(await fields(cart)).related, (await fields(receipt)).related]).toEqual([[], []]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a related bug in a room the viewer cannot read shows as its number with (no access), without its title (Ümit #35344)", async () => {
  const login = await fileBug("Login slow");
  const hidden = await fileBug("Vault login slow", "uma", vault);
  await post(hub, `/api/tasks/${login}/related`, "uma", { from: "uma", add: hidden });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Login slow");
    const related = page.getByRole("list", { name: "Related bugs" });
    await related.getByText(`#${hidden} (no access)`, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await related.getByRole("button", { name: new RegExp(`^#${hidden}`) }).count()).toBe(0);
    expect(await page.getByText("Vault login slow").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Add with Parent makes the bug a part of a bigger bug: the part shows its Parent, the bigger bug lists it in Children (Ümit #35348, Can #35720)", async () => {
  const piece = await fileBug("Dark mode buttons");
  const whole = await fileBug("Dark mode everywhere");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Dark mode buttons");
    await page.getByLabel("Add a related bug: number or words").fill(`#${whole}`);
    await page.getByLabel("That bug is").selectOption({ label: "Bigger bug (parent)" });
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const partOf = page.getByRole("list", { name: "Part of (parent)" });
    await partOf.getByRole("button", { name: `#${whole} Dark mode everywhere · Open` }).waitFor({ timeout: 10_000 });
    expect((await fields(piece)).partOf).toBe(whole);

    await partOf.getByRole("button", { name: `#${whole} Dark mode everywhere · Open` }).click();
    await page.getByRole("heading", { name: "Dark mode everywhere" }).waitFor({ timeout: 10_000 });
    const parts = page.getByRole("list", { name: "Its parts (children)" });
    await parts.getByRole("button", { name: `#${piece} Dark mode buttons · Open` }).waitFor({ timeout: 10_000 });
    await parts.getByRole("button", { name: `Unlink bug #${piece}` }).click();
    await parts.waitFor({ state: "detached", timeout: 10_000 });
    expect((await fields(piece)).partOf).toBeUndefined();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a related bug's line follows it: fixed by another person it shows Fixed, and once the viewer may no longer read it, its number with (no access) (Codex #35409)", async () => {
  // An open project carol is not in: she reads its bugs, and sees them in her list of every bug.
  const lab = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@lab", text: "the lab" })).conversation.id;
  const office = await fileBug("Office printer jams");
  const printer = await fileBug("Lab printer jams", "uma", lab);
  await post(hub, `/api/tasks/${office}/related`, "uma", { from: "uma", add: printer });
  const { page, context, errors } = await openSite(hub, { hash: "#/c/all", width: 1400 });
  try {
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    // Opened from that list, which has the related bug too.
    await page.getByRole("button", { name: /Lab printer jams/ }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /Office printer jams/ }).click({ timeout: 10_000 });
    await page.getByRole("heading", { name: "Office printer jams" }).waitFor({ timeout: 10_000 });
    const related = page.getByRole("list", { name: "Related bugs" });
    await related.getByRole("button", { name: `#${printer} Lab printer jams · Open` }).waitFor({ timeout: 10_000 });

    await post(hub, `/api/tasks/${printer}/fixed`, "uma", { from: "uma" });
    await related.getByRole("button", { name: `#${printer} Lab printer jams · Fixed` }).waitFor({ timeout: 10_000 });

    await post(hub, `/api/conversations/${lab}/project`, "uma", { from: "uma", visibility: "private" });
    await related.getByText(`#${printer} (no access)`, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByText("Lab printer jams").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a related bug still being fetched for the first time when the viewer may no longer read it ends as its number with (no access), never its title (Codex #35452)", async () => {
  const annex = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@annex", text: "the annex" })).conversation.id;
  const desk = await fileBug("Desk lamp flickers");
  const lamp = await fileBug("Annex lamp flickers", "uma", annex);
  await post(hub, `/api/tasks/${desk}/related`, "uma", { from: "uma", add: lamp });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    // Its first fetch, answered as carol could read it then, arrives only once she may no longer read it.
    const asked = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let first = true;
    await page.route(
      (url) => url.pathname === `/api/messages/${lamp}`,
      async (route) => {
        if (!first) return route.continue();
        first = false;
        const response = await route.fetch();
        asked.resolve();
        await held.promise;
        await route.fulfill({ response });
      }
    );
    await openBug(page, "Desk lamp flickers");
    await asked.promise;
    // The page has heard that who reads what changed once it loads its state again.
    const heard = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/state", { timeout: 10_000 });
    await post(hub, `/api/conversations/${annex}/project`, "uma", { from: "uma", visibility: "private" });
    await heard;
    held.resolve();
    const related = page.getByRole("list", { name: "Related bugs" });
    await related.getByText(`#${lamp} (no access)`, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByText("Annex lamp flickers").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("That bug is offers Related, Parent, Child, Blocker and Blocked: each picked shows the other bug under its heading here and this bug under the matching one on the other's page; another kind between the two replaces it (Can #35720)", async () => {
  const revamp = await fileBug("Search revamp");
  const [parent, child, blocker, blocked] = [await fileBug("Search everywhere"), await fileBug("Search filters"), await fileBug("Search index down"), await fileBug("Search analytics")];
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Search revamp");
    expect(await page.getByLabel("That bug is").locator("option").allTextContents()).toEqual(["Related", "Bigger bug (parent)", "Part of this (child)", "Fix first (blocker)", "Waits for this (blocked)"]);
    const picked = [
      [parent, "Search everywhere", "Bigger bug (parent)", "Part of (parent)", "Its parts (children)"],
      [child, "Search filters", "Part of this (child)", "Its parts (children)", "Part of (parent)"],
      [blocker, "Search index down", "Fix first (blocker)", "Blocked by", "Blocks"],
      [blocked, "Search analytics", "Waits for this (blocked)", "Blocks", "Blocked by"],
    ] as const;
    for (const [other, title, kind, here] of picked) {
      await page.getByLabel("Add a related bug: number or words").fill(String(other));
      await page.getByLabel("That bug is").selectOption({ label: kind });
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByRole("list", { name: here }).getByRole("button", { name: `#${other} ${title} · Open` }).waitFor({ timeout: 10_000 });
    }
    expect(await fields(revamp)).toMatchObject({ related: [], partOf: parent, parts: [child], blockedBy: [blocker], blocks: [blocked] });

    // Each other bug's page lists this one under the heading that says what it is to that bug.
    for (const [other, title, , here, there] of picked) {
      await page.getByRole("list", { name: here }).getByRole("button", { name: `#${other} ${title} · Open` }).click();
      await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
      await page.getByRole("list", { name: there }).getByRole("button", { name: `#${revamp} Search revamp · Open` }).click({ timeout: 10_000 });
      await page.getByRole("heading", { name: "Search revamp" }).waitFor({ timeout: 10_000 });
    }

    // Two bugs have one link: the blocker added as Related is no longer a blocker.
    await page.getByLabel("Add a related bug: number or words").fill(String(blocker));
    await page.getByLabel("That bug is").selectOption({ label: "Related" });
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("list", { name: "Related bugs" }).getByRole("button", { name: `#${blocker} Search index down · Open` }).waitFor({ timeout: 10_000 });
    await page.getByRole("list", { name: "Blocked by" }).waitFor({ state: "detached", timeout: 10_000 });
    expect(await fields(revamp)).toMatchObject({ related: [blocker], blockedBy: [] });
    expect(await fields(blocker)).toMatchObject({ related: [revamp], blocks: [] });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/** The New bug form, its Related bugs box, and the list open under it. */
async function newBugForm(page: Page) {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.getByRole("button", { name: "+ New bug" }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.getByRole("heading", { name: "New bug" }).waitFor({ timeout: 10_000 });
  const form = page.locator(".bug-form");
  await form.getByLabel("Room", { exact: true }).selectOption(shop);
  return {
    form,
    box: form.getByLabel("Related bugs", { exact: true }),
    rows: form.locator("[role=listbox]:visible [role=option]"),
    list: form.locator("[role=listbox]:visible"),
    /** The lit row: there once the list shows what the typed words find. */
    lit: form.locator("[role=listbox]:visible [aria-selected=true]"),
    picked: form.getByRole("list", { name: "Bugs it will be linked with" }).getByRole("listitem"),
    create: form.getByRole("button", { name: "Create", exact: true }),
  };
}

const bugsTitled = async (title: string, where = shop): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?conversation=${where}&q=${encodeURIComponent(title)}`, { headers: hub.as("carol") })).json()) as { messages: Message[] }).messages.filter((m) => m.threadTitle === title);

browserTest("the New bug form finds related bugs by words, picked with the keyboard and kept with what each is to the new bug; Create links them, and the next form starts with none (Can #38494)", async () => {
  const kettle = await fileBug("Kettle whistles twice");
  const closed = await fileBug("Kettle lid rattles");
  await post(hub, `/api/tasks/${closed}/fixed`, "carol", { from: "carol" });
  const toaster = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "Crumbs collect under the grill", task: { type: "bug", title: "Toaster smells" } })).message.seq;
  const [oldParent, parent] = [await fileBug("Kitchen epic one"), await fileBug("Kitchen epic two")];
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1280 });
  try {
    const { form, box, rows, list, lit, picked, create } = await newBugForm(page);
    await form.getByLabel("Title", { exact: true }).fill("Breakfast is late");
    // Closed bugs too, after the open ones; status and room on each.
    await box.pressSequentially("kettle");
    await lit.waitFor({ timeout: 10_000 });
    expect(await rows.locator(".forward-label").allTextContents()).toEqual([`#${kettle} Kettle whistles twice`, `#${closed} Kettle lid rattles`]);
    expect(await rows.locator(".forward-hint").allTextContents()).toEqual(["Open · @@shop", "Fixed · @@shop"]);
    await box.press("ArrowDown");
    expect(await lit.locator(".forward-label").textContent()).toBe(`#${closed} Kettle lid rattles`);
    await box.fill("");
    await box.pressSequentially("whistles");
    await lit.waitFor({ timeout: 10_000 });
    await box.press("Enter");
    await picked.getByText(`#${kettle} Kettle whistles twice · Open`).waitFor({ timeout: 10_000 });
    expect(await box.inputValue()).toBe("");
    // An Enter too many files nothing.
    await box.press("Enter");
    // Two words out of order from the description, as a Blocker.
    await form.getByLabel("That bug is", { exact: true }).selectOption({ label: "Fix first (blocker)" });
    await box.pressSequentially("grill crumbs");
    await lit.waitFor({ timeout: 10_000 });
    expect(await rows.locator(".forward-label").allTextContents()).toEqual([`#${toaster} Toaster smells`]);
    await box.press("Enter");
    await picked.nth(1).waitFor({ timeout: 10_000 });
    // One picked already is not offered again; Escape closes the list and not the form; nothing found says so.
    await box.pressSequentially("kettle");
    await lit.waitFor({ timeout: 10_000 });
    expect(await rows.locator(".forward-label").allTextContents()).toEqual([`#${closed} Kettle lid rattles`]);
    await box.press("Escape");
    expect([await list.count(), await box.inputValue(), await form.count()]).toEqual([0, "kettle", 1]);
    await box.fill("zeppelin");
    await list.getByText("No bug matches.", { exact: true }).waitFor({ timeout: 10_000 });
    // Words left unpicked stop Create.
    await create.click();
    await form.getByText("Pick a bug from the list, or clear the box.").waitFor({ timeout: 10_000 });
    expect(await bugsTitled("Breakfast is late")).toEqual([]);
    // A number lists that bug, and Enter takes it; one parent, the last one.
    for (const seq of [oldParent, parent]) {
      await form.getByLabel("That bug is", { exact: true }).selectOption({ label: "Bigger bug (parent)" });
      await box.fill(`#${seq}`);
      await rows.getByText(`#${seq} Kitchen epic`).waitFor({ timeout: 10_000 });
      await box.press("Enter");
      await picked.getByText(`#${seq} Kitchen epic`).waitFor({ timeout: 10_000 });
    }
    expect(await picked.getByText("Kitchen epic one").count()).toBe(0);
    // One removed, one changed to a Child, and a number left in the box.
    await form.getByRole("button", { name: `Do not link bug #${parent}` }).click();
    await form.getByLabel(`What #${kettle} is to this bug`).selectOption({ label: "Part of this (child)" });
    await box.fill(String(closed));
    await create.click();
    await page.getByRole("heading", { name: "Breakfast is late" }).waitFor({ timeout: 10_000 });
    const [filed] = await bugsTitled("Breakfast is late");
    expect(await fields(filed!.seq)).toMatchObject({ related: [closed], parts: [kettle], blockedBy: [toaster], blocks: [] });
    expect((await fields(filed!.seq)).partOf).toBeUndefined();
    await page.getByRole("list", { name: "Blocked by" }).getByRole("button", { name: `#${toaster} Toaster smells · Open` }).click({ timeout: 10_000 });
    await page.getByRole("heading", { name: "Toaster smells" }).waitFor({ timeout: 10_000 });
    await page.getByRole("list", { name: "Blocks" }).getByRole("button", { name: `#${filed!.seq} Breakfast is late · Open` }).waitFor({ timeout: 10_000 });
    // Not remembered for the next bug.
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("button", { name: "+ New bug" }).click();
    await page.getByRole("heading", { name: "New bug" }).waitFor({ timeout: 10_000 });
    expect([await picked.count(), await box.inputValue()]).toEqual([0, ""]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a 390 px phone a tap picks a related bug in the New bug form, a bug the filer cannot read is never offered, and a redraw keeps the picks (Can #38494)", async () => {
  const lamp = await fileBug("Porch lamp buzzes");
  const hidden = await fileBug("Secret porch lamp", "uma", vault);
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    const { form, box, rows, list, lit, picked } = await newBugForm(page);
    await box.tap();
    await box.pressSequentially("porch");
    await lit.waitFor({ timeout: 10_000 });
    expect(await rows.locator(".forward-label").allTextContents()).toEqual([`#${lamp} Porch lamp buzzes`]);
    const edges = (await list.boundingBox())!;
    expect(edges.x >= 0 && edges.x + edges.width <= 390).toBe(true);
    await rows.first().tap();
    await picked.getByText(`#${lamp} Porch lamp buzzes · Open`).waitFor({ timeout: 10_000 });
    expect([await list.count(), await box.inputValue()]).toEqual([0, ""]);
    await box.fill(String(hidden));
    await list.getByText("No bug matches.", { exact: true }).waitFor({ timeout: 10_000 });
    // The pane drawn again as that bug changes: its line follows, and nothing in the form is lost.
    await form.getByLabel("Title", { exact: true }).fill("Doorbell too");
    await post(hub, `/api/tasks/${lamp}/fixed`, "uma", { from: "uma" });
    await picked.getByText(`#${lamp} Porch lamp buzzes · Fixed`).waitFor({ timeout: 10_000 });
    expect([await form.getByLabel("Title", { exact: true }).inputValue(), await box.inputValue()]).toEqual(["Doorbell too", String(hidden)]);
    expect(await page.getByText("Secret porch lamp").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a link refused when the new bug is created leaves it filed once, its other links made, and its page says which failed and why, also with the connection gone for the rest (Can #38494)", async () => {
  const good = await fileBug("Gutter leaks");
  const lost = await fileBug("Gutter blocked by leaves");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1280 });
  try {
    const { form, box, picked, create } = await newBugForm(page);
    await form.getByLabel("Title", { exact: true }).fill("Roof drips");
    await box.fill(String(lost));
    await box.press("Enter");
    await picked.getByText("Gutter blocked by leaves").waitFor({ timeout: 10_000 });
    await box.fill(String(good));
    await box.press("Enter");
    await picked.getByText("Gutter leaks").waitFor({ timeout: 10_000 });
    // Deleted after it was picked; the settings cannot be kept either.
    await post(hub, `/api/messages/${lost}/delete`, "carol", { from: "carol" });
    await page.route("**/api/settings", (route) => route.abort());
    await create.click();
    await page.getByRole("heading", { name: "Roof drips" }).waitFor({ timeout: 10_000 });
    await page.getByText(`Not linked with #${lost} (Related): There is no bug #${lost}`).waitFor({ timeout: 10_000 });
    const filed = await bugsTitled("Roof drips");
    expect(filed.length).toBe(1);
    expect((await fields(filed[0]!.seq)).related).toEqual([good]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Create freezes the New bug form until the bug is filed and linked: one bug, in the room and with the links it had (Codex #38603)", async () => {
  const other = await fileBug("Ledger rounds down");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  let release = (): void => {};
  try {
    const { form, box: find, picked, create } = await newBugForm(page);
    await form.getByLabel("Title", { exact: true }).fill("Ledger rounds twice");
    await find.fill(String(other));
    await find.press("Enter");
    await picked.filter({ hasText: "Ledger rounds down" }).waitFor({ timeout: 10_000 });
    const held = new Promise<void>((done) => (release = done));
    let linking = (): void => {};
    const asked = new Promise<void>((done) => (linking = done));
    await page.route("**/api/tasks/*/related", async (route) => {
      linking();
      await held;
      await route.continue();
    });
    await create.click();
    await asked;
    // As a click or a key would, had the form taken any.
    const state = await page.evaluate(() => {
      const form = document.querySelector<HTMLFormElement>(".bug-form:has(.bug-picked)")!;
      const at = (el: Element): boolean => {
        const r = el.getBoundingClientRect();
        return form.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      };
      const room = form.querySelector("select")!;
      room.focus();
      return [form.inert, at(room), at(form.querySelector(".bug-picked select")!), document.activeElement === room];
    });
    expect(state).toEqual([true, false, false, false]);
    release();
    await page.getByRole("heading", { name: "Ledger rounds twice" }).waitFor({ timeout: 10_000 });
    const filed = await bugsTitled("Ledger rounds twice");
    expect(filed.map((message) => message.task!.bug!.related)).toEqual([[other]]);
    expect(errors).toEqual([]);
  } finally {
    release();
    await context.close();
  }
}, 60_000);

browserTest("typing in the bug box takes the rows of the last search away at once, so no old bug is picked; a press lost after the box was left closes the list (Codex #38603)", async () => {
  await fileBug("Quince label torn");
  const plum = await fileBug("Plum label torn");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  let release = (): void => {};
  try {
    const { box: find, picked } = await newBugForm(page);
    const rows = page.locator(".bug-link-choices .forward-choice");
    await find.fill("quince label");
    await rows.filter({ hasText: "Quince label torn" }).waitFor({ timeout: 10_000 });
    const held = new Promise<void>((done) => (release = done));
    await page.route(/\/api\/bugs\?.*plum/, async (route) => {
      await held;
      await route.continue();
    });
    await find.fill("plum label");
    expect(await rows.count()).toBe(0);
    await find.press("ArrowDown");
    await find.press("Enter");
    expect(await picked.count()).toBe(0);
    release();
    await rows.filter({ hasText: "Plum label torn" }).waitFor({ timeout: 10_000 });
    // The box left while a row is pressed, then the press lost to a scroll.
    await rows.first().dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "touch" });
    await find.blur();
    expect(await rows.count()).toBe(1);
    await rows.first().dispatchEvent("pointercancel", { isPrimary: true, pointerType: "touch" });
    expect(await rows.count()).toBe(0);
    expect(await picked.count()).toBe(0);
    await find.fill("plum label");
    await rows.filter({ hasText: `#${plum}` }).click();
    await picked.filter({ hasText: "Plum label torn" }).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    release();
    await context.close();
  }
}, 60_000);

browserTest("on a bug's page the box finds by words too: a pick waits in the box for That bug is and Add, leaving out the bug itself and those linked; an older search's late answer is not shown (Can #38494)", async () => {
  const fence = await fileBug("Fence paint peels");
  const gate = await fileBug("Fence gate sticks");
  const post1 = await fileBug("Fence post leans");
  await post(hub, `/api/tasks/${fence}/related`, "carol", { from: "carol", add: gate });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    await page.locator(".bug-title", { hasText: "Fence paint peels" }).click({ timeout: 10_000 });
    await page.getByRole("heading", { name: "Fence paint peels" }).waitFor({ timeout: 10_000 });
    const box = page.getByLabel("Add a related bug: number or words");
    const rows = page.locator("[role=listbox]:visible [role=option]");
    const lit = page.locator("[role=listbox]:visible [aria-selected=true]");
    const late = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    await page.route((url) => url.pathname === "/api/bugs" && url.searchParams.get("q") === "gutter", async (route) => {
      const response = await route.fetch();
      asked.resolve();
      await late.promise;
      await route.fulfill({ response });
      answered.resolve();
    });
    await box.fill("gutter");
    await asked.promise;
    await box.fill("leans fence");
    await lit.waitFor({ timeout: 10_000 });
    late.resolve();
    await answered.promise;
    await page.waitForTimeout(200);
    expect(await rows.locator(".forward-label").allTextContents()).toEqual([`#${post1} Fence post leans`]);
    await box.fill("fence");
    await lit.waitFor({ timeout: 10_000 });
    expect(await rows.locator(".forward-label").allTextContents()).toEqual([`#${post1} Fence post leans`]);
    await rows.first().click();
    expect(await box.inputValue()).toBe(`#${post1} Fence post leans`);
    expect((await fields(fence)).related).toEqual([gate]);
    await page.getByLabel("That bug is").selectOption({ label: "Fix first (blocker)" });
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("list", { name: "Blocked by" }).getByRole("button", { name: `#${post1} Fence post leans · Open` }).waitFor({ timeout: 10_000 });
    // Words left unpicked add nothing.
    await box.fill("fence");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Pick a bug from the list, or clear the box.").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

for (const phone of [false, true]) {
  browserTest(`on a ${phone ? "390 px phone" : "computer"}, Create bug… → Similar to this on a fixed bug's page files another version of it: same room, its title and setup instead of the room's last ones, linked both ways (Ümit #38516, Can #38531)`, async () => {
    // A room of its own: what a room's last bug was set up with is remembered.
    const cafe = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: `@@cafe-${phone ? "phone" : "desk"}`, text: "the cafe" })).conversation.id;
    await post(hub, `/api/conversations/${cafe}/members`, "carol", { from: "carol", ids: ["uma"] });
    const title = `Mixer jams ${phone ? "again" : "first"}`;
    const setup = { assignees: ["uma"], collaborators: ["carol"], verifier: "carol", signoffs: ["uma"], priority: "P1" };
    const first = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: cafe, text: "It stops", task: { type: "bug", title, ...setup } })).message.seq;
    await post(hub, `/api/tasks/${first}/fixed`, "carol", { from: "carol" });
    // The room's last bug was set up otherwise.
    await post(hub, "/api/settings", "carol", { from: "carol", key: "bugForm", value: { conversationId: cafe, assignee: "carol", rooms: { [cafe]: { assignee: "carol", priority: "P3" } } } });
    const { page, context, errors } = await openSite(hub, phone ? { phone: true } : { hash: `#/c/${cafe}`, width: 1280 });
    try {
      await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
      await page.getByLabel("Filter by status").selectOption("all", { timeout: 10_000 });
      await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
      const open = page.getByRole("button", { name: "Create bug…", exact: true });
      await open.click({ timeout: 10_000 });
      const items = page.getByRole("menu", { name: "The new bug is" }).getByRole("menuitem");
      expect(await items.allTextContents()).toEqual(["Similar to this", "Part of this (child)", "Bigger bug (parent)", "Blocks this", "Blocked by this"]);
      for (const item of await items.all()) {
        const box = (await item.boundingBox())!;
        expect([box.x >= 0, box.x + box.width <= (phone ? 390 : 1280), box.height >= (phone ? 44 : 20)]).toEqual([true, true, true]);
      }
      await items.first().click();
      const form = page.locator(".bug-form");
      const picked = form.getByRole("list", { name: "Bugs it will be linked with" }).getByRole("listitem");
      await picked.getByText(`#${first} ${title} · Fixed`).waitFor({ timeout: 10_000 });
      const relation = form.getByLabel(`What #${first} is to this bug`);
      expect(await relation.locator("option").allTextContents()).toEqual(["Related", "Bigger bug (parent)", "Part of this (child)", "Fix first (blocker)", "Waits for this (blocked)"]);
      const [titleBox, description] = [form.getByLabel("Title", { exact: true }), form.getByLabel("Description", { exact: true })];
      expect([await form.getByLabel("Room", { exact: true }).inputValue(), await titleBox.inputValue(), await description.inputValue(), await relation.inputValue()]).toEqual([cafe, title, "", "related"]);
      expect(await description.evaluate((box) => box === document.activeElement)).toBe(!phone);
      await description.fill("Now with dough");
      await titleBox.click();
      await page.waitForFunction((length) => (document.activeElement as HTMLTextAreaElement).selectionEnd === length && (document.activeElement as HTMLTextAreaElement).selectionStart === 0, title.length, { timeout: 5_000 });
      await page.keyboard.type(`${title}: dough`);
      await form.getByRole("button", { name: "Create", exact: true }).click();
      await page.getByRole("heading", { name: `${title}: dough` }).waitFor({ timeout: 10_000 });
      const filed = (await bugsTitled(`${title}: dough`, cafe))[0]!;
      expect([filed.text, filed.task!.assignees.map(({ id }) => id)]).toEqual(["Now with dough", ["uma"]]);
      const made = await fields(filed.seq);
      expect(made).toMatchObject({ status: "open", related: [first], collaborators: ["carol"], verifier: "carol", priority: "P1" });
      expect(made.signoffs.map(({ id }) => id)).toEqual(["uma"]);
      expect((await fields(first)).related).toEqual([filed.seq]);
      await page.getByRole("list", { name: "Related bugs" }).getByRole("button", { name: `#${first} ${title} · Fixed` }).waitFor({ timeout: 10_000 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("Create bug…'s other entries say what the new bug is to this one, on both pages, with an empty title; the menu takes the keyboard, and Escape closes only it (Can #38531)", async () => {
  const old = await fileBug("Old stove epic");
  const stove = await fileBug("Stove will not light");
  await post(hub, `/api/tasks/${stove}/related`, "carol", { from: "carol", add: old, kind: "part-of" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1280 });
  try {
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    await page.locator(".bug-title", { hasText: "Stove will not light" }).click({ timeout: 10_000 });
    const menu = page.getByRole("menu", { name: "The new bug is" });
    // How many ↓ to it; the heading it is under on the old bug's page, and the old bug's on its own.
    const entries = [
      [1, "Part of this (child)", "Its parts (children)", "Part of (parent)"],
      [2, `Bigger bug (parent) · replaces #${old} as its parent`, "Part of (parent)", "Its parts (children)"],
      [3, "Blocks this", "Blocked by", "Blocks"],
      [4, "Blocked by this", "Blocks", "Blocked by"],
    ] as const;
    for (const [down, label, onOld, onNew] of entries) {
      const opened = page.getByRole("button", { name: "Create bug…", exact: true }).locator("visible=true").last();
      await opened.click({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      expect(await menu.count()).toBe(0);
      expect(await opened.evaluate((b) => b === document.activeElement)).toBe(true);
      await page.keyboard.press("Enter");
      for (let i = 0; i < down; i++) await page.keyboard.press("ArrowDown");
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(label);
      await page.keyboard.press("Enter");
      const form = page.locator(".bug-form");
      await form.getByRole("list", { name: "Bugs it will be linked with" }).getByText(`#${stove} Stove will not light`).waitFor({ timeout: 10_000 });
      const title = form.getByLabel("Title", { exact: true });
      expect(await title.inputValue()).toBe("");
      await title.fill(`Stove made by entry ${down}`);
      await form.getByRole("button", { name: "Create", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Bugs" });
      await dialog.getByRole("heading", { name: `Stove made by entry ${down}` }).waitFor({ timeout: 10_000 });
      await dialog.getByRole("list", { name: onNew, exact: true }).getByRole("button", { name: `#${stove} Stove will not light · Open` }).click({ timeout: 10_000 });
      // The old bug's page, in the window now: the next entry starts here.
      await dialog.getByRole("heading", { name: "Stove will not light" }).waitFor({ timeout: 10_000 });
      await dialog.getByRole("list", { name: onOld, exact: true }).getByRole("button", { name: new RegExp(`Stove made by entry ${down} · Open`) }).waitFor({ timeout: 10_000 });
    }
    const made = await Promise.all(entries.map(async ([down]) => (await bugsTitled(`Stove made by entry ${down}`))[0]!.seq));
    expect(await fields(stove)).toMatchObject({ parts: [made[0]], partOf: made[1], blockedBy: [made[2]], blocks: [made[3]], related: [] });
    expect((await fields(old)).parts).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

for (const phone of [false, true]) {
  browserTest(`on a ${phone ? "390 px phone" : "computer"} the empty Related bugs box is a drop-down of the chosen room's bugs, open ones first and the last changed at the top; another room gives its own (Ümit #38525)`, async () => {
    const room = async (name: string) => (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: `@@${name}-${phone ? "phone" : "desk"}`, text: name })).conversation.id;
    const [attic, cellar] = [await room("attic"), await room("cellar")];
    const [beam, dust, roof] = [await fileBug("Attic beam", "carol", attic), await fileBug("Attic dust", "carol", attic), await fileBug("Attic roof", "carol", attic)];
    await fileBug("Cellar damp", "carol", cellar);
    await post(hub, `/api/tasks/${dust}/fixed`, "carol", { from: "carol" });
    // The first filed, changed last.
    await post(hub, `/api/tasks/${beam}/priority`, "carol", { from: "carol", priority: "P3" });
    const { page, context, errors } = await openSite(hub, phone ? { phone: true } : { width: 1280 });
    try {
      const { form, box, rows, list, picked } = await newBugForm(page);
      const labels = () => rows.locator(".forward-label").allTextContents();
      await form.getByLabel("Room", { exact: true }).selectOption(attic);
      await (phone ? box.tap() : box.click());
      await rows.first().waitFor({ timeout: 10_000 });
      expect(await labels()).toEqual([`#${beam} Attic beam`, `#${roof} Attic roof`, `#${dust} Attic dust`]);
      expect(await rows.locator(".forward-hint").allTextContents()).toEqual(["Open", "Open", "Fixed"]);
      // No row lit yet: Enter picks nothing.
      await box.press("Enter");
      expect(await picked.count()).toBe(0);
      // Nothing scrolls the window sideways.
      expect(await form.evaluate((f) => { const d = f.closest("dialog")!; return d.scrollWidth - d.clientWidth; })).toBe(0);
      if (phone) await rows.nth(1).tap();
      else {
        await box.press("ArrowDown");
        await box.press("ArrowDown");
        await box.press("Enter");
      }
      await picked.getByText(`#${roof} Attic roof · Open`).waitFor({ timeout: 10_000 });
      expect(await list.count()).toBe(0);
      await form.getByLabel("Room", { exact: true }).selectOption(cellar);
      await (phone ? box.tap() : box.click());
      await rows.first().waitFor({ timeout: 10_000 });
      expect(await rows.locator(".forward-label").evaluateAll((all) => all.map((one) => one.textContent!.replace(/^#\d+ /, "")))).toEqual(["Cellar damp"]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("a bug message's ⋯ opens the New bug form for one similar to it; another message's ⋯ does not offer it (Ümit #38516)", async () => {
  const oven = await fileBug("Oven door squeaks");
  const plain = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "just talk", wake: [] })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    const action = (seq: number) => page.locator(`.msg[data-seq="${seq}"]`).first().getByRole("button", { name: /^New bug similar to #/, includeHidden: true });
    await page.locator(`.msg[data-seq="${plain}"]`).first().waitFor({ timeout: 10_000 });
    expect(await action(plain).count()).toBe(0);
    await action(oven).dispatchEvent("click");
    const form = page.locator(".bug-form");
    await form.getByRole("list", { name: "Bugs it will be linked with" }).getByText(`#${oven} Oven door squeaks · Open`).waitFor({ timeout: 10_000 });
    expect(await form.getByLabel("Title", { exact: true }).inputValue()).toBe("Oven door squeaks");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/**
 * The boxes, choices and buttons side by side in each row `rows` matches, line by line (those that overlap from top to
 * bottom): each line where their bottoms or heights differ by more than 1 px, and every line, by name.
 */
async function lines(page: Page, rows: string): Promise<{ misaligned: unknown[]; names: string[][] }> {
  const found = await page.evaluate((selector) => {
    const all: Array<Array<{ name: string; bottom: number; height: number }>> = [];
    for (const row of document.querySelectorAll(selector)) {
      const boxes = [...row.querySelectorAll("input, select, button")]
        .filter((box) => box.getClientRects().length > 0)
        .map((box) => ({ name: box.getAttribute("aria-label") || box.textContent!.trim(), ...box.getBoundingClientRect().toJSON() }) as { name: string; top: number; bottom: number; height: number })
        .sort((a, b) => a.top - b.top);
      const groups: Array<typeof boxes> = [];
      for (const box of boxes) {
        const line = groups.find((group) => box.top < group[0]!.bottom && box.bottom > group[0]!.top);
        if (line) line.push(box);
        else groups.push([box]);
      }
      all.push(...groups.filter((group) => group.length > 1).map((group) => group.map(({ name, bottom, height }) => ({ name, bottom, height }))));
    }
    return all;
  }, rows);
  const spread = (values: number[]): number => Math.max(...values) - Math.min(...values);
  return {
    misaligned: found.filter((line) => spread(line.map((box) => box.bottom)) > 1 || spread(line.map((box) => box.height)) > 1),
    names: found.map((line) => line.map((box) => box.name)),
  };
}

for (const phone of [false, true]) {
  browserTest(`on a ${phone ? "phone" : "computer"}, boxes, choices and buttons side by side on a bug's page and in the New bug form are one height, their bottoms on one line (Can #35720)`, async () => {
    const title = `Coupon field misaligned ${phone ? "phone" : "computer"}`;
    await post(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: title, task: { type: "bug", title, assignees: ["uma"] } });
    const { page, context, errors } = await openSite(hub, phone ? { phone: true } : { hash: `#/c/${shop}`, width: 1280 });
    try {
      await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
      await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
      await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
      await page.getByRole("button", { name: "Won't fix…" }).click();
      await page.getByRole("button", { name: "Close as won't fix" }).waitFor({ timeout: 10_000 });
      const bugPage = await lines(page, ".bug-controls, .bug-wontfix, .bug-link-add, .bug-reply .bug-form-row");
      expect(bugPage.misaligned).toEqual([]);
      if (process.env.SHOTS) await page.locator(".bug-link-add").evaluate((el) => el.scrollIntoView({ block: "center" })).then(() => page.screenshot({ path: `${process.env.SHOTS}/links-${phone ? "phone" : "computer"}.png` }));
      // The rows asked about (Can #35720): the other bug, "That bug is" and Add; Fixed beside Won't fix.
      expect(bugPage.names).toContainEqual(["Add a related bug: number or words", "That bug is", "Add"]);
      expect(bugPage.names.some((line) => line.includes("Won't fix…") && line.includes("Fixed"))).toBe(true);
      expect(bugPage.names).toContainEqual(expect.arrayContaining(["Close as won't fix", "Cancel"]));

      await page.getByRole("button", { name: "+ New bug" }).locator("visible=true").first().click({ timeout: 10_000 });
      await page.getByRole("heading", { name: "New bug" }).waitFor({ timeout: 10_000 });
      const form = await lines(page, ".bug-form .bug-pair, .bug-form .bug-form-links, .bug-form .bug-form-row");
      expect(form.misaligned).toEqual([]);
      // One under the other on a phone, where several members need the width (Can #38410).
      if (!phone) for (const line of [["Assignee", "Collaborators"], ["Verifier", "Sign-offs"]]) expect(form.names).toContainEqual(line);
      expect(form.names).toContainEqual(["Related bugs", "That bug is"]);
      expect(form.names).toContainEqual(["Create", "Attach files"]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}
