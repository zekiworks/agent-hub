// The Workspace's Bugs keeps its screen per project or room (Ümit #35420): bug #35414's page, left open under
// #agent hub, still showed under #decision models_new's Bugs tab. Each room gives back its own list with its filters,
// or the bug page last open there, after a room change and after a refresh; a bug opened from Everywhere or since
// moved or deleted is not shown under another room; another room's late answers and rows never show; and on a phone
// ← Bugs stays in reach on a long bug page (Ümit #35432, #35448). Bugs closed on a bug's page forgets it: opened again,
// also after a refresh, it shows the list (Ümit #36857), and a page still loading then stays closed (Codex #36876);
// another Bugs tab still open keeps its page and its unsent comment (Codex #36897).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page, Route } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;

const room = async (name: string): Promise<string> =>
  (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to: `#${name}`, text: `the ${name} room` })).conversation.id;

const fileBug = async (conversationId: string, title: string, text = title): Promise<number> =>
  (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", conversationId, text, task: { type: "bug", title } })).message.seq;

/** The room on the left changes, as choosing it in the list does. */
const go = (page: Page, id: string) => page.evaluate((hash) => (location.hash = hash), `#/c/${id}`);

const railBugs = (page: Page) => page.locator('#ws-rail [data-ext="bugs"]');
const tabLabel = (page: Page) => page.locator("#pane-tabs .tab.active .tab-open").innerText();
const bugPage = (page: Page, title: string) => page.getByRole("heading", { name: title });
const row = (page: Page, title: string) => page.locator(".bug-title", { hasText: title });
const search = (page: Page) => page.getByLabel("Search the bugs: their titles and descriptions");
const comment = (page: Page) => page.getByLabel("Comment on this bug");
const pagePriority = (page: Page) => page.locator(".bug-page").getByLabel("Priority", { exact: true });
/** Whether the bug page's controls, or its comment box, do nothing now (inside an inert part). */
const inert = (page: Page, selector: string) => page.locator(`.bug-page ${selector}`).evaluate((el) => el.closest("[inert]") !== null);

/**
 * Bug `seq`'s page as loaded from now on: each load held until the test lets it go, and sent on once `release()` is
 * called. The route stays until the page closes: page.unroute turns Chrome's request interception off, and a request the
 * page starts meanwhile (the room's list, asked for at once when a held load answers 403) could then never be answered.
 */
async function holdPage(page: Page, seq: number): Promise<{ held: Route[]; release: () => void }> {
  const held: Route[] = [];
  let holding = true;
  await page.route(`**/threads/${seq}/messages*`, (route) => {
    if (!holding) return route.continue();
    held.push(route);
  });
  return { held, release: () => void (holding = false) };
}

/** Room `id`'s Bugs as kept in this browser tab (Can #34667). */
const keptRoom = (page: Page, id: string) =>
  page.evaluate((room) => {
    const kept = JSON.parse(sessionStorage.getItem("agent-bus.workspaceState") ?? "{}").states?.bugs?.rooms as Array<[string, { filters: { q: string } }]> | undefined;
    return kept?.find(([kept]) => kept === room)?.[1];
  }, id);

/** The room's list shows, with `title` among its rows, and no bug's page. */
async function showsList(page: Page, title: string): Promise<void> {
  await row(page, title).waitFor({ timeout: 10_000 });
  expect(await page.getByRole("button", { name: "← Bugs" }).filter({ visible: true }).count()).toBe(0);
}

async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !done(); await Bun.sleep(50)) if (Date.now() > end) throw new Error("timed out");
}

async function reload(page: Page): Promise<void> {
  await page.reload();
  await page.locator("#ws-rail [data-ext]").first().waitFor({ timeout: 10_000 });
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bugs-per-room-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["umit"], dataDir, taskExtension: taskExt.url });
});

afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

// Can #41219: with Everywhere ticked in #hilde-hub's Bugs, the tab still said #hilde-hub.
browserTest("Bugs' tab names what it lists: Everywhere while every bug is, a bug's page its own project", async () => {
  const say = async (to: string) => (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to, text: `hello ${to}` })).conversation.id;
  const web = await say("@@name-web");
  const shop = await say("@@name-shop");
  await fileBug(web, "Web is slow");
  await fileBug(shop, "Shop is closed");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${web}`, width: 1400 });
  try {
    const everywhere = page.getByLabel("Everywhere, not only @@name-web");
    await railBugs(page).click({ timeout: 10_000 });
    await showsList(page, "Web is slow");
    expect(await tabLabel(page)).toBe("Bugs · @@name-web");

    await everywhere.check();
    await showsList(page, "Shop is closed");
    expect(await tabLabel(page)).toBe("Bugs · Everywhere");

    // Another project's bug, then this one's, opened from that list.
    await row(page, "Shop is closed").click();
    await bugPage(page, "Shop is closed").waitFor({ timeout: 10_000 });
    expect(await tabLabel(page)).toBe("Bugs · @@name-shop");
    await page.getByRole("button", { name: "← Bugs" }).click();
    await row(page, "Web is slow").click();
    await bugPage(page, "Web is slow").waitFor({ timeout: 10_000 });
    expect(await tabLabel(page)).toBe("Bugs · @@name-web");
    await page.getByRole("button", { name: "← Bugs" }).click();

    // Kept over a refresh and while another project is on the left; unticked, the project's own again.
    await reload(page);
    await showsList(page, "Shop is closed");
    expect(await tabLabel(page)).toBe("Bugs · Everywhere");
    await go(page, shop);
    await page.locator(".threads-room", { hasText: "name-shop" }).waitFor({ timeout: 10_000 });
    expect(await tabLabel(page)).toBe("Bugs · @@name-shop");
    await go(page, web);
    await everywhere.uncheck();
    await page.locator(".threads-room", { hasText: "name-web" }).waitFor({ timeout: 10_000 });
    expect(await tabLabel(page)).toBe("Bugs · @@name-web");
    // Outside projects and rooms every bug is listed.
    await go(page, await say("#all"));
    await showsList(page, "Shop is closed");
    expect(await tabLabel(page)).toBe("Bugs · Everywhere");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a bug's page open in one room's Bugs is not shown in another room's; coming back, or a refresh, gives each its own", async () => {
  const hubRoom = await room("agent-hub");
  const decisions = await room("decision-model-loads");
  // Titled as hers was: the tab names the room by its title, as the list and its header do (#35423).
  await post(hub, `/api/conversations/${decisions}/project`, "umit", { from: "umit", title: "decision models_new" });
  await fileBug(hubRoom, "No Copy for shared video");
  const other = await fileBug(decisions, "Model loads slowly");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${hubRoom}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "No Copy for shared video").click({ timeout: 10_000 });
    await bugPage(page, "No Copy for shared video").waitFor({ timeout: 10_000 });

    await go(page, decisions);
    await showsList(page, "Model loads slowly");
    expect(await bugPage(page, "No Copy for shared video").count()).toBe(0);
    expect(await tabLabel(page)).toMatch(/^Bugs · #?decision models_new$/);

    await go(page, hubRoom);
    await bugPage(page, "No Copy for shared video").waitFor({ timeout: 10_000 });
    expect(await tabLabel(page)).toBe("Bugs · #agent-hub");

    await go(page, decisions);
    await showsList(page, "Model loads slowly");
    await reload(page);
    await showsList(page, "Model loads slowly");
    // A bug opened from a message's ⋯ shows in its window as before, and leaves the room's Bugs on its list.
    const message = page.locator(`.msg[data-seq="${other}"]`);
    await message.click({ timeout: 10_000 });
    await page.getByRole("button", { name: `More buttons for message #${other}` }).click();
    await message.getByRole("button", { name: `Open bug #${other}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dialog.getByRole("heading", { name: "Model loads slowly" }).waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await showsList(page, "Model loads slowly");

    await go(page, hubRoom);
    await bugPage(page, "No Copy for shared video").waitFor({ timeout: 10_000 });
    await reload(page);
    await bugPage(page, "No Copy for shared video").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone, Bugs opened from the rail in another room shows that room's list, and the first room's list back there once Bugs was closed on its bug", async () => {
  const first = await room("phone-first");
  const second = await room("phone-second");
  await fileBug(first, "Phone first bug");
  await fileBug(second, "Phone second bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", phone: true, hash: `#/c/${first}` });
  // As on her iPhone: from the room back to the list, Bugs in the rail beside it, and back to the room by its rail button.
  const openBugs = async (id: string) => {
    await go(page, id);
    await page.locator("#back-btn").tap({ timeout: 10_000 });
    await railBugs(page).tap({ timeout: 10_000 });
  };
  const closeBugs = () => railBugs(page).tap();
  try {
    await openBugs(first);
    await row(page, "Phone first bug").tap({ timeout: 10_000 });
    await bugPage(page, "Phone first bug").waitFor({ timeout: 10_000 });
    await closeBugs();

    await openBugs(second);
    await showsList(page, "Phone second bug");
    expect(await bugPage(page, "Phone first bug").count()).toBe(0);
    await reload(page);
    await showsList(page, "Phone second bug");
    await closeBugs();

    // Bugs was closed on the first room's bug (its rail button again): forgotten, its list (Ümit #36857).
    await openBugs(first);
    await showsList(page, "Phone first bug");
    // A bug's page left open comes back after a refresh (Can #34667).
    await row(page, "Phone first bug").tap({ timeout: 10_000 });
    await bugPage(page, "Phone first bug").waitFor({ timeout: 10_000 });
    await reload(page);
    await bugPage(page, "Phone first bug").waitFor({ timeout: 10_000 });
    // ← Bugs gives the room's list, for good: a refresh keeps it (Ümit #35448).
    await page.getByRole("button", { name: "← Bugs" }).tap();
    await showsList(page, "Phone first bug");
    await reload(page);
    await showsList(page, "Phone first bug");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("two rooms of one project keep their own screens, the project's Bugs keeps a bug of a room under it, and Everywhere's bug from another room stays there only", async () => {
  const lab = (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to: "@@lab", text: "the lab" })).conversation.id;
  const one = await room("lab-one");
  const two = await room("lab-two");
  for (const id of [one, two]) await post(hub, `/api/conversations/${id}/parent`, "umit", { from: "umit", parent: lab });
  await fileBug(one, "Lab one bug");
  await fileBug(two, "Lab two bug");
  const plain = await room("plain");
  await fileBug(plain, "Plain room bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${one}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Lab one bug").click({ timeout: 10_000 });
    await bugPage(page, "Lab one bug").waitFor({ timeout: 10_000 });
    await go(page, two);
    await showsList(page, "Lab two bug");
    expect(await row(page, "Lab one bug").count()).toBe(0);

    // The project lists both rooms' bugs; one of them opened there is the project's page to come back to.
    await go(page, lab);
    await row(page, "Lab one bug").waitFor({ timeout: 10_000 });
    await row(page, "Lab two bug").click();
    await bugPage(page, "Lab two bug").waitFor({ timeout: 10_000 });
    await go(page, one);
    await bugPage(page, "Lab one bug").waitFor({ timeout: 10_000 });
    await go(page, lab);
    await bugPage(page, "Lab two bug").waitFor({ timeout: 10_000 });

    // Everywhere in #plain: another room's bug opens there, its tab naming that bug's room, not #plain (#35423).
    await go(page, plain);
    await showsList(page, "Plain room bug");
    await page.getByLabel("Everywhere, not only #plain").check();
    await row(page, "Lab one bug").click({ timeout: 10_000 });
    await bugPage(page, "Lab one bug").waitFor({ timeout: 10_000 });
    expect(await tabLabel(page)).toBe("Bugs · #lab-one");
    // Back in #plain after another room: #plain's list, still Everywhere, not that other room's bug.
    await go(page, two);
    await showsList(page, "Lab two bug");
    await go(page, plain);
    await showsList(page, "Lab one bug");
    expect(await page.getByLabel("Everywhere, not only #plain").isChecked()).toBe(true);
    expect(await tabLabel(page)).toBe("Bugs · Everywhere");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a room's bug page that was moved away or deleted since gives that room's list, after a room change and after a refresh", async () => {
  const moves = await room("moves-from");
  const deletes = await room("deletes-from");
  const away = await room("moves-to");
  const moving = await fileBug(moves, "Moving bug");
  await fileBug(moves, "Staying bug");
  const deleted = await fileBug(deletes, "Deleted bug");
  await fileBug(deletes, "Kept bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${moves}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Moving bug").click({ timeout: 10_000 });
    await bugPage(page, "Moving bug").waitFor({ timeout: 10_000 });
    await go(page, deletes);
    await row(page, "Deleted bug").click({ timeout: 10_000 });
    await bugPage(page, "Deleted bug").waitFor({ timeout: 10_000 });
    await go(page, away);
    await page.getByText("No bugs here.").waitFor({ timeout: 10_000 });

    await post(hub, `/api/messages/${moving}/move-thread`, "umit", { from: "umit", toConversationId: away });
    await post(hub, `/api/messages/${deleted}/delete`, "umit", { from: "umit" });
    await go(page, moves);
    await showsList(page, "Staying bug");
    expect(await tabLabel(page)).toBe("Bugs · #moves-from");
    await reload(page);
    await showsList(page, "Staying bug");
    await go(page, deletes);
    await showsList(page, "Kept bug");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a comment being written on a room's bug is still there after another room's Bugs", async () => {
  const writing = await room("writing");
  const elsewhere = await room("writing-elsewhere");
  await fileBug(writing, "Bug being answered");
  await fileBug(elsewhere, "Elsewhere bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${writing}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Bug being answered").click({ timeout: 10_000 });
    await bugPage(page, "Bug being answered").waitFor({ timeout: 10_000 });
    await page.getByLabel("Comment on this bug").fill("half written");
    await go(page, elsewhere);
    await showsList(page, "Elsewhere bug");
    await go(page, writing);
    await bugPage(page, "Bug being answered").waitFor({ timeout: 10_000 });
    expect(await page.getByLabel("Comment on this bug").inputValue()).toBe("half written");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("while another room's list loads, and after it fails, the room left's rows and selection never show (Codex #35424)", async () => {
  const fast = await room("fast-list");
  const slow = await room("slow-list");
  const fastBug = await fileBug(fast, "Fast room bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${fast}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await page.getByLabel(`Select bug #${fastBug}`).check({ timeout: 10_000 });
    await page.getByRole("toolbar", { name: "Change the selected bugs" }).waitFor();
    let held: Route | undefined;
    await page.route(`**/api/bugs?*conversation=${encodeURIComponent(slow)}*`, (route) => {
      held = route;
    });
    await go(page, slow);
    await page.locator(".bugs .bug-note", { hasText: "Loading…" }).waitFor({ timeout: 10_000 });
    expect(await row(page, "Fast room bug").count()).toBe(0);
    expect(await page.getByRole("toolbar", { name: "Change the selected bugs" }).count()).toBe(0);
    await until(() => held !== undefined);
    await held!.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "The Hub is restarting" }) });
    await page.getByText("The bugs could not be loaded").waitFor({ timeout: 10_000 });
    expect(await row(page, "Fast room bug").count()).toBe(0);
    await page.unroute(`**/api/bugs?*conversation=${encodeURIComponent(slow)}*`);
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("No bugs here.").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a bug page's late answer, from a room left while it loaded, does not show in the room now on the left", async () => {
  const late = await room("late-page");
  const now = await room("late-now");
  const seq = await fileBug(late, "Late bug");
  await fileBug(now, "Room now bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${late}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Late bug").click({ timeout: 10_000 });
    await bugPage(page, "Late bug").waitFor({ timeout: 10_000 });
    // After a refresh its page loads again: held until the room changed.
    const held: Route[] = [];
    await page.route(`**/threads/${seq}/messages*`, (route) => {
      held.push(route);
    });
    await reload(page);
    await until(() => held.length > 0);
    await go(page, now);
    await showsList(page, "Room now bug");
    for (const route of held) await route.continue();
    await page.unroute(`**/threads/${seq}/messages*`);
    await page.waitForTimeout(500);
    await showsList(page, "Room now bug");
    expect(await bugPage(page, "Late bug").count()).toBe(0);
    expect(await tabLabel(page)).toBe("Bugs · #late-now");
    await go(page, late);
    await bugPage(page, "Late bug").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone, scrolled to the bottom of a long bug page, ← Bugs is still in sight and gives the list (Ümit #35432)", async () => {
  const long = await room("long-page");
  await fileBug(long, "Long bug page", Array.from({ length: 60 }, (_, i) => `Step ${i + 1} of how to see it.`).join("\n\n"));
  const { page, context, errors } = await openSite(hub, { human: "umit", phone: true, hash: `#/c/${long}` });
  try {
    await page.locator("#back-btn").tap({ timeout: 10_000 });
    await railBugs(page).tap({ timeout: 10_000 });
    await row(page, "Long bug page").tap({ timeout: 10_000 });
    await bugPage(page, "Long bug page").waitFor({ timeout: 10_000 });
    await page.getByLabel("Comment on this bug").scrollIntoViewIfNeeded();
    const back = page.getByRole("button", { name: "← Bugs" });
    const box = (await back.boundingBox())!;
    const height = page.viewportSize()!.height;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    // In sight, not under the page scrolled beneath it: a tap there reaches it.
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.textContent ?? "", [box.x + box.width / 2, box.y + box.height / 2]);
    expect(hit).toBe("← Bugs");
    await back.tap();
    await showsList(page, "Long bug page");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

// Codex #35482: a room's bug page given back on coming back to it was drawn as left, its controls working, before it was
// checked; an older load answering after a newer one drew the older page; a room not seen yet took the last room's
// Everywhere and search; a search typed just before a room change went into the next room; and + New bug on a bug's
// page took the room on the left, not the tab's.

browserTest("a room's bug page given back is inert until checked, a comment being written kept, and works once loaded", async () => {
  const checked = await room("checked-a");
  const other = await room("checked-b");
  const seq = await fileBug(checked, "Checked bug");
  await fileBug(other, "Checked other bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${checked}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Checked bug").click({ timeout: 10_000 });
    await bugPage(page, "Checked bug").waitFor({ timeout: 10_000 });
    await comment(page).fill("half written");
    await go(page, other);
    await showsList(page, "Checked other bug");
    const { held, release } = await holdPage(page, seq);
    await go(page, checked);
    await until(() => held.length > 0);
    await page.locator('.bug-page[aria-busy="true"]').waitFor({ timeout: 10_000 });
    expect(await inert(page, ".bug-controls")).toBe(true);
    expect(await inert(page, ".bug-reply")).toBe(true);
    expect(await inert(page, ".bug-nav")).toBe(false);
    expect(await comment(page).inputValue()).toBe("half written");
    release();
    for (const route of held) await route.continue();
    await page.locator(".bug-page:not([aria-busy])").waitFor({ timeout: 10_000 });
    expect(await inert(page, ".bug-controls")).toBe(false);
    expect(await inert(page, ".bug-reply")).toBe(false);
    expect(await comment(page).inputValue()).toBe("half written");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an older load of a room's bug page, answering after a newer one, does not replace it", async () => {
  const first = await room("order-a");
  const other = await room("order-b");
  const seq = await fileBug(first, "Ordered bug");
  await fileBug(other, "Order other bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${first}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Ordered bug").click({ timeout: 10_000 });
    await bugPage(page, "Ordered bug").waitFor({ timeout: 10_000 });
    const before = await pagePriority(page).inputValue();
    expect(before).not.toBe("P0");
    await go(page, other);
    await showsList(page, "Order other bug");
    const { held, release } = await holdPage(page, seq);
    // Coming back loads it: that answer, as the bug is now, held.
    await go(page, first);
    await until(() => held.length === 1);
    const older = await held[0]!.fetch();
    await go(page, other);
    await showsList(page, "Order other bug");
    await post(hub, `/api/tasks/${seq}/priority`, "umit", { from: "umit", priority: "P0" });
    // Coming back again loads it anew, and that answer comes first: sent on, as are the loads the change itself makes
    // (its frames may reach the page after it is back in the room, under load, each loading the page again).
    release();
    await go(page, first);
    await page.locator(".bug-page:not([aria-busy])").waitFor({ timeout: 10_000 });
    expect(await pagePriority(page).inputValue()).toBe("P0");
    await held[0]!.fulfill({ response: older });
    await page.waitForTimeout(500);
    expect(await pagePriority(page).inputValue()).toBe("P0");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a room's bug page no longer readable when given back gives that room's list, and its comment does not show on another bug", async () => {
  const lost = await room("lost-a");
  const other = await room("lost-b");
  const seq = await fileBug(lost, "Lost bug");
  await fileBug(lost, "Still readable bug");
  await fileBug(other, "Lost other bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${lost}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Lost bug").click({ timeout: 10_000 });
    await bugPage(page, "Lost bug").waitFor({ timeout: 10_000 });
    await comment(page).fill("about the lost bug");
    await go(page, other);
    await showsList(page, "Lost other bug");
    const { held, release } = await holdPage(page, seq);
    await go(page, lost);
    await until(() => held.length > 0);
    await page.locator('.bug-page[aria-busy="true"]').waitFor({ timeout: 10_000 });
    expect(await inert(page, ".bug-controls")).toBe(true);
    release();
    for (const route of held) await route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Not a member of #lost-a" }) });
    await showsList(page, "Still readable bug");
    expect(await bugPage(page, "Lost bug").count()).toBe(0);
    await row(page, "Still readable bug").click();
    await bugPage(page, "Still readable bug").waitFor({ timeout: 10_000 });
    expect(await comment(page).inputValue()).toBe("");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a room not seen yet shows its own bugs, not the last room's Everywhere", async () => {
  const wide = await room("wide-a");
  const unseen = await room("wide-b");
  await fileBug(wide, "Wide room bug");
  await fileBug(unseen, "Unseen room bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${wide}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await page.getByLabel("Everywhere, not only #wide-a").check({ timeout: 10_000 });
    await row(page, "Unseen room bug").waitFor({ timeout: 10_000 });
    await go(page, unseen);
    await row(page, "Unseen room bug").filter({ visible: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByLabel("Everywhere, not only #wide-b").isChecked()).toBe(false);
    expect(await row(page, "Wide room bug").filter({ visible: true }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a search typed just before changing rooms stays with the room it was typed in", async () => {
  const typed = await room("typed-a");
  const next = await room("typed-b");
  await fileBug(typed, "Typed alpha one");
  await fileBug(typed, "Typed alpha two");
  await fileBug(next, "Typed bravo");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${next}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await showsList(page, "Typed bravo");
    await go(page, typed);
    await showsList(page, "Typed alpha one");
    // Changed within the moment the list waits for the typing to stop (250 ms).
    await search(page).filter({ visible: true }).fill("two");
    await go(page, next);
    await page.waitForTimeout(600);
    expect(await search(page).filter({ visible: true }).inputValue()).toBe("");
    await showsList(page, "Typed bravo");
    expect((await keptRoom(page, next))?.filters.q).toBe("");
    await go(page, typed);
    await row(page, "Typed alpha two").filter({ visible: true }).waitFor({ timeout: 10_000 });
    expect(await search(page).filter({ visible: true }).inputValue()).toBe("two");
    await row(page, "Typed alpha one").filter({ visible: true }).waitFor({ state: "detached", timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("+ New bug on a bug's page in a Bugs tab pinned to a room starts in that room, not the one on the left", async () => {
  const pinned = await room("pinned-a");
  const left = await room("pinned-b");
  await fileBug(pinned, "Pinned room bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${pinned}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Pinned room bug").click({ timeout: 10_000 });
    await bugPage(page, "Pinned room bug").waitFor({ timeout: 10_000 });
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await go(page, left);
    await page.locator("#pane-tabs .tab.active.pinned").waitFor({ timeout: 10_000 });
    await bugPage(page, "Pinned room bug").waitFor({ timeout: 10_000 });
    await page.locator(".bug-nav").getByRole("button", { name: "+ New bug" }).filter({ visible: true }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    expect(await dialog.getByLabel("Room", { exact: true }).inputValue()).toBe(pinned);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a comment and its file on a room's bug wait, hidden, while its page cannot be loaded on coming back, and are sent after Try again; a page no longer readable drops them (Codex #35493)", async () => {
  const flaky = await room("flaky-a");
  const other = await room("flaky-b");
  const seq = await fileBug(flaky, "Flaky bug");
  await fileBug(other, "Flaky other bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${flaky}`, width: 1400 });
  const form = page.locator(".bug-reply");
  const retry = page.getByRole("button", { name: "Try again" });
  const draft = async (text: string) => {
    const chooser = page.waitForEvent("filechooser");
    await form.getByRole("button", { name: "Attach files" }).click();
    await (await chooser).setFiles({ name: "trace.txt", mimeType: "text/plain", buffer: Buffer.from("stack trace\n") });
    await comment(page).fill(text);
  };
  // To the other room and back; the page's load on coming back answers 503, then `then` after Try again.
  const comeBack = async (then: (route: Route) => Promise<void>) => {
    await go(page, other);
    await showsList(page, "Flaky other bug");
    const { held, release } = await holdPage(page, seq);
    await go(page, flaky);
    await until(() => held.length === 1);
    await held[0]!.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "The Hub is restarting" }) });
    await retry.waitFor({ timeout: 10_000 });
    // Out of sight and out of reach while the page is not loaded, and not lost.
    expect(await form.count()).toBe(1);
    expect(await form.evaluate((el) => ({ hidden: (el as HTMLElement).hidden, inert: el.closest("[inert]") !== null }))).toEqual({ hidden: true, inert: true });
    await retry.click();
    await until(() => held.length === 2);
    release();
    await then(held[1]!);
  };
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Flaky bug").click({ timeout: 10_000 });
    await bugPage(page, "Flaky bug").waitFor({ timeout: 10_000 });
    await draft("half written");
    await comeBack((route) => route.continue());
    await page.locator(".bug-page:not([aria-busy])").getByRole("heading", { name: "Flaky bug" }).waitFor({ timeout: 10_000 });
    expect({
      text: await comment(page).inputValue(),
      files: await form.locator(".new-thread-files li").allTextContents(),
      visible: await form.isVisible(),
      inert: await inert(page, ".bug-reply"),
    }).toEqual({ text: "half written", files: ["📎 trace.txt ✕"], visible: true, inert: false });
    await page.getByRole("button", { name: "Send comment", exact: true }).click();
    await page.getByRole("list", { name: "Comments" }).getByText("half written").waitFor({ timeout: 10_000 });
    const thread = (await (await fetch(`${hub.url}/api/conversations/${flaky}/threads/${seq}/messages`, { headers: hub.as("umit") })).json()) as { messages: Message[] };
    expect(thread.messages.find((m) => m.text === "half written")?.files.map((f) => f.name)).toEqual(["trace.txt"]);

    // Not readable when tried again: the room's list, and the comment and its file are gone with the page.
    await draft("never sent");
    await comeBack((route) => route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Not a member of #flaky-a" }) }));
    await showsList(page, "Flaky bug");
    await row(page, "Flaky bug").click();
    await page.locator(".bug-page:not([aria-busy])").getByRole("heading", { name: "Flaky bug" }).waitFor({ timeout: 10_000 });
    expect({ text: await comment(page).inputValue(), files: await form.locator(".new-thread-files li").count() }).toEqual({ text: "", files: 0 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a search typed just before leaving a room and coming back within the moment the list waits shows in its box and is searched once (Codex #35493)", async () => {
  const typed = await room("quick-a");
  const next = await room("quick-b");
  await fileBug(typed, "Quick alpha one");
  await fileBug(typed, "Quick alpha two");
  await fileBug(next, "Quick bravo");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${next}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await showsList(page, "Quick bravo");
    await go(page, typed);
    await showsList(page, "Quick alpha one");
    const searched: Array<string | null> = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/bugs") searched.push(url.searchParams.get("q"));
    });
    // Away and back within the moment the list waits for the typing to stop (250 ms): the page's clock stands still
    // from the typing until both rooms have drawn their Bugs, then runs past that moment.
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    await search(page).filter({ visible: true }).pressSequentially("two");
    await go(page, next);
    await page.getByLabel("Everywhere, not only #quick-b").waitFor({ timeout: 10_000 });
    await go(page, typed);
    await page.getByLabel("Everywhere, not only #quick-a").waitFor({ timeout: 10_000 });
    await page.clock.runFor(1000);
    await page.clock.resume();
    await row(page, "Quick alpha two").filter({ visible: true }).waitFor({ timeout: 10_000 });
    expect(await search(page).filter({ visible: true }).inputValue()).toBe("two");
    await row(page, "Quick alpha one").filter({ visible: true }).waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForTimeout(600);
    expect(await search(page).filter({ visible: true }).inputValue()).toBe("two");
    expect(searched.filter((q) => q !== null)).toEqual(["two"]);
    expect([(await keptRoom(page, typed))?.filters.q, (await keptRoom(page, next))?.filters.q]).toEqual(["two", ""]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the list's filters are all in sight on one line, each under its name and with All first, also in a narrow Workspace and on a phone (Can #39700, #42583)", async () => {
  await fileBug(await room("filters-row"), "Filters row bug");
  for (const phone of [false, true]) {
    const { page, context, errors } = await openSite(hub, { human: "umit", ...(phone ? { phone } : { width: 1400 }) });
    try {
      await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
      await showsList(page, "Filters row bug");
      const boxes = await page.locator(".bug-filters select").evaluateAll((all) => all.map((e) => e.getBoundingClientRect()).map(({ top, height, right }) => ({ top, height, right })));
      expect(boxes).toHaveLength(3);
      expect(boxes.every(({ height }) => height > 0)).toBe(true);
      expect(new Set(boxes.map(({ top, height }) => `${top} ${height}`)).size).toBe(1);
      const edge = (await page.locator(".bugs input[type=search]").boundingBox())!;
      expect(Math.max(...boxes.map(({ right }) => right))).toBeLessThanOrEqual(edge.x + edge.width);
      const named = await page.locator(".bug-filters label:has(select)").evaluateAll((all) =>
        all.map((label) => {
          const [name, select] = [label.querySelector("span")!, label.querySelector("select")!];
          return { name: name.textContent, over: name.getBoundingClientRect().height > 0 && name.getBoundingClientRect().bottom <= select.getBoundingClientRect().top, first: select.options[0]!.text, shown: select.selectedOptions[0]!.text };
        })
      );
      expect(named).toEqual([
        { name: "Status", over: true, first: "All", shown: "Open" },
        { name: "Priority", over: true, first: "All", shown: "All" },
        { name: "Assignee", over: true, first: "All", shown: "All" },
      ]);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/filters-${phone ? "phone" : "desktop"}.png` });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 60_000);

browserTest("a room not seen yet starts with every filter as Bugs starts, not with another room's (Codex #35493)", async () => {
  const chosen = await room("filters-a");
  const unseen = await room("filters-b");
  await fileBug(chosen, "Filters chosen bug");
  await fileBug(unseen, "Filters unseen bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${chosen}`, width: 1400 });
  const filter = (name: string) => page.getByLabel(name);
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await showsList(page, "Filters chosen bug");
    // Each of these hides every bug of the room not seen yet: none is fixed, P0 or mine.
    await filter("Filter by status").selectOption("fixed");
    await filter("Filter by priority").selectOption("P0");
    await filter("Filter by assignee").selectOption("me");
    await page.getByText("No bugs here.").waitFor({ timeout: 10_000 });
    await go(page, unseen);
    await row(page, "Filters unseen bug").filter({ visible: true }).waitFor({ timeout: 10_000 });
    expect({
      everywhere: await filter("Everywhere, not only #filters-b").isChecked(),
      status: await filter("Filter by status").inputValue(),
      priority: await filter("Filter by priority").inputValue(),
      assignee: await filter("Filter by assignee").inputValue(),
      search: await search(page).filter({ visible: true }).inputValue(),
    }).toEqual({ everywhere: false, status: "open", priority: "", assignee: "", search: "" });
    // The room the filters were chosen in keeps them.
    await go(page, chosen);
    await page.getByText("No bugs here.").waitFor({ timeout: 10_000 });
    expect(await filter("Filter by status").inputValue()).toBe("fixed");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a search typed in a bug window's list filters that list, and leaves the room's Bugs and its search as they were (Codex #35528)", async () => {
  const mine = await room("window-a");
  const theirs = await room("window-b");
  await fileBug(mine, "Window mine alpha");
  await fileBug(mine, "Window mine beta");
  const opened = await fileBug(theirs, "Window theirs alpha");
  await fileBug(theirs, "Window theirs beta");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${mine}`, width: 1400 });
  const pane = page.locator("#pane");
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await showsList(page, "Window mine beta");
    await search(page).fill("alpha");
    await row(page, "Window mine beta").waitFor({ state: "detached", timeout: 10_000 });
    // The Workspace's Bugs stays on the first room while the conversation on the left is the other one.
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await go(page, theirs);
    await page.locator("#pane-tabs .tab.active.pinned").waitFor({ timeout: 10_000 });
    const message = page.locator(`.msg[data-seq="${opened}"]`);
    await message.click({ timeout: 10_000 });
    await page.getByRole("button", { name: `More buttons for message #${opened}` }).click();
    await message.getByRole("button", { name: `Open bug #${opened}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dialog.getByRole("heading", { name: "Window theirs alpha" }).waitFor({ timeout: 10_000 });
    await dialog.getByRole("button", { name: "← Bugs" }).click();
    await dialog.locator(".bug-title", { hasText: "Window theirs beta" }).waitFor({ timeout: 10_000 });
    // Its list starts as Bugs starts, not with the room's search.
    expect(await dialog.getByLabel("Search the bugs: their titles and descriptions").inputValue()).toBe("");
    await dialog.getByLabel("Search the bugs: their titles and descriptions").fill("beta");
    await dialog.locator(".bug-title", { hasText: "Window theirs alpha" }).waitFor({ state: "detached", timeout: 10_000 });
    expect(await dialog.locator(".bug-title").allInnerTexts()).toEqual(["Window theirs beta"]);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    expect(await pane.getByLabel("Search the bugs: their titles and descriptions").inputValue()).toBe("alpha");
    expect(await pane.locator(".bug-title").allInnerTexts()).toEqual(["Window mine alpha"]);
    expect((await keptRoom(page, mine))?.filters.q).toBe("alpha");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone, a bug's page closed with ✕ is forgotten: Bugs opens again on the room's list, after a refresh too, and 🐞 still opens a bug's page", async () => {
  const id = await room("closed-card");
  const seq = await fileBug(id, "Closed card bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", phone: true, hash: `#/c/${id}` });
  // From the room back to the list, Bugs in the rail beside it, as on her phone.
  const openBugs = async () => {
    await page.locator("#back-btn").tap({ timeout: 10_000 });
    await railBugs(page).tap({ timeout: 10_000 });
  };
  const closeBugs = () => page.locator("#pane-close").tap({ timeout: 10_000 });
  try {
    // 🐞 on the bug's message opens its page, in a window over the room; ✕ closes it.
    const message = page.locator(`.msg[data-seq="${seq}"]`);
    await message.tap({ timeout: 10_000 });
    await page.getByRole("button", { name: `More buttons for message #${seq}` }).tap();
    await message.getByRole("button", { name: `Open bug #${seq}'s page` }).tap();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dialog.getByRole("heading", { name: "Closed card bug" }).waitFor({ timeout: 10_000 });
    await dialog.getByRole("button", { name: "Close" }).tap();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await openBugs();
    await showsList(page, "Closed card bug");

    // The bug's page in the Workspace, closed with ✕: Bugs opens again on the list (Ümit #36857).
    await row(page, "Closed card bug").tap({ timeout: 10_000 });
    await bugPage(page, "Closed card bug").waitFor({ timeout: 10_000 });
    await closeBugs();
    await openBugs();
    await showsList(page, "Closed card bug");

    // Left open, a refresh keeps it (Can #34667); closed, the next visit after a refresh is the list.
    await row(page, "Closed card bug").tap({ timeout: 10_000 });
    await bugPage(page, "Closed card bug").waitFor({ timeout: 10_000 });
    await reload(page);
    await bugPage(page, "Closed card bug").waitFor({ timeout: 10_000 });
    await closeBugs();
    expect(await keptRoom(page, id)).toMatchObject({ screen: { kind: "list" } });
    // The Workspace hidden, the phone comes back to the room (its rail is on the list).
    await page.reload();
    await openBugs();
    await showsList(page, "Closed card bug");
    // After all that, 🐞 on the bug's message still opens that bug's own page, not the list (antigravity-benchmark #36894).
    // On a phone the Workspace covers the room, and the room's address alone does not hide it: ✕ first, as she would.
    await closeBugs();
    const again = page.locator(`.msg[data-seq="${seq}"]`);
    await again.tap({ timeout: 10_000 });
    await page.getByRole("button", { name: `More buttons for message #${seq}` }).tap();
    await again.getByRole("button", { name: `Open bug #${seq}'s page` }).tap();
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("heading", { name: "Closed card bug" }).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a bug's page closed while it still loads stays closed: its late answer does not bring it back over the list (Codex #36876)", async () => {
  const id = await room("pending-card");
  const seq = await fileBug(id, "Pending card bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${id}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    const { held, release } = await holdPage(page, seq);
    await row(page, "Pending card bug").click({ timeout: 10_000 });
    await until(() => held.length > 0);
    await page.locator("#pane-close").click();
    await railBugs(page).click();
    await showsList(page, "Pending card bug");
    release();
    for (const route of held) await route.continue();
    await page.waitForTimeout(500);
    await showsList(page, "Pending card bug");
    expect(await bugPage(page, "Pending card bug").count()).toBe(0);
    await reload(page);
    await showsList(page, "Pending card bug");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/**
 * The Bugs of the room on the left on bug "<tag> kept A bug", its list searched for "kept", pinned; then room `b`'s
 * Bugs beside it, on bug "<tag> B bug" with a comment being written (Codex #36897).
 */
async function twoBugsTabs(page: Page, b: string, tag: string): Promise<void> {
  await railBugs(page).click({ timeout: 10_000 });
  await search(page).filter({ visible: true }).fill("kept");
  await row(page, `${tag} other A bug`).waitFor({ state: "hidden", timeout: 10_000 });
  await row(page, `${tag} kept A bug`).click({ timeout: 10_000 });
  await bugPage(page, `${tag} kept A bug`).waitFor({ timeout: 10_000 });
  await page.locator("#pane-tabs .tab.active .tab-pin").click();
  await go(page, b);
  // Another tab shown first, so Bugs opens a tab for this room beside the pinned one rather than closing it.
  await page.locator('#ws-rail [data-ext="search"]').click();
  await railBugs(page).click();
  await row(page, `${tag} B bug`).click({ timeout: 10_000 });
  await bugPage(page, `${tag} B bug`).waitFor({ timeout: 10_000 });
  await comment(page).filter({ visible: true }).fill("Not sent yet");
}

for (const order of ["closing the pinned tab while another Bugs tab shows", "closing the pinned tab shown, which reveals another Bugs tab"]) {
  browserTest(`${order} keeps the other tab's bug page and its unsent comment, and only the closed room's page is forgotten (Codex #36897)`, async () => {
    const tag = order.includes("reveals") ? "Reveal" : "Beside";
    const a = await room(`${tag.toLowerCase()}-a`);
    const b = await room(`${tag.toLowerCase()}-b`);
    await fileBug(a, `${tag} kept A bug`);
    await fileBug(a, `${tag} other A bug`);
    await fileBug(b, `${tag} B bug`);
    const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
    try {
      await twoBugsTabs(page, b, tag);
      if (tag === "Reveal") {
        await page.locator("#pane-tabs .tab.pinned .tab-open").click();
        await bugPage(page, `${tag} kept A bug`).waitFor({ timeout: 10_000 });
        await page.locator("#pane-tabs .tab.active .tab-close").click();
      } else await page.locator("#pane-tabs .tab.pinned .tab-close").click();
      // B's page, with what was being written on it.
      await bugPage(page, `${tag} B bug`).waitFor({ timeout: 10_000 });
      await page.waitForTimeout(300);
      expect(await bugPage(page, `${tag} B bug`).isVisible()).toBe(true);
      expect(await comment(page).filter({ visible: true }).inputValue()).toBe("Not sent yet");
      // A's Bugs, its page forgotten: its list, still searched.
      await go(page, a);
      await showsList(page, `${tag} kept A bug`);
      expect(await row(page, `${tag} other A bug`).filter({ visible: true }).count()).toBe(0);
      expect(await search(page).filter({ visible: true }).inputValue()).toBe("kept");
      // And B's page still there coming back.
      await go(page, b);
      await bugPage(page, `${tag} B bug`).waitFor({ timeout: 10_000 });
      expect(await comment(page).filter({ visible: true }).inputValue()).toBe("Not sent yet");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("Bugs closed after following the conversation from a room left on a bug's page forgets that page too, while a pinned Bugs tab keeps its own and its unsent comment", async () => {
  const pinnedRoom = await room("follow-pinned");
  const x = await room("follow-x");
  const y = await room("follow-y");
  await fileBug(pinnedRoom, "Follow pinned bug");
  await fileBug(x, "Follow X bug");
  await fileBug(y, "Follow Y bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${pinnedRoom}`, width: 1400 });
  // Another tab shown first, so Bugs opens the tab following the conversation beside the pinned one, not closing it.
  const openBugs = async () => {
    await page.locator('#ws-rail [data-ext="search"]').click();
    await railBugs(page).click();
  };
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Follow pinned bug").click({ timeout: 10_000 });
    await bugPage(page, "Follow pinned bug").waitFor({ timeout: 10_000 });
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await comment(page).filter({ visible: true }).fill("Pinned draft");

    // Bugs follows from X, left on its bug's page, to Y, and is closed there: Bugs closed (Ümit #36857).
    await go(page, x);
    await openBugs();
    await row(page, "Follow X bug").click({ timeout: 10_000 });
    await bugPage(page, "Follow X bug").waitFor({ timeout: 10_000 });
    await go(page, y);
    await showsList(page, "Follow Y bug");
    await page.locator("#pane-tabs .tab.active .tab-close").click();

    // The pinned tab still has its bug's page and what was being written on it.
    await page.locator("#pane-tabs .tab.pinned .tab-open").click();
    await bugPage(page, "Follow pinned bug").waitFor({ timeout: 10_000 });
    expect(await comment(page).filter({ visible: true }).inputValue()).toBe("Pinned draft");

    // Back in X, Bugs gives X's list, after a refresh too.
    await go(page, x);
    await openBugs();
    await showsList(page, "Follow X bug");
    await reload(page);
    await showsList(page, "Follow X bug");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

// A Bugs tab pinned to A, and the tab following the conversation, opened in B, back in A under it (the pinned one
// stands for it, Can #13093). ✕ on the pinned tab leaves the following one showing A: A's page stays (Codex #36939).
// The Workspace closed shows neither: A's page is forgotten (Codex #36938).
for (const close of ["pinned tab's ✕", "Workspace's ✕"]) {
  const workspace = close.startsWith("Workspace");
  browserTest(`the ${close} on a pinned Bugs tab, the tab following the conversation hidden under it, ${workspace ? "forgets" : "keeps"} that room's bug page (Codex #36938, #36939)`, async () => {
    const tag = workspace ? "Twin closed" : "Twin kept";
    const a = await room(`${tag.replace(" ", "-").toLowerCase()}-a`);
    const b = await room(`${tag.replace(" ", "-").toLowerCase()}-b`);
    await fileBug(a, `${tag} A bug`);
    await fileBug(b, `${tag} B bug`);
    const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
    try {
      await railBugs(page).click({ timeout: 10_000 });
      await row(page, `${tag} A bug`).click({ timeout: 10_000 });
      await bugPage(page, `${tag} A bug`).waitFor({ timeout: 10_000 });
      await page.locator("#pane-tabs .tab.active .tab-pin").click();
      // The following tab, opened in B beside the pinned one (another tab shown first), follows back to A.
      await go(page, b);
      await page.locator('#ws-rail [data-ext="search"]').click();
      await railBugs(page).click();
      await showsList(page, `${tag} B bug`);
      await go(page, a);
      await bugPage(page, `${tag} A bug`).waitFor({ timeout: 10_000 });
      if (workspace) {
        await page.locator("#pane-close").click();
        await railBugs(page).click();
        await showsList(page, `${tag} A bug`);
        await reload(page);
        await showsList(page, `${tag} A bug`);
      } else {
        await page.locator("#pane-tabs .tab.pinned .tab-close").click();
        await page.locator("#pane-tabs .tab.pinned").waitFor({ state: "detached", timeout: 10_000 });
        await bugPage(page, `${tag} A bug`).waitFor({ timeout: 10_000 });
        await reload(page);
        await bugPage(page, `${tag} A bug`).waitFor({ timeout: 10_000 });
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("the Workspace closed on the tab following the conversation keeps a pinned Bugs tab's bug page in another room and its unsent comment, and forgets its own room's (antigravity #36958)", async () => {
  const a = await room("hide-following-a");
  const b = await room("hide-pinned-b");
  await fileBug(a, "Hide following A bug");
  await fileBug(b, "Hide pinned B bug");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${b}`, width: 1400 });
  try {
    await railBugs(page).click({ timeout: 10_000 });
    await row(page, "Hide pinned B bug").click({ timeout: 10_000 });
    await bugPage(page, "Hide pinned B bug").waitFor({ timeout: 10_000 });
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await comment(page).filter({ visible: true }).fill("Pinned B draft");
    // The tab following the conversation, opened in A beside the pinned one (another tab shown first), on A's bug.
    await go(page, a);
    await page.locator('#ws-rail [data-ext="search"]').click();
    await railBugs(page).click();
    await row(page, "Hide following A bug").click({ timeout: 10_000 });
    await bugPage(page, "Hide following A bug").waitFor({ timeout: 10_000 });
    await page.locator("#pane-close").click();

    await railBugs(page).click();
    await showsList(page, "Hide following A bug");
    await page.locator("#pane-tabs .tab.pinned .tab-open").click();
    await bugPage(page, "Hide pinned B bug").waitFor({ timeout: 10_000 });
    expect(await comment(page).filter({ visible: true }).inputValue()).toBe("Pinned B draft");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
