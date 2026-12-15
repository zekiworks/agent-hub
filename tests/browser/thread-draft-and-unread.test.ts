// With threads on, a room's draft stays out of its threads (and is not sent there), and a thread that first appears with
// someone else's reply shows that reply as new until the thread is opened.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["maya", "nora", "carol"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

interface Posted {
  conversation?: { id: string };
  message?: { conversationId: string; seq: number };
  conversationId?: string;
  seq?: number;
}
const conversationOf = (r: Posted): string => (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;
const seqOf = (r: Posted): number => (r.message?.seq ?? r.seq)!;

interface Stored {
  seq: number;
  from: string;
  text: string;
  quote?: { seq: number };
}
async function messages(id: string, human: string): Promise<Stored[]> {
  const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(id)}/messages`, { headers: hub.as(human) });
  return ((await res.json()) as { messages: Stored[] }).messages;
}

/** Turns threads on the way a person does: Settings, tick "Threads", close. */
async function turnThreadsOn(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("checkbox", { name: /Threads/ }).check();
  await page.keyboard.press("Escape");
}

/** The bar of the thread started by the message reading `rootText`. */
const barOf = (page: Page, rootText: string) =>
  page.locator("li", { hasText: rootText }).getByRole("button", { name: /\d+ repl/ }).first();

browserTest("a room's draft stays out of its thread and is not sent there_case142", async () => {
  const started = await post<Posted>(hub, "/api/messages", "maya", { from: "maya", to: "@@drafts-room", text: "Plan for the week" });
  const room = conversationOf(started);
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@@drafts-room", text: "Joining" });
  await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: seqOf(started), text: "Monday works" });

  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(room)}` });
  try {
    await turnThreadsOn(page);
    const box = page.getByRole("textbox", { name: "Message" });
    await box.click();
    await page.keyboard.type("room draft");

    await barOf(page, "Plan for the week").click();
    await page.waitForURL(/\/t\/\d+$/);
    await page.getByRole("navigation", { name: "Thread" }).waitFor();
    expect(await box.inputValue()).toBe("");

    await box.click();
    await page.keyboard.type("thread draft");
    const sent = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/messages");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await sent;
    const stored = await messages(room, "maya");
    const reply = stored.find((m) => m.text === "thread draft");
    expect(reply?.quote).toBeDefined();
    expect(stored.some((m) => m.text.includes("room draft"))).toBe(false);

    await page.goBack();
    await page.waitForURL((url) => !/\/t\/\d+$/.test(url.hash));
    await page.getByRole("navigation", { name: "Thread" }).waitFor({ state: "hidden" });
    expect(await box.inputValue()).toBe("room draft");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a thread's first reply from someone else shows as new until opened_case142", async () => {
  const started = await post<Posted>(hub, "/api/messages", "nora", { from: "nora", to: "@@unread-room", text: "Who has the keys" });
  const room = conversationOf(started);
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@@unread-room", text: "Joining" });

  const { page, context, errors } = await openSite(hub, { human: "nora", hash: `#/c/${encodeURIComponent(room)}` });
  try {
    await turnThreadsOn(page);
    await page.getByText("Who has the keys").first().waitFor();
    // Someone else answers while the room is open: the thread appears with an unread reply.
    await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: seqOf(started), text: "I do" });
    const bar = barOf(page, "Who has the keys");
    await bar.waitFor();
    expect(await bar.textContent()).toContain("new");

    // Drawing the bar again (a reload) does not mark it read.
    await page.reload();
    await bar.waitFor();
    expect(await bar.textContent()).toContain("new");

    // Opening the thread reads it.
    await bar.click();
    await page.waitForURL(/\/t\/\d+$/);
    await page.getByText("I do").first().waitFor();
    await page.goBack();
    await bar.waitFor();
    expect(await bar.textContent()).not.toContain("new");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
