// Settings → Who may notify me (Can #38941, #38948), as a person uses it: the choice is saved at once, stays after a
// reload, follows on their other open page and goes back when it is not saved; a quiet @system shows no banner though its
// message counts as unread, an approval still does; and an agent's message in a thread they wrote in alerts when they
// chose that, live and for what came while the page was away.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page, WebSocketRoute } from "playwright-core";
import { BusConnection } from "../../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `who-may-notify-${crypto.randomUUID()}`;
const GPU = "GPU-aaaa1111-2222-3333-4444-555566667777";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let alpha: BusConnection;
/** @@ops: carol, uma and alpha; @@lounge, where carol's page is. */
let ops: string;
let lounge: string;

const say = async (from: string, text: string, where: Record<string, unknown>): Promise<PostMessageResponse> => post(hub, "/api/messages", from, { from, text, ...where });
const agentSays = (text: string, where: { to: string } | { replyToSeq: number }, more: Record<string, unknown> = {}) => alpha.write(where, text, { wake: [], ...more });
const choose = (sender: string, level: string) => post(hub, "/api/settings", "carol", { from: "carol", key: "notifyFrom", value: { sender, level } });

/** @system tells carol in her DM with it that uma ended her booking. */
async function bookingNotice(): Promise<void> {
  const { reservation } = await post<{ reservation: { id: string } }>(hub, "/api/reservations", "carol", { from: "carol", resource: "host1 GPU 2", hours: 1, purpose: "run" });
  await post(hub, `/api/reservations/${reservation.id}/release`, "uma", { from: "uma" });
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "who-may-notify-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  // The website is built on first request; built now, it does not change version (and reload) under a test.
  for (const asset of ["/", "/app.js", "/styles.css"]) await (await fetch(`${hub.url}${asset}`)).arrayBuffer();
  hub.approveAgent(TOKEN);
  const joined = Promise.withResolvers<string>();
  alpha = new BusConnection({ url: hub.url, host: "studio", harness: "omp", path: "/work/alpha", token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  alpha.connect();
  await joined.promise;
  ops = (await say("carol", "start", { to: "@@ops" })).conversation.id;
  lounge = (await say("carol", "start", { to: "@@lounge" })).conversation.id;
  await say("uma", "here", { to: "@@ops" });
  await agentSays("here", { to: "@@ops" });
  const seen = { host: "host1.lan", at: Date.now(), gpus: [{ uuid: GPU, index: 2, model: "RTX", memoryTotal: 97887, memoryUsed: 0, utilization: 0 }], processes: [] };
  const res = await fetch(`${hub.url}/api/observations`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(seen) });
  expect(res.status).toBe(200);
}, 30_000);

afterAll(async () => {
  alpha?.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const rowOf = (page: Page, sender: string) => page.getByRole("radiogroup", { name: `Notifications from @${sender}` });
const choice = (page: Page, sender: string, label: string) => rowOf(page, sender).getByRole("radio", { name: label, exact: true });
/** Waits until `sender` is on `label` in the open Settings of `page`. */
const isOn = async (page: Page, sender: string, label: string): Promise<void> => {
  await page.waitForFunction(
    ([s, l]) => [...document.querySelectorAll<HTMLInputElement>(`.notify-from-row[data-sender="${s}"] input`)].some((radio) => radio.checked && radio.labels?.[0]?.textContent === l),
    [sender, label] as const,
    { timeout: 10_000 }
  );
};

browserTest("a choice is saved at once, stays after a reload, shows on her other open page, and goes back when the Hub refuses it", async () => {
  const desk = await openSite(hub, { hash: `#/c/${lounge}` });
  const phone = await openSite(hub, { phone: true });
  try {
    for (const { page } of [desk, phone]) {
      await page.locator("#settings-btn").click({ timeout: 10_000 });
      await isOn(page, "system", "For me");
    }
    // Only others are offered: @system, the people, the agents.
    expect(await desk.page.locator(".notify-from-name").allTextContents()).toEqual(["@system", "@uma", "@alpha"]);
    await choice(desk.page, "system", "Quiet").click();
    await isOn(phone.page, "system", "Quiet");
    // By the keyboard, the next one to the right.
    await choice(desk.page, "alpha", "For me").focus();
    await desk.page.keyboard.press("ArrowRight");
    await isOn(phone.page, "alpha", "Threads I follow");
    // Thumb-sized on the phone, and nothing runs off to the side.
    const sizes = await phone.page.locator(".notify-from .segmented-option").evaluateAll((all) => all.map((o) => o.getBoundingClientRect()).map((r) => ({ height: r.height, right: r.right })));
    for (const { height, right } of sizes) {
      expect(height).toBeGreaterThanOrEqual(44);
      expect(right).toBeLessThanOrEqual(390);
    }
    const spill = await phone.page.locator("#settings-dialog, .notify-from .segmented").evaluateAll((all) => all.map((e) => e.scrollWidth - e.clientWidth));
    expect(spill).toEqual([0, 0, 0, 0]);

    await desk.page.reload();
    await desk.page.locator("#settings-btn").click({ timeout: 10_000 });
    await isOn(desk.page, "system", "Quiet");
    await isOn(desk.page, "alpha", "Threads I follow");

    await desk.page.route("**/api/settings", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"The disk is full"}' }));
    await choice(desk.page, "uma", "Mentions only").click();
    await desk.page.locator(".notify-from-note", { hasText: "Not saved: The disk is full. @uma stays on For me." }).waitFor({ timeout: 10_000 });
    await isOn(desk.page, "uma", "For me");
    expect([...desk.errors, ...phone.errors]).toEqual([]);
  } finally {
    await desk.context.close();
    await phone.context.close();
    await choose("system", "for-me");
    await choose("alpha", "for-me");
  }
}, 60_000);

/** carol's page on @@lounge, its own notifications allowed and recorded (as in assigned-approval-alerts.test.ts). */
async function openLounge(): Promise<{ page: Page; notified(): Promise<string[]>; close(): Promise<void>; errors: string[] }> {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lounge}` });
  await context.addInitScript(() => {
    const shown: string[] = [];
    (window as unknown as { shown: string[] }).shown = shown;
    Object.defineProperty(window, "Notification", { value: { permission: "granted", requestPermission: async () => "granted" }, configurable: true });
    ServiceWorkerRegistration.prototype.showNotification = async function (_title: string, options?: NotificationOptions) {
      shown.push(options?.body ?? "");
    };
  });
  await page.reload();
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.waitForLoadState("networkidle");
  return { page, errors, notified: () => page.evaluate(() => (window as unknown as { shown: string[] }).shown), close: () => context.close() };
}

/**
 * Loads `page` again on a connection the test can cut: what is written in `during` the page misses, then it reconnects.
 * It has heard a message of uma's in @@ops by then: what came before that one is not missed.
 */
async function cuttable(page: Page): Promise<(during: () => Promise<void>) => Promise<void>> {
  let away = false;
  let sockets: WebSocketRoute[] = [];
  let heard = "";
  await page.routeWebSocket(/\/ws\/viewer/, (ws) => {
    const server = ws.connectToServer();
    sockets.push(ws);
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (away) return;
      ws.send(m);
      if (String(m).startsWith('{"type":"message"')) heard = String(m);
    });
  });
  await page.reload();
  await page.waitForLoadState("networkidle");
  await page.locator("#conversation-list").getByText("ops").first().waitFor({ timeout: 10_000 });
  await say("uma", "good evening", { conversationId: ops });
  for (const deadline = Date.now() + 10_000; !heard.includes("good evening"); await Bun.sleep(20)) if (Date.now() > deadline) throw new Error("the page hears nothing");
  return async (during) => {
    away = true;
    await during();
    away = false;
    const cut = sockets;
    sockets = [];
    for (const ws of cut) await ws.close();
  };
}

const banner = (page: Page, text: string) => page.locator(".answer-toast").filter({ hasText: text });
/** The page's one banner says `text` and holds only that message; then it is closed. */
async function onlyBanner(page: Page, text: string): Promise<void> {
  await banner(page, text).waitFor({ timeout: 15_000 });
  expect(await page.locator(".answer-toast").getAttribute("data-count")).toBe("1");
  await page.locator(".answer-toast-close").click();
  await page.locator(".answer-toast").waitFor({ state: "detached", timeout: 10_000 });
}
/** alpha asks carol in @@ops for an approval (or gives her a task). Her name is taken off its text. */
const ask = (text: string, type = "approval") => agentSays(`@carol ${text}`, { to: "@@ops" }, { task: { type } });
/** The unread count on `name`'s row in the sidebar. */
const unread = (page: Page, name: string) => page.locator(".side-item").filter({ hasText: name }).locator(".badge").first();

browserTest("a quiet @system shows no banner, its message still unread; a quiet agent's approval still alerts", async () => {
  const { page, notified, close, errors } = await openLounge();
  try {
    // As today, first: a booking notice comes with a banner.
    await bookingNotice();
    await banner(page, "released your reservation").waitFor({ timeout: 10_000 });
    await banner(page, "released your reservation").locator(".answer-toast-close").click();
    await banner(page, "released your reservation").waitFor({ state: "detached", timeout: 10_000 });
    expect(await unread(page, "system").textContent()).toBe("1");

    await choose("system", "quiet");
    await choose("alpha", "quiet");
    await bookingNotice();
    await agentSays("@carol only chatter", { to: "@carol" });
    await agentSays("@carol May I restart the queue?", { to: "@carol" }, { task: { type: "approval" } });
    // The approval came last: with its banner there, the others' would be too.
    await banner(page, "May I restart the queue?").waitFor({ timeout: 10_000 });
    expect(await page.locator(".answer-toast").count()).toBe(1);
    expect(await banner(page, "May I restart the queue?").getAttribute("data-count")).toBe("1");
    expect(await notified()).toEqual(["May I restart the queue?"]);
    // All of it unread as ever.
    expect(await unread(page, "system").textContent()).toBe("2");
    expect(await unread(page, "alpha").textContent()).toBe("2");
    expect(errors).toEqual([]);
  } finally {
    await close();
    await choose("system", "for-me");
    await choose("alpha", "for-me");
  }
}, 60_000);

browserTest("Threads I follow: a message in a thread she wrote in alerts, live and after the page was away; a loose one or another thread's does not", async () => {
  await choose("alpha", "following");
  const mine = (await say("uma", "Release notes", { conversationId: ops })).message.seq;
  await say("carol", "fine by me", { replyToSeq: mine });
  const after = (await say("uma", "and the title?", { replyToSeq: mine })).message.seq;
  const others = (await say("uma", "Lunch", { conversationId: ops })).message.seq;
  const { page, notified, close, errors } = await openLounge();
  try {
    const whileAway = await cuttable(page);
    await agentSays("title follows", { replyToSeq: after });
    await banner(page, "title follows").waitFor({ timeout: 10_000 });
    await agentSays("pizza", { replyToSeq: others });
    await agentSays("talking to nobody", { to: "@@ops" });
    // A mention after them: had they alerted, the one banner of @@ops would count them too.
    await agentSays("@carol done", { to: "@@ops" });
    await banner(page, "done").waitFor({ timeout: 10_000 });
    expect(await page.locator(".answer-toast").getAttribute("data-count")).toBe("2");
    expect(await notified()).toEqual(["title follows", "@carol done"]);

    // Away: the page's connection hears nothing, then drops and comes back.
    await banner(page, "done").locator(".answer-toast-close").click();
    await page.locator(".answer-toast").waitFor({ state: "detached", timeout: 10_000 });
    await whileAway(async () => {
      await agentSays("title is in", { replyToSeq: after });
      await agentSays("more pizza", { replyToSeq: others });
      await agentSays("still nobody", { to: "@@ops" });
      // Deleted before she is back: it must not take the banner of the one she missed.
      const { message } = await agentSays("wrong window", { replyToSeq: after });
      await post(hub, `/api/messages/${message.seq}/delete`, "carol", { from: "carol" });
    });
    await banner(page, "title is in").waitFor({ timeout: 15_000 });
    expect(await page.locator(".answer-toast").getAttribute("data-count")).toBe("1");
    expect(errors).toEqual([]);
  } finally {
    await close();
    await choose("alpha", "for-me");
  }
}, 60_000);

browserTest("banners by level: a message right after hers, a followed thread in a muted room, and one she deleted her words from", async () => {
  const { page, close, errors } = await openLounge();
  try {
    // Opened once, so the page knows what was written last there.
    await page.evaluate((id) => (location.hash = `#/c/${id}`), ops);
    await page.locator("#messages, .msg").filter({ hasText: "start" }).first().waitFor({ timeout: 10_000 });
    await page.evaluate((id) => (location.hash = `#/c/${id}`), lounge);
    await say("carol", "anyone on the queue?", { conversationId: ops });
    await agentSays("right after hers", { to: "@@ops" });
    await onlyBanner(page, "right after hers");

    await choose("alpha", "mentions");
    await say("carol", "and the cache?", { conversationId: ops });
    await agentSays("after hers, no name", { to: "@@ops" });
    await agentSays("@carol the cache is fine", { to: "@@ops" });
    await onlyBanner(page, "the cache is fine");

    await choose("alpha", "following");
    const followed = (await say("carol", "Colours?", { conversationId: ops })).message.seq;
    const green = (await say("uma", "Green", { replyToSeq: followed })).message.seq;
    await onlyBanner(page, "Green");
    await post(hub, `/api/conversations/${ops}/notify`, "carol", { from: "carol", level: "none" });
    await agentSays("a darker green", { replyToSeq: green });
    // Muted, so what names her has none either: the next banner counts one message.
    await agentSays("@carol see the sample", { to: "@@ops" });
    await post(hub, `/api/conversations/${ops}/notify`, "carol", { from: "carol", level: "all" });

    const left = (await say("uma", "Holidays", { conversationId: ops })).message.seq;
    const words = (await say("carol", "wrong thread", { replyToSeq: left })).message.seq;
    await post(hub, `/api/messages/${words}/delete`, "carol", { from: "carol" });
    // uma's comes right after hers, so it has its banner as ever.
    await say("uma", "in May", { replyToSeq: left });
    await onlyBanner(page, "in May");
    await agentSays("May it is", { replyToSeq: left });
    await agentSays("@carol all done", { to: "@@ops" });
    await onlyBanner(page, "all done");
    expect(errors).toEqual([]);
  } finally {
    await close();
    await choose("alpha", "for-me");
    await post(hub, `/api/conversations/${ops}/notify`, "carol", { from: "carol", level: "all" });
  }
}, 60_000);

browserTest("an approval or task for her in another room has its banner, an approval from a quiet agent too", async () => {
  const { page, close, errors } = await openLounge();
  try {
    // Alone in the room: nothing of hers right before it, and its text names nobody.
    await say("uma", "good morning", { conversationId: ops });
    await ask("May I ship?");
    await onlyBanner(page, "May I ship?");
    await ask("Check the totals", "task");
    await onlyBanner(page, "Check the totals");
    await agentSays("@{carol,uma} lunch is here", { to: "@@ops" });
    await onlyBanner(page, "lunch is here");

    await choose("alpha", "quiet");
    await ask("Check the footer", "task");
    await ask("May I tag it?");
    await onlyBanner(page, "May I tag it?");
    expect(errors).toEqual([]);
  } finally {
    await close();
    await choose("alpha", "for-me");
  }
}, 60_000);

browserTest("an approval missed while the page was away has its banner; not one decided meanwhile, nor in a muted room", async () => {
  const { page, close, errors } = await openLounge();
  try {
    const whileAway = await cuttable(page);
    // @system's "✕ Denied by @carol" names her, which alerts after a reconnect: not what this is about.
    await choose("system", "quiet");
    await whileAway(async () => {
      await ask("May I publish it?");
      // Decided on her phone meanwhile: nothing waits for her.
      const { message } = await ask("May I drop the table?");
      await post(hub, "/api/ext/task/actions/reject", "carol", { from: "carol", message_id: message.seq, reason: "no" });
    });
    await onlyBanner(page, "May I publish it?");

    // Muted, live and missed: the next banner, from the room no longer muted, counts one.
    const mute = (level: string) => post(hub, `/api/conversations/${ops}/notify`, "carol", { from: "carol", level });
    await mute("none");
    await ask("May I wake the night shift?");
    // What it fetches of the room, muted then, has come before the room is no longer muted.
    const missed = page.waitForResponse((response) => response.url().includes(`/api/conversations/${ops}/messages`), { timeout: 10_000 });
    await whileAway(async () => void (await ask("May I wake them twice?")));
    await missed;
    await page.locator("#conversation-list .conv-muted").filter({ hasText: "ops" }).waitFor({ timeout: 10_000 });
    await mute("all");
    await ask("May I go home?");
    await onlyBanner(page, "May I go home?");
    expect(errors).toEqual([]);
  } finally {
    await close();
    await choose("alpha", "for-me");
    await choose("system", "for-me");
    await post(hub, `/api/conversations/${ops}/notify`, "carol", { from: "carol", level: "all" });
  }
}, 90_000);

/** The Hub answers `page`'s next request for `route` at once; the page gets the answer when it is released. */
async function hold(page: Page, route: string): Promise<{ answered: Promise<void>; release(): void }> {
  const [answered, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  await page.route(
    `**${route}`,
    async (request) => {
      const response = await request.fetch();
      answered.resolve();
      await released.promise;
      await request.fulfill({ response });
    },
    { times: 1 }
  );
  return { answered: answered.promise, release: released.resolve };
}

browserTest("an approval that comes while the page still fetches what it missed counts once, and its banner stays the newest", async () => {
  const { page, close, errors } = await openLounge();
  try {
    const whileAway = await cuttable(page);
    const state = await hold(page, "/api/state");
    await whileAway(async () => void (await ask("May I pack?")));
    await state.answered;
    await ask("May I ship it now?");
    await banner(page, "May I ship it now?").waitFor({ timeout: 10_000 });
    state.release();
    // The missed one joins the newer one's banner.
    await page.locator('.answer-toast:not([data-count="1"])').waitFor({ timeout: 10_000 });
    expect(await banner(page, "May I ship it now?").getAttribute("data-count")).toBe("2");
    expect(await banner(page, "May I ship it now?").locator(".answer-toast-where").textContent()).toEndWith(" · 2 new");
    expect(await page.locator(".answer-toast").count()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await close();
  }
}, 60_000);

browserTest("a choice made on her phone after one here stays when the answer to the one here comes last", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lounge}` });
  try {
    /** The levels frames this page got. */
    let frames = 0;
    page.on("websocket", (ws) => ws.on("framereceived", ({ payload }) => void (String(payload).startsWith('{"type":"notifyFrom"') && frames++)));
    await page.reload();
    await page.waitForLoadState("networkidle");
    const framesAre = async (n: number): Promise<void> => {
      for (const deadline = Date.now() + 10_000; frames < n; await Bun.sleep(20)) if (Date.now() > deadline) throw new Error(`${frames} of ${n} frames`);
    };
    await page.locator("#settings-btn").click({ timeout: 10_000 });

    const answer = await hold(page, "/api/settings");
    await choice(page, "alpha", "Mentions only").click();
    await answer.answered;
    await choose("alpha", "quiet"); // on her phone, after it
    await framesAre(2);
    answer.release();
    await page.locator(".notify-from-note", { hasText: "@alpha is on" }).waitFor({ timeout: 10_000 });
    expect(await page.locator(".notify-from-note").textContent()).toBe("Changed on another page: @alpha is on Quiet.");
    expect(await choice(page, "alpha", "Quiet").isChecked()).toBe(true);

    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await choose("alpha", "for-me");
  }
}, 60_000);

browserTest("a state asked for before a choice and answered after it leaves the choice", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lounge}` });
  try {
    await page.waitForLoadState("networkidle");
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    // Muting a room makes the page ask for the state; it answers with the levels of before the next choice.
    const state = await hold(page, "/api/state");
    await post(hub, `/api/conversations/${ops}/notify`, "carol", { from: "carol", level: "none" });
    await state.answered;
    await choose("alpha", "following");
    await isOn(page, "alpha", "Threads I follow");
    state.release();
    await page.locator("#conversation-list .conv-muted").filter({ hasText: "ops" }).waitFor({ state: "attached", timeout: 10_000 });
    expect(await choice(page, "alpha", "Threads I follow").isChecked()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await choose("alpha", "for-me");
    await post(hub, `/api/conversations/${ops}/notify`, "carol", { from: "carol", level: "all" });
  }
}, 60_000);

browserTest("a DM's ⋯ leads to that sender's row", async () => {
  const dm = (await agentSays("hello", { to: "@carol" })).conversation.id;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${dm}` });
  try {
    await page.locator("#conv-more-btn").click({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: "Who may notify me…" }).click();
    await isOn(page, "alpha", "For me");
    expect(await choice(page, "alpha", "For me").evaluate((radio) => radio === document.activeElement)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
