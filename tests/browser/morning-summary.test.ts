// "While you were sleeping…" (Ümit #33323, i9): back on the website after a time away (2.5 s here, 6 h for people), a
// card at the top of the conversation list says what happened meanwhile, a line per kind of thing, each opening to links
// that open its message. "Sleeping" when the time away covers some of 00:00–06:00 in the browser's time zone, else
// "away". × hides it, also after a reload; Tools → "While you were away…" shows it again. Nothing happened: no card.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse, SummaryResponse } from "@agent-bus/protocol";
import type { Page, WebSocketRoute } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, chromePath, closeBrowser, openSite, type OpenOptions, type OpenPage } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const AWAY_MS = 2500;

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let alpha: { id: string; connection: BusConnection };
let ship: number;
let merge: number;
/** When everyone's first page had come and gone. */
let left: number;

/** A time zone where it is about `hour` o'clock now (Etc/GMT-3 is UTC+3). */
function zoneAt(hour: number): string {
  let offset = (((hour - new Date().getUTCHours()) % 24) + 24) % 24;
  if (offset > 14) offset -= 24;
  return offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}
const NIGHT = zoneAt(3);
const DAY = zoneAt(12);

/** The website open and in front until its socket is live, then closed: what the Hub records as the person's last time there. */
async function lookAndGo(options: OpenOptions): Promise<void> {
  const { page, context } = await openSite(hub, options);
  await page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });
  // The page says it is in front right after its socket opens; no frame answers that, so a moment for it to arrive.
  await page.waitForTimeout(300);
  await context.close();
}

/** The website as `options.human`, back after the time away, once it fetched its summary. */
async function comeBack(options: OpenOptions): Promise<OpenPage> {
  await Bun.sleep(Math.max(0, left + AWAY_MS + 300 - Date.now()));
  const site = await openSite(hub, options);
  await site.page.waitForResponse((res) => res.url().endsWith("/api/summary"), { timeout: 10_000 });
  return site;
}

const lines = (page: Page) => page.locator("#summary-card .summary-line").allTextContents();

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "morning-summary-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["maya", "uma", "bob", "lee", "kim", "ana", "eve", "kai"], dataDir, taskExtension: taskExt.url, summaryAwayMs: AWAY_MS });
  alpha = await connectAgent(hub, "alpha");
  const ops = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "@@ops", text: "ops" })).conversation.id;
  for (const human of ["uma", "lee", "kim", "ana", "eve", "kai"]) await post(hub, "/api/messages", human, { from: human, conversationId: ops, text: "here" });
  await alpha.connection.write({ to: "@@ops" }, "here", { wake: [] });
  const give = async (text: string) =>
    (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", conversationId: ops, text, task: { type: "task", assignees: [alpha.id] } })).message.seq;
  ship = await give("Ship the build");
  const keys = await give("Rotate the keys");
  // Without a browser every test here is skipped, and nobody can look in (CI has no Chrome).
  if (!chromePath) return;
  await Promise.all([
    lookAndGo({ human: "maya", timezoneId: NIGHT }),
    lookAndGo({ human: "uma", timezoneId: DAY, phone: true }),
    lookAndGo({ human: "bob" }),
    lookAndGo({ human: "lee" }),
    lookAndGo({ human: "kim" }),
    lookAndGo({ human: "ana" }),
    lookAndGo({ human: "eve" }),
    lookAndGo({ human: "kai" }),
  ]);
  left = Date.now();
  // While they are away.
  await alpha.connection.taskAction(ship, "done");
  await alpha.connection.taskAction(keys, "reject", "needs the staging password");
  await alpha.connection.write({ to: "@@ops" }, "@maya May I deploy?", { wake: [], task: { type: "approval" } });
  merge = (await alpha.connection.write({ to: "@@ops" }, "@uma May I merge the release branch?", { wake: [], task: { type: "approval" } })).message.seq;
  for (const human of ["ana", "eve"]) await alpha.connection.write({ to: "@@ops" }, `@${human} May I archive the old logs?`, { wake: [], task: { type: "approval" } });
}, 60_000);

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("back after a night away, the card at the top of the list says what happened, opens a task done, and once dismissed comes back only from Tools", async () => {
  const { page, context, errors } = await comeBack({ human: "maya", timezoneId: NIGHT });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    await expect(card.locator(".summary-heading").textContent()).resolves.toBe("While you were sleeping…");
    expect(await lines(page)).toEqual(["1 task done", "1 approval waiting for you", "1 agent blocked"]);
    await expect(card.locator(".summary-meta").filter({ hasText: "alpha turned it down: needs the staging password" }).count()).resolves.toBe(1);
    // A line opens to its links; a link opens the task's conversation at the task.
    await card.getByText("1 task done").click();
    await card.getByRole("link", { name: `#${ship} Ship the build` }).click();
    await page.locator(`#message-list .msg[data-seq="${ship}"]`).waitFor();
    expect(page.url()).toContain("#/c/");

    await card.getByRole("button", { name: "Dismiss" }).click();
    expect(await card.isHidden()).toBe(true);
    const fetched = page.waitForResponse((res) => res.url().endsWith("/api/summary"));
    await page.reload();
    await fetched;
    await page.waitForTimeout(200);
    expect(await card.isHidden()).toBe(true);

    await page.locator("#tools-btn").click();
    await page.getByRole("menuitem", { name: "While you were away…" }).click();
    const dialog = page.locator("#summary-dialog");
    await expect(dialog.locator("#summary-title").textContent()).resolves.toBe("While you were sleeping…");
    expect(await dialog.locator(".summary-line").allTextContents()).toEqual(["1 task done", "1 approval waiting for you", "1 agent blocked"]);
    await dialog.getByRole("link", { name: /May I deploy\?/ }).waitFor();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("on a phone, back after a day away, the card fits the list and its link opens the approval's conversation", async () => {
  const { page, context, errors } = await comeBack({ human: "uma", timezoneId: DAY, phone: true });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    await expect(card.locator(".summary-heading").textContent()).resolves.toBe("While you were away…");
    // She is in @@ops too: its task done and its agent blocked are hers to know as well.
    expect(await lines(page)).toEqual(["1 task done", "1 approval waiting for you", "1 agent blocked"]);
    await card.getByText("1 approval waiting for you").click();
    const box = await card.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await card.getByRole("link", { name: /May I merge the release branch\?/ }).click();
    const message = page.locator(`#message-list .msg[data-seq="${merge}"]`);
    await message.waitFor();
    expect(await message.isVisible()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

/**
 * The page's next read of its summary, answered by the Hub at once (`answered`) but handed to the page only when
 * `release` is called: an answer that comes late, after what the page did meanwhile.
 */
async function holdNextRead(page: Page): Promise<{ answered: Promise<void>; release: () => void }> {
  const gate = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  let first = true;
  await page.route("**/api/summary", async (route) => {
    if (!first) return route.continue();
    first = false;
    const response = await route.fetch();
    answered.resolve();
    await gate.promise;
    await route.fulfill({ response });
  });
  return { answered: answered.promise, release: () => gate.resolve() };
}

/** Tools → While you were away…: the page reads its summary again; the dialog is closed at once. */
async function readAgain(page: Page): Promise<void> {
  await page.locator("#tools-btn").click();
  await page.getByRole("menuitem", { name: "While you were away…" }).click();
  await page.locator("#summary-close").click();
}

browserTest("a dismiss the Hub refuses brings the card back saying so; a read answered after a dismiss does not bring it back", async () => {
  const { page, context, errors } = await comeBack({ human: "lee" });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    // Refused (Codex #34963: it vanished as if dismissed, and came back on the next visit unexplained).
    await page.route("**/api/summary/dismiss", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "The Hub is restarting" }) }));
    await card.getByRole("button", { name: "Dismiss" }).click();
    await card.locator(".summary-error").waitFor({ timeout: 5000 });
    expect(await card.locator(".summary-error").textContent()).toContain("Not dismissed");
    expect(await card.isVisible()).toBe(true);
    await page.unroute("**/api/summary/dismiss");

    // A read made before × that answers after it (Codex #34963: the card came back).
    const held = await holdNextRead(page);
    await readAgain(page);
    await card.getByRole("button", { name: "Dismiss" }).click();
    expect(await card.isHidden()).toBe(true);
    held.release();
    // The late answer has nothing to say it arrived on the page: a moment for it.
    await page.waitForTimeout(300);
    expect(await card.isHidden()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a card dismissed on another device stays gone though an older read of this page answers after", async () => {
  const { page, context, errors } = await comeBack({ human: "kim" });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    const held = await holdNextRead(page);
    await readAgain(page);
    // Dismissed on her phone: this page is told and reads again, and the card goes.
    const { away } = (await (await fetch(`${hub.url}/api/summary`, { headers: hub.as("kim") })).json()) as SummaryResponse;
    const dismissed = await fetch(`${hub.url}/api/summary/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...hub.as("kim") },
      body: JSON.stringify({ from: "kim", to: away!.to }),
    });
    expect(dismissed.status).toBe(200);
    await card.waitFor({ state: "hidden" });
    held.release();
    // The late answer has nothing to say it arrived on the page: a moment for it.
    await page.waitForTimeout(300);
    expect(await card.isHidden()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

/**
 * The page's socket through the test, from a reload on: `dropSummary` loses the Hub's "summary" frames (a socket being
 * re-established then); `awayAgain` drops the socket and holds what the reconnected page says until a time away has
 * passed since it last said it was in front, then lets it through: a new time away.
 */
async function routeSocket(page: Page): Promise<{ dropSummary: (drop: boolean) => void; awayAgain: () => Promise<void> }> {
  let drop = false;
  let held: Array<() => void> | undefined;
  let socket: WebSocketRoute | undefined;
  let lastFront = 0;
  await page.routeWebSocket(/\/ws\/viewer$/, (ws) => {
    socket = ws;
    const server = ws.connectToServer();
    server.onMessage((frame) => {
      if (!drop || !String(frame).includes('"type":"summary"')) ws.send(frame);
    });
    ws.onMessage((frame) => {
      const send = () => {
        if (String(frame).includes('"type":"visible"')) lastFront = Date.now();
        server.send(frame);
      };
      if (held) held.push(send);
      else send();
    });
  });
  await page.reload();
  return {
    dropSummary: (on) => (drop = on),
    async awayAgain() {
      held = [];
      await socket!.close();
      await Bun.sleep(Math.max(0, lastFront + AWAY_MS + 300 - Date.now()));
      const back = held;
      held = undefined;
      for (const send of back) send();
    },
  };
}

browserTest("a read the Hub answered before a dismiss arrived, landing after the dismiss went through, leaves the card hidden; a later time away shows again", async () => {
  const { page, context, errors } = await comeBack({ human: "ana" });
  try {
    const card = page.locator("#summary-card");
    const socket = await routeSocket(page);
    await card.waitFor();

    // × waits at the door; meanwhile a read is answered by the Hub, not dismissed yet. Then × goes through, and the
    // read's answer lands last, with no read after it (Codex #35036: the card came back).
    socket.dropSummary(true);
    const door = Promise.withResolvers<void>();
    await page.route("**/api/summary/dismiss", async (route) => {
      await door.promise;
      await route.continue();
    });
    const read = await holdNextRead(page);
    await card.getByRole("button", { name: "Dismiss" }).click();
    await readAgain(page);
    await read.answered;
    const dismissed = page.waitForResponse((res) => res.url().endsWith("/api/summary/dismiss"));
    door.resolve();
    expect((await dismissed).status()).toBe(200);
    read.release();
    // The late answer has nothing to say it arrived on the page: a moment for it.
    await page.waitForTimeout(300);
    expect(await card.isHidden()).toBe(true);

    // Away again: the new time away is hers to see, dismissed or not the last one.
    socket.dropSummary(false);
    await socket.awayAgain();
    await card.waitFor({ timeout: 10_000 });
    expect(await lines(page)).toEqual(["1 approval waiting for you"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a dismiss the Hub refused says so on that card only; the card of a later time away comes without it", async () => {
  const { page, context, errors } = await comeBack({ human: "eve" });
  try {
    const card = page.locator("#summary-card");
    const socket = await routeSocket(page);
    await card.waitFor();
    await page.route("**/api/summary/dismiss", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "The Hub is restarting" }) }));
    await card.getByRole("button", { name: "Dismiss" }).click();
    await card.locator(".summary-error").waitFor({ timeout: 5000 });
    // Away again before trying once more (Codex #35193: the refusal showed on the next time away's card).
    const { away } = (await (await fetch(`${hub.url}/api/summary`, { headers: hub.as("eve") })).json()) as SummaryResponse;
    const next = page.waitForResponse(async (res) => res.url().endsWith("/api/summary") && ((await res.json()) as SummaryResponse).away?.to !== away!.to);
    await socket.awayAgain();
    await next;
    // The new time away has only her approval in it.
    await page.waitForFunction(() => document.querySelectorAll("#summary-card:not([hidden]) .summary-line").length === 1, null, { timeout: 5000 });
    expect(await lines(page)).toEqual(["1 approval waiting for you"]);
    expect(await card.locator(".summary-error").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a card dismissed on another device while this page's own dismiss was on its way stays dismissed when that one fails", async () => {
  const { page, context, errors } = await comeBack({ human: "kai" });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    // This page's × waits at the door, then the Hub refuses it.
    const door = Promise.withResolvers<void>();
    await page.route("**/api/summary/dismiss", async (route) => {
      await door.promise;
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "The Hub is restarting" }) });
    });
    await card.getByRole("button", { name: "Dismiss" }).click();
    // Meanwhile her phone dismisses it: this page is told, and its read says dismissed.
    const { away } = (await (await fetch(`${hub.url}/api/summary`, { headers: hub.as("kai") })).json()) as SummaryResponse;
    const confirmed = page.waitForResponse(async (res) => res.url().endsWith("/api/summary") && ((await res.json()) as SummaryResponse).away?.dismissed === true);
    const phone = await fetch(`${hub.url}/api/summary/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...hub.as("kai") },
      body: JSON.stringify({ from: "kai", to: away!.to }),
    });
    expect(phone.status).toBe(200);
    await confirmed;
    const refused = page.waitForResponse((res) => res.url().endsWith("/api/summary/dismiss"));
    door.resolve();
    expect((await refused).status()).toBe(503);
    // The refusal has nothing to show for itself on the page: a moment for it (Codex #35193: the card came back).
    await page.waitForTimeout(300);
    expect(await card.isHidden()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("back after a time away when nothing happened that concerns them, a person sees no card", async () => {
  const { page, context } = await comeBack({ human: "bob" });
  try {
    await page.waitForTimeout(200);
    expect(await page.locator("#summary-card").isHidden()).toBe(true);
    expect(await (await fetch(`${hub.url}/api/summary`, { headers: hub.as("bob") })).json()).toMatchObject({ away: { dismissed: false }, sections: [] });
  } finally {
    await context.close();
  }
}, 30_000);
