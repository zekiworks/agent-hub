// Can #37484: "I scroll up to an older message and start working on it. Then change to github. Probably after about
// 5 seconds, if I go back to the message, it reloads the pane and I have to scroll up again." His recording: a desktop
// Chrome tab back from 10 s on GitHub said "reconnecting…" at once (its timers had been held back in the background,
// which the page took for a stop), and the refresh after the reconnect forgot the open thread's replies: the pane
// emptied to "Loading the thread…", loaded the thread again and showed it from its top, the place read lost.
import { afterAll, beforeAll, expect } from "bun:test";
import type { BrowserContext, Page } from "playwright-core";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

/** What a person saw change since `watch`. */
interface Seen {
  /** What the empty pane said whenever it showed ("Loading the thread…"). */
  empty: string[];
  /** How often the pane was left with no message. */
  blank: number;
  /** How far the first message in view moved, in pixels. */
  moved: number;
}

declare global {
  interface Window {
    __returnSeen?: () => Seen;
    __returnHidden?: boolean;
    /** Set once: gone if the page loaded again. */
    __returnSamePage?: boolean;
  }
}

let hub: TestHub;
let room = "";
let thread = 0;
let other = 0;

const say = (body: Record<string, unknown>) => post<PostMessageResponse>(hub, "/api/messages", "uma", { wake: [], from: "uma", ...body });

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "uma"] });
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  room = (await say({ to: "#studio", text: "The studio's room" })).conversation.id;
  // A long thread among others, and more than a page of the room after it.
  thread = (await say({ conversationId: room, text: "The long thread" })).message.seq;
  for (let r = 0; r < 45; r++) await say({ replyToSeq: thread, text: `Reply ${r}: ${"some words about the mix ".repeat(4)}` });
  other = (await say({ conversationId: room, text: "The other long thread" })).message.seq;
  for (let r = 0; r < 45; r++) await say({ replyToSeq: other, text: `Other ${r}: ${"some words about the master ".repeat(4)}` });
  for (let i = 0; i < 40; i++) {
    const topic = (await say({ conversationId: room, text: `Topic ${i}` })).message.seq;
    if (i % 5 === 0) await say({ replyToSeq: topic, text: `Answer on topic ${i}` });
  }
}, 60_000);
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** The open thread read from half way up, and the page's visibility made switchable (headless Chrome never hides a tab). */
async function readThread(page: Page, last = "Reply 44:"): Promise<void> {
  await page.locator("#message-scroll").getByText(last).waitFor({ timeout: 10_000 });
  await page.evaluate(async () => {
    const s = document.getElementById("message-scroll")!;
    // Half way up until it stays there: a view that just left the bottom while the thread was still being laid out
    // was pulled back down to follow the newest reply (dom.ts).
    for (let held = 0; held < 3; ) {
      const middle = Math.round((s.scrollHeight - s.clientHeight) / 2);
      s.dispatchEvent(new WheelEvent("wheel"));
      s.scrollTop = middle;
      await new Promise((r) => setTimeout(r, 200));
      // Drawn: the page hears of a scroll with the next frame, which a busy machine's headless Chrome can leave out.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      held = Math.abs(s.scrollTop - middle) < 1 ? held + 1 : 0;
    }
    if (window.__returnSamePage) return;
    window.__returnHidden = false;
    window.__returnSamePage = true;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (window.__returnHidden ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__returnHidden });
  });
}

function setHidden(page: Page, hidden: boolean): Promise<void> {
  return page.evaluate((h) => {
    window.__returnHidden = h;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

/** From now on: what the empty pane says, and how far the first message in view moves. */
async function watch(page: Page): Promise<() => Promise<Seen>> {
  await page.evaluate(() => {
    const list = document.getElementById("message-list")!;
    const empty = document.getElementById("message-empty")!;
    const view = document.getElementById("message-scroll")!.getBoundingClientRect();
    const first = [...list.querySelectorAll<HTMLElement>(":scope > .msg")].find((li) => li.getBoundingClientRect().top >= view.top)!;
    const top = first.getBoundingClientRect().top;
    const seen: Seen = { empty: [], blank: 0, moved: 0 };
    new MutationObserver(() => {
      if (!empty.hidden) seen.empty.push(empty.textContent ?? "");
    }).observe(empty, { attributes: true, childList: true, characterData: true, subtree: true });
    new MutationObserver(() => {
      if (!list.querySelector(":scope > .msg")) seen.blank++;
    }).observe(list, { childList: true });
    const frame = () => {
      const now = list.querySelector(`:scope > .msg[data-seq="${first.dataset.seq}"]`);
      if (now) seen.moved = Math.max(seen.moved, Math.abs(now.getBoundingClientRect().top - top));
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    window.__returnSeen = () => seen;
  });
  return () => page.evaluate(() => window.__returnSeen!());
}

/** 6 s in the background, script halted, while `written` is replied to the thread; then back in front. */
async function away(page: Page, context: BrowserContext, written: string): Promise<void> {
  await setHidden(page, true);
  // A browser holds back a background page's timers (budget throttling, a frozen tab, a phone's page in the
  // background): its script halts. Chrome freezes no tab shown in front (Page.setWebLifecycleState does nothing
  // here); a debugger stop halts it.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Debugger.enable");
  await cdp.send("Debugger.pause");
  await say({ replyToSeq: thread, text: written });
  // A real absence: the page judges how long it was away by its own clock.
  await Bun.sleep(6_000);
  await cdp.send("Debugger.resume");
  await cdp.send("Debugger.disable");
  await setHidden(page, false);
}

const chainUrl = (seq: number) => new RegExp(`/api/conversations/[^/]+/threads/${seq}/messages`);

const live = (page: Page) => page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });

for (const phone of [false, true]) {
  const who = phone
    ? "a phone back in front after 6 s away connects afresh (Ümit #14473) and"
    : "a desktop tab back in front after 6 s away, its timers held back meanwhile, keeps its connection and";
  browserTest(`${who} keeps the open thread on screen where it was read: no "Loading the thread…", no reload, and the reply written meanwhile shows`, async () => {
    const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${thread}`, phone });
    try {
      await readThread(page);
      let connected = 0;
      page.on("websocket", () => connected++);
      const seen = await watch(page);
      const written = `Written while ${phone ? "the phone" : "the tab"} was away`;
      await away(page, context, written);
      await page.locator("#message-scroll").getByText(written).waitFor({ state: "attached", timeout: 10_000 });
      await live(page);
      await Bun.sleep(2_000);
      const now = await seen();
      // A desktop tab's connection answers its ping, so it stays; a phone connects afresh, which refreshes the thread in
      // place.
      expect(connected).toBe(phone ? 1 : 0);
      expect(now.empty).toEqual([]);
      expect(now.blank).toBe(0);
      expect(now.moved).toBeLessThan(1);
      expect(await page.evaluate(() => window.__returnSamePage)).toBe(true);
      expect(page.url()).toContain(`/t/${thread}`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

// Codex #37543: a refresh that cannot fetch the open thread for a moment fails as a whole and tries again, the list kept
// on screen meanwhile; before, the thread fell back to loading afresh, the pane emptied and the place read was lost.
browserTest("a phone whose first fetch of the open thread fails after the return keeps it on screen where it was read, and the next try brings the reply", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${thread}`, phone: true });
  try {
    await readThread(page);
    const seen = await watch(page);
    let failed = 0;
    await page.route(chainUrl(thread), (route) => (failed++ === 0 ? route.fulfill({ status: 503, body: "{}" }) : route.continue()));
    const written = "Written while the phone was away, fetched on the second try";
    await away(page, context, written);
    await page.locator("#message-scroll").getByText(written).waitFor({ state: "attached", timeout: 15_000 });
    // The next try, 5 s on.
    for (let t = 0; failed < 2 && t < 150; t++) await Bun.sleep(100);
    await Bun.sleep(1_500);
    const now = await seen();
    expect(failed).toBe(2);
    expect(now.empty).toEqual([]);
    expect(now.blank).toBe(0);
    expect(now.moved).toBeLessThan(1);
    expect(await page.evaluate(() => window.__returnSamePage)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

// Codex #37543: another thread opened while the refresh fetched the first one stays as it was read; before, the refresh
// dropped the chain it had loaded, so it emptied and loaded again.
browserTest("a thread opened while the refresh after a phone's return is still fetching the previous one stays where it is read and is fetched once", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${thread}`, phone: true });
  try {
    await readThread(page);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const asked = new Promise<void>((r) => (reached = r));
    let otherFetched = 0;
    page.on("request", (r) => void (chainUrl(other).test(r.url()) && otherFetched++));
    await page.route(chainUrl(thread), async (route) => {
      reached();
      await held;
      await route.continue();
    });
    await away(page, context, "Written while the phone was away, before the other thread opened");
    await asked;
    await page.evaluate((hash) => (location.hash = hash), `#/c/${room}/t/${other}`);
    await readThread(page, "Other 44:");
    const seen = await watch(page);
    const done = page.waitForResponse(chainUrl(thread));
    release();
    await done;
    await live(page);
    await Bun.sleep(2_000);
    const now = await seen();
    expect(otherFetched).toBe(1);
    expect(now.empty).toEqual([]);
    expect(now.blank).toBe(0);
    expect(now.moved).toBeLessThan(1);
    expect(page.url()).toContain(`/t/${other}`);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
