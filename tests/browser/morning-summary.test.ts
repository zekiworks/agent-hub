// "While you were away…" (Ümit #33323, i9; #36845): back on the website after a time away (2.5 s here, 6 h for people),
// a card at the top of the conversation list says what happened meanwhile, a line per kind of thing, each opening to
// links that open its message: what needs you first and open, the rest folded; of the messages waiting for your answer
// the 5 that most need you, then "See all". The same title by night or day. Its title row drags it (mouse or finger),
// kept per device; a double click or tap puts it back. × hides it, also after a reload; Tools → "While you were
// away…" shows it again. Nothing happened: no card.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BoxNeedsBody, NeedsResponse, PostMessageResponse, SummaryResponse } from "@agent-bus/protocol";
import type { Locator, Page, WebSocketRoute } from "playwright-core";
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
/** "Waiting for your answer" for zoe: one model says a question needs her, a second only an urgent one. */
let needsBox: Bun.Server<undefined>;
/** Zoe's questions, oldest first: the urgent one, then six plain ones. */
let questions: number[] = [];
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
  needsBox = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { message } = (await req.json()) as BoxNeedsBody;
      const asks = message.text.includes("?");
      const urgent = message.text.includes("urgent");
      if (message.text.includes("@ivy")) return Response.json({ verdicts: { d1: { needs: message.text.includes("colour"), p: 0.9 } } });
      return Response.json({ verdicts: { d1: { needs: asks, p: asks ? 0.7 : 0.1 }, omni: { needs: urgent, p: urgent ? 0.9 : 0.2 } } });
    },
  });
  writeFileSync(path.join(dataDir, "attention-people.txt"), "zoe\nivy\n");
  hub = startHub({
    humans: ["maya", "uma", "bob", "lee", "kim", "ana", "eve", "kai", "zoe", "ivy", "lia"],
    dataDir,
    taskExtension: taskExt.url,
    boxes: { needs: { url: `http://127.0.0.1:${needsBox.port}`, role: "needs" } },
    summaryAwayMs: AWAY_MS,
  });
  alpha = await connectAgent(hub, "alpha");
  const ops = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "@@ops", text: "ops" })).conversation.id;
  for (const human of ["uma", "lee", "kim", "ana", "eve", "kai", "ivy"]) await post(hub, "/api/messages", human, { from: human, conversationId: ops, text: "here" });
  await alpha.connection.write({ to: "@@ops" }, "here", { wake: [] });
  await post(hub, "/api/messages", "lia", { from: "lia", to: "@@garden", text: "here" });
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
    lookAndGo({ human: "zoe" }),
    lookAndGo({ human: "ivy" }),
    lookAndGo({ human: "lia" }),
  ]);
  left = Date.now();
  // While they are away.
  await alpha.connection.taskAction(ship, "done");
  await alpha.connection.taskAction(keys, "reject", "needs the staging password");
  await alpha.connection.write({ to: "@@ops" }, "@maya May I deploy?", { wake: [], task: { type: "approval" } });
  merge = (await alpha.connection.write({ to: "@@ops" }, "@uma May I merge the release branch?", { wake: [], task: { type: "approval" } })).message.seq;
  for (const what of ["sell the boat", "paint the door", "feed the owl"]) await alpha.connection.write({ to: "@@ops" }, `@ivy May I ${what}?`, { wake: [], task: { type: "approval" } });
  for (let n = 1; n <= 26; n++) await alpha.connection.write({ to: "@@garden" }, `@lia May I plant tree ${n}?`, { wake: [], task: { type: "approval" } });
  await alpha.connection.write({ to: "@@ops" }, "@ivy Which colour for the door?", { wake: [] });
  for (const human of ["ana", "eve"]) await alpha.connection.write({ to: "@@ops" }, `@${human} May I archive the old logs?`, { wake: [], task: { type: "approval" } });
  // Seven questions for zoe: the oldest is the one both models say needs her.
  for (const text of ["urgent: which server do we restore?", ...[1, 2, 3, 4, 5, 6].map((n) => `Question ${n}: which colour?`)]) {
    questions.push((await alpha.connection.write({ to: "@zoe" }, text, { wake: [] })).message.seq);
  }
  const deadline = Date.now() + 10_000;
  while ((await (await fetch(`${hub.url}/api/needs?from=zoe`, { headers: hub.as("zoe") })).json() as NeedsResponse).items.length < 7) {
    if (Date.now() > deadline) throw new Error("zoe's questions were never judged");
    await Bun.sleep(50);
  }
}, 60_000);

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  needsBox?.stop(true);
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("back after a night away, the card at the top of the list says what happened, opens a task done, and once dismissed comes back only from Tools", async () => {
  const { page, context, errors } = await comeBack({ human: "maya", timezoneId: NIGHT });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    // Back after a night: the same title as by day.
    await expect(card.locator(".summary-heading").textContent()).resolves.toBe("While you were away…");
    // What needs her first and open; what happened folded.
    expect(await lines(page)).toEqual(["1 approval waiting for you", "1 agent blocked", "1 task done"]);
    expect(await card.locator("details.summary-section").evaluateAll((all) => all.map((d) => [(d as HTMLElement).dataset.kind, (d as HTMLDetailsElement).open]))).toEqual([
      ["approvals", true],
      ["blocked", false],
      ["done", false],
    ]);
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
    await expect(dialog.locator("#summary-title").textContent()).resolves.toBe("While you were away…");
    expect(await dialog.locator(".summary-line").allTextContents()).toEqual(["1 approval waiting for you", "1 agent blocked", "1 task done"]);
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
    expect(await lines(page)).toEqual(["1 approval waiting for you", "1 agent blocked", "1 task done"]);
    const box = await card.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // A finger on the title row drags it to the screen's bottom corner: the card stops wholly on screen. Two taps put
    // it back, and their click does not open what is under the finger then.
    const head = card.locator(".summary-head");
    const at = (await head.boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
    const [x0, y0] = [at.x + 40, at.y + at.height / 2];
    await touch("touchStart", x0, y0);
    for (let step = 1; step <= 10; step++) await touch("touchMove", x0 + ((385 - x0) * step) / 10, y0 + ((835 - y0) * step) / 10);
    await touch("touchEnd", 385, 835);
    expect(await card.evaluate((c) => c.classList.contains("summary-floating"))).toBe(true);
    const moved = (await card.boundingBox())!;
    expect(moved.y).toBeGreaterThan(box!.y);
    expect(Math.abs(moved.y + moved.height - 844)).toBeLessThanOrEqual(1);
    expect(Math.abs(moved.x + moved.width - 390)).toBeLessThanOrEqual(1);
    // A folded section unfolded down there grows the card: it moves up to stay on screen, its last link reachable
    // (Codex #36849).
    await card.getByText("1 task done").click();
    const ship = card.getByRole("link", { name: /Ship the build/ });
    await ship.waitFor();
    await page.waitForFunction(() => {
      const r = document.getElementById("summary-card")!.getBoundingClientRect();
      return r.bottom <= innerHeight + 1;
    });
    const grown = (await card.boundingBox())!;
    expect(grown.height).toBeGreaterThan(moved.height);
    const link = (await ship.boundingBox())!;
    expect(link.y + link.height).toBeLessThanOrEqual(844 + 1);
    const again = (await head.boundingBox())!;
    for (let tap = 0; tap < 2; tap++) {
      await touch("touchStart", again.x + 40, again.y + again.height / 2);
      await touch("touchEnd", again.x + 40, again.y + again.height / 2);
    }
    expect(await card.evaluate((c) => c.classList.contains("summary-floating"))).toBe(false);
    expect(await page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith("agent-bus.summaryCardAt")))).toBe(false);
    expect(await page.locator(".app").evaluate((app) => app.classList.contains("phone-list"))).toBe(true);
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

browserTest("of many messages waiting for an answer the card shows the 5 most needing and See all; dragged by its title it stays on screen, is kept over a reload, and a double click puts it back", async () => {
  const { page, context, errors } = await comeBack({ human: "zoe" });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    expect(await lines(page)).toEqual(["7 messages waiting for your answer"]);
    // Both models say the oldest needs her: it comes first, then the newest of the rest.
    const shown = await card.locator(".summary-link").evaluateAll((links) => links.map((a) => Number(a.textContent!.match(/^#(\d+)/)![1])));
    expect(shown).toEqual([0, 6, 5, 4, 3].map((i) => questions[i]!));
    expect(await card.getByRole("button", { name: "See all in your Inbox" }).isVisible()).toBe(true);

    // Dragged by its title row, far past the window's right and bottom: it stays wholly on screen.
    const head = card.locator(".summary-head");
    const at = (await head.boundingBox())!;
    await page.mouse.move(at.x + 40, at.y + at.height / 2);
    await page.mouse.down();
    await page.mouse.move(700, 400, { steps: 5 });
    await page.mouse.move(5000, 5000, { steps: 5 });
    await page.mouse.up();
    const corner = (await card.boundingBox())!;
    expect(Math.abs(corner.x + corner.width - 1280)).toBeLessThanOrEqual(1);
    expect(Math.abs(corner.y + corner.height - 900)).toBeLessThanOrEqual(1);
    // Moved back in, then kept where it was left over a reload.
    await page.mouse.move(corner.x + 40, corner.y + 12);
    await page.mouse.down();
    await page.mouse.move(corner.x - 560, corner.y - 312, { steps: 5 });
    await page.mouse.up();
    const left = (await card.boundingBox())!;
    const fetched = page.waitForResponse((res) => res.url().endsWith("/api/summary"));
    await page.reload();
    await fetched;
    await card.waitFor();
    const kept = (await card.boundingBox())!;
    expect([Math.round(kept.x), Math.round(kept.y)]).toEqual([Math.round(left.x), Math.round(left.y)]);
    // Its lists still open and its links still work while it floats.
    expect(await card.locator(".summary-link").count()).toBe(5);

    // A double click on the title row puts it back atop the list and forgets the place.
    await card.locator(".summary-heading").dblclick();
    expect(await card.evaluate((c) => c.classList.contains("summary-floating"))).toBe(false);
    expect(await page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith("agent-bus.summaryCardAt")))).toBe(false);

    // See all: the Inbox, For me, with every one of them.
    await card.getByRole("button", { name: "See all in your Inbox" }).click();
    const waiting = page.locator(".needs-list .needs-item");
    await waiting.first().waitFor();
    expect(await waiting.count()).toBe(7);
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

browserTest("an approval decided here or on another device is marked at once in the card, and no longer counts as waiting (Ümit #51031)", async () => {
  const { page, context, errors } = await comeBack({ human: "ivy" });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    expect((await lines(page))[0]).toBe("3 approvals waiting for you");
    const item = (what: string) => card.locator('[data-kind="approvals"] .summary-item', { hasText: what });
    // What she folded or opened stays so when the card is drawn again.
    await card.getByText("1 task done").click();

    await item("sell the boat").getByRole("link").click();
    const message = page.locator("#message-list .msg", { hasText: "May I sell the boat?" });
    await message.getByRole("button", { name: /Approve/ }).first().click();
    await item("sell the boat").getByText("✓ You approved this").waitFor({ timeout: 5000 });
    const door = Number(/#(\d+)/.exec((await item("paint the door").getByRole("link").textContent())!)![1]);
    await post(hub, `/api/tasks/${door}/reject`, "ivy", { from: "ivy", reason: "not now" });
    await item("paint the door").getByText("✕ You denied this").waitFor({ timeout: 5000 });
    expect((await lines(page))[0]).toBe("1 approval waiting for you, 2 decided");
    expect(await card.locator(".summary-item .summary-link").first().textContent()).toContain("feed the owl");
    expect(await card.locator('details[data-kind="done"]').evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/away.png` });

    const owl = Number(/#(\d+)/.exec((await item("feed the owl").getByRole("link").textContent())!)![1]);
    await post(hub, `/api/tasks/${owl}/done`, "ivy", { from: "ivy" });
    await page.waitForFunction(() => document.querySelector("#summary-card .summary-line")?.textContent === "3 approvals decided");

    const comment = async (row: Locator, quoted: string, text: string) => {
      await row.getByRole("button", { name: "Comment" }).click({ timeout: 5000 });
      await page.locator("#reply-bar", { hasText: quoted }).waitFor({ timeout: 5000 });
      await page.locator("#composer-input").fill(text);
      await page.keyboard.press("Enter");
      await page.locator("#message-list .msg", { hasText: text }).waitFor({ timeout: 5000 });
    };
    // What she answers is marked, too.
    const colour = card.locator('[data-kind="needs"] .summary-item', { hasText: "Which colour" });
    await comment(colour, "Which colour", "Blue.");
    await colour.getByText("✓ You answered this").waitFor({ timeout: 5000 });
    // A word about one decided already is a reply to it, and decides nothing again (Ümit #51042).
    await comment(item("sell the boat"), "sell the boat", "Not before May.");
    expect(await item("sell the boat").getByText("✓ You approved this").isVisible()).toBe(true);
    expect((await lines(page))[1]).toBe("1 message answered");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/away-all.png` });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("more that wait than it lists hide nothing she decided, and a read that fails says so and is made again (Codex #51057)", async () => {
  const { page, context, errors } = await comeBack({ human: "lia" });
  try {
    const card = page.locator("#summary-card");
    await card.waitFor();
    expect((await lines(page))[0]).toBe("26 approvals waiting for you");
    const { sections } = (await (await fetch(`${hub.url}/api/summary`, { headers: hub.as("lia") })).json()) as SummaryResponse;
    const seqs = sections.find((section) => section.kind === "approvals")!.items.map((item) => item.seq);
    const approve = (seq: number) => post(hub, `/api/tasks/${seq}/done`, "lia", { from: "lia" });
    for (const seq of seqs.slice(0, 5)) await approve(seq);
    await card.getByText("21 approvals waiting for you, 5 decided").waitFor({ timeout: 5000 });
    expect(await card.getByText("✓ You approved this").count()).toBe(5);

    // The one read that the last decision brings fails: what shows stays, says so, and comes right by itself.
    let failed = 0;
    await page.route("**/api/summary", (route) => (failed++ === 0 ? route.fulfill({ status: 503, json: { error: "busy" } }) : route.continue()));
    await approve(seqs[5]!);
    await card.getByText(/^This may be out of date: .*Trying again…$/).waitFor({ timeout: 5000 });
    expect((await lines(page))[0]).toBe("21 approvals waiting for you, 5 decided");
    await card.getByText("20 approvals waiting for you, 6 decided").waitFor({ timeout: 10_000 });
    expect(await card.getByText("This may be out of date").count()).toBe(0);

    // The latest five on the card, all of them behind the button.
    expect(await card.getByText("✓ You approved this").count()).toBe(5);
    await card.getByRole("button", { name: "1 more decided" }).click();
    expect(await page.locator("#summary-dialog").getByText("✓ You approved this").count()).toBe(6);
    expect(errors.filter((error) => !error.includes("503"))).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("before anything could be read, the dialog says that and not that there was no time away, and fills in by itself (Codex #51076)", async () => {
  const { page, context, errors } = await comeBack({ human: "lia" });
  try {
    await page.locator("#summary-card").waitFor();
    let down = true;
    await page.route("**/api/summary", (route) => (down ? route.fulfill({ status: 503, json: { error: "busy" } }) : route.continue()));
    await page.reload();
    await page.getByRole("button", { name: /^Tools/ }).click();
    await page.locator("#summary-btn").click();
    const dialog = page.locator("#summary-dialog");
    await dialog.getByText(/^Could not be read: .*Trying again…$/).waitFor({ timeout: 5000 });
    expect(await dialog.getByText("No time away yet").count()).toBe(0);
    down = false;
    await dialog.locator(".summary-section").first().waitFor({ timeout: 10_000 });
    expect(await dialog.getByText("Could not be read").count()).toBe(0);
    expect(errors.filter((error) => !error.includes("503"))).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
