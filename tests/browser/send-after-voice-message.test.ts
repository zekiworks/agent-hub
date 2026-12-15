// Once a voice message has gone out, the message box's Send button is back to "Send" (usable as soon as there is text),
// also when something redrew the box while the voice message was uploading.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const TRANSCRIPT = "hello there";

let hub: TestHub;
let browser: Browser;
// Only people: an agent answering or changing state redraws the page by itself and would hide what this is about.
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "maya"] });
  // Chrome's fake microphone (a beeping tone), so recording is real and needs no permission prompt.
  if (chromePath) {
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

interface Voice {
  page: Page;
  /** Resolves when the recording has been uploading; the upload waits until `finishUpload()`. */
  uploading: Promise<void>;
  finishUpload(): void;
}

/** The website as carol at `hash`, with a slow upload she controls and speech-to-text answering `TRANSCRIPT`. */
async function open(hash: string): Promise<Voice> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const session = hub.session("carol");
  await context.addInitScript((s) => {
    if (s) localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", "carol");
    // Says when the browser has started recording from the microphone.
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (this: MediaRecorder, ...args: [number?]) {
      (window as unknown as { recordingStarted?: boolean }).recordingStarted = true;
      return start.apply(this, args);
    };
  }, session ?? "");
  const { promise: uploading, resolve: started } = Promise.withResolvers<void>();
  const { promise: released, resolve: finishUpload } = Promise.withResolvers<void>();
  // A phone on mobile data: the recording takes a while to go up.
  await context.route((url) => url.pathname === "/api/files", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    started();
    await released;
    await route.continue();
  });
  // Speech-to-text is not what this is about: it answers at once.
  await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: TRANSCRIPT }) }),
  );
  const page = await context.newPage();
  await page.goto(`${hub.url}/${hash}`);
  await messageBox(page).waitFor();
  // Signed in and the conversation loaded: the page has stopped fetching.
  await page.waitForLoadState("networkidle");
  return { page, uploading, finishUpload };
}

const composer = (page: Page) => page.locator("form").filter({ has: page.getByRole("textbox", { name: /^Message/ }) });
const messageBox = (page: Page) => composer(page).getByRole("textbox", { name: /^Message/ });

/** Clicks the microphone button, speaks (the fake microphone's tone) for a moment, and clicks it again to send. */
async function recordAndSend(page: Page): Promise<void> {
  const microphone = page.getByTitle(/^Voice message/);
  await microphone.click();
  await page.waitForFunction(() => (window as unknown as { recordingStarted?: boolean }).recordingStarted === true, null, { timeout: 10_000 });
  await page.waitForTimeout(2_000); // speaking
  await microphone.click();
}

/** `promise`, or an error saying what never happened. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`${what} (${ms} ms)`)), ms);
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What the box's Send button says and whether it can be pressed, once it has settled after the voice message. */
async function sendButton(page: Page): Promise<{ name: string; enabled: boolean }> {
  const send = composer(page).getByRole("button", { name: "Send", exact: true });
  const sending = composer(page).getByRole("button", { name: /^Sending/ });
  const read = async () => {
    if (await sending.count()) return { name: "Sending…", enabled: await sending.first().isEnabled() };
    if (await send.count()) return { name: "Send", enabled: await send.first().isEnabled() };
    return { name: "(none)", enabled: false };
  };
  // Settled: the page had a moment to finish what follows the message appearing.
  const until = Date.now() + 3_000;
  let seen = await read();
  while (seen.name !== "Send" && Date.now() < until) {
    await page.waitForTimeout(100);
    seen = await read();
  }
  return seen;
}

browserTest("Send is usable again after a voice message, when the next message was typed during its upload_case013", async () => {
  const { page, uploading, finishUpload } = await open("#/c/all");
  await recordAndSend(page);
  await within(uploading, 10_000, "the voice message never started uploading");
  await messageBox(page).click();
  await page.keyboard.type("next one");
  finishUpload();
  await page.getByText(`🎤 ${TRANSCRIPT}`).first().waitFor({ timeout: 10_000 });
  expect(await sendButton(page)).toEqual({ name: "Send", enabled: true });
  expect(await messageBox(page).inputValue()).toBe("next one");
  await page.context().close();
}, 30_000);

browserTest("Send reads Send again after a voice message starts a new conversation_case013", async () => {
  const { page, uploading, finishUpload } = await open("#/to/maya");
  await recordAndSend(page);
  await within(uploading, 10_000, "the voice message never started uploading");
  finishUpload();
  await page.getByText(`🎤 ${TRANSCRIPT}`).first().waitFor({ timeout: 10_000 });
  expect((await sendButton(page)).name).toBe("Send");
  await messageBox(page).click();
  await page.keyboard.type("thanks");
  expect(await sendButton(page)).toEqual({ name: "Send", enabled: true });
  await page.context().close();
}, 30_000);
