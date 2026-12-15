// A voice message recorded in one conversation never goes to another conversation the person switched to before Send.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let browser: Browser;
let ada: string;
let bob: string;

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "ada", "bob"] });
  if (chromePath) {
    // Chrome's fake microphone, so recording is real and needs no permission prompt.
    browser = await chromium.launch({
      executablePath: chromePath,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    });
  }
});
afterAll(async () => {
  await browser?.close();
  await hub.stop();
});

/** Maya's conversations with ada and with bob (the same ones each time). */
async function conversations(): Promise<void> {
  ada = (await post(hub, "/api/messages", "maya", { from: "maya", to: "@ada", text: "hi ada" })).conversation.id;
  bob = (await post(hub, "/api/messages", "maya", { from: "maya", to: "@bob", text: "hi bob" })).conversation.id;
}

/** Messages with a file (voice messages) in conversation `id`. */
async function voiceMessages(id: string): Promise<number> {
  const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(id)}/messages`, { headers: hub.as("maya") });
  const body = (await res.json()) as { messages?: { fileIds?: unknown[]; files?: unknown[] }[] };
  return (body.messages ?? []).filter((m) => m.fileIds?.length || m.files?.length).length;
}

/** Maya's website open at `hash`, with her microphone ready. */
async function open(hash: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const session = hub.session("maya");
  await context.addInitScript((s) => {
    if (s) localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", "maya");
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (this: MediaRecorder, ...args: [number?]) {
      (window as unknown as { recordingStarted?: boolean }).recordingStarted = true;
      return start.apply(this, args);
    };
  }, session ?? "");
  const page = await context.newPage();
  await page.goto(`${hub.url}/${hash}`);
  await page.getByTitle(/^Voice message/).waitFor();
  await page.waitForLoadState("networkidle");
  return page;
}

/** Clicks the microphone and speaks for a moment. */
async function record(page: Page): Promise<void> {
  await page.getByTitle(/^Voice message/).click();
  await page.waitForFunction(() => (window as unknown as { recordingStarted?: boolean }).recordingStarted === true, null, { timeout: 5_000 });
  await page.waitForTimeout(1_500);
}

/** Presses Send if it can be pressed. */
async function send(page: Page): Promise<void> {
  const button = page.getByRole("button", { name: /^Send/ }).first();
  if (await button.isEnabled()) await button.click();
}

/** Waits up to `ms` for a voice message to land in either conversation, then a moment for anything still on its way. */
async function settle(page: Page, before: { ada: number; bob: number }, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await voiceMessages(ada)) + (await voiceMessages(bob)) > before.ada + before.bob) break;
    await page.waitForTimeout(200);
  }
  await page.waitForTimeout(1_000);
}

browserTest("voice message recorded and sent in the same conversation arrives there_case049", async () => {
  await conversations();
  const before = { ada: await voiceMessages(ada), bob: await voiceMessages(bob) };
  const page = await open(`#/c/${ada}`);
  await record(page);
  await send(page);
  await settle(page, before, 20_000);
  expect({ ada: (await voiceMessages(ada)) - before.ada, bob: (await voiceMessages(bob)) - before.bob }).toEqual({ ada: 1, bob: 0 });
  await page.context().close();
}, 30_000);

browserTest("voice recorded in one conversation is not sent to the one opened before Send_case049", async () => {
  await conversations();
  const before = { ada: await voiceMessages(ada), bob: await voiceMessages(bob) };
  const page = await open(`#/c/${ada}`);
  await record(page);
  // Opens the other conversation the way the sidebar links do.
  await page.evaluate((id) => (location.hash = `#/c/${id}`), bob);
  await page.waitForLoadState("networkidle");
  await send(page);
  await settle(page, before, 8_000);
  expect((await voiceMessages(bob)) - before.bob).toBe(0);
  expect((await voiceMessages(ada)) - before.ada).toBeLessThanOrEqual(1);
  await page.context().close();
}, 30_000);
