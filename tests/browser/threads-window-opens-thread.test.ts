// Picking a thread in a conversation's Threads window opens that thread (with threads on); with threads off it stays in the conversation.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const TITLE = "Demo scripts";
const REPLY = "Reply about the demo scripts";
const LATER = "A later message";

let hub: TestHub;
let room: string;
let rootSeq: number;
let agent: { connection: { close(): void } };

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  // A direct conversation with an agent, where the conversation name opens its menu.
  agent = await connectAgent(hub, "alpha");
  const first = await post(hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: "Hello room" });
  room = (first.conversation?.id ?? first.message.conversationId) as string;
  const root = await post(hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: "Where are the demo scripts?" });
  rootSeq = root.message.seq as number;
  await post(hub, "/api/messages", "maya", { from: "maya", text: REPLY, replyToSeq: rootSeq });
  await post(hub, "/api/messages", "maya", { from: "maya", text: "Second reply", replyToSeq: rootSeq });
  // The Threads window lists titled threads.
  await post(hub, `/api/messages/${rootSeq}/title`, "maya", { from: "maya", title: TITLE });
  for (let i = 0; i < 3; i++) await post(hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: `${LATER} ${i}` });
});
afterAll(async () => {
  agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

const roomHash = () => `#/c/${encodeURIComponent(room)}`;

/** Opens the room with threads on or off, then picks the thread from the name menu's Threads window. */
async function pickThread(page: Page, threads: boolean) {
  await page.evaluate((on) => localStorage.setItem("agent-bus.threads", on ? "1" : "0"), threads);
  await page.reload();
  await page.getByText(`${LATER} 2`, { exact: true }).first().waitFor({ timeout: 10_000 });
  // The conversation's name above the messages opens its menu.
  await page.getByRole("heading").getByRole("button", { name: "alpha" }).first().click();
  await page.getByText(/^Threads…?$/).filter({ visible: true }).first().click();
  const item = page.getByRole("dialog").getByText(TITLE).filter({ visible: true }).first();
  await item.waitFor({ timeout: 10_000 });
  await item.click();
}

// Threads off first: turning threads on is remembered for the person on the Hub.
browserTest("with threads off, picking a thread stays in the conversation_case285", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: roomHash() });
  try {
    await pickThread(page, false);
    await page.getByRole("dialog").filter({ visible: true }).first().waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
    expect({
      hash: await page.evaluate(() => location.hash),
      laterRoomMessage: await page.getByText(`${LATER} 2`, { exact: true }).first().isVisible(),
    }).toEqual({ hash: roomHash(), laterRoomMessage: true });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("picking a thread in the Threads window opens it_case285", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: roomHash() });
  try {
    await pickThread(page, true);
    const threadHash = `${roomHash()}/t/${rootSeq}`;
    await page.waitForFunction((h) => location.hash === h, threadHash, { timeout: 3_000 }).catch(() => {});
    await page.getByText(`${LATER} 2`, { exact: true }).first().waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
    await page.getByText(REPLY, { exact: true }).first().waitFor({ timeout: 3_000 }).catch(() => {});
    expect({
      hash: await page.evaluate(() => location.hash),
      dialogOpen: await page.getByRole("dialog").filter({ visible: true }).count(),
      reply: await page.getByText(REPLY, { exact: true }).first().isVisible(),
      laterRoomMessage: await page.getByText(`${LATER} 2`, { exact: true }).first().isVisible(),
    }).toEqual({ hash: threadHash, dialogOpen: 0, reply: true, laterRoomMessage: false });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
