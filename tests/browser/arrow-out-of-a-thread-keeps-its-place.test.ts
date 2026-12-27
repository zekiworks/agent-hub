// The arrow beside a room's name, in a thread opened from elsewhere (a notification, a link), leads to the message the
// thread starts from, not to the room's newest message far below (Ümit #44873). A room seen before is as it was left.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const LINES = "some words of it ".repeat(12);
let hub: TestHub;
let room: string;
/** Threads: one far above what the room loads at first, one within it. */
let old: number;
let recent: number;
let reply: number;
let dinner: string;
/** A sub-thread of `old`, and a reply in it that starts none. */
let sub: number;
let plain: number;

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "bob"] });
  const say = async (text: string, more: object = { to: "@@lunch" }) => (await post(hub, "/api/messages", "bob", { from: "bob", text: `${text}: ${LINES}`, ...more })).message;
  // A thread stands in its room where its last reply came: the room goes on after both.
  for (let i = 0; i < 90; i++) {
    const message = await say(`Message ${i}`);
    room = message.conversationId as string;
    if (i !== 5 && i !== 75) continue;
    const root = message.seq as number;
    for (let k = 0; k < 12; k++) reply = (await say(`Reply ${k}`, { replyToSeq: root })).seq as number;
    if (i === 5) {
      old = root;
      plain = reply;
      sub = (await say("Sub-thread start", { replyToSeq: root })).seq as number;
      await post(hub, `/api/messages/${sub}/title`, "bob", { from: "bob", title: "Sub-thread", sub: true });
      await say("Sub-thread answer", { replyToSeq: sub });
    } else recent = root;
  }
  dinner = (await post(hub, "/api/messages", "bob", { from: "bob", to: "@@dinner", text: "Another room" })).message.conversationId;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const roomHash = () => `#/c/${encodeURIComponent(room)}`;
const go = (page: Page, hash: string) => page.evaluate((h) => (location.hash = h), hash);
/** Message `seq` is on screen, and stays there. */
async function inSight(page: Page, seq: number): Promise<boolean> {
  const seen = () =>
    page.evaluate((n) => {
      const view = document.querySelector("#message-scroll")!.getBoundingClientRect();
      const at = document.querySelector(`#message-list .msg[data-seq="${n}"]`)?.getBoundingClientRect();
      return at !== undefined && at.top < view.bottom - 40 && at.bottom > view.top + 40;
    }, seq);
  for (const until = Date.now() + 5000; !(await seen()) && Date.now() < until; ) await Bun.sleep(50);
  await Bun.sleep(700);
  return seen();
}
const fromBottom = (page: Page) => page.evaluate(() => { const s = document.querySelector("#message-scroll")!; return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight); });

for (const phone of [true, false]) {
  browserTest(`${phone ? "phone" : "computer"}: out of a thread opened by a link, the room is at the thread's start_case44873`, async () => {
    for (const thread of [recent, old]) {
      const { page, context, errors } = await openSite(hub, { human: "maya", phone, height: 750, hash: roomHash() });
      const arrow = page.locator(phone ? "#back-btn" : ".thread-back").first();
      try {
        await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
        await go(page, `${roomHash()}/t/${thread}`);
        await page.reload();
        await page.getByText("Reply 11:").first().waitFor({ timeout: 10_000 });
        await arrow.click();
        await page.waitForFunction(() => !location.hash.includes("/t/"), undefined, { timeout: 5000 });
        expect(await inSight(page, thread)).toBe(true);

        // Seen now: back from the thread again, the room is where I left it.
        await page.evaluate(() => document.querySelector("#message-scroll")!.dispatchEvent(new WheelEvent("wheel")));
        await page.evaluate(() => { const s = document.querySelector("#message-scroll")!; s.scrollTop = s.scrollHeight; });
        await Bun.sleep(300);
        await go(page, `${roomHash()}/t/${thread}`);
        await page.getByText("Reply 11:").first().waitFor({ timeout: 10_000 });
        await arrow.click();
        await page.getByText("Message 89:").first().waitFor({ timeout: 5000 });
        await Bun.sleep(700);
        expect(await fromBottom(page)).toBeLessThan(5);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }, 60_000);
}

browserTest("phone: so it is out of a thread opened by a message's number from another room", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, height: 750, hash: `#/c/${encodeURIComponent(dinner)}` });
  try {
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await page.reload();
    await page.getByText("Another room").first().waitFor({ timeout: 10_000 });
    await go(page, `#/m/${reply}`);
    await page.getByText("Reply 11:").first().waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => location.hash.includes("/t/"), undefined, { timeout: 5000 });
    await Bun.sleep(700);
    await page.locator("#back-btn").click();
    await page.waitForFunction(() => !location.hash.includes("/t/"), undefined, { timeout: 5000 });
    expect(await inSight(page, recent)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("phone: the arrow pressed twice shows the list, and it stays", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, height: 750, hash: roomHash() });
  try {
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await go(page, `${roomHash()}/t/${old}`);
    await page.reload();
    await page.getByText("Reply 11:").first().waitFor({ timeout: 10_000 });
    await page.locator("#back-btn").click();
    await page.waitForFunction(() => !location.hash.includes("/t/"), undefined, { timeout: 5000 });
    await page.locator("#back-btn").click();
    await Bun.sleep(1500);
    expect(await page.evaluate(() => document.querySelector(".app")!.classList.contains("phone-list"))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

/** A phone with threads on, at `hash`; the messages' older pages come `slow` ms late. */
async function phoneAt(hash: string, slow = 0) {
  const open = await openSite(hub, { human: "maya", phone: true, height: 750, hash: `#/c/${encodeURIComponent(dinner)}` });
  await open.page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
  if (slow > 0) {
    await open.page.route(/\/messages\?items=\d+&before/, async (route) => {
      await Bun.sleep(slow);
      await route.continue();
    });
  }
  await open.page.goto(new URL(hash, open.page.url()).href);
  await open.page.reload();
  return open;
}
const leave = async (page: Page) => {
  await page.locator("#back-btn").click();
  // The address changes first, the page a moment later.
  await page.waitForFunction(() => !location.hash.includes("/t/") && document.querySelector<HTMLElement>("#thread-crumb")!.hidden, undefined, { timeout: 5000 });
};
/** The numbers of the room's messages from `seq` down, as listed. */
const listedFrom = (page: Page, seq: number) =>
  page.evaluate((n) => {
    const all = [...document.querySelectorAll<HTMLElement>("#message-list .msg")];
    return all.slice(all.findIndex((el) => el.dataset.seq === String(n))).map((el) => /Message (\d+):/.exec(el.innerText)?.[1]).filter((x) => x !== undefined).map(Number);
  }, seq);

browserTest("phone: so it is when a notification opened the page (#44991)", async () => {
  const { page, context, errors } = await phoneAt(`/#/c/${encodeURIComponent(room)}`);
  try {
    await page.goto(new URL(`/?n=${reply}#/c/${encodeURIComponent(room)}`, page.url()).href);
    await page.waitForFunction(() => location.hash.includes("/t/"), undefined, { timeout: 10_000 });
    await page.getByText("Reply 11:").first().waitFor({ timeout: 10_000 });
    await Bun.sleep(700);
    await leave(page);
    expect(await inSight(page, recent)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("phone: out of a sub-thread the thread it is in is at it, and out of that one the room at the thread, with no message missing below (#44991, #44992, #46211)", async () => {
  const { page, context, errors } = await phoneAt(`/${roomHash()}/t/${sub}`, 400);
  try {
    await page.getByText("Sub-thread answer:").first().waitFor({ timeout: 10_000 });
    await page.locator("#back-btn").click();
    await page.waitForFunction((hash) => location.hash === hash, `${roomHash()}/t/${old}`, { timeout: 5000 });
    expect(await inSight(page, sub)).toBe(true);
    await leave(page);
    // All of the room below the thread has come.
    await page.getByText("Message 6:").first().waitFor({ timeout: 10_000 });
    expect(await inSight(page, old)).toBe(true);
    const below = await listedFrom(page, old);
    expect(below).toEqual([5, ...Array.from({ length: 84 }, (_, i) => i + 6)]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

for (const kind of ["a sub-thread", "a reply named by a link"]) {
  for (const first of ["its replies", "the room's older messages"]) {
    browserTest(`phone: left before the thread has loaded, ${kind}, ${first} first: at its thread, no message missing (Codex #45000, #45022)`, async () => {
      await post(hub, "/api/settings", "maya", { from: "maya", key: "threads", value: true });
      const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, height: 750, hash: `#/c/${encodeURIComponent(dinner)}` });
      const chain = Promise.withResolvers<void>();
      const older = Promise.withResolvers<void>();
      const thread = kind === "a sub-thread" ? sub : plain;
      try {
        await page.route("**/threads/*/messages", async (route) => (await chain.promise, route.continue()));
        await page.route(/\/messages\?items=\d+&before/, async (route) => (await older.promise, route.continue()));
        const asked = page.waitForRequest("**/threads/*/messages");
        await page.goto(new URL(`/?direct${roomHash()}/t/${thread}`, page.url()).href);
        await asked;
        await leave(page);
        await Bun.sleep(300);
        (first === "its replies" ? chain : older).resolve();
        await Bun.sleep(600);
        (first === "its replies" ? older : chain).resolve();
        await page.locator(`#message-list .msg[data-seq="${old}"]`).waitFor({ timeout: 10_000 });
        await page.getByText("Message 6:").first().waitFor({ state: "attached", timeout: 10_000 });
        expect(await inSight(page, old)).toBe(true);
        expect(await listedFrom(page, old)).toEqual([5, ...Array.from({ length: 84 }, (_, i) => i + 6)]);
        expect(errors).toEqual([]);
      } finally {
        chain.resolve();
        older.resolve();
        await context.close();
      }
    }, 40_000);
  }
}

browserTest("phone: scrolled by a finger while the older messages come, the room stays there", async () => {
  const { page, context, errors } = await phoneAt(`/${roomHash()}/t/${old}`, 1200);
  try {
    await page.getByText("Reply 11:").first().waitFor({ timeout: 10_000 });
    await leave(page);
    await page.evaluate(() => {
      const s = document.querySelector("#message-scroll")!;
      s.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      s.scrollTop = s.scrollHeight;
    });
    await page.getByText("Message 6:").first().waitFor({ state: "attached", timeout: 10_000 });
    await Bun.sleep(700);
    expect(await fromBottom(page)).toBeLessThan(80);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("phone: with threads switched off the arrow shows the list at once", async () => {
  await post(hub, "/api/settings", "bob", { from: "bob", key: "threads", value: false });
  const { page, context, errors } = await openSite(hub, { human: "bob", phone: true, height: 750, hash: `${roomHash()}/t/${recent}` });
  try {
    await page.getByText("Message 89:").first().waitFor({ timeout: 10_000 });
    await page.locator("#back-btn").click();
    await Bun.sleep(300);
    expect(await page.evaluate(() => document.querySelector(".app")!.classList.contains("phone-list"))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
