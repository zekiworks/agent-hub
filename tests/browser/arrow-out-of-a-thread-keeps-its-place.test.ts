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
    if (i === 5) old = root;
    else recent = root;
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
