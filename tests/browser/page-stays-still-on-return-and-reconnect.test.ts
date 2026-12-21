// Can #37151: "Frequently, I see a refresh like rendering of the whole site." Measured on a room like his (threads on,
// pictures, a video, a link preview): a desktop tab back in front after 5 s or more away (another tab, another window
// over it) dropped its working connection and connected again; every reconnect (a phone back in front, a Hub restart)
// took a new file key, so every picture, link preview and video still got a new address and loaded again, blank
// meanwhile, a reader further up thrown hundreds of pixels; while the link said "offline — retrying in 1s" the top bar
// grew a line, moving the whole page down and back up; and a reply taking a thread from above the reader down to the
// bottom moved everything in view up by that thread's height.
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import type { Page, WebSocketRoute } from "playwright-core";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

/** What a person saw change since `watch`. */
interface Seen {
  /** Messages on screen then that were drawn anew. */
  redrawn: number;
  /** Pictures put on screen before they could show (blank until loaded). */
  blank: number;
  /** How far the first message in view moved, in pixels. */
  moved: number;
  /** The top bar's heights. */
  barHeights: number[];
  /** What the link status said, in order. */
  status: string[];
}

declare global {
  interface Window {
    __stillSeen?: () => Seen;
    __stillHidden?: boolean;
  }
}

const COVER = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0)
);
const VIDEO = path.resolve(import.meta.dir, "../fixtures/black-then-colour.webm");
/** A screenshot-sized picture of its own colour. */
const picture = (hue: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="hsl(${hue} 70% 50%)"/></svg>`;

let site: ReturnType<typeof Bun.serve>;
let hub: TestHub;
let room = "";
/** How far the Hub's clock for file keys and sessions runs ahead of the real one. */
let ahead = 0;

const say = (body: Record<string, unknown>) => post<PostMessageResponse>(hub, "/api/messages", "uma", { wake: [], from: "uma", ...body });

beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/article") return new Response(`<html><head><meta property="og:title" content="Mixing notes"><meta property="og:image" content="/cover.png"></head></html>`, { headers: { "Content-Type": "text/html" } });
      if (path === "/cover.png") return new Response(COVER, { headers: { "Content-Type": "image/png" } });
      return new Response("Not found", { status: 404 });
    },
  });
  hub = startHub({ humans: ["carol", "uma"], linkPreviewHosts: [`127.0.0.1:${site.port}`], auth: { now: () => Date.now() + ahead } });
  const upload = async (name: string, type: string, body: Blob | string) => {
    const res = await fetch(`${hub.url}/api/files?from=uma&name=${encodeURIComponent(name)}`, { method: "POST", headers: { ...hub.as("uma"), "Content-Type": type }, body });
    if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
    return ((await res.json()) as { file: { id: string } }).file.id;
  };
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  room = (await say({ to: "#studio", text: "The studio's room" })).conversation.id;
  // Threads of two answers each, with screenshots, a link with its card and a video among them: one page of the room.
  for (let i = 0; i < 8; i++) {
    const topic = (await say({ conversationId: room, text: `Topic ${i}: ${"a few words about it ".repeat(6)}` })).message.seq;
    for (let r = 0; r < 2; r++) await say({ replyToSeq: topic, text: `Answer ${r} on topic ${i}` });
    if (i % 2 === 0) await say({ conversationId: room, text: `Screenshot ${i}`, fileIds: [await upload(`shot-${i}.svg`, "image/svg+xml", picture(i * 40))] });
    if (i === 3) await say({ conversationId: room, text: `Read http://127.0.0.1:${site.port}/article` });
    if (i === 5) await say({ conversationId: room, text: "The demo", fileIds: [await upload("demo.webm", "video/webm", Bun.file(VIDEO))] });
  }
}, 30_000);
afterAll(async () => {
  site.stop(true);
  await closeBrowser();
  await hub.stop();
});

/**
 * The room as carol has it after reading it through: every picture, the card and the video's still loaded. Then read
 * from half way up, or the page's visibility made switchable (headless Chrome never hides a tab).
 */
async function readRoom(page: Page): Promise<void> {
  await page.locator("#message-scroll").getByText("Topic 7:").waitFor({ timeout: 10_000 });
  await page.evaluate(async () => {
    const s = document.getElementById("message-scroll")!;
    for (let y = 0; y < s.scrollHeight; y += s.clientHeight / 2) {
      s.scrollTop = y;
      await new Promise((r) => setTimeout(r, 150));
    }
  });
  await page.waitForFunction(
    () =>
      !!document.querySelector("#message-list .video-still") &&
      !!document.querySelector("#message-list .link-preview:not([hidden]) img") &&
      [...document.querySelectorAll<HTMLImageElement>("#message-list img")].every((img) => img.complete && img.naturalWidth > 0),
    null,
    { timeout: 20_000 }
  );
  await page.evaluate(() => {
    const s = document.getElementById("message-scroll")!;
    s.dispatchEvent(new WheelEvent("wheel"));
    s.scrollTop = (s.scrollHeight - s.clientHeight) / 2;
    window.__stillHidden = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (window.__stillHidden ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__stillHidden });
  });
  await Bun.sleep(300);
}

function setHidden(page: Page, hidden: boolean): Promise<void> {
  return page.evaluate((h) => {
    window.__stillHidden = h;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

/** From now on: what changes on screen, the pictures the page asks for, and the connections it opens. */
async function watch(page: Page): Promise<() => Promise<Seen & { fetched: string[]; connected: number }>> {
  const fetched: string[] = [];
  let connected = 0;
  page.on("request", (r) => {
    if (/\/api\/(files\/|link-preview\/image)/.test(r.url())) fetched.push(r.url());
  });
  page.on("websocket", () => connected++);
  await page.evaluate(() => {
    const list = document.getElementById("message-list")!;
    const view = document.getElementById("message-scroll")!.getBoundingClientRect();
    const bar = document.querySelector<HTMLElement>(".topbar")!;
    const status = document.getElementById("link-status")!;
    const before = new Set(list.querySelectorAll(":scope > .msg"));
    const first = [...list.querySelectorAll<HTMLElement>(":scope > .msg")].find((li) => li.getBoundingClientRect().top >= view.top)!;
    const top = first.getBoundingClientRect().top;
    const seen = { blank: 0, moved: 0, barHeights: [bar.offsetHeight], status: [] as string[] };
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const img of [node, ...node.querySelectorAll("img")]) if (img instanceof HTMLImageElement && (!img.complete || img.naturalWidth === 0)) seen.blank++;
        }
      }
    }).observe(list, { childList: true, subtree: true });
    new MutationObserver(() => seen.status.push(status.textContent ?? "")).observe(status, { childList: true, characterData: true, subtree: true });
    const frame = () => {
      const now = list.querySelector(`:scope > .msg[data-seq="${first.dataset.seq}"]`);
      if (now) seen.moved = Math.max(seen.moved, Math.abs(now.getBoundingClientRect().top - top));
      if (!seen.barHeights.includes(bar.offsetHeight)) seen.barHeights.push(bar.offsetHeight);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    window.__stillSeen = () => ({ ...seen, redrawn: [...before].filter((li) => !li.isConnected).length });
  });
  return async () => ({ ...(await page.evaluate(() => window.__stillSeen!())), fetched, connected });
}

const live = (page: Page) => page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });

/**
 * The file key changes at 00:00 and 12:00 UTC (auth.ts), and with it every picture's address on a page that loads
 * again: a test that counts pictures loaded again waits out a change that would fall inside it.
 */
async function clearOfKeyChange(): Promise<void> {
  const half = 12 * 3600_000;
  const left = half - (Date.now() % half);
  if (left < 60_000) await Bun.sleep(left + 1000);
}

browserTest("a desktop tab back in front after 6 s away keeps its connection: it hears what came meanwhile, and nothing is drawn or loaded again or moves", async () => {
  await clearOfKeyChange();
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    await readRoom(page);
    const seen = await watch(page);
    await setHidden(page, true);
    await say({ conversationId: room, text: "Written while the tab was in the background" });
    // A real absence: the page judges how long it was away by its own clock.
    await Bun.sleep(6_000);
    await setHidden(page, false);
    await page.locator("#message-scroll").getByText("Written while the tab was in the background").waitFor({ state: "attached", timeout: 5_000 });
    await Bun.sleep(2_000);
    const now = await seen();
    expect(now.connected).toBe(0);
    expect(now.status).toEqual([]);
    expect(now.redrawn).toBe(0);
    expect(now.fetched).toEqual([]);
    expect(now.moved).toBeLessThan(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
  // A wait for a key change (up to 61 s) comes on top of the test's own minute.
}, 125_000);
browserTest("a desktop tab whose kept connection died without a close while it was away connects afresh within seconds of coming back, and shows what came meanwhile", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    // The page's connection through a relay the test can silence both ways, as a network gone in the background does:
    // the connection then open stays silent; one opened after works.
    const silenced: Array<() => void> = [];
    await context.routeWebSocket(/\/ws\/viewer/, (ws) => {
      const server = ws.connectToServer();
      let dead = false;
      silenced.push(() => (dead = true));
      ws.onMessage((m) => !dead && server.send(m));
      server.onMessage((m) => !dead && ws.send(m));
    });
    await page.reload();
    await readRoom(page);
    let connected = 0;
    page.on("websocket", () => connected++);
    await setHidden(page, true);
    for (const silence of silenced) silence();
    await say({ conversationId: room, text: "Written while the connection was gone" });
    await Bun.sleep(6_000);
    await setHidden(page, false);
    await page.locator("#message-scroll").getByText("Written while the connection was gone").waitFor({ state: "attached", timeout: 8_000 });
    expect(connected).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a phone back in front after 6 s away connects afresh and shows what came meanwhile (Ümit #14473), keeping every picture: none loads again or shows blank, and the place read stays", async () => {
  await clearOfKeyChange();
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, phone: true });
  try {
    await readRoom(page);
    const seen = await watch(page);
    await setHidden(page, true);
    await say({ conversationId: room, text: "Written while the phone was away" });
    // A real absence: the page judges how long it was away by its own clock.
    await Bun.sleep(6_000);
    await setHidden(page, false);
    await page.locator("#message-scroll").getByText("Written while the phone was away").waitFor({ state: "attached", timeout: 10_000 });
    await live(page);
    await Bun.sleep(2_000);
    const now = await seen();
    expect(now.connected).toBe(1);
    expect(now.fetched).toEqual([]);
    expect(now.blank).toBe(0);
    expect(now.moved).toBeLessThan(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 125_000);

browserTest("a connection that drops and comes back (a Hub restarting) moves nothing: the top bar keeps its height while it says offline, no picture loads again, the place read stays", async () => {
  await clearOfKeyChange();
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    // The page's connection through a relay the test can drop, as a Hub restart does.
    const sockets: WebSocketRoute[] = [];
    await context.routeWebSocket(/\/ws\/viewer/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => ws.send(m));
      sockets.push(ws);
    });
    await page.reload();
    await readRoom(page);
    const seen = await watch(page);
    await sockets.at(-1)!.close();
    await page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "offline", null, { timeout: 5_000 });
    await live(page);
    await Bun.sleep(2_000);
    const now = await seen();
    expect(now.status).toContain("offline — retrying in 1s");
    expect(now.barHeights).toHaveLength(1);
    expect(now.fetched).toEqual([]);
    expect(now.blank).toBe(0);
    expect(now.moved).toBeLessThan(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 125_000);

browserTest("reading further up, a reply that takes a thread from above the view down to the bottom leaves the messages in view where they are", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    await readRoom(page);
    // The last thread above what is in view.
    const above = await page.evaluate(() => {
      const top = document.getElementById("message-scroll")!.getBoundingClientRect().top;
      const threads = [...document.querySelectorAll<HTMLElement>("#message-list > .msg")].filter((li) => li.querySelector(".thread-bar") && li.getBoundingClientRect().bottom < top);
      return Number(threads.at(-1)?.dataset.seq);
    });
    expect(above).toBeGreaterThan(0);
    const seen = await watch(page);
    await say({ replyToSeq: above, text: "A late answer" });
    await page.waitForFunction((seq) => document.querySelector<HTMLElement>("#message-list > .msg:last-of-type")?.dataset.seq === String(seq), above, { timeout: 5_000 });
    await Bun.sleep(500);
    expect((await seen()).moved).toBeLessThan(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a page drawn before its file key ran out opens what it shows with the new key: a file link, a video's Play (Codex #37242)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    // The page's clock, to bring its hourly key refresh on at once.
    await page.clock.install();
    await page.reload();
    await readRoom(page);
    const hrefNow = () =>
      page.evaluate(() => {
        const link = document.querySelector<HTMLAnchorElement>("#message-list .file-link")!;
        link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        return link.getAttribute("href")!;
      });
    const status = (url: string) => page.evaluate((u) => fetch(u).then((res) => res.status), url);
    const drawn = await hrefNow();
    expect(await status(drawn)).toBe(200);
    // A day and a half later: the key the page was drawn with has run out.
    ahead = 36 * 3600_000;
    expect(await status(drawn)).not.toBe(200);
    await page.clock.fastForward("01:00:00");
    await page.waitForFunction((old) => {
      const link = document.querySelector<HTMLAnchorElement>("#message-list .file-link")!;
      link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      return link.getAttribute("href") !== old;
    }, drawn, { timeout: 10_000 });
    expect(await status(await hrefNow())).toBe(200);
    // The video, drawn with the old key, plays with the new one.
    await page.locator("#message-list .video-play").first().click();
    await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>("#message-list video.msg-video-player")?.readyState ?? 0) >= 1, null, { timeout: 10_000 });
    expect(await page.evaluate(() => document.querySelector<HTMLVideoElement>("#message-list video.msg-video-player")!.error)).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    ahead = 0;
    await context.close();
  }
}, 60_000);
