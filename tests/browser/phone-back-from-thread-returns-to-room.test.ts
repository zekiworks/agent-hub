// On a phone, ← from an open thread returns to that thread's room; ← from the room then shows the conversation list.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const ROOT = "Thread root about lunch";
const REPLY = "Reply inside the thread";
const OTHER = "Unrelated room message";

let hub: TestHub;
let room: string;
let rootSeq: number;

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "bob"] });
  const first = await post(hub, "/api/messages", "maya", { from: "maya", to: "@@lunch", text: OTHER });
  room = (first.conversation?.id ?? first.message.conversationId) as string;
  const root = await post(hub, "/api/messages", "maya", { from: "maya", to: "@@lunch", text: ROOT });
  rootSeq = root.message.seq as number;
  await post(hub, "/api/messages", "maya", { from: "maya", text: REPLY, replyToSeq: rootSeq });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const roomHash = () => `#/c/${encodeURIComponent(room)}`;

/** What the phone screen shows: the conversation list, or the conversation with which messages. */
async function screen(page: Page) {
  const visible = async (text: string) => page.getByText(text, { exact: true }).first().isVisible();
  return {
    // The list shows the room as an entry; the open conversation shows it only as its title.
    list: (await page.getByText("@@lunch", { exact: true }).filter({ visible: true }).count()) > 0 && !(await visible(ROOT)),
    other: await visible(OTHER),
    root: await visible(ROOT),
    threadNav: await page.getByRole("navigation", { name: "Thread" }).isVisible(),
    hash: await page.evaluate(() => location.hash),
  };
}

browserTest("phone back from an open thread returns to its room, then to the list_case147", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, height: 750, hash: roomHash() });
  try {
    // Threads are an opt-in setting of the website.
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await page.reload();
    await page.getByText(OTHER, { exact: true }).first().waitFor({ timeout: 10_000 });

    // Open the thread by its address, as a link does; it shows only the thread, with its way back above.
    await page.evaluate((h) => (location.hash = h), `${roomHash()}/t/${rootSeq}`);
    await page.getByRole("navigation", { name: "Thread" }).waitFor({ timeout: 10_000 });
    await page.getByText(OTHER, { exact: true }).first().waitFor({ state: "hidden", timeout: 10_000 });
    await page.getByText(REPLY, { exact: true }).first().waitFor({ timeout: 10_000 });

    await back(page).click();
    await page.waitForFunction(() => !location.hash.includes("/t/"), undefined, { timeout: 5_000 }).catch(() => {});
    await page.getByText(OTHER, { exact: true }).first().waitFor({ timeout: 5_000 }).catch(() => {});
    expect(await screen(page)).toEqual({ list: false, other: true, root: true, threadNav: false, hash: roomHash() });

    // From the room, ← shows the conversation list.
    await back(page).click();
    await page.getByText(ROOT, { exact: true }).first().waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});
    expect((await screen(page)).list).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("on a phone ← is the only way back in a thread; from a thread inside a thread it goes to that one first, then to the room (Ümit #46211)", async () => {
  const say = async (body: Record<string, unknown>) => (await post(hub, "/api/messages", "maya", { from: "maya", ...body })).message.seq as number;
  const outer = await say({ to: "@@lunch", text: "Where shall we eat?" });
  await say({ replyToSeq: outer, text: "The corner cafe" });
  const inner = await say({ to: "@@lunch", text: "What does it cost?" });
  await say({ replyToSeq: inner, text: "About nine euros" });
  for (const [seq, title] of [[outer, "Places"], [inner, "Prices"]] as const) await post(hub, `/api/messages/${seq}/title`, "maya", { from: "maya", title });
  await post(hub, `/api/messages/${inner}/move-thread`, "maya", { from: "maya", toConversationId: room, intoThread: outer });
  const at = (page: Page, end: string) => page.waitForFunction((h) => location.hash === h, end, { timeout: 5_000 });
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, height: 750, hash: roomHash() });
  try {
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    // As from a notification (?direct), with something unread elsewhere (Codex #46242).
    await post(hub, "/api/messages", "bob", { from: "bob", to: "@maya", text: "Call me later" });
    await page.goto(new URL(`/?direct${roomHash()}/t/${inner}`, page.url()).href);
    await page.locator("#back-badge").waitFor({ timeout: 10_000 });
    expect(await page.locator("#back-badge").innerText()).toBe("1");
    await page.getByText("About nine euros", { exact: true }).first().waitFor({ timeout: 10_000 });
    const nav = page.getByRole("navigation", { name: "Thread" });
    // Its name alone, to rename it, and no second way back.
    expect(await nav.getByRole("button").filter({ visible: true }).allInnerTexts()).toEqual(["Prices"]);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/oneback.png` });
    expect(await back(page).getAttribute("aria-label")).toBe("Back to Places");
    await back(page).tap();
    await at(page, `${roomHash()}/t/${outer}`);
    await page.getByText("The corner cafe", { exact: true }).first().waitFor({ timeout: 10_000 });
    await back(page).tap();
    await at(page, roomHash());
    await nav.waitFor({ state: "hidden", timeout: 10_000 });
    expect(await back(page).getAttribute("aria-label")).toBe("Conversations");
    // On a computer "‹ Back" is there as before: it has no ←.
    await page.setViewportSize({ width: 1200, height: 750 });
    await page.evaluate((h) => (location.hash = h), `${roomHash()}/t/${inner}`);
    await nav.getByRole("button", { name: "‹ Back to Places" }).waitFor({ timeout: 10_000 });
    expect(await page.locator("#back-btn").isVisible()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

/**
 * The ← in the conversation's bar, by its id, the same in every revision: its tooltip is no part of the report, and a
 * fix that renames it ("Back") is still a fix (Can #32188, #32196).
 */
function back(page: Page) {
  return page.locator("#back-btn").filter({ visible: true }).first();
}
