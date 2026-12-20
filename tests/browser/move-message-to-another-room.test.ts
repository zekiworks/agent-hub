// Ümit #36115: "moving a paragraph in to another room and another thread like moving a thread is not possible". One
// message of mine (not a thread's first, nobody answering it) moves in Move thread's window: ⋯ → Move…, the rooms I am
// in, then Where ("Choose room", "New thread", "Existing thread"); it goes there and opens where it is now.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "uma"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const say = (from: string, body: Record<string, unknown>) => post(hub, "/api/messages", from, { wake: [], ...body, from });

/**
 * #studio-<tag> with carol's titled thread "Roadmap", then #desk-<tag> with her threads "Budget" and "Plans", uma's
 * answer in "Plans" and carol's reply `text` after that: the message to move.
 */
async function rooms(tag: string, text: string) {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const studio = (await say("carol", { to: `#studio-${tag}`, text: "Studio room" })).conversation.id;
  await say("uma", { conversationId: studio, text: "hi" });
  const roadmap = (await say("carol", { conversationId: studio, text: "The roadmap" })).message.seq;
  await post(hub, `/api/messages/${roadmap}/title`, "carol", { from: "carol", title: "Roadmap" });
  const desk = (await say("carol", { to: `#desk-${tag}`, text: "Desk room" })).conversation.id;
  await say("uma", { conversationId: desk, text: "hi" });
  const budget = (await say("carol", { conversationId: desk, text: "The budget" })).message.seq;
  await post(hub, `/api/messages/${budget}/title`, "carol", { from: "carol", title: "Budget" });
  const plans = (await say("carol", { conversationId: desk, text: "The plans" })).message.seq;
  await post(hub, `/api/messages/${plans}/title`, "carol", { from: "carol", title: "Plans" });
  await say("uma", { replyToSeq: plans, text: "Sounds good" });
  const seq = (await say("carol", { replyToSeq: plans, text })).message.seq;
  return { studio, roadmap, desk, budget, plans, seq };
}

/** The message's ⋯ → Move…, then the room `name` picked; the window. */
async function moveTo(page: Page, seq: number, name: string) {
  const message = page.locator(`.msg[data-seq="${seq}"]`);
  await message.click({ timeout: 10_000 });
  await page.getByRole("button", { name: `More buttons for message #${seq}` }).click();
  await message.getByRole("button", { name: `Move message #${seq}` }).click();
  const dialog = page.getByRole("dialog", { name: "Move message" });
  await dialog.waitFor();
  await dialog.locator(".forward-choice", { has: page.locator(".forward-label", { hasText: new RegExp(`^#?${name}$`) }) }).click();
  return dialog;
}

/** Where's radios as shown: ◉ on the checked one, "(not here)" on one that cannot be picked. */
const whereRows = (page: Page): Promise<string[]> =>
  page.locator("dialog.move-thread-dialog .forward-where-choice").evaluateAll((rows) =>
    rows.map((row) => {
      const input = row.querySelector("input") as HTMLInputElement;
      return `${input.checked ? "◉" : "○"} ${row.textContent?.trim()}${input.disabled ? " (not here)" : ""}`;
    })
  );

/** The message as the Hub has it now: its room and thread. */
async function where(seq: number): Promise<{ conversationId: string; threadId?: number }> {
  const res = await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") });
  return ((await res.json()) as { message: { conversationId: string; threadId?: number } }).message;
}

browserTest("Move… on my reply moves it into an existing thread of another room, which opens with it", async () => {
  const { studio, roadmap, desk, plans, seq } = await rooms("a", "Ship the beta on Friday");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${desk}/t/${plans}` });
  try {
    await page.locator("#message-scroll").getByText("Ship the beta on Friday").waitFor({ timeout: 10_000 });
    const dialog = await moveTo(page, seq, "studio-a");
    expect(await dialog.getByRole("heading").textContent()).toBe(`Move #${seq}`);
    expect(await whereRows(page)).toEqual(["◉ Choose room", "○ New thread", "○ Existing thread"]);
    await dialog.getByRole("radio", { name: "Existing thread" }).check();
    const row = dialog.locator(".threads-item", { hasText: "Roadmap" });
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    expect(await dialog.locator(".threads-item .threads-title").allTextContents()).toEqual(["✓ Roadmap"]);
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    // "Roadmap" opens in #studio-a, the message at its end.
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), roadmap, { timeout: 10_000 });
    expect(await page.evaluate(() => decodeURIComponent(location.hash))).toContain(studio);
    await page.locator("#message-scroll").getByText("Ship the beta on Friday").waitFor({ timeout: 10_000 });
    expect(await where(seq)).toMatchObject({ conversationId: studio, threadId: roadmap });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move… on my reply makes it a new thread of another room under the name given, which opens", async () => {
  const { studio, desk, plans, seq } = await rooms("b", "Order more cables");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${desk}/t/${plans}` });
  try {
    await page.locator("#message-scroll").getByText("Order more cables").waitFor({ timeout: 10_000 });
    const dialog = await moveTo(page, seq, "studio-b");
    await dialog.getByRole("radio", { name: "New thread" }).check();
    // A message has no title of its own: a new thread needs one.
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    expect(await dialog.locator(".composer-error").textContent()).toBe("Name the new thread.");
    await dialog.getByLabel("New thread name").fill("Cables");
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), seq, { timeout: 10_000 });
    await page.locator("#message-scroll").getByText("Order more cables").waitFor({ timeout: 10_000 });
    const threads = (await (await fetch(`${hub.url}/api/conversations/${studio}/threads`, { headers: hub.as("carol") })).json()) as {
      threads: { seq: number; title: string; parent?: number }[];
    };
    expect(threads.threads.find((t) => t.seq === seq)).toMatchObject({ title: "Cables" });
    expect(await where(seq)).toMatchObject({ conversationId: studio });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move… in its own room offers only Existing thread, the threads begun after the message greyed, and moves it into an older one", async () => {
  const { desk, budget, plans, seq } = await rooms("c", "Book the venue");
  const venues = (await say("carol", { conversationId: desk, text: "Venues" })).message.seq;
  await post(hub, `/api/messages/${venues}/title`, "carol", { from: "carol", title: "Venues" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${desk}/t/${plans}` });
  try {
    await page.locator("#message-scroll").getByText("Book the venue").waitFor({ timeout: 10_000 });
    const dialog = await moveTo(page, seq, "desk-c");
    expect(await whereRows(page)).toEqual(["○ Choose room (not here)", "○ New thread (not here)", "◉ Existing thread"]);
    const row = (title: string) => dialog.locator(".threads-item", { hasText: title });
    await row("Budget").waitFor({ timeout: 10_000 });
    // Not "Plans", where it is; "Venues" began after it.
    expect(await dialog.locator(".threads-item .threads-title").allTextContents()).toEqual(["Venues", "Budget"]);
    expect(await row("Venues").isDisabled()).toBe(true);
    expect(await dialog.getByText("A message goes only into a thread begun before it").isVisible()).toBe(true);
    await row("Budget").click();
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), budget, { timeout: 10_000 });
    await page.locator("#message-scroll").getByText("Book the venue").waitFor({ timeout: 10_000 });
    expect(await where(seq)).toMatchObject({ conversationId: desk, threadId: budget });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
