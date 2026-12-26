// The bar of a room, with the open thread's, dragged to one thin line and back (Ümit #44342): by mouse, finger and keyboard,
// kept in this browser for all rooms, the words one reads staying in place; what the thin line leaves out is in ⋯.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const LONG = "The quarterly budget review with everybody from finance and two suppliers";
let hub: TestHub;
let chrome: Browser;
let room = "";
let other = "";
let thread = 0;
beforeAll(async () => {
  hub = startHub({ humans: ["can", "umit", "cem"], sttUrl: "http://127.0.0.1:9" });
  if (chromePath) chrome = await chromium.launch({ executablePath: chromePath, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  await post(hub, "/api/settings", "can", { from: "can", key: "threads", value: true });
  const start = async (name: string): Promise<string> => {
    const { message } = await post(hub, "/api/messages", "can", { from: "can", to: `#${name}`, text: `the ${name} room` });
    await post(hub, `/api/conversations/${message.conversationId}/members`, "can", { from: "can", ids: ["umit", "cem"] });
    return message.conversationId;
  };
  [room, other] = [await start("launch-planning-for-the-spring"), await start("other")];
  thread = (await post(hub, "/api/messages", "can", { from: "can", conversationId: room, text: "about the budget" })).message.seq;
  await post(hub, `/api/messages/${thread}/title`, "can", { from: "can", title: LONG });
  for (let i = 0; i < 40; i++) {
    await post(hub, "/api/messages", i % 2 ? "can" : "umit", { from: i % 2 ? "can" : "umit", ...(i % 2 ? { replyToSeq: thread } : { conversationId: room }), text: `Shall we start with the budget? The first draft is in the files. (${i})` });
  }
});
afterAll(async () => {
  await chrome?.close();
  await hub.stop();
});

async function open(width: number, hash: string, me = "can"): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const phone = width <= 640;
  const context = await chrome.newContext({ viewport: { width, height: phone ? 750 : 900 }, isMobile: phone, hasTouch: phone, permissions: ["microphone", "camera"], serviceWorkers: "block", ...(phone ? { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36" } : {}) });
  await context.addInitScript(([session, me]) => (localStorage.setItem("agent-bus.session", session!), localStorage.setItem("agent-bus.profile", me!)), [hub.session(me)!, me]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${hub.url}/${hash}`);
  await page.locator("#message-list .msg").first().waitFor({ timeout: 10_000 });
  await frames(page);
  return { page, context, errors };
}
const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
const grip = (page: Page) => page.getByRole("separator", { name: "Top bar height" });
const small = (page: Page) => page.evaluate(() => document.querySelector("#app")!.classList.contains("bar-small"));
/** How high both bars are together. */
const bars = (page: Page) => page.evaluate(() => ["#conv-header", "#thread-crumb"].reduce((sum, s) => sum + document.querySelector<HTMLElement>(s)!.offsetHeight, 0));
const shot = async (page: Page, name: string): Promise<void> => void (process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })));

async function drag(page: Page, dy: number): Promise<void> {
  const box = (await grip(page).boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  if (page.viewportSize()!.width > 640) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + dy, { steps: 8 });
    await page.mouse.up();
  } else {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
    for (let i = 1; i <= 8; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + (dy * i) / 8, id: 1 }] });
      await frames(page);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  }
  await frames(page);
}
/** One line: what it has is whole on the screen, a finger's or pointer's size, beside each other; the grip is on its border. */
async function thin(page: Page, inThread: boolean): Promise<void> {
  const wide = page.viewportSize()!.width;
  const least = wide <= 640 ? 44 : 40;
  const at = await page.evaluate(() => {
    const box = (el: Element) => (({ left, right, top, bottom, width, height }) => ({ left, right, top, bottom, width, height }))(el.getBoundingClientRect());
    const header = document.querySelector("#conv-header")!;
    return {
      header: box(header),
      grip: box(document.querySelector("#bar-grip")!),
      parts: [...header.querySelectorAll("button")].filter((b) => b.getClientRects().length > 0).map((b) => ({ id: b.id || b.className, ...box(b) })).sort((a, b) => a.left - b.left),
      over: document.documentElement.scrollWidth - innerWidth,
      crumb: document.querySelector<HTMLElement>("#thread-crumb")!.offsetHeight,
    };
  });
  expect([at.over, at.crumb]).toEqual([0, 0]);
  expect(at.header.height).toBeLessThanOrEqual(least + 8);
  expect(Math.abs((at.grip.top + at.grip.bottom) / 2 - at.header.bottom)).toBeLessThanOrEqual(8);
  for (const [n, part] of at.parts.entries()) {
    expect([part.id, part.left >= 0, part.right <= wide]).toEqual([part.id, true, true]);
    if (!["conv-menu-btn", "nav-back-btn", "nav-forward-btn", "conv-call-who", "pane-btn"].includes(part.id)) expect([part.id, part.height >= least - 0.5, part.width >= least - 0.5]).toEqual([part.id, true, true]);
    const next = at.parts[n + 1];
    if (next) expect([part.id, next.id, part.right <= next.left + 1]).toEqual([part.id, next.id, true]);
  }
  const ids = at.parts.map(({ id }) => id);
  expect(ids).toContain("conv-more-btn");
  if (wide <= 640) expect(ids).toContain("back-btn");
  if (inThread) {
    const [name, title] = [at.parts.find(({ id }) => id === "bar-room")!, at.parts.find(({ id }) => id === "bar-title")!];
    expect(title.width).toBeGreaterThan(name.width);
    expect(title.width).toBeGreaterThan(80);
    // Some of the room's name, not a stump.
    if (wide > 390) expect(name.width).toBeGreaterThan(75);
  }
}
/** The first message whole in sight, and where on the screen it is. */
const reading = (page: Page) =>
  page.evaluate(() => {
    const top = document.querySelector("#message-scroll")!.getBoundingClientRect().top + 60;
    const li = [...document.querySelectorAll("#message-list .msg")].find((el) => el.getBoundingClientRect().top >= top)!;
    return { seq: (li as HTMLElement).dataset.seq, top: Math.round(li.getBoundingClientRect().top) };
  });
const where = (page: Page, seq: string) => page.locator(`#message-list .msg[data-seq="${seq}"]`).evaluate((el) => Math.round(el.getBoundingClientRect().top));

for (const width of [1280, 1000, 390, 320]) {
  browserTest(`the bar is dragged to one line and back at ${width} px, in a room and a thread, and stays so in every room and after a reload`, async () => {
    const { page, context, errors } = await open(width, `#/c/${room}`);
    try {
      const phone = width <= 640;
      const name = (state: string, inThread = false) => `bar-${state}-${width}${inThread ? "-thread" : ""}`;
      const large = await bars(page);
      await shot(page, name("large"));
      // A slip of the hand is none.
      await drag(page, -5);
      expect(await small(page)).toBe(false);
      await page.locator("#message-scroll").evaluate((el) => (el.scrollTop = 300));
      await page.waitForTimeout(100);
      const before = await reading(page);
      await drag(page, -40);
      expect(await small(page)).toBe(true);
      expect(Math.abs((await where(page, before.seq!)) - before.top)).toBeLessThanOrEqual(1);
      expect(await bars(page)).toBeLessThan(large);
      await thin(page, false);
      expect(await page.locator("#conv-title").getAttribute("title")).toContain("open room.");
      await shot(page, name("small"));

      // The thread, and another room, have it too; and after a reload.
      await page.goto(`${hub.url}/#/c/${room}/t/${thread}`);
      await page.locator("#bar-thread .bar-title").waitFor({ timeout: 5000 });
      await frames(page);
      await thin(page, true);
      await shot(page, name("small", true));
      expect(await page.locator("#bar-thread .bar-title").getAttribute("title")).toContain("20 replies");
      await page.reload();
      await page.locator("#bar-thread .bar-title").waitFor({ timeout: 10_000 });
      await frames(page);
      await thin(page, true);
      // What is left out is in ⋯.
      await page.locator("#conv-more-btn").click();
      const menu = page.getByRole("menu");
      for (const item of ["Rename thread…", "Threads…", "Search"]) await menu.getByRole("menuitem", { name: item, exact: true }).waitFor({ timeout: 3000 }).catch(async (error) => { if (item !== "Search" || !(await page.locator("#conv-search-btn").isVisible())) throw error; });
      expect(await menu.innerText()).toContain("open room.");
      // Esc closes the menu, not the thread too.
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached", timeout: 3000 });
      expect(await page.evaluate(() => location.hash)).toBe(`#/c/${room}/t/${thread}`);
      // The room's name is the way back.
      await page.getByRole("button", { name: /^Back to .*launch-planning/ }).click();
      await page.waitForFunction((hash) => location.hash === hash, `#/c/${room}`);
      await page.goto(`${hub.url}/#/c/${other}`);
      await page.locator("#message-list").getByText("the other room").waitFor({ timeout: 5000 });
      await frames(page);
      await thin(page, false);

      // Large again: both bars as they were.
      await page.goto(`${hub.url}/#/c/${room}/t/${thread}`);
      await page.locator("#bar-thread .bar-title").waitFor({ timeout: 5000 });
      await drag(page, 40);
      expect(await small(page)).toBe(false);
      await page.locator("#thread-crumb .thread-back").click({ trial: true, timeout: 3000 });
      await shot(page, name("large", true));
      const crumb = (await page.locator("#thread-crumb").boundingBox())!;
      const line = (await grip(page).boundingBox())!;
      expect(Math.abs(line.y + line.height / 2 - (crumb.y + crumb.height))).toBeLessThanOrEqual(8);
      await page.goto(`${hub.url}/#/c/${room}`);
      await frames(page);
      expect(await bars(page)).toBe(large);

      // The newest message stays in sight there.
      await page.locator("#message-scroll").evaluate((el) => (el.scrollTop = 1e9));
      await page.waitForTimeout(100);
      await drag(page, -40);
      expect(await page.locator("#message-scroll").evaluate((s) => Math.round(s.scrollHeight - s.scrollTop - s.clientHeight))).toBeLessThanOrEqual(1);
      if (!phone) {
        await grip(page).dblclick();
        expect(await small(page)).toBe(false);
        await grip(page).focus();
        for (const [key, is] of [["ArrowUp", "Small: one line"], ["ArrowDown", "Large"], ["Home", "Small: one line"], ["End", "Large"]] as const) {
          await page.keyboard.press(key);
          expect(await grip(page).getAttribute("aria-valuetext")).toBe(is);
        }
        // One without a project's colour.
        await page.goto(`${hub.url}/#/c/all`);
        await grip(page).press("Home");
        await frames(page);
        await thin(page, false);
        await shot(page, `bar-small-${width}-all`);
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("on a phone the grip is in nobody's way: a tap on it reaches what lies under it, a finger beside or under it scrolls the messages", async () => {
  const { page, context, errors } = await open(390, `#/c/${room}/t/${thread}`);
  try {
    // The thread's name reaches under the grip: tapped there it opens Rename.
    const box = (await grip(page).boundingBox())!;
    const rename = page.getByRole("dialog").getByText("Rename this thread");
    // Right on the grip nothing opens.
    await page.touchscreen.tap(box.x + box.width / 2, box.y + 18);
    await page.waitForTimeout(200);
    expect(await rename.count()).toBe(0);
    await page.touchscreen.tap(box.x + box.width / 2, box.y + 5);
    await rename.waitFor({ timeout: 3000 });
    await page.keyboard.press("Escape");
    await rename.waitFor({ state: "detached", timeout: 3000 });
    expect(await small(page)).toBe(false);
    const scroll = page.locator("#message-scroll");
    await scroll.evaluate((el) => (el.scrollTop = 600));
    const top = (await scroll.boundingBox())!.y;
    // A finger that starts just under the line, also beside the grip, scrolls.
    const cdp = await context.newCDPSession(page);
    for (const x of [60, 195]) {
      const from = await scroll.evaluate((el) => el.scrollTop);
      const y = top + 16;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
      for (let i = 1; i <= 10; i++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + i * 20, id: 1 }] });
        await frames(page);
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      expect(await scroll.evaluate((el) => el.scrollTop)).toBeLessThan(from - 100);
      await page.waitForTimeout(400);
    }
    expect(await small(page)).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("the thin bar in a call: Call, Hang up and the call under it; the grip is at the room's bar, over the call", async () => {
  for (const width of [1280, 390]) {
    const { page, context, errors } = await open(width, `#/c/${room}/t/${thread}`);
    try {
      await page.locator("#conv-call-btn").click();
      await page.getByRole("dialog").filter({ visible: true }).getByRole("button", { name: /^Call$/ }).click({ timeout: 5000 });
      await page.locator("#call-feed .call-end").waitFor({ timeout: 10_000 });
      await frames(page);
      const at = async () => {
        const [header, line] = [(await page.locator("#conv-header").boundingBox())!, (await grip(page).boundingBox())!];
        expect(Math.abs(line.y + line.height / 2 - (header.y + header.height))).toBeLessThanOrEqual(8);
      };
      await at();
      await drag(page, -40);
      expect(await small(page)).toBe(true);
      await at();
      await thin(page, true);
      for (const button of ["#call-feed .call-end", ...(width > 640 ? ["#conv-call-btn"] : [])]) await page.locator(button).click({ trial: true, timeout: 3000 });
      await shot(page, `bar-small-${width}-call`);
      await page.locator("#call-feed .call-end").click();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 60_000);

browserTest("on a small phone, whoever joins later from the thin bar reaches Hang up: the banner that told of the call goes (Codex #44559)", async () => {
  const { page, context, errors } = await open(320, `#/c/${room}/t/${thread}`);
  const caller = await open(1000, `#/c/${room}`, "umit");
  const first = await open(1000, `#/c/${room}`, "cem");
  try {
    await drag(page, -20);
    expect(await small(page)).toBe(true);
    // The room's last word is mine, so what comes next there has a banner in the thread.
    await post(hub, "/api/messages", "can", { from: "can", replyToSeq: thread, text: "Shall we call?" });
    await page.getByText("Shall we call?").first().waitFor({ timeout: 5000 });
    await caller.page.locator("#conv-call-btn").click();
    await caller.page.getByRole("dialog").filter({ visible: true }).getByRole("button", { name: /^Call$/ }).click({ timeout: 5000 });
    // The room is told once somebody has joined.
    await first.page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    const banner = page.locator(".answer-toast", { hasText: "started a call in this room" });
    await banner.waitFor({ timeout: 10_000 });
    await page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await page.locator("#call-feed .call-end").waitFor({ timeout: 10_000 });
    await banner.waitFor({ state: "detached", timeout: 1000 });
    await page.locator("#call-feed .call-end").click({ timeout: 2000 });
    expect([...errors, ...caller.errors, ...first.errors]).toEqual([]);
  } finally {
    await context.close();
    await caller.context.close();
    await first.context.close();
  }
}, 40_000);
