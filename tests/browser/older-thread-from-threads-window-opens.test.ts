// With threads on, picking a thread older than the loaded history in the Threads window opens that thread, not the room.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const OLD_TITLE = "Old demo thread";
const OLD_ROOT = "Where are the old demo scripts?";
const OLD_REPLIES = ["Old reply one", "Old reply two"];
const NEW_TITLE = "New thread";
// More newer messages than the website loads at first, so the old thread is outside the loaded history.
const FILLER = 130;

interface Posted {
  conversation?: { id: string };
  message: { conversationId: string; seq: number };
}

let hub: TestHub;
let room: string;
let oldRoot: number;
let newRoot: number;

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  const say = (body: Record<string, unknown>) => post<Posted>(hub, "/api/messages", "maya", { from: "maya", ...body });
  const old = await say({ to: "@@demo", text: OLD_ROOT });
  room = old.conversation?.id ?? old.message.conversationId;
  oldRoot = old.message.seq;
  for (const text of OLD_REPLIES) await say({ replyToSeq: oldRoot, text });
  await post(hub, `/api/messages/${oldRoot}/title`, "maya", { from: "maya", title: OLD_TITLE });
  for (let i = 0; i < FILLER; i++) await say({ conversationId: room, text: `Filler message ${i}` });
  newRoot = (await say({ conversationId: room, text: "The newest topic" })).message.seq;
  await say({ replyToSeq: newRoot, text: "Newest reply" });
  await post(hub, `/api/messages/${newRoot}/title`, "maya", { from: "maya", title: NEW_TITLE });
}, 30_000);
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("an older thread outside loaded history opens from the Threads window_case286", async () => {
  const roomHash = `#/c/${encodeURIComponent(room)}`;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `${roomHash}/t/${newRoot}` });
  try {
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await page.reload();
    await page.getByText("Newest reply", { exact: true }).first().waitFor({ timeout: 10_000 });

    // From the open thread, "All threads" lists the conversation's threads; pick the old one.
    await page.getByRole("button", { name: "All threads" }).filter({ visible: true }).first().click();
    const item = page.getByRole("dialog").getByText(OLD_TITLE).filter({ visible: true }).first();
    await item.waitFor({ timeout: 10_000 });
    await item.click();

    const threadHash = `${roomHash}/t/${oldRoot}`;
    const lastReply = page.getByText(OLD_REPLIES[1]!, { exact: true }).filter({ visible: true }).first();
    await page.waitForFunction((h) => location.hash === h, threadHash, { timeout: 5_000 }).catch(() => {});
    await lastReply.waitFor({ timeout: 5_000 }).catch(() => {});

    const shown = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).count();
    expect({
      hash: await page.evaluate(() => location.hash),
      dialogOpen: await page.getByRole("dialog").filter({ visible: true }).count(),
      titleShown: (await shown(OLD_TITLE)) > 0,
      rootShown: (await shown(OLD_ROOT)) > 0,
      repliesShown: (await Promise.all(OLD_REPLIES.map(shown))).map((n) => n > 0),
      fillerShown: await page.getByText(/^Filler message \d+$/).filter({ visible: true }).count(),
    }).toEqual({ hash: threadHash, dialogOpen: 0, titleShown: true, rootShown: true, repliesShown: [true, true], fillerShown: 0 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
