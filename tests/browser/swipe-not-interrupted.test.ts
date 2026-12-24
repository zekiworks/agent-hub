// Ümit #40923: "on the phone scrolling up and down is problematic". While agents wrote, every reply in a thread drew the
// room anew and set its scroll position under her finger, which ends a glide on an iPhone; near the bottom each new line
// pulled the view down again; and a link's card, coming late, moved the text being read (Safari keeps no place by itself).
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { CDPSession, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let site: ReturnType<typeof Bun.serve>;
let answered = Promise.withResolvers<void>();
beforeAll(() => {
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => answered.promise.then(() => new Response(`<html><head><meta property="og:title" content="Kettle"><meta property="og:description" content="Boils."></head></html>`, { headers: { "Content-Type": "text/html" } })),
  });
  hub = startHub({ humans: ["carol", "uma"], linkPreviewHosts: [`127.0.0.1:${site.port}`] });
});
afterAll(async () => {
  site.stop(true);
  await closeBrowser();
  await hub.stop();
});

const write = async (from: string, to: object, text: string) => (await post<PostMessageResponse>(hub, "/api/messages", from, { from, text, ...to })).message;
/** A room of 40 messages, its first with `extra`. */
async function roomOf40(name: string, extra = ""): Promise<{ id: string; first: number }> {
  const first = await write("carol", { to: `#${name}` }, `line 0 ${extra}`);
  await post(hub, `/api/conversations/${first.conversationId}/members`, "carol", { from: "carol", ids: ["uma"] });
  for (let i = 1; i < 40; i++) await write(i % 2 ? "uma" : "carol", { conversationId: first.conversationId }, `line ${i}`);
  return { id: first.conversationId, first: first.seq };
}
const scroller = (page: Page) => page.locator("#message-scroll");
const at = (page: Page) => scroller(page).evaluate((s) => ({ top: s.scrollTop, below: s.scrollHeight - s.scrollTop - s.clientHeight }));
const touch = (cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", y = 0) =>
  cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 200, y, id: 1 }] });

browserTest("a reply in a thread waits for the finger to let go before the room is drawn anew, and the place is kept", async () => {
  const { id, first } = await roomOf40("thread-room");
  await write("uma", { replyToSeq: first }, "a reply, so it is a thread");
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${id}`, phone: true });
  try {
    await page.getByText("line 39", { exact: true }).waitFor({ timeout: 10_000 });
    const cdp = await context.newCDPSession(page);
    await touch(cdp, "touchStart", 300);
    for (let y = 320; y <= 600; y += 20) await touch(cdp, "touchMove", y);
    const before = await at(page);
    expect(before.below).toBeGreaterThan(150);
    // The message under the finger, marked: drawn anew, it is another element.
    await page.evaluate(() => (((document.elementFromPoint(200, 400)!.closest(".msg") as HTMLElement & { mine?: boolean }).mine = true)));
    const mine = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement & { mine?: boolean }>("#message-list .msg")].filter((li) => li.mine).map((li) => li.getBoundingClientRect().top)[0]);
    expect(await mine()).toBeDefined();
    for (let i = 0; i < 5; i++) {
      // A line, then a reply: the thread goes down below the line, which draws the room anew.
      await write("uma", { conversationId: id }, `later line ${i}`);
      await write("uma", { replyToSeq: first }, `reply ${i}`);
      await touch(cdp, "touchMove", 601 + i);
      await page.waitForTimeout(120);
    }
    expect(await mine()).toBeDefined();
    const place = await at(page);
    const line = await page.evaluate(() => document.elementFromPoint(200, 400)!.closest<HTMLElement>(".msg")!.dataset.seq!);
    const top = () => page.locator(`#message-list .msg[data-seq="${line}"]`).evaluate((li) => li.getBoundingClientRect().top);
    const was = await top();
    await touch(cdp, "touchEnd");
    // Still: drawn with the replies, the messages in view where they were.
    await page.waitForFunction(() => ![...document.querySelectorAll<HTMLElement & { mine?: boolean }>("#message-list .msg")].some((li) => li.mine), undefined, { timeout: 5000 });
    await page.locator("#message-list").getByText(/\b6 replies/).first().waitFor({ state: "attached", timeout: 5000 });
    expect(Math.abs((await top()) - was)).toBeLessThan(3);
    expect(place.below).toBeGreaterThan(150);
    expect(errors).toEqual([]);
  } finally {
    await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: false });
    await context.close();
  }
}, 60_000);

browserTest("what waited for a finger comes soon after a tap, and never into the room opened next", async () => {
  const { id, first } = await roomOf40("tap-room");
  const other = await roomOf40("next-room");
  await write("uma", { replyToSeq: first }, "a reply, so it is a thread");
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${id}`, phone: true });
  try {
    await page.getByText("line 39", { exact: true }).waitFor({ timeout: 10_000 });
    await scroller(page).evaluate((s) => (s.scrollTop = 600));
    await page.waitForTimeout(200);
    const cdp = await context.newCDPSession(page);
    const redrawn = (within: number) => page.waitForFunction(() => !document.querySelector("#message-list .marked"), undefined, { timeout: within });
    const holdOn = async () => {
      await page.evaluate(() => document.querySelector("#message-list .msg")!.classList.add("marked"));
      await touch(cdp, "touchStart", 400);
      await write("uma", { conversationId: id }, "a later line");
      await write("uma", { replyToSeq: first }, "a later reply");
      await page.waitForTimeout(150);
      expect(await page.locator("#message-list .marked").count()).toBe(1);
    };
    await holdOn();
    await touch(cdp, "touchEnd");
    await redrawn(450);

    // Another room opened meanwhile (a link, a banner): drawn once, and not again for what waited in the last one.
    await holdOn();
    await page.evaluate((hash) => (location.hash = hash), `#/c/${other.id}`);
    await page.locator("#conv-title", { hasText: "next-room" }).waitFor({ timeout: 5000 });
    await page.getByText("line 39", { exact: true }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(100);
    await page.evaluate(() => document.querySelector("#message-list .msg")!.classList.add("marked"));
    await page.waitForTimeout(1100);
    expect(await page.locator("#message-list .marked").count()).toBe(1);
    await touch(cdp, "touchEnd");
    expect(errors).toEqual([]);
  } finally {
    await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: false });
    await context.close();
  }
}, 60_000);

browserTest("new messages do not pull the view down under a finger that has just left the bottom", async () => {
  const { id } = await roomOf40("bottom-room");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${id}`, phone: true });
  try {
    await page.getByText("line 39", { exact: true }).waitFor({ timeout: 10_000 });
    const cdp = await context.newCDPSession(page);
    const start = await at(page);
    await touch(cdp, "touchStart", 300);
    for (let y = 320; y <= 350; y += 10) await touch(cdp, "touchMove", y);
    const left = await at(page);
    expect(left.top).toBeLessThan(start.top - 10);
    await write("uma", { conversationId: id }, "one more line");
    await page.getByText("one more line").waitFor({ state: "attached", timeout: 5000 });
    await page.waitForTimeout(100);
    // The last of the finger's own way may still come: up, never down.
    expect((await at(page)).top).toBeLessThanOrEqual(left.top);
    // Far enough up to be reading: it stays there after the finger too.
    for (let y = 360; y <= 700; y += 10) await touch(cdp, "touchMove", y);
    const reading = await at(page);
    await touch(cdp, "touchEnd");
    await page.waitForTimeout(1300);
    expect((await at(page)).top).toBeLessThan(reading.top + 5);
    expect((await at(page)).below).toBeGreaterThan(200);

    // A swipe that ends at the bottom follows the newest again.
    await scroller(page).evaluate((s) => (s.scrollTop = s.scrollHeight));
    await page.waitForTimeout(100);
    await write("uma", { conversationId: id }, "the newest line");
    await page.getByText("the newest line").waitFor({ timeout: 5000 });
    await page.waitForFunction(() => { const s = document.getElementById("message-scroll")!; return s.scrollHeight - s.scrollTop - s.clientHeight < 3; }, undefined, { timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a link's card that comes late, above what is read, moves nothing in a browser that keeps no place itself", async () => {
  answered = Promise.withResolvers<void>();
  const { id } = await roomOf40("card-room", `http://127.0.0.1:${site.port}/kettle`);
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    // As Safari: no scroll anchoring, and it says so.
    await page.addStyleTag({ content: "* { overflow-anchor: none !important }" });
    await page.evaluate(() => {
      const supports = CSS.supports.bind(CSS);
      CSS.supports = ((...a: [string, string]) => a[0] !== "overflow-anchor" && supports(...a)) as typeof CSS.supports;
    });
    await page.evaluate((hash) => (location.hash = hash), `#/c/${id}`);
    await page.getByText("line 39", { exact: true }).waitFor({ timeout: 10_000 });
    await scroller(page).evaluate((s) => (s.scrollTop = 500));
    await page.waitForTimeout(200);
    const line = await page.evaluate(() => document.elementFromPoint(200, 400)!.closest<HTMLElement>(".msg")!.dataset.seq!);
    const top = () => page.locator(`#message-list .msg[data-seq="${line}"]`).evaluate((li) => li.getBoundingClientRect().top);
    const was = await top();
    answered.resolve();
    await page.locator(".link-preview:not([hidden])").first().waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(100);
    expect(Math.abs((await top()) - was)).toBeLessThan(2);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
