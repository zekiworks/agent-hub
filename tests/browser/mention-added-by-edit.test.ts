/**
 * Can #41243: a mention added by editing a message, as people use it: the edit box offers names as the message box does
 * and asks before adding someone who is not in the conversation; the agent gets its turn; and the person newly named,
 * reading another room, gets a banner.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import type { Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import type { BusConnection, Delivery } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let ops: string;
let lounge: string;
let coder: { id: string; connection: BusConnection };
let tester: { id: string; connection: BusConnection };
let outsider: { id: string; connection: BusConnection };
let second: { id: string; connection: BusConnection };
const deliveries: Delivery[] = [];

const say = async (from: string, text: string, to: string): Promise<Message> =>
  (await post<PostMessageResponse>(hub, "/api/messages", from, { from, to, text, addMentioned: true })).message;

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "uma"] });
  coder = await connectAgent(hub, "coder");
  tester = await connectAgent(hub, "tester", "test-host", (delivery) => void deliveries.push(delivery));
  outsider = await connectAgent(hub, "outsider");
  second = await connectAgent(hub, "second");
  ops = (await say("carol", `@${coder.id} @${tester.id} @uma start`, "@@ops")).conversationId;
  lounge = (await say("uma", "hello", "@@lounge")).conversationId;
});

afterAll(async () => {
  for (const agent of [coder, tester, outsider, second]) agent?.connection.close();
  await closeBrowser();
  await hub?.stop();
});

async function startEdit(page: Page, message: Message) {
  const bubble = page.locator(`.msg[data-seq="${message.seq}"]`);
  await bubble.hover();
  await bubble.getByRole("button", { name: `More buttons for message #${message.seq}` }).click();
  await bubble.getByRole("button", { name: `Edit message #${message.seq}` }).click();
  return page.getByRole("textbox", { name: `Edit message #${message.seq}` });
}

browserTest("the edit box offers names; Escape closes the names first; the agent put in gets its turn, the person a banner", async () => {
  await coder.connection.write({ to: "@@ops" }, "ready", { wake: [] });
  const message = await say("carol", "the build is red", "@@ops");
  const uma = await openSite(hub, { human: "uma", hash: `#/c/${lounge}` });
  await uma.page.locator("#message-list").getByText("hello").waitFor();
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${ops}` });
  await page.locator("#message-list").getByText("the build is red").waitFor();

  const box = await startEdit(page, message);
  await box.press("End");
  await box.pressSequentially(" @test");
  const names = page.locator(".msg-edit .mention-menu");
  await names.getByText(`@${tester.id}`).waitFor();
  await box.press("Escape");
  await names.waitFor({ state: "hidden" });
  expect(await box.inputValue()).toBe("the build is red @test");
  await box.pressSequentially("e");
  await names.getByText(`@${tester.id}`).waitFor();
  await box.press("Enter");
  expect(await box.inputValue()).toBe(`the build is red @${tester.id} `);
  await box.pressSequentially("and @uma, please look");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(`.msg[data-seq="${message.seq}"] .msg-edited`).waitFor({ state: "attached" });

  await uma.page.locator(".answer-toast").getByText("please look").waitFor({ timeout: 10_000 });
  for (const end = Date.now() + 5_000; !deliveries.some((d) => d.message.seq === message.seq && d.wake); await Bun.sleep(20)) if (Date.now() > end) throw new Error("tester got no turn");
  expect([...errors, ...uma.errors]).toEqual([]);
  await uma.context.close();
  await context.close();
}, 60_000);

browserTest("naming someone who is not in the conversation asks first, once, and adds them on OK", async () => {
  const message = await say("carol", "the tests are red", "@@ops");
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${ops}` });
  await page.locator("#message-list").getByText("the tests are red").waitFor();
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.accept();
  });
  const members = async () => (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") })).json() as { conversations: Array<{ id: string; members: string[] }> }).conversations.find((c) => c.id === ops)!.members;
  expect(await members()).not.toContain(outsider.id);
  // A name just typed out, its menu still open, and one named by its session: both asked about, and Ctrl+Enter saves.
  const box = await startEdit(page, message);
  await box.fill("");
  await box.pressSequentially(`look @${second.id}-2 @${outsider.id}`);
  await page.locator(".msg-edit .mention-menu").getByText(`@${outsider.id}`).waitFor();
  await box.press("Control+Enter");
  await page.locator(`.msg[data-seq="${message.seq}"] .msg-edited`).waitFor({ state: "attached" });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(`@${second.id}, @${outsider.id} are not in this conversation`);
  expect(await members()).toEqual(expect.arrayContaining([second.id, outsider.id]));
  expect(errors).toEqual([]);
  await context.close();
}, 60_000);

browserTest("the names stay in view on a room's first message, where there is no room above the box", async () => {
  const message = await say("carol", "first here", "@@quiet");
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${message.conversationId}` });
  await page.locator("#message-list").getByText("first here").waitFor();
  const box = await startEdit(page, message);
  await box.press("End");
  await box.pressSequentially(" @");
  const names = page.locator(".msg-edit .mention-menu");
  await names.getByText("@all").waitFor();
  /** What is on top where each name stands: itself, not the title bar over it nor the list's edge. */
  const inView = await names.locator(".mention-item").evaluateAll((items) =>
    items.map((item) => {
      const r = item.getBoundingClientRect();
      return item.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    })
  );
  expect(inView.length).toBeGreaterThan(3);
  expect(inView).not.toContain(false);
  expect(errors).toEqual([]);
  await context.close();
}, 60_000);
