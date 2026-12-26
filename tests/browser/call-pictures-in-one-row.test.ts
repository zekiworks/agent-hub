// The pictures of a call and the chat beside it (Ümit #44248): the cameras in one row on a computer, a third of the height
// for the messages however far the line is dragged; and on a phone my own small picture over nobody (Ümit #44252).
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const PEOPLE = ["can", "umit", "zarife", "cem", "eda", "ali", "ece", "naz"];
let hub: TestHub;
let chrome: Browser;
beforeAll(async () => {
  if (chromePath) chrome = await chromium.launch({ executablePath: chromePath, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
});
afterAll(() => chrome?.close());

async function open(person: string, size: [number, number]): Promise<Page> {
  const phone = size[0] <= 640;
  const context = await chrome.newContext({ viewport: { width: size[0], height: size[1] }, isMobile: phone, hasTouch: phone, permissions: ["microphone", "camera"], serviceWorkers: "block", ...(phone ? { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36" } : {}) });
  await context.addInitScript(
    ([session, me, shares]) => {
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", me!);
      // Phones' browsers offer none.
      if (!shares) return void Object.defineProperty(MediaDevices.prototype, "getDisplayMedia", { value: undefined });
      navigator.mediaDevices.getDisplayMedia = async () => {
        const screen = Object.assign(document.createElement("canvas"), { width: 1600, height: 900 });
        const pen = screen.getContext("2d")!;
        setInterval(() => ((pen.fillStyle = `hsl(${Date.now() % 360} 60% 60%)`), pen.fillRect(0, 0, 1600, 900)), 200);
        return screen.captureStream(5);
      };
    },
    [hub.session(person)!, person, phone ? "" : "yes"]
  );
  return context.newPage();
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).locator("visible=true").first();
const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
const shot = async (page: Page, name: string): Promise<void> => {
  await page.locator(".call-note").waitFor({ state: "detached" });
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
async function resize(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await frames(page);
}

interface Box { left: number; top: number; right: number; bottom: number }
interface Look { mine?: Box; others: Box[]; screens: number; player: Box; chat: number; messages: number; call: number; row: boolean; below: number }
const look = (page: Page): Promise<Look> =>
  page.evaluate(() => {
    const box = (el: Element) => (({ left, top, right, bottom }) => ({ left, top, right, bottom }))(el.getBoundingClientRect());
    const at = (s: string) => document.querySelector<HTMLElement>(s)!;
    const mine = document.querySelector(".call-pictures > .call-mine");
    const scroll = at("#message-scroll");
    return {
      ...(mine ? { mine: box(mine) } : {}),
      others: [...document.querySelectorAll(".call-pictures > :not(.call-mine)")].map(box),
      screens: document.querySelectorAll(".call-screen").length,
      player: box(at(".call-player")),
      chat: at("#chat").clientHeight,
      messages: scroll.offsetHeight,
      call: at("#call-feed").offsetHeight,
      row: at("#call-feed").classList.contains("as-row"),
      below: Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight),
    };
  });
const wide = (b: Box): number => b.right - b.left;
const high = (b: Box): number => b.bottom - b.top;
/** How many pictures stand in each row. */
const rows = (all: Box[]): number[] => {
  const tops = [...new Set(all.map((b) => Math.round(b.top)))].sort((a, b) => a - b);
  return tops.map((top) => all.filter((b) => Math.round(b.top) === top).length);
};
/** Every picture is whole in its place, none over another. */
function apart(at: Look, what: string): void {
  const all = [...at.others, ...(at.mine ? [at.mine] : [])];
  for (const [n, a] of all.entries()) {
    expect([what, a.left >= at.player.left - 1, a.right <= at.player.right + 1, a.top >= at.player.top - 1, a.bottom <= at.player.bottom + 1]).toEqual([what, true, true, true, true]);
    for (const b of all.slice(n + 1)) expect([what, a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5]).toEqual([what, false]);
  }
}
/** The messages have a third of the chat, and the call's buttons and the message box are in reach. */
async function shared(page: Page, what: string): Promise<Look> {
  await page.waitForFunction(() => ((s) => s.scrollHeight - s.scrollTop - s.clientHeight <= 1)(document.querySelector("#message-scroll")!), undefined, { timeout: 1000 });
  const at = await look(page);
  expect([what, at.messages >= Math.floor(at.chat / 3) - 1]).toEqual([what, true]);
  for (const part of ["#call-feed .call-end", "#composer-input", "#send-btn"]) await page.locator(part).click({ trial: true, timeout: 3000 });
  return at;
}
/** All of the call's buttons beside each other, none smaller than a finger. */
async function buttonsInOneRow(page: Page): Promise<void> {
  const all = await page.evaluate(() => [...document.querySelectorAll("#call-feed .call-feed-buttons > button")].map((b) => b.getBoundingClientRect()).filter((r) => r.width > 0).map((r) => [r.top, r.width, r.height]));
  expect(all.length).toBeGreaterThanOrEqual(5);
  expect(new Set(all.map(([top]) => Math.round(top!))).size).toBe(1);
  for (const [, width, height] of all) expect(Math.min(width!, height!)).toBeGreaterThanOrEqual(39.5);
}
/** Each part of the call's first line is whole or not there; the time is, and all of it is in the tooltip. */
async function wholeLine(page: Page, listening = "No agent is listening"): Promise<void> {
  const parts = await page.evaluate(() => {
    const line = document.querySelector("#call-feed .call-line")!;
    const at = line.getBoundingClientRect();
    return [...line.children].map((el) => {
      const r = el.getBoundingClientRect();
      const shown = r.top < at.bottom - 1 && r.width > 0;
      return { name: el.className, shown, whole: r.right <= at.right + 0.5 && r.bottom <= at.bottom + 1 && el.scrollWidth <= el.clientWidth + 1 };
    });
  });
  for (const { name, shown, whole } of parts) expect([name, !shown || whole]).toEqual([name, true]);
  expect(parts.find(({ name }) => name === "call-time")!.shown).toBe(true);
  const title = (await page.locator("#call-feed .call-feed-head").getAttribute("title"))!;
  expect([title.startsWith("Call in #launch · With "), title.includes(listening)]).toEqual([true, true]);
}
async function drag(page: Page, dy: number): Promise<void> {
  const grip = (await page.getByRole("separator", { name: "Call height" }).boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + dy, { steps: 8 });
  await page.mouse.up();
  await frames(page);
}

/** `people` in one room's call, each page in the window `sizes` gives, with the line under the call at `left`. */
async function call(people: string[], sizes: Record<string, [number, number]>, left?: object, listen: string[] = []): Promise<Record<string, Page>> {
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#launch", text: "the launch room" });
  const room = message.conversationId as string;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: [...PEOPLE.slice(1), ...listen] });
  for (let i = 0; i < 30; i++) await post(hub, "/api/messages", people[i % people.length]!, { from: people[i % people.length], to: "#launch", text: `Shall we start with the budget? (${i})` });
  const pages: Record<string, Page> = {};
  for (const person of people) {
    const page = (pages[person] = await open(person, sizes[person] ?? [1000, 700]));
    if (left) await page.addInitScript((place) => localStorage.setItem("agent-bus.callHeight.room", JSON.stringify(place)), left);
    await page.goto(`${hub.url}/#/c/${room}`);
    await page.locator("#message-list li").first().waitFor({ timeout: 10_000 });
  }
  const can = pages.can!;
  await can.locator("#conv-call-btn").click({ timeout: 10_000 });
  const ask = can.getByRole("dialog").filter({ visible: true });
  for (const agent of listen) await ask.getByRole("checkbox", { name: agent, exact: true }).check();
  await ask.getByRole("button", { name: /^Call$/ }).click({ timeout: 5000 });
  await can.locator("#call-strip").waitFor({ timeout: 10_000 });
  await can.locator("#composer-input").fill("a draft");
  for (const person of people.slice(1)) {
    await pages[person]!.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await pages[person]!.locator("#call-feed").waitFor({ timeout: 10_000 });
  }
  return pages;
}
/** The camera of `page` on, and shown at each of `seenBy`, `count` in all. */
async function cameraOn(page: Page, seenBy: Page[], count: number): Promise<void> {
  await button(page, "Camera on").click({ timeout: 10_000 });
  for (const other of seenBy) {
    await other.waitForFunction((n) => document.querySelectorAll(".call-pictures > :not(.blank)").length === n, count, { timeout: 10_000 });
    await frames(other);
  }
}

function callTest(name: string, run: () => Promise<Record<string, Page>>, ms = 90_000): void {
  browserTest(
    name,
    async () => {
      hub = startHub({ humans: PEOPLE, sttUrl: "http://127.0.0.1:9" });
      try {
        await run();
      } finally {
        for (const context of chrome.contexts()) await context.close();
        await hub.stop();
      }
    },
    ms
  );
}

callTest("on a computer three cameras stand in one row, up to eight as large as they fit, and the messages keep a third: as nobody moved the line, and dragged as far as it goes", async () => {
  const pages = await call(PEOPLE, { can: [1600, 900] });
  const can = pages.can!;
  let count = 0;
  const on = async (...people: string[]): Promise<Look> => {
    for (const person of people) await cameraOn(pages[person]!, [can], ++count);
    const at = await shared(can, `${count} cameras`);
    apart(at, `${count} cameras`);
    return at;
  };
  const all = (at: Look): Box[] => [...at.others, ...(at.mine ? [at.mine] : [])];

  const three = await on("can", "umit", "zarife");
  expect(rows(all(three))).toEqual([3]);
  for (const b of all(three)) expect(wide(b)).toBeGreaterThan(150);
  await shot(can, "row-3-1600");
  const natural = three.call;

  // On a laptop the messages give way for the pictures, down to three lines (1366 × 768 less the browser's bars, and others).
  for (const [width, height] of [[1366, 650], [1280, 720], [1000, 700]] as const) {
    await resize(can, width, height);
    const low = await look(can);
    apart(low, `${width}x${height}`);
    expect([low.row, low.call >= 220, low.messages >= 90]).toEqual([false, true, true]);
    for (const part of ["#call-feed .call-end", "#composer-input", "#send-btn"]) await can.locator(part).click({ trial: true, timeout: 3000 });
    await shot(can, `row-3-${width}`);
  }
  await resize(can, 1600, 900);
  expect((await look(can)).call).toBe(natural);

  // As far down as it goes, by mouse and by keyboard; the arrow closes the chat, and gives it back as it was.
  await drag(can, 600);
  const most = await shared(can, "dragged down");
  expect(most.messages).toBeLessThan(most.chat / 3 + 4);
  expect(most.call).toBeGreaterThanOrEqual(natural);
  apart(most, "dragged down");
  await can.getByRole("separator", { name: "Call height" }).focus();
  await can.keyboard.press("ArrowDown");
  await frames(can);
  expect((await look(can)).call).toBe(most.call);
  await button(can, "Close the chat").click();
  await frames(can);
  const closed = await look(can);
  expect(closed.messages).toBe(0);
  apart(closed, "closed");
  // Now as large as they fit, in whatever rows.
  expect(wide(closed.others[0]!) * high(closed.others[0]!)).toBeGreaterThan(wide(most.others[0]!) * high(most.others[0]!));
  // A line pulled up only a little stays at that end; further, the chat is there with its third.
  await drag(can, -20);
  expect((await look(can)).messages).toBe(0);
  await button(can, "Open the chat fully").click();
  await frames(can);
  expect((await look(can)).call).toBe(most.call);
  await can.getByRole("separator", { name: "Call height" }).dblclick();
  await frames(can);
  expect((await look(can)).call).toBe(natural);

  // A Workspace beside the chat, and a window that changes: they follow the width of the call, not the window's.
  await can.locator('#ws-rail [data-ext="search"]').click();
  await frames(can);
  apart(await shared(can, "beside the Workspace"), "beside the Workspace");
  await resize(can, 1120, 900);
  const pane = await shared(can, "a narrow pane");
  apart(pane, "a narrow pane");
  await buttonsInOneRow(can);
  await wholeLine(can);
  await shot(can, "row-3-pane");
  await can.locator("#pane-close").click();
  await resize(can, 1600, 900);
  expect((await look(can)).call).toBe(natural);

  const five = await on("cem", "eda");
  // Each at least as large as three rows of two would make them.
  expect(Math.min(...all(five).map(wide))).toBeGreaterThan(100);
  await shot(can, "row-5-1600");
  const eight = await on("ali", "ece", "naz");
  expect(Math.min(...all(eight).map(wide))).toBeGreaterThan(80);
  await shot(can, "row-8-1600");

  // The whole screen, as large as they fit.
  await button(can, "Full screen").click();
  await frames(can);
  const full = await look(can);
  apart(full, "full screen");
  expect(wide(full.others[0]!)).toBeGreaterThan(300);
  await button(can, "Leave full screen").click();
  await frames(can);

  // A shared screen is large, the cameras in one row under it.
  await button(pages.umit!, "Share your screen").click();
  await can.locator(".call-screen:not(.blank)").waitFor({ timeout: 10_000 });
  await frames(can);
  const screen = await shared(can, "a shared screen");
  apart(screen, "a shared screen");
  expect(rows([...screen.others.slice(1), screen.mine!])).toEqual([7]);
  await shot(can, "row-screen-1600");
  return pages;
}, 150_000);

callTest("agents that listen are named on the call's line, in short, after its name and the time", async () => {
  const agents = [await connectAgent(hub, "iris"), await connectAgent(hub, "nova")];
  const pages = await call(["can", "umit"], { can: [390, 750] }, undefined, agents.map(({ id }) => id));
  const can = pages.can!;
  await cameraOn(can, [can], 1);
  await cameraOn(pages.umit!, [can], 2);
  const ears = can.locator("#call-feed .call-ears");
  for (const [width, height] of [[390, 750], [1600, 900]] as const) {
    await resize(can, width, height);
    await ears.click({ trial: true, timeout: 3000 });
    await can.locator("#call-feed").getByRole("button", { name: "Show this to iris and nova" }).click({ trial: true, timeout: 3000 });
    expect(await ears.innerText()).toBe("👂 iris, nova");
    const [time, who] = [(await can.locator("#call-feed .call-time").boundingBox())!, (await ears.boundingBox())!];
    expect(who.x).toBeGreaterThan(time.x);
    await wholeLine(can, "iris, nova are listening");
  }
  await shot(can, "row-listening-1600");
  for (const { connection } of agents) connection.close();
  return pages;
});

callTest("a line left lower than the messages' third allows is drawn at that limit, and is where it was left in a window with room for it", async () => {
  const pages = await call(["can", "umit"], { can: [1600, 900] }, { share: 0.5, size: "split" });
  const can = pages.can!;
  await cameraOn(can, [can], 1);
  const at = await shared(can, "kept before");
  expect(at.messages).toBeLessThan(at.chat / 3 + 4);
  await resize(can, 1600, 1500);
  const high = await shared(can, "a high window");
  expect(Math.abs(high.call - high.chat * 0.5)).toBeLessThanOrEqual(1);
  return pages;
});

callTest("on a phone my own picture is over nobody with two to five others, in the feed, dragged, closed and in the whole screen; with one other it is at the edge", async () => {
  const pages = await call(PEOPLE.slice(0, 6), { can: [390, 750] });
  const can = pages.can!;
  await cameraOn(can, [can], 1);
  for (const [n, person] of PEOPLE.slice(1, 6).entries()) {
    const others = n + 1;
    await cameraOn(pages[person]!, [can], others + 1);
    for (const [width, height] of [[320, 568], [390, 750]] as const) {
      await resize(can, width, height);
      const check = async (how: string): Promise<Look> => {
        const what = `${others} others, ${width} px, ${how}`;
        const at = await look(can);
        expect([what, at.others.length]).toEqual([what, others]);
        if (others > 1) apart(at, what);
        else {
          // Clear of the middle of their picture, where a face is: over nothing of it, or a small part at its edge.
          const [them] = at.others as [Box];
          const over = at.mine!.left < them.right && at.mine!.top < them.bottom;
          expect([what, !over || (at.mine!.left > them.left + wide(them) * 0.68 && high(at.mine!) < high(them) * 0.4)]).toEqual([what, true]);
        }
        expect([what, wide(at.mine!) >= 40]).toEqual([what, true]);
        return at;
      };
      const usual = await check("usual");
      await buttonsInOneRow(can);
      await wholeLine(can);
      expect(usual.row).toBe(false);
      expect(usual.messages).toBeGreaterThanOrEqual(Math.min(90, usual.chat / 3) - 1);
      if (height === 750) {
        expect(usual.messages).toBeGreaterThanOrEqual(Math.floor(usual.chat / 3) - 1);
        await shot(can, `row-phone-mine-${others}`);
        if (others === 2) await shot(can, "row-3-phone");
      }
      await button(can, "Close the chat").click();
      await frames(can);
      await check("closed");
      await button(can, "Open the chat fully").click();
      await button(can, "Full screen").click();
      await frames(can);
      await check("full screen");
      if (height === 750) await shot(can, `row-phone-full-${others}`);
      await button(can, "Leave full screen").click();
      await frames(can);
    }
  }
  // Held sideways, and with a screen shared.
  await resize(can, 750, 390);
  await button(can, "Full screen").click();
  await frames(can);
  apart(await look(can), "sideways, full screen");
  await button(can, "Leave full screen").click();
  await resize(can, 390, 750);
  await button(pages.umit!, "Share your screen").click();
  await can.locator(".call-screen:not(.blank)").waitFor({ timeout: 10_000 });
  await frames(can);
  apart(await look(can), "a shared screen");
  await button(can, "Full screen").click();
  await frames(can);
  apart(await look(can), "a shared screen, full");
  return pages;
}, 150_000);

callTest("a phone turned sideways and back shows three cameras wherever the line was left, and keeps that place (Codex #44493)", async () => {
  const pages = await call(PEOPLE.slice(0, 3), { can: [390, 844] });
  const can = pages.can!;
  await cameraOn(can, [can], 1);
  await cameraOn(pages.umit!, [can], 2);
  await cameraOn(pages.zarife!, [can], 3);
  const kept = () => can.evaluate(() => localStorage.getItem("agent-bus.callHeight.room"));
  const seen = async (what: string): Promise<Look> => {
    const at = await look(can);
    expect([what, at.row, at.others.length, wide(at.mine!) >= 40, at.others.every((b) => wide(b) >= 40), at.messages >= 89]).toEqual([what, false, 2, true, true, true]);
    apart(at, what);
    return at;
  };
  await drag(can, 240 - (await look(can)).call);
  const low = await seen("upright, made low");
  expect(Math.abs(low.call - 240)).toBeLessThanOrEqual(2);
  const place = await kept();
  await resize(can, 844, 390);
  await seen("sideways");
  await shot(can, "row-phone-turned");
  await resize(can, 390, 844);
  expect(Math.abs((await seen("upright again")).call - low.call)).toBeLessThanOrEqual(1);
  expect(await kept()).toBe(place);

  // Moved while it lies, then upright.
  await resize(can, 844, 390);
  await drag(can, 6);
  const lying = await seen("moved sideways");
  await resize(can, 390, 844);
  await seen("upright after that");
  await resize(can, 844, 390);
  expect(Math.abs((await seen("sideways again")).call - lying.call)).toBeLessThanOrEqual(1);
  return pages;
});
