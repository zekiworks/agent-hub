// A tap on a notification opens the message it is about (Ümit #42197): a reply in a thread, which the room shows folded,
// from a closed page, an open one, a phone's list of conversations, and a page the tap wakes, whose connection is gone.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { browser, browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let room: string;
let elsewhere: string;
let root: number;
let answer: number;
const say = async (where: object, text: string) => (await post<PostMessageResponse>(hub, "/api/messages", "sam", { from: "sam", ...where, text })).message;

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "sam"] });
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const first = await say({ to: "#launch" }, "the launch plan");
  room = first.conversationId;
  root = first.seq;
  await say({ replyToSeq: root }, "a first answer");
  answer = (await say({ replyToSeq: root }, "@carol the date is set")).seq;
  for (let i = 0; i < 30; i++) await say({ replyToSeq: root }, `later answer ${i}`);
  elsewhere = (await say({ to: "#kitchen" }, "coffee is out")).conversationId;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const tap = (page: Page, seq: number) =>
  page.evaluate((url) => void navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url } })), `${hub.url}/?n=${seq}#/c/${room}`);
/** Message `seq` is on the screen, not only on the page. */
async function onScreen(page: Page, seq: number): Promise<void> {
  const li = page.locator(`#message-list > .msg[data-seq="${seq}"]`);
  await li.waitFor({ timeout: 10_000 });
  const end = Date.now() + 5000;
  for (;;) {
    const box = await li.boundingBox();
    if (box && box.y >= 0 && box.y + box.height <= page.viewportSize()!.height) return;
    if (Date.now() > end) throw new Error(`#${seq} is off the screen: ${JSON.stringify(box)}`);
    await Bun.sleep(50);
  }
}

browserTest("a notification's tap shows its message in its thread, once", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `?n=${answer}#/c/${room}` });
  try {
    await onScreen(page, answer);
    expect(await page.evaluate(() => location.search + location.hash)).toBe(`#/c/${room}/t/${root}`);
    // Gone on to another room, a reload stays there.
    await page.evaluate((hash) => (location.hash = hash), `#/c/${elsewhere}`);
    await page.getByText("coffee is out").last().waitFor({ timeout: 5000 });
    await page.reload();
    await page.locator("#message-list").getByText("coffee is out").waitFor({ timeout: 10_000 });
    // The page open, in another room.
    await tap(page, answer);
    await onScreen(page, answer);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }

  // Signed out: to the message once signed in.
  const out = await (await browser()).newContext();
  try {
    const page = await out.newPage();
    await page.goto(`${hub.url}/?n=${answer}#/c/${room}`);
    await page.waitForURL(/\/auth/, { timeout: 10_000 });
    await page.evaluate((s) => localStorage.setItem("agent-bus.session", s), hub.session("carol") ?? "");
    await page.goto(`${hub.url}/`);
    await onScreen(page, answer);
  } finally {
    await out.close();
  }

  const phone = await openSite(hub, { phone: true });
  try {
    await phone.page.locator(".app.phone-list").waitFor({ timeout: 10_000 });
    await tap(phone.page, answer);
    await onScreen(phone.page, answer);
    expect(phone.errors).toEqual([]);
  } finally {
    await phone.context.close();
  }
}, 60_000);

browserTest("a page woken by the tap shows a message written while it slept, reconnecting meanwhile", async () => {
  const context = await (await browser()).newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await context.addInitScript(
      ([session]) => {
        localStorage.setItem("agent-bus.session", session);
        localStorage.setItem("agent-bus.profile", "carol");
        const w = window as unknown as { sockets: WebSocket[]; asleep: boolean };
        w.sockets = [];
        const Real = window.WebSocket;
        window.WebSocket = class extends Real {
          constructor(url: string | URL) {
            super(w.asleep ? "ws://127.0.0.1:1/" : url);
            w.sockets.push(this);
          }
        };
      },
      [hub.session("carol") ?? ""] as const
    );
    const page = await context.newPage();
    const asleep = (on: boolean) =>
      page.evaluate((on) => {
        const w = window as unknown as { sockets: WebSocket[]; asleep: boolean };
        w.asleep = on;
        if (on) for (const s of w.sockets) s.close();
      }, on);
    for (const inThread of [true, false]) {
      await page.goto(`${hub.url}/#/c/${room}`);
      await page.locator(`#message-list > .msg[data-seq="${root}"]`).waitFor({ timeout: 10_000 });
      await asleep(true);
      const late = await say(inThread ? { replyToSeq: root } : { conversationId: room }, "@carol while you slept");
      // The thread comes only after the page is connected again.
      let held = 0;
      await page.route(/\/threads\/\d+\/messages/, async (route) => {
        if (held++ === 0) await Bun.sleep(4000);
        await route.continue().catch(() => undefined);
      });
      await asleep(false);
      await tap(page, late.seq);
      await onScreen(page, late.seq);
      await page.unroute(/\/threads\/\d+\/messages/);
    }
  } finally {
    await context.close();
  }
}, 60_000);
