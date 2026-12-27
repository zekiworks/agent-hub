// A low window, as a small laptop's half screen (Ümit #43760, reopened by Codex): three whole lines of messages, the box to
// write in and Send, in a call with a camera on too, and with the Workspace: that opens over the conversation there.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type Page, type WebSocketRoute } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const SIZES = [[650, 375], [667, 375], [700, 390], [720, 405], [768, 420], [844, 390]] as const;
let hub: TestHub;
let chrome: Browser;
beforeAll(async () => {
  hub = startHub({ humans: ["can", "umit"], sttUrl: "http://127.0.0.1:9" });
  if (chromePath) chrome = await chromium.launch({ executablePath: chromePath, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
});
afterAll(async () => {
  await chrome?.close();
  await hub.stop();
});

const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
async function open(room: string): Promise<Page> {
  const context = await chrome.newContext({ viewport: { width: 960, height: 640 }, permissions: ["microphone", "camera"], serviceWorkers: "block" });
  await context.addInitScript(([session, me]) => (localStorage.setItem("agent-bus.session", session!), localStorage.setItem("agent-bus.profile", me!)), [hub.session("can")!, "can"]);
  const page = await context.newPage();
  await page.goto(`${hub.url}/#/c/${room}`);
  await page.locator("#message-list li").first().waitFor({ timeout: 10_000 });
  return page;
}
async function room(name: string): Promise<string> {
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: `#${name}`, text: `the ${name} room` });
  await post(hub, `/api/conversations/${message.conversationId}/members`, "can", { from: "can", ids: ["umit"] });
  for (let i = 0; i < 12; i++) await post(hub, "/api/messages", i % 2 ? "can" : "umit", { from: i % 2 ? "can" : "umit", conversationId: message.conversationId, text: `Shall we start with the budget? The first draft is in the files, the second page is new. (${i})` });
  return message.conversationId;
}
/** Lines of messages wholly in sight (their names' lines not counted), and that nothing one presses is covered, small or cut off. */
async function check(page: Page, what: string, controls: string[], lines = 3): Promise<void> {
  await frames(page);
  const at = await page.evaluate(() => {
    const view = document.querySelector("#message-scroll")!.getBoundingClientRect();
    const lines = new Set<number>();
    for (const text of document.querySelectorAll("#message-list .msg-text")) {
      const range = document.createRange();
      range.selectNodeContents(text);
      for (const r of range.getClientRects()) if (r.height > 8 && r.top >= view.top - 0.5 && r.bottom <= view.bottom + 0.5) lines.add(Math.round(r.top));
    }
    const s = document.querySelector("#message-scroll")!;
    return { lines: lines.size, messages: view.height, below: Math.round(s.scrollHeight - s.scrollTop - s.clientHeight), over: document.documentElement.scrollWidth - innerWidth };
  });
  expect([what, at.lines >= lines, at.messages >= 90, at.below <= 1, at.over]).toEqual([what, true, true, true, 0]);
  // The room's bar is as low as its buttons.
  expect([what, (await page.locator(".conv-header").boundingBox())!.height <= 48]).toEqual([what, true]);
  const size = page.viewportSize()!;
  const boxes: { name: string; x: number; y: number; width: number; height: number }[] = [];
  for (const name of controls) {
    await page.locator(name).click({ trial: true, timeout: 3000 });
    const box = (await page.locator(name).boundingBox())!;
    expect([what, name, box.x >= 0, box.y >= 0, box.x + box.width <= size.width, box.y + box.height <= size.height, box.width >= 39.5, box.height >= 39.5]).toEqual([what, name, true, true, true, true, true, true]);
    for (const other of boxes) expect([what, name, other.name, box.x < other.x + other.width - 1 && other.x < box.x + box.width - 1 && box.y < other.y + other.height - 1 && other.y < box.y + box.height - 1]).toEqual([what, name, other.name, false]);
    boxes.push({ name, ...box });
  }
}
const BAR = ["#conv-search-btn", "#conv-more-btn", "#pane-btn"];
const BOX = ["#composer-input", "#attach-btn", "#voice-btn", "#send-btn"];
const shot = async (page: Page, name: string): Promise<void> => void (process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/low2-${name}.png` })));

browserTest("in a low window three lines of messages, the box and Send are in sight: alone, in a call with a camera on, with the keyboard up, and while a long text is written", async () => {
  const page = await open(await room("low-lines"));
  const box = page.locator("#composer-input");
  await box.fill("reply");
  const normal = await page.locator("#composer").evaluate((el) => (el as HTMLElement).offsetHeight);
  const all = async (how: string, controls: string[]): Promise<void> => {
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      await check(page, `${width}x${height} ${how}`, controls);
      if (how !== "keyboard") await shot(page, `${width}x${height}${how === "alone" ? "" : `-${how}`}`);
      // Written into, it grows only as far as the lines stay.
      await box.fill("one line and another\n".repeat(12));
      await check(page, `${width}x${height} ${how}, a long text`, BOX, 2);
      await box.fill("reply");
    }
  };
  await all("alone", [...BAR, ...BOX, "#conv-call-btn"]);
  expect(await page.locator("#conv-title").getAttribute("title")).toContain("open room.");
  await page.setViewportSize({ width: 960, height: 640 });
  await page.locator("#conv-call-btn").click();
  await page.getByRole("dialog").filter({ visible: true }).getByRole("button", { name: /^Call$/ }).click();
  await page.locator("#call-feed").getByRole("button", { name: "Camera on" }).click({ timeout: 10_000 });
  await page.locator(".call-mine video").waitFor({ state: "attached", timeout: 10_000 });
  const call = ["#call-feed .call-end", '#call-feed .call-feed-buttons > [aria-label="Camera off"]'];
  await all("call", [...BAR, ...BOX, ...call]);
  await page.evaluate(() => document.documentElement.classList.add("keyboard-up"));
  await all("keyboard", [...BOX, ...call]);
  await page.evaluate(() => document.documentElement.classList.remove("keyboard-up"));
  // Back in a normal window all is as it was.
  await page.setViewportSize({ width: 960, height: 640 });
  await frames(page);
  expect(await page.locator("#composer").evaluate((el) => (el as HTMLElement).offsetHeight)).toBe(normal);
  expect(await page.locator("#conv-subtitle").isVisible()).toBe(true);
  await page.context().close();
}, 90_000);

browserTest("with a thread open too, in a call with a camera on, its messages keep their lines in a low window", async () => {
  const id = await room("low-thread");
  await post(hub, "/api/settings", "can", { from: "can", key: "threads", value: true });
  const { message } = await post(hub, "/api/messages", "umit", { from: "umit", conversationId: id, text: "The thread's first message" });
  for (let i = 0; i < 9; i++) await post(hub, "/api/messages", "umit", { from: "umit", replyToSeq: message.seq, text: `Reply ${i} to it, a sentence long enough to go on in the next line of a narrow window, or so we hope.` });
  const page = await open(`${id}/t/${message.seq}`);
  try {
    await page.locator("#conv-call-btn").click();
    await page.getByRole("dialog").filter({ visible: true }).getByRole("button", { name: /^Call$/ }).click();
    await page.locator("#call-feed").getByRole("button", { name: "Camera on" }).click({ timeout: 10_000 });
    await page.locator(".call-mine video").waitFor({ state: "attached", timeout: 10_000 });
    await page.locator("#composer-input").fill("reply");
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      await check(page, `${width}x${height} in a thread`, [...BOX, "#call-feed .call-end"], 2);
      // The thread's name has room, and its ✎ lies over nothing.
      const [title, back] = [(await page.locator("#thread-crumb .thread-title").boundingBox())!, (await page.locator("#thread-crumb .thread-back").boundingBox())!];
      expect([width, title.width >= 100, title.x >= back.x + back.width]).toEqual([width, true, true]);
      if (width === 700) await shot(page, `${width}x${height}-thread`);
    }
  } finally {
    await post(hub, "/api/settings", "can", { from: "can", key: "threads", value: false });
    await page.context().close();
  }
}, 60_000);

browserTest("opened in a low window the Workspace is over the conversation with its ✕; a window that gets low keeps the conversation in front, and what comes behind it is not read", async () => {
  const id = await room("low-over");
  const other = await room("low-other");
  const page = await open(id);
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\/viewer/, (socket) => void (socket.connectToServer(), sockets.push(socket)));
  await page.reload();
  const rail = page.locator('#ws-rail [data-ext="search"]');
  const search = page.locator(".search-input");
  await page.locator("#composer-input").fill("reply");
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width: 960, height: 640 });
    await rail.click();
    await search.waitFor({ timeout: 5000 });
    // It gets low while I write: the box stays; Search is not lit, as it does not show.
    await page.setViewportSize({ width, height });
    await check(page, `${width}x${height} got low`, BOX);
    expect([await search.isVisible(), await rail.getAttribute("aria-pressed")]).toEqual([false, "false"]);
    await rail.click();
    await frames(page);
    expect([await search.isVisible(), await rail.getAttribute("aria-pressed"), await page.locator("#composer-input").isVisible()]).toEqual([true, "true", false]);
    const pane = (await page.locator("#pane").boundingBox())!;
    expect(pane.height).toBeGreaterThan(height - 60);
    await search.click({ trial: true, timeout: 3000 });
    if (width === 700) await shot(page, `${width}x${height}-search`);
    await page.locator("#pane-close").click({ timeout: 3000 });
    await check(page, `${width}x${height} closed`, BOX);
  }
  // What comes while it is over the conversation is unread until that is in sight.
  await rail.click();
  await post(hub, "/api/messages", "umit", { from: "umit", conversationId: id, text: "behind it" });
  const badge = page.locator("#room-list .side-item", { hasText: "low-over" }).locator(".badge, .unread-badge").first();
  await badge.waitFor({ state: "attached", timeout: 5000 });
  // Nor does a new connection make it read (Codex #45248).
  const again = page.waitForResponse((res) => res.url().endsWith("/api/state"), { timeout: 10_000 });
  await sockets.at(-1)!.close();
  await again;
  await Bun.sleep(700);
  const { conversations } = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("can") })).json()) as { conversations: { id: string; seen?: Record<string, number>; lastMessageAt: number }[] };
  const now = conversations.find((c) => c.id === id)!;
  expect([await badge.count(), (now.seen?.can ?? 0) < now.lastMessageAt]).toEqual([1, true]);
  await page.locator("#pane-close").click();
  await badge.waitFor({ state: "detached", timeout: 5000 });
  // A message found there, and another room, are opened in sight.
  await rail.click();
  await search.fill("the low-over room");
  await page.locator(".search-hit", { hasText: "@can" }).first().click({ timeout: 5000 });
  await page.locator("#message-list").getByText("the low-over room").waitFor({ timeout: 5000 });
  expect(await page.locator("#pane").isVisible()).toBe(false);
  await rail.click();
  await page.evaluate((to) => (location.hash = `#/c/${to}`), other);
  await page.locator("#message-list").getByText("the low-other room").waitFor({ state: "attached", timeout: 5000 });
  await page.locator("#composer-input").click({ timeout: 3000 });
  await page.context().close();
}, 90_000);
