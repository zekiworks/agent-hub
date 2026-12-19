// Ümit #34192: a thread moves into another thread, not only to another room. ⋯ → Move thread…, pick the room (this
// one too), then under Into one of its titled threads: the moved thread becomes its sub-thread, and that thread opens.
import { afterAll, beforeAll, expect } from "bun:test";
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

browserTest("Move thread… into a titled thread of the same room: it becomes that thread's sub-thread", async () => {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const room = (await say("carol", { to: "#launch", text: "Launch room" })).conversation.id;
  await say("uma", { conversationId: room, text: "hi" });
  const plan = (await say("carol", { conversationId: room, text: "The launch plan" })).message.seq;
  await post(hub, `/api/messages/${plan}/title`, "carol", { from: "carol", title: "Launch plan" });
  const prices = (await say("carol", { conversationId: room, text: "What do we charge?" })).message.seq;
  await post(hub, `/api/messages/${prices}/title`, "carol", { from: "carol", title: "Prices" });
  await say("uma", { replyToSeq: prices, text: "Ten euros a month" });

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${prices}` });
  try {
    await page.locator("#message-scroll").getByText("Ten euros a month").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Move thread…" }).click();
    const dialog = page.locator("dialog.move-thread-dialog");
    await dialog.waitFor();
    // This room first, marked so; picked, Into lists its other titled thread (not "Prices" itself).
    await dialog.getByText("this room").click();
    const into = dialog.getByLabel("Into");
    await into.waitFor();
    await page.waitForFunction(() => {
      const select = document.querySelector<HTMLSelectElement>("dialog.move-thread-dialog select");
      return !!select && !select.disabled;
    });
    const options = await into.locator("option").allTextContents();
    expect(options).toEqual([`Launch plan · #${plan}`]);
    await dialog.getByRole("button", { name: "Move thread" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    // "Launch plan" opens, with "Prices" inside it as a sub-thread.
    await page.waitForFunction((seq) => location.hash.endsWith(`/t/${seq}`), plan, { timeout: 10_000 });
    const threads = (await (await fetch(`${hub.url}/api/conversations/${room}/threads`, { headers: hub.as("carol") })).json()) as {
      threads: { seq: number; parent?: number }[];
    };
    expect(threads.threads.find((t) => t.seq === prices)).toMatchObject({ parent: plan });
    await page.locator("#message-scroll").getByText("Prices").first().waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Move thread… waits for Into: no move while a room's threads load, and a late answer for another room is ignored", async () => {
  const room = (await say("carol", { to: "#release", text: "Release room" })).conversation.id;
  await say("uma", { conversationId: room, text: "hi" });
  const side = (await say("carol", { to: "#side", text: "Side room" })).conversation.id;
  const plan = (await say("carol", { conversationId: room, text: "The release plan" })).message.seq;
  await post(hub, `/api/messages/${plan}/title`, "carol", { from: "carol", title: "Release plan" });
  const notes = (await say("carol", { conversationId: room, text: "Release notes draft" })).message.seq;
  await post(hub, `/api/messages/${notes}/title`, "carol", { from: "carol", title: "Release notes" });
  await say("uma", { replyToSeq: notes, text: "Looks good" });

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}/t/${notes}` });
  try {
    // #side's threads answer late (3 s); this room's at once. Moves are counted.
    let moves = 0;
    await page.route(/\/api\/conversations\/[^/]+\/threads(\?|$)/, async (route) => {
      if (route.request().url().includes(encodeURIComponent(side))) await Bun.sleep(3000);
      await route.continue().catch(() => undefined);
    });
    await page.route("**/move-thread", async (route) => {
      moves++;
      await route.continue();
    });
    await page.locator("#message-scroll").getByText("Looks good").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Move thread…" }).click();
    const dialog = page.locator("dialog.move-thread-dialog");
    await dialog.waitFor();
    await dialog.getByText("#side").click();
    const send = dialog.getByRole("button", { name: "Move thread" });
    expect(await send.isDisabled()).toBe(true);
    await send.click({ force: true });
    await dialog.locator("input[type=search]").press("Enter");
    // This room while #side's answer is still on its way: Into is this room's, and stays so after it lands.
    await dialog.getByText("this room").click();
    await page.waitForFunction(() => {
      const select = document.querySelector<HTMLSelectElement>("dialog.move-thread-dialog select");
      return !!select && !select.disabled;
    });
    await Bun.sleep(3500);
    expect(await dialog.getByLabel("Into").locator("option").allTextContents()).toEqual([`Release plan · #${plan}`]);
    expect(moves).toBe(0);
    expect(await send.isDisabled()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
