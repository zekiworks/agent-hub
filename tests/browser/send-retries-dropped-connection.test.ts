// A send whose request gets no answer (a phone just woken sends down a dead connection while the Hub is up; Ümit
// #38190) is tried again by itself for a few seconds: the message arrives once, the box is cleared and no error is
// shown. A try that reached the Hub but whose answer was lost is not posted a second time. When every try went
// unanswered, the page cannot know whether it arrived (Codex #38254): it says so and offers Retry, which replays that
// very post with its key, so it is posted only if it did not arrive; once the Hub has forgotten the key, Retry is gone.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Message, MessagesResponse, PostMessageResponse } from "@agent-bus/protocol";
import { chromium, type Browser, type Page, type Route } from "playwright-core";
import { BusConnection, type Delivery } from "../../packages/client/src/connection";
import { browserTest, chromePath, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const UNCONFIRMED = "Couldn't confirm your message was delivered";
const EXPIRED = "Couldn't confirm delivery. Check the conversation before sending again.";

let hub: TestHub;
let voiceBrowser: Browser | undefined;
const cleanups: Array<() => unknown> = [];
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "maya"] });
  // Chrome's fake microphone (a beeping tone), so recording is real and needs no permission prompt.
  if (chromePath) {
    voiceBrowser = await chromium.launch({ executablePath: chromePath, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  }
});
afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await voiceBrowser?.close();
  await closeBrowser();
  await hub.stop();
});

const messageBox = (page: Page) => page.getByRole("textbox", { name: /^Message/ });
const sendButton = (page: Page) => page.getByRole("button", { name: "Send", exact: true });
const retryButton = (page: Page) => page.getByRole("button", { name: "Retry", exact: true });

/** The messages of conversation `id` the Hub has, with their thread replies. */
async function onHub(id: string): Promise<Message[]> {
  const res = await fetch(`${hub.url}/api/conversations/${id}/messages`, { headers: hub.as("carol") });
  return ((await res.json()) as MessagesResponse).messages;
}

async function count(id: string, text: string): Promise<number> {
  return (await onHub(id)).filter((m) => m.text === text).length;
}

/** Agent `name`, connected: the messages it was woken for, by number. */
async function agent(name: string): Promise<number[]> {
  const token = `retry-test-${crypto.randomUUID()}`;
  hub.approveAgent(token);
  const woken: number[] = [];
  const joined = Promise.withResolvers<void>();
  const connection = new BusConnection({
    url: hub.url,
    host: "test-host",
    harness: "test",
    name,
    token,
    onDeliver: async (delivery: Delivery) => void (delivery.wake && woken.push(delivery.message.seq)),
    onJoined: () => joined.resolve(),
  } as never);
  connection.connect();
  cleanups.push(() => connection.close());
  await joined.promise;
  return woken;
}

/** Carol's DM with `to`, made by a first message. */
async function dm(to: string): Promise<string> {
  return (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: `@${to}`, text: "hello" })).conversation.id;
}

/** Carol's tab at conversation `id`, loaded and idle. */
async function open(id: string): Promise<Page> {
  const { page } = await openSite(hub, { hash: `#/c/${id}` });
  await messageBox(page).waitFor();
  await page.waitForLoadState("networkidle");
  return page;
}

type Fault = "reach" | "drop" | ((route: Route) => Promise<void>);

/**
 * The page's message posts, the first ones failing as `faults` say in turn: "reach" goes to the Hub and its answer is
 * lost, "drop" never reaches it. The rest go through. Returns how many there were so far.
 */
async function faultyPosts(page: Page, faults: Fault[]): Promise<() => number> {
  let posts = 0;
  await page.route((url) => url.pathname === "/api/messages", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const fault = faults[posts++];
    if (fault === undefined) return route.continue();
    if (typeof fault === "function") return fault(route);
    if (fault === "reach") await route.fetch();
    await route.abort("connectionreset");
  });
  return () => posts;
}

async function boxEmptied(page: Page): Promise<void> {
  await page.waitForFunction((box) => box instanceof HTMLTextAreaElement && box.value === "", await messageBox(page).elementHandle(), { timeout: 10_000 });
}

/** The texts of the visible alerts. */
function alerts(page: Page): Promise<string[]> {
  return page.locator('[role="alert"]').evaluateAll((els) =>
    els.flatMap((el) => (el instanceof HTMLElement && el.checkVisibility() && el.innerText.trim() ? [el.innerText.trim()] : [])),
  );
}

/** Types `text` and presses Send. */
async function type(page: Page, text: string): Promise<void> {
  await messageBox(page).fill(text);
  await sendButton(page).click();
}

browserTest("a send whose first request is dropped is tried again and arrives once, without an error_case38190", async () => {
  const text = "deploy is done (dropped first)";
  const page = await open("all");
  const posts = await faultyPosts(page, ["drop"]);
  await type(page, text);
  await boxEmptied(page);
  expect(posts()).toBe(2);
  expect(await count("all", text)).toBe(1);
  expect(await page.locator(".msg").filter({ hasText: text }).count()).toBe(1);
  expect(await alerts(page)).toEqual([]);
  await page.context().close();
}, 30_000);

browserTest("a send that reached the Hub but lost its answer is not posted twice_case38190", async () => {
  const text = "deploy is done (answer lost)";
  const page = await open("all");
  const posts = await faultyPosts(page, ["reach"]);
  await type(page, text);
  await boxEmptied(page);
  expect(posts()).toBe(2);
  expect(await count("all", text)).toBe(1);
  expect(await page.locator(".msg").filter({ hasText: text }).count()).toBe(1);
  expect(await alerts(page)).toEqual([]);
  await page.context().close();
}, 30_000);

for (const [how, faults] of [
  ["every try reaches the Hub and loses its answer", ["reach", "reach", "reach", "reach", "reach"]],
  ["the first try reaches the Hub and the rest never do", ["reach", "drop", "drop", "drop", "drop"]],
] as const) {
  browserTest(`when ${how}, Retry posts it once and wakes once_case38254`, async () => {
    const woken = await agent(`alpha-${faults[1]}`);
    const id = await dm(`alpha-${faults[1]}`);
    const text = `ship it (${faults[1]})`;
    const page = await open(id);
    const posts = await faultyPosts(page, [...faults]);
    await type(page, text);
    await retryButton(page).waitFor({ timeout: 25_000 });
    expect(posts()).toBe(5);
    expect((await alerts(page)).join("\n")).toContain(UNCONFIRMED);
    expect(await messageBox(page).inputValue()).toBe(text);
    const [sent] = (await onHub(id)).filter((m) => m.text === text);
    expect(sent).toBeDefined();
    await retryButton(page).click();
    await boxEmptied(page);
    expect(posts()).toBe(6);
    expect(await count(id, text)).toBe(1);
    // The one post woke @alpha as it arrived; the replay posted and woke nothing.
    const until = Date.now() + 5_000;
    while (!woken.includes(sent!.seq) && Date.now() < until) await page.waitForTimeout(50);
    expect(woken.filter((seq) => seq === sent!.seq)).toEqual([sent!.seq]);
    expect(await alerts(page)).toEqual([]);
    await page.context().close();
  }, 40_000);
}

browserTest("past the Hub's window for its key, Retry is gone and nothing is posted_case38254", async () => {
  const text = "ship it (expired)";
  const page = await open("all");
  const posts = await faultyPosts(page, ["drop", "drop", "drop", "drop", "drop"]);
  await type(page, text);
  await retryButton(page).waitFor({ timeout: 25_000 });
  // Nine and a half minutes later: the tab was frozen in the background.
  await page.evaluate(() => {
    const real = Date.now;
    Date.now = () => real() + 9.5 * 60_000;
  });
  await retryButton(page).click();
  await page.getByText(EXPIRED).waitFor({ timeout: 5_000 });
  expect(await retryButton(page).count()).toBe(0);
  expect(posts()).toBe(5);
  expect(await count("all", text)).toBe(0);
  expect(await messageBox(page).inputValue()).toBe(text);
  await page.context().close();
}, 40_000);

browserTest("no automatic try more than 30 s after the first (a tab frozen in the background)_case38254", async () => {
  const text = "ship it (frozen)";
  const page = await open("all");
  const posts = await faultyPosts(page, [
    async (route) => {
      // The phone froze the tab right after the first try: its clock has moved on when the timer fires.
      await page.evaluate(() => {
        const real = Date.now;
        Date.now = () => real() + 31_000;
      });
      await route.abort("connectionreset");
    },
  ]);
  await type(page, text);
  await retryButton(page).waitFor({ timeout: 10_000 });
  expect(posts()).toBe(1);
  expect(await count("all", text)).toBe(0);
  await page.context().close();
}, 30_000);

browserTest("a message sent in another room meanwhile leaves the first room's Retry, which posts it there once_case38254", async () => {
  const text = "ship it (room A)";
  const other = await dm("maya");
  const page = await open("all");
  const posts = await faultyPosts(page, ["reach", "drop", "drop", "drop", "drop"]);
  await type(page, text);
  await retryButton(page).waitFor({ timeout: 25_000 });
  await page.evaluate((hash) => (location.hash = hash), `#/c/${other}`);
  await page.getByText("hello", { exact: true }).first().waitFor({ timeout: 10_000 });
  await type(page, "meanwhile in B");
  await boxEmptied(page);
  expect(await count(other, "meanwhile in B")).toBe(1);
  await page.evaluate(() => (location.hash = "#/c/all"));
  await retryButton(page).waitFor({ timeout: 10_000 });
  expect(await messageBox(page).inputValue()).toBe(text);
  await retryButton(page).click();
  await boxEmptied(page);
  expect(posts()).toBe(7);
  expect(await count("all", text)).toBe(1);
  expect(await count(other, text)).toBe(0);
  await page.context().close();
}, 50_000);

/** The question Send asks while the place's last message is unconfirmed. */
const question = (page: Page) => page.getByRole("dialog").filter({ hasText: "Your last message may already have arrived" });

/** Carol's tab at the everyone conversation, `text` sent with every try's answer lost: Retry is offered. */
async function unconfirmed(text: string): Promise<{ page: Page; posts: () => number }> {
  const page = await open("all");
  const posts = await faultyPosts(page, ["reach", "reach", "reach", "reach", "reach"]);
  await type(page, text);
  await retryButton(page).waitFor({ timeout: 25_000 });
  // The offer names what Retry sends.
  expect((await alerts(page)).join("\n")).toContain(`"${text}"`);
  return { page, posts };
}

browserTest("Send again while the last message is unconfirmed asks first; Retry the earlier message posts it once_case38254", async () => {
  const text = "ship (asked, retried)";
  const { page, posts } = await unconfirmed(text);
  await messageBox(page).press("Enter");
  await question(page).waitFor({ timeout: 5_000 });
  expect(await question(page).innerText()).toContain(`Waiting: "${text}"`);
  await question(page).getByRole("button", { name: "Retry the earlier message" }).click();
  await boxEmptied(page);
  expect(posts()).toBe(6);
  expect(await count("all", text)).toBe(1);
  expect(await alerts(page)).toEqual([]);
  await page.context().close();
}, 40_000);

browserTest("Retry leaves a draft edited since, and files staged since, as they are_case38254", async () => {
  const text = "ship (edited)";
  const { page, posts } = await unconfirmed(text);
  await messageBox(page).fill(`${text} tomorrow`);
  await page.locator("#file-input").setInputFiles({ name: "later.txt", mimeType: "text/plain", buffer: Buffer.from("later\n") });
  await retryButton(page).click();
  // The replay answered and the box is back from "Sending…".
  await page.waitForFunction(() => !document.querySelector("#composer-error")?.checkVisibility(), null, { timeout: 10_000 });
  await sendButton(page).waitFor({ timeout: 10_000 });
  expect(posts()).toBe(6);
  expect(await count("all", text)).toBe(1);
  expect(await count("all", `${text} tomorrow`)).toBe(0);
  expect(await messageBox(page).inputValue()).toBe(`${text} tomorrow`);
  expect(await page.locator("#staged-files").innerText()).toContain("later.txt");
  await page.context().close();
}, 40_000);

browserTest("Cancel on the question sends nothing and keeps Retry_case38254", async () => {
  const text = "ship (cancelled)";
  const { page, posts } = await unconfirmed(text);
  await messageBox(page).press("Enter");
  await question(page).getByRole("button", { name: "Cancel" }).click();
  await question(page).waitFor({ state: "detached", timeout: 5_000 });
  expect(posts()).toBe(5);
  expect(await retryButton(page).count()).toBe(1);
  expect(await messageBox(page).inputValue()).toBe(text);
  expect(await count("all", text)).toBe(1);
  await page.context().close();
}, 40_000);

browserTest("another room opened while the question is up takes its own files along: Send as new then sends nothing, and the first room keeps its Retry_case38276", async () => {
  const text = "ship (room A, asked)";
  const other = await dm("maya");
  const { page, posts } = await unconfirmed(text);
  // Room B gets a file of its own, staged and not sent.
  await page.evaluate((hash) => (location.hash = hash), `#/c/${other}`);
  await page.getByText("hello", { exact: true }).first().waitFor({ timeout: 10_000 });
  await page.locator("#file-input").setInputFiles({ name: "private-b.txt", mimeType: "text/plain", buffer: Buffer.from("only for maya\n") });
  await page.evaluate(() => (location.hash = "#/c/all"));
  await retryButton(page).waitFor({ timeout: 10_000 });
  await messageBox(page).press("Enter");
  await question(page).waitFor({ timeout: 5_000 });
  // Back in B (the browser's history, a link) while A's question is up.
  await page.evaluate((hash) => (location.hash = hash), `#/c/${other}`);
  await page.getByText("hello", { exact: true }).first().waitFor({ timeout: 10_000 });
  await question(page).getByRole("button", { name: "Send as new" }).click();
  await question(page).waitFor({ state: "detached", timeout: 5_000 });
  // Whatever the choice does starts as the question closes; give a post the time to show.
  await page.waitForTimeout(1_000);
  expect(posts()).toBe(5);
  expect(await page.locator("#staged-files").innerText()).toContain("private-b.txt");
  expect(await count(other, text)).toBe(0);
  expect((await onHub("all")).filter((m) => m.text === text).map((m) => m.files.length)).toEqual([0]);
  await page.evaluate(() => (location.hash = "#/c/all"));
  await retryButton(page).waitFor({ timeout: 10_000 });
  expect(await messageBox(page).inputValue()).toBe(text);
  await page.context().close();
}, 50_000);

browserTest("Send as new posts the box as a new message, here with its staged file replaced, and drops Retry_case38254", async () => {
  const text = "the notes (replaced)";
  const page = await open("all");
  const posts = await faultyPosts(page, ["reach", "reach", "reach", "reach", "reach"]);
  const stage = (content: string) => page.locator("#file-input").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from(content) });
  await stage("first\n");
  await type(page, text);
  await retryButton(page).waitFor({ timeout: 25_000 });
  expect((await alerts(page)).join("\n")).toContain("📎 notes.txt");
  await page.locator("#staged-files").getByTitle("Remove").click();
  await stage("second version\n");
  await sendButton(page).click();
  // Send as new has a new key: the first, which did arrive, stays, so it is there twice (the question said so).
  await question(page).getByRole("button", { name: "Send as new" }).click();
  await boxEmptied(page);
  expect(posts()).toBe(6);
  const sent = (await onHub("all")).filter((m) => m.text === text);
  expect(sent.map((m) => m.files.map((f) => f.size))).toEqual([[6], [15]]);
  expect(await retryButton(page).count()).toBe(0);
  await page.context().close();
}, 40_000);

browserTest("a voice message whose send could not be confirmed is replayed by Retry, not uploaded again, and arrives once_case38254", async () => {
  const transcript = "voice retry check";
  const context = await voiceBrowser!.newContext({ viewport: { width: 1280, height: 900 } });
  const session = hub.session("carol");
  await context.addInitScript((s) => {
    if (s) localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", "carol");
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (this: MediaRecorder, ...args: [number?]) {
      (window as unknown as { recordingStarted?: boolean }).recordingStarted = true;
      return start.apply(this, args);
    };
  }, session ?? "");
  let uploads = 0;
  await context.route((url) => url.pathname === "/api/files", (route) => {
    if (route.request().method() === "POST") uploads++;
    return route.continue();
  });
  await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: transcript }) }),
  );
  const page = await context.newPage();
  await page.goto(`${hub.url}/#/c/all`);
  await messageBox(page).waitFor();
  await page.waitForLoadState("networkidle");
  const posts = await faultyPosts(page, ["reach", "reach", "reach", "reach", "reach"]);
  const microphone = page.getByTitle(/^Voice message/);
  await microphone.click();
  await page.waitForFunction(() => (window as unknown as { recordingStarted?: boolean }).recordingStarted === true, null, { timeout: 10_000 });
  await page.waitForTimeout(1_500); // speaking
  await microphone.click();
  await retryButton(page).waitFor({ timeout: 30_000 });
  expect(await page.getByText(UNCONFIRMED).count()).toBeGreaterThan(0);
  expect(await count("all", `🎤 ${transcript}`)).toBe(1);
  await retryButton(page).click();
  await page.waitForFunction(() => !document.querySelector("#voice-bar")?.checkVisibility(), null, { timeout: 10_000 });
  expect(posts()).toBe(6);
  expect(uploads).toBe(1);
  expect(await count("all", `🎤 ${transcript}`)).toBe(1);
  await context.close();
}, 60_000);
