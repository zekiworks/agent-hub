// A voice message answers the reply that was chosen when it was sent: picking or cancelling a reply while it is still
// uploading neither changes what it answers nor clears the newly picked reply.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

// Each voice message says something of its own, so a test finds its own message among the earlier tests' ones.
let spoken = 0;
const FIRST = "first question from maya";
const SECOND = "second question from maya";

let hub: TestHub;
let firstSeq: number;
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "maya"] });
  firstSeq = (await post(hub, "/api/messages", "maya", { from: "maya", to: "@all", text: FIRST })).message.seq;
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@all", text: SECOND });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

interface Voice {
  page: Page;
  /** Resolves once the recording is uploading; the upload waits until `finishUpload()`. */
  uploading: Promise<void>;
  finishUpload(): void;
  /** Bodies of the messages the page posted. */
  posts: Record<string, unknown>[];
}

/**
 * The website as carol in the room everyone is in, with a microphone that gives a steady tone (so every hold records
 * sound), a slow upload she controls and instant speech-to-text.
 */
async function open(): Promise<Voice & { transcript: string }> {
  const transcript = `hello there ${++spoken}`;
  const context = await (await browser()).newContext({ viewport: { width: 1280, height: 900 } });
  const session = hub.session("carol");
  await context.addInitScript((s) => {
    if (s) localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", "carol");
    const mic = async () => {
      const ac = new AudioContext();
      await ac.resume().catch(() => {});
      const dest = ac.createMediaStreamDestination();
      const osc = ac.createOscillator();
      const level = ac.createGain();
      level.gain.value = 0.5;
      osc.connect(level).connect(dest);
      osc.start();
      return dest.stream;
    };
    if (!navigator.mediaDevices) Object.defineProperty(navigator, "mediaDevices", { value: {}, configurable: true });
    (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = mic;
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (this: MediaRecorder, ...args: [number?]) {
      (window as unknown as { recordingStarted?: boolean }).recordingStarted = true;
      return start.apply(this, args);
    };
  }, session ?? "");
  const { promise: uploading, resolve: started } = Promise.withResolvers<void>();
  const { promise: released, resolve: finishUpload } = Promise.withResolvers<void>();
  await context.route((url) => url.pathname === "/api/files", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    started();
    await released;
    await route.continue();
  });
  await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: transcript }) }),
  );
  const posts: Record<string, unknown>[] = [];
  await context.route((url) => url.pathname === "/api/messages", async (route) => {
    if (route.request().method() === "POST") posts.push(JSON.parse(route.request().postData() ?? "{}"));
    await route.continue();
  });
  const page = await context.newPage();
  await page.goto(`${hub.url}/#/c/all`);
  await page.getByText(SECOND).first().waitFor();
  await page.waitForLoadState("networkidle");
  return { page, uploading, finishUpload, posts, transcript };
}

/** Clicks Reply on maya's message saying `text`, as a person hovering it does. */
async function replyTo(page: Page, text: string): Promise<void> {
  const message = page.locator("li").filter({ hasText: text }).first();
  await message.hover();
  await message.getByTitle(/^Reply to (this|the whole) message/).click();
}

const replyBar = (page: Page) => page.getByText(/^Replying to /);

/** Holds the microphone button for a moment of speech, then lets go: the voice message is sent. */
async function holdToTalk(page: Page): Promise<void> {
  const box = (await page.getByTitle(/^Voice message/).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForFunction(() => (window as unknown as { recordingStarted?: boolean }).recordingStarted === true, null, { timeout: 5_000 });
  // Speaking for a moment.
  await page.waitForTimeout(1_500);
  await page.mouse.up();
}

/**
 * Sends a voice message replying to `before` (or to nothing), does `during` while it uploads, and returns what the
 * page posted and the reply bar afterwards.
 */
async function scenario(before: string | undefined, during: (page: Page) => Promise<void>) {
  const { page, uploading, finishUpload, posts, transcript } = await open();
  try {
    if (before) {
      await replyTo(page, before);
      await replyBar(page).waitFor();
    }
    await holdToTalk(page);
    // Bounded, so a recording that never uploads fails this scenario instead of the whole test's deadline.
    const noUpload = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the voice message was never uploaded")), 8_000).unref());
    await Promise.race([uploading, noUpload]);
    expect(posts).toHaveLength(0);
    await during(page);
    finishUpload();
    await page.getByText(`🎤 ${transcript}`).first().waitFor({ timeout: 10_000 });
    // The page had a moment to finish what follows the message appearing.
    await page.waitForTimeout(300);
    const bar = (await replyBar(page).isVisible()) ? await replyBar(page).textContent() : undefined;
    expect(posts).toHaveLength(1);
    return { post: posts[0]!, bar };
  } finally {
    finishUpload();
    await page.context().close();
  }
}

browserTest("a voice reply with no change while uploading answers its message and clears the reply_case059", async () => {
  const { post, bar } = await scenario(FIRST, async () => {});
  expect(post.replyToSeq).toBe(firstSeq);
  expect(bar).toBeUndefined();
}, 30_000);

browserTest("a reply picked while a voice reply uploads is neither used nor cleared_case059", async () => {
  const { post, bar } = await scenario(FIRST, (page) => replyTo(page, SECOND));
  expect(post.replyToSeq).toBe(firstSeq);
  expect(bar).toContain(SECOND);
}, 30_000);

browserTest("cancelling the reply while a voice reply uploads still sends it as that reply_case059", async () => {
  const { post } = await scenario(FIRST, (page) => page.getByTitle(/^Cancel the reply/).click());
  expect(post.replyToSeq).toBe(firstSeq);
}, 30_000);

browserTest("a voice message sent without a reply ignores and keeps a reply picked while it uploads_case059", async () => {
  const { post, bar } = await scenario(undefined, (page) => replyTo(page, SECOND));
  expect(post.replyToSeq).toBeUndefined();
  expect(bar).toContain(SECOND);
}, 30_000);
