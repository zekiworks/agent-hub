// The line between a call and the chat (Ümit #43605, #43613): dragged by mouse and finger, its two arrows, the call as one
// row, where the line stays; everyone in the call as a small picture with a green edge on whoever talks (#43672); and the
// camera that goes on while I look at another room, with the way back (#43666); the call beside a Workspace under the chat
// (#43760), and its buttons' size and words (#43764). Chrome's test camera is green.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let chrome: Browser;
beforeAll(async () => {
  if (chromePath) {
    chrome = await chromium.launch({
      executablePath: chromePath,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
    });
  }
});
afterAll(() => chrome?.close());

interface Someone {
  person: string;
  page: Page;
  context: BrowserContext;
  errors: string[];
}
/** `along`: with the switch for how a call looks in another room turned on, which is off until that is decided. */
async function open(person: string, { phone = 0, along = false, size = [1280, 900] } = {}): Promise<Someone> {
  const context = await chrome.newContext({
    viewport: phone ? { width: phone, height: 780 } : { width: size[0]!, height: size[1]! },
    isMobile: phone > 0,
    hasTouch: phone > 0,
    permissions: ["microphone", "camera"],
    serviceWorkers: "block",
    ...(phone ? { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36" } : {}),
  });
  await context.addInitScript(
    ([session, me]) => {
      if (window !== window.top) return;
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", me!);
      // A voice: a second of a tone, then a pause. The browser's test microphone only clicks.
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        if (c?.video) return ask(c);
        const audio = new AudioContext();
        const [tone, loud, out] = [audio.createOscillator(), audio.createGain(), audio.createMediaStreamDestination()];
        tone.connect(loud).connect(out);
        tone.start();
        for (let s = 0; s < 60; s += 1.5) loud.gain.setValueAtTime(0.2, s).setValueAtTime(0, s + 1);
        return out.stream;
      };
      navigator.mediaDevices.getDisplayMedia = async () => {
        const screen = Object.assign(document.createElement("canvas"), { width: 1600, height: 900 });
        const pen = screen.getContext("2d")!;
        setInterval(() => ((pen.fillStyle = `hsl(${Date.now() % 360} 60% 60%)`), pen.fillRect(0, 0, 1600, 900)), 100);
        return screen.captureStream(10);
      };
    },
    [hub.session(person)!, person],
  );
  const page = await context.newPage();
  if (along) {
    await page.route("**/app.js*", async (route) => {
      const response = await route.fetch();
      const code = (await response.text()).split("ALONG_IN_OTHER_ROOMS = false");
      expect(code.length).toBe(2);
      await route.fulfill({ response, body: code.join("ALONG_IN_OTHER_ROOMS = true") });
    });
  }
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return { person, page, context, errors };
}

const button = (who: Someone, name: string) => who.page.getByRole("button", { name, exact: true }).locator("visible=true").first();
const line = (who: Someone) => who.page.getByRole("separator", { name: "Call height" });
const height = (who: Someone, selector: string): Promise<number> => who.page.locator(selector).evaluate((el) => (el as HTMLElement).offsetHeight);
const call = (who: Someone) => height(who, "#call-feed");
const chat = (who: Someone) => height(who, "#message-scroll");
const picture = (who: Someone, name: string) => who.page.locator(".call-picture:not(.blank)", { has: who.page.locator("figcaption", { hasText: new RegExp(`^${name}$`) }) });
/** How far the newest message is under what shows. */
const below = (who: Someone) => who.page.locator("#message-scroll").evaluate((s) => Math.round(s.scrollHeight - s.scrollTop - s.clientHeight));
const hash = (who: Someone) => who.page.evaluate(() => location.hash);

async function until(ok: () => Promise<boolean>, what: string, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !(await ok()); await Bun.sleep(30)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}
const frames = (who: Someone) => who.page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
async function shot(who: Someone, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await who.page.locator(".call-note").waitFor({ state: "detached" });
  await who.page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
}

/** A room of `people` with many messages, and one with a few, each named by its conversation id. */
async function rooms(...people: string[]): Promise<{ launch: string; other: string }> {
  const [launch, other] = await Promise.all(
    ["launch", "other"].map(async (name) => {
      const { message } = await post(hub, "/api/messages", people[0]!, { from: people[0], to: `#${name}`, text: `the ${name} room` });
      await post(hub, `/api/conversations/${message.conversationId}/members`, people[0]!, { from: people[0], ids: people.slice(1) });
      return message.conversationId as string;
    }),
  );
  const says = ["Shall we start with the budget?", "Yes. The first draft is in the project's files, the second page is new.", "I read it: two numbers on page 2 do not add up."];
  for (let i = 0; i < 30; i++) await post(hub, "/api/messages", people[i % people.length]!, { from: people[i % people.length], to: "#launch", text: `${says[i % 3]} (${i})` });
  return { launch: launch!, other: other! };
}
const enter = async (who: Someone, room: string): Promise<void> => {
  await who.page.goto(`${hub.url}/#/c/${room}`);
  await who.page.locator("#message-list li").first().waitFor({ timeout: 10_000 });
};
/** `who` calls the room, with the agents `listen` listening, or joins the call running in it. */
async function begin(who: Someone, room: string, ...listen: string[]): Promise<void> {
  const press = who.page.locator("#conv-call-btn");
  await press.click({ timeout: 10_000 });
  const ask = who.page.getByRole("dialog").filter({ visible: true });
  for (const agent of listen) await ask.getByRole("checkbox", { name: agent, exact: true }).check();
  await ask.getByRole("button", { name: /^(Call|Join)$/ }).click({ timeout: 5000 });
  await who.page.locator("#call-strip").waitFor({ timeout: 10_000 });
  expect(await hash(who)).toBe(`#/c/${room}`);
}
async function cameraOn(who: Someone): Promise<void> {
  await button(who, "Camera on").click({ timeout: 5000 });
  await until(() => plays(who), "the camera");
  await who.page.evaluate(() => ((window as unknown as { own: Element }).own = document.querySelector(".call-mine video")!));
}
/** My camera's picture moves; since it was turned on it is the same element, never stopped. */
const plays = (who: Someone) =>
  who.page.evaluate(async () => {
    const video = document.querySelector<HTMLVideoElement>(".call-mine video");
    const { own } = window as unknown as { own?: Element };
    if (!video || (own && own !== video) || video.paused) return false;
    const at = video.currentTime;
    for (let i = 0; i < 40 && video.currentTime === at; i++) await new Promise((done) => setTimeout(done, 25));
    return video.currentTime !== at && (video.srcObject as MediaStream).getVideoTracks()[0]!.readyState === "live";
  });

/** Drags the line by `dy` px, with the mouse or a finger. */
async function drag(who: Someone, dy: number): Promise<void> {
  const box = (await line(who).boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  if (who.page.viewportSize()!.width > 640) {
    await who.page.mouse.move(x, y);
    await who.page.mouse.down();
    for (let i = 1; i <= 10; i++) await who.page.mouse.move(x, y + (dy * i) / 10);
    await who.page.mouse.up();
  } else {
    const cdp = await who.context.newCDPSession(who.page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
    for (let i = 1; i <= 10; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + (dy * i) / 10, id: 1 }] });
      await frames(who);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  }
  await frames(who);
}
/** Something of the person's is recorded in another tab of this browser: the call says that it hears nothing, whole and over nothing. */
async function deaf(who: Someone): Promise<void> {
  const before = await call(who);
  await who.page.evaluate(() => {
    const lock = "agent-hub.quiet.record.test";
    void navigator.locks.request(lock, () => new Promise((done) => Object.assign(window, { over: done })));
    new BroadcastChannel("agent-hub.quiet").postMessage(lock);
  });
  const note = who.page.locator("#call-feed").getByText("The call can't hear you while you record");
  await note.waitFor({ timeout: 5000 });
  await frames(who);
  const [box, feed] = [(await note.boundingBox())!, (await who.page.locator("#call-feed").boundingBox())!];
  expect(await note.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect([box.x >= 0, box.y >= feed.y, box.y + box.height <= feed.y + feed.height]).toEqual([true, true, true]);
  expect(await who.page.evaluate(({ x, y, width, height }) => ["#call-feed .call-end", ".call-tiles", "#call-feed .call-feed-title"].filter((s) => {
    const r = document.querySelector(s)!.getBoundingClientRect();
    return r.width > 0 && r.left < x + width && r.right > x && r.top < y + height - 1 && r.bottom > y + 1;
  }), box)).toEqual([]);
  await shot(who, `deaf-${who.page.viewportSize()!.width}-${await who.page.locator("#call-feed").evaluate((el) => (el.classList.contains("along") ? "along" : "row"))}`);
  await who.page.evaluate(() => (window as unknown as { over(): void }).over());
  await note.waitFor({ state: "detached", timeout: 5000 });
  expect(await call(who)).toBe(before);
}
/** The call is one line: its name, time and buttons beside each other, microphone and Hang up whole on the screen. */
async function isRow(who: Someone): Promise<void> {
  await frames(who);
  const parts = await who.page.evaluate(() => {
    const box = (el: Element) => (({ left, right, top, bottom, width, height }) => ({ left, right, top, bottom, width, height }))(el.getBoundingClientRect());
    const buttons = [...document.querySelectorAll("#call-feed .call-feed-buttons > button")].filter((b) => b.getClientRects().length > 0);
    return { feed: box(document.querySelector("#call-feed")!), name: box(document.querySelector(".call-feed-title")!), time: box(document.querySelector("#call-feed .call-time")!), last: buttons.slice(-2).map(box), wide: innerWidth, over: document.documentElement.scrollWidth - innerWidth };
  });
  expect(parts.feed.height).toBeLessThanOrEqual(52);
  expect(parts.over).toBe(0);
  expect(parts.name.width).toBeGreaterThan(20);
  expect(parts.name.right).toBeLessThanOrEqual(parts.time.left);
  expect(parts.time.right).toBeLessThanOrEqual(parts.last[0]!.left);
  expect(parts.last[1]!.right).toBeLessThanOrEqual(parts.wide);
  if (parts.wide <= 640) for (const b of parts.last) expect(b.height).toBeGreaterThanOrEqual(40);
  for (const name of [/microphone/, /^Hang up$/]) await who.page.locator("#call-feed").getByRole("button", { name }).click({ trial: true, timeout: 5000 });
}

function callTest(name: string, people: string[], run: () => Promise<Someone[]>, ms = 60_000): void {
  browserTest(
    name,
    async () => {
      hub = startHub({ humans: people, calls: { lostMs: 1500 }, sttUrl: "http://127.0.0.1:9" });
      let pages: Someone[] = [];
      try {
        pages = await run();
        expect(pages.flatMap((p) => p.errors)).toEqual([]);
      } finally {
        for (const context of chrome.contexts()) await context.close();
        await hub.stop();
      }
    },
    ms,
  );
}

callTest("on a computer the line shares the height between the camera and the chat: dragged, by its arrows and by the keyboard, the reader staying at the newest message", ["can", "umit"], async () => {
  const { launch } = await rooms("can", "umit");
  const [can, umit] = [await open("can", { size: [1280, 1300] }), await open("umit")];
  await enter(can, launch);
  await enter(umit, launch);
  expect(await line(can).count()).toBe(0);
  await begin(can, launch);
  await umit.page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
  await cameraOn(can);
  await until(async () => (await below(can)) <= 1, "the newest message");

  const [usual, video] = [await call(can), await height(can, ".call-mine video")];
  await drag(can, -150);
  await shot(can, "grip-desktop-split");
  expect(Math.abs((await call(can)) - (usual - 150))).toBeLessThanOrEqual(2);
  // The waveform goes first, for the picture.
  expect(await height(can, ".call-mine video")).toBeLessThan(video - 50);
  expect(await below(can)).toBeLessThanOrEqual(1);
  const split = await call(can);
  await drag(can, 100);
  expect(Math.abs((await call(can)) - (split + 100))).toBeLessThanOrEqual(2);
  expect(await below(can)).toBeLessThanOrEqual(1);
  // A slip of the hand is none.
  await drag(can, 4);
  expect(Math.abs((await call(can)) - (split + 100))).toBeLessThanOrEqual(2);
  await drag(can, -100);

  await button(can, "Open the chat fully").click();
  await isRow(can);
  await shot(can, "grip-desktop-row");
  expect([await below(can), await plays(can)]).toEqual([0, true]);
  expect(await can.page.locator("#call-up").isDisabled()).toBe(true);
  // First back to where the line was, then to the other end.
  await button(can, "Close the chat").click();
  await frames(can);
  expect(Math.abs((await call(can)) - split)).toBeLessThanOrEqual(2);
  await button(can, "Close the chat").click();
  await frames(can);
  expect([await chat(can), await can.page.locator("#call-down").isDisabled()]).toEqual([0, true]);
  await shot(can, "grip-desktop-tall");
  await can.page.locator("#composer-input").fill("written with the chat closed");
  // What comes meanwhile is not read, and is there once the chat is open again.
  await post(hub, "/api/messages", "umit", { from: "umit", to: "#launch", text: "did you see this" });
  await can.page.locator("#room-list .side-item", { hasText: "launch" }).locator(".badge, .unread-badge").first().waitFor({ timeout: 5000 });
  await button(can, "Open the chat fully").click();
  await frames(can);
  expect(Math.abs((await call(can)) - split)).toBeLessThanOrEqual(2);
  await can.page.getByText("did you see this").waitFor({ timeout: 5000 });
  await can.page.locator("#room-list .side-item", { hasText: "launch" }).locator(".badge, .unread-badge").first().waitFor({ state: "detached", timeout: 5000 });
  await until(async () => (await below(can)) <= 1, "the newest message");
  expect(await plays(can)).toBe(true);

  // Past the smallest picture it is the row; the other way the messages keep a third (Ümit #44248), End closes the chat.
  await drag(can, -split);
  await isRow(can);
  await drag(can, 1100);
  expect(Math.abs((await chat(can)) - (await height(can, "#chat")) / 3)).toBeLessThanOrEqual(3);
  await line(can).focus();
  await can.page.keyboard.press("End");
  await frames(can);
  expect(await chat(can)).toBe(0);
  const says = () => line(can).getAttribute("aria-valuetext");
  expect(await says()).toBe("The chat is closed");
  await can.page.keyboard.press("ArrowUp");
  await frames(can);
  const most = await call(can);
  expect(await chat(can)).toBeGreaterThan(60);
  await can.page.keyboard.press("ArrowUp");
  await frames(can);
  expect(Math.abs(most - 24 - (await call(can)))).toBeLessThanOrEqual(2);
  expect(Number(await line(can).getAttribute("aria-valuenow"))).toBeGreaterThan(40);
  await can.page.keyboard.press("Home");
  await isRow(can);
  expect([await says(), await line(can).getAttribute("aria-valuenow")]).toEqual(["The chat is fully open", "0"]);
  await can.page.keyboard.press("End");
  await frames(can);
  expect(await chat(can)).toBe(0);
  await line(can).dblclick();
  await frames(can);
  expect(Math.abs((await call(can)) - usual)).toBeLessThanOrEqual(2);

  // Someone reading further up stays at the same message.
  await can.page.locator("#message-scroll").evaluate((s) => (s.scrollTop = 200));
  await Bun.sleep(100);
  await drag(can, -100);
  await button(can, "Open the chat fully").click();
  await frames(can);
  expect(await can.page.locator("#message-scroll").evaluate((s) => Math.round(s.scrollTop))).toBe(200);

  await button(can, "Hang up").click();
  await line(can).waitFor({ state: "hidden", timeout: 5000 });
  expect(await chat(can)).toBeGreaterThan(400);
  return [can, umit];
});

callTest("on a phone a finger drags the line, the row fits 390 and 320 px, and the call gives way to the keyboard and comes back", ["umit", "can"], async () => {
  const { launch } = await rooms("umit", "can");
  const [umit, can] = [await open("umit", { phone: 390 }), await open("can")];
  await enter(can, launch);
  await enter(umit, launch);
  await begin(umit, launch);
  await can.page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
  await cameraOn(umit);
  // Safari scrolls the page despite touch-action: as there.
  await line(umit).evaluate((el) => el.style.setProperty("touch-action", "auto", "important"));
  // High enough for more of the call beside the messages' third.
  await umit.page.setViewportSize({ width: 390, height: 1000 });
  await frames(umit);
  const [usual, small] = [await call(umit), await height(umit, ".call-mine")];
  expect(small).toBeLessThanOrEqual(110);
  await drag(umit, 110);
  await shot(umit, "grip-phone-split");
  expect(Math.abs((await call(umit)) - (usual + 110))).toBeLessThanOrEqual(2);
  expect(await height(umit, ".call-mine")).toBeGreaterThan(small + 60);
  expect([await below(umit), await umit.page.evaluate(() => scrollY)]).toEqual([0, 0]);
  const split = await call(umit);

  const keyboard = (height?: number) =>
    umit.page.evaluate((height) => {
      Object.defineProperty(visualViewport!, "height", { configurable: true, get: () => height ?? innerHeight });
      visualViewport!.dispatchEvent(new Event("resize"));
    }, height);
  await umit.page.locator("#composer-input").focus();
  await keyboard(420);
  await umit.page.locator("html.keyboard-up").waitFor();
  await isRow(umit);
  expect(await umit.page.locator("#call-strip").isVisible()).toBe(false);
  await umit.page.locator("#composer-input").blur();
  await keyboard();
  await until(async () => Math.abs((await call(umit)) - split) <= 2, "the line's place again");

  await button(umit, "Open the chat fully").tap();
  await isRow(umit);
  await shot(umit, "grip-phone-row");
  expect(await plays(umit)).toBe(true);
  await umit.page.setViewportSize({ width: 320, height: 640 });
  await isRow(umit);
  await shot(umit, "row-320");
  await deaf(umit);
  expect([await plays(umit), await below(umit)]).toEqual([true, 0]);
  // One arrow is a thumb high.
  const up = (await umit.page.locator("#call-down").boundingBox())!;
  expect(Math.min(up.width, up.height)).toBeGreaterThanOrEqual(40);
  await drag(umit, 500);
  expect(await chat(umit)).toBeGreaterThanOrEqual(90);
  await button(umit, "Close the chat").tap();
  await frames(umit);
  expect(await chat(umit)).toBe(0);
  await umit.page.locator("#composer-input").click({ trial: true });
  await shot(umit, "tall-320");
  return [umit, can];
});

callTest("the line stays where it was left, also after a reload, in the call's room and elsewhere each for itself", ["can", "umit"], async () => {
  const { launch, other } = await rooms("can", "umit");
  const can = await open("can");
  await enter(can, launch);
  await connectAndCall();
  const near = async (px: number) => Math.abs((await call(can)) - px) <= 2;
  const own = await call(can);
  await drag(can, -120);
  const inRoom = await call(can);

  const visit = async (room: string): Promise<void> => {
    await can.page.evaluate((id) => (location.hash = `#/c/${id}`), room);
    await frames(can);
  };
  await visit(other);
  // As it was before the line: smaller, not a row.
  const usual = await call(can);
  expect(usual).toBeGreaterThan(170);
  expect(usual).toBeLessThan(own - 50);
  expect(await can.page.locator("#call-feed.as-row").count()).toBe(0);
  await drag(can, 50);
  const elsewhere = await call(can);
  expect(Math.abs(elsewhere - usual - 50)).toBeLessThanOrEqual(2);
  await visit(launch);
  expect(await near(inRoom)).toBe(true);
  await button(can, "Open the chat fully").click();
  await visit(other);
  expect(await near(elsewhere)).toBe(true);

  await can.page.reload();
  await visit(launch);
  await until(async () => (await can.page.locator("#call-feed").isHidden()) && (await can.page.locator("#conv-call-btn").getAttribute("aria-label")) === "Call people in this room", "the end of the call", 10_000);
  await connectAndCall();
  await isRow(can);
  await button(can, "Close the chat").click();
  await frames(can);
  expect(await near(inRoom)).toBe(true);
  await visit(other);
  expect(await near(elsewhere)).toBe(true);
  return [can];

  async function connectAndCall(): Promise<void> {
    await begin(can, launch);
    await cameraOn(can);
  }
});

callTest("my camera goes on while I look at other rooms, on a computer and a phone, and the call's name leads back, to its thread if I left it open", ["can", "umit"], async () => {
  const { launch, other } = await rooms("can", "umit");
  await post(hub, "/api/settings", "umit", { from: "umit", key: "threads", value: true });
  const [can, umit] = [await open("can"), await open("umit", { phone: 390 })];
  await enter(can, launch);
  await enter(umit, launch);
  await begin(can, launch);
  await umit.page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
  for (const who of [can, umit]) await cameraOn(who);
  await picture(can, "umit").waitFor({ timeout: 5000 });
  await picture(umit, "can").waitFor({ timeout: 5000 });
  const seen = (who: Someone, name: string) => picture(who, name).locator("canvas").evaluate((c: HTMLCanvasElement) => c.toDataURL());
  for (const [who, viewer] of [[can, umit], [umit, can]] as const) {
    const back = who.page.locator("#call-feed").getByRole("button", { name: "Back to the call in #launch" });
    expect(await back.count()).toBe(0);
    for (const at of [other, "all", other]) {
      await who.page.evaluate((id) => (location.hash = `#/c/${id}`), at);
      await back.waitFor({ timeout: 2000 });
      expect(await plays(who)).toBe(true);
      // The other goes on seeing it move.
      const before = await seen(viewer, who.person);
      await until(async () => (await seen(viewer, who.person)) !== before, "the next picture");
    }
    await back.click();
    await until(async () => (await hash(who)) === `#/c/${launch}`, "the call's room");
    await until(async () => (await back.count()) === 0, "its plain name");
    expect(await plays(who)).toBe(true);
  }
  const thread = await umit.page.locator("#message-list li", { hasText: "started a call in this room" }).first().getAttribute("data-seq");
  await umit.page.evaluate((to) => (location.hash = to), `#/c/${launch}/t/${thread}`);
  await umit.page.locator("#thread-crumb").waitFor({ timeout: 5000 });
  await umit.page.evaluate((id) => (location.hash = `#/c/${id}`), other);
  await umit.page.getByRole("button", { name: "Back to the call in #launch" }).tap({ timeout: 5000 });
  await until(async () => (await hash(umit)) === `#/c/${launch}/t/${thread}`, "the call's thread");
  return [can, umit];
});

callTest("the row has everyone and the listening agents, a green edge and a word on whoever talks, and those without room as a number", ["can", "umit", "zarife"], async () => {
  const { launch } = await rooms("can", "umit", "zarife");
  const codex = await connectAgent(hub, "codex");
  await post(hub, `/api/conversations/${launch}/members`, "can", { from: "can", ids: [codex.id] });
  const [can, umit, zarife] = [await open("can"), await open("umit"), await open("zarife", { phone: 390 })];
  for (const who of [can, umit, zarife]) await enter(who, launch);
  await begin(can, launch, codex.id);
  for (const who of [umit, zarife]) await who.page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
  await cameraOn(umit);
  await picture(can, "umit").waitFor({ timeout: 5000 });
  const faces = (who: Someone) => who.page.locator(".call-tiles :is(.call-picture, .call-face)").evaluateAll((all) =>
    all.filter((el) => el.getClientRects().length > 0).sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left).map((el) => el.getAttribute("aria-label")!.replace(", talking", "")));
  await button(can, "Open the chat fully").click();
  await until(async () => (await faces(can)).length === 4, "everyone");
  expect(await faces(can)).toEqual(["umit", "zarife", "You", "codex, an agent, listening"]);
  await shot(can, "row-everyone");
  await button(zarife, "Open the chat fully").tap();
  await isRow(zarife);
  expect(await faces(zarife)).toEqual(["umit", "can"]);
  expect(await zarife.page.locator(".call-more").innerText()).toBe("+2");
  await shot(zarife, "row-everyone-phone");

  // One whose microphone is off is never said to talk.
  const edge = (who: Someone, name: string) => who.page.locator(`.call-tiles .talking[aria-label="${name}, talking"]`);
  for (const name of ["umit", "zarife", "You"]) await edge(can, name).waitFor({ timeout: 5000 });
  await button(umit, "Turn your microphone off").click();
  await edge(can, "umit").waitFor({ state: "detached", timeout: 5000 });
  for (let i = 0; i < 30; i++, await Bun.sleep(50)) expect(await edge(can, "umit").count()).toBe(0);
  // The same on the pictures of the open call.
  await button(umit, "Your microphone is off: turn it on").click();
  await button(can, "Close the chat").click();
  await can.page.locator('.call-picture.talking[title="umit, talking"]').waitFor({ timeout: 5000 });

  // A shared screen is first in the row; between the ends it and the cameras under it are whole.
  await cameraOn(can);
  await button(umit, "Share your screen").click();
  await picture(can, "umit's screen").waitFor({ timeout: 10_000 });
  await can.page.locator(".call-screen > .call-corner:not(.blank)").waitFor({ timeout: 5000 });
  await button(can, "Open the chat fully").click();
  await drag(can, 300);
  const whole = await can.page.evaluate(() => {
    const all = document.querySelector(".call-player")!.getBoundingClientRect();
    return [...document.querySelectorAll(".call-picture")].every((el) => el.getBoundingClientRect().bottom <= all.bottom + 1 && el.getBoundingClientRect().top >= all.top - 1);
  });
  expect(whole).toBe(true);
  await shot(can, "split-screen");
  await button(can, "Open the chat fully").click();
  await isRow(can);
  // Camera and screen of one person are one picture there, with one green edge.
  expect(await faces(can)).toEqual(["umit's screen", "zarife", "You", "codex, an agent, listening"]);
  await edge(can, "umit's screen").waitFor({ timeout: 5000 });
  expect(await can.page.locator(".call-corner.talking").count()).toBe(0);
  await shot(can, "row-screen-and-camera");
  // Another room has both as well, the camera in the corner of the screen.
  const { conversationId } = (await post(hub, "/api/messages", "can", { from: "can", to: "#other", text: "elsewhere" })).message;
  await can.page.evaluate((id) => (location.hash = `#/c/${id}`), conversationId);
  await can.page.locator("#call-feed.elsewhere .call-screen > .call-corner").waitFor({ timeout: 5000 });
  expect(await plays(can)).toBe(true);
  codex.connection.close();
  return [can, umit, zarife];
});

callTest("without a camera the line still opens and closes the chat, and the call is as high as it needs in between", ["can", "umit"], async () => {
  const { launch } = await rooms("can", "umit");
  const can = await open("can");
  await enter(can, launch);
  await begin(can, launch);
  const usual = await call(can);
  await drag(can, 60);
  expect(await call(can)).toBe(usual);
  await drag(can, -usual);
  await isRow(can);
  await shot(can, "row-no-camera");
  await button(can, "Close the chat").click();
  await frames(can);
  expect(await call(can)).toBe(usual);
  await button(can, "Close the chat").click();
  await frames(can);
  expect(await chat(can)).toBe(0);
  await shot(can, "tall-no-camera");
  return [can];
});

callTest("with the switch for it on, a call in another room starts as its name, time and buttons over everyone in it, and the line pulled down makes it the large view, apart from the line in its own room", ["can", "umit"], async () => {
  const { launch, other } = await rooms("can", "umit");
  const codex = await connectAgent(hub, "codex");
  await post(hub, `/api/conversations/${launch}/members`, "can", { from: "can", ids: [codex.id] });
  const [can, umit] = [await open("can", { along: true }), await open("umit", { phone: 320, along: true })];
  for (const who of [can, umit]) await enter(who, launch);
  await begin(can, launch, codex.id);
  await umit.page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
  for (const who of [can, umit]) await cameraOn(who);
  await picture(umit, "can").waitFor({ timeout: 5000 });
  await picture(can, "umit").waitFor({ timeout: 5000 });
  for (const who of [can, umit]) {
    const visit = async (room: string): Promise<void> => {
      await who.page.evaluate((id) => (location.hash = `#/c/${id}`), room);
      await frames(who);
    };
    // The call's own room is as without the switch.
    expect(await who.page.locator("#call-feed.along").count()).toBe(0);
    await drag(who, -60);
    const inRoom = await call(who);
    const isAlong = async (): Promise<void> => {
      await who.page.locator("#call-feed.along").waitFor({ timeout: 5000 });
      await frames(who);
      const names = who.page.locator(".call-tiles :is(figcaption, .call-face-name)").filter({ visible: true });
      expect((await names.allInnerTexts()).sort()).toEqual([who === can ? "umit" : "can", "You", "codex"].sort());
      expect(await who.page.locator("#call-feed :is(.call-wave, .call-written)").filter({ visible: true }).count()).toBe(0);
      for (const name of [/microphone/, /^Hang up$/, /^Back to the call in #launch$/]) await who.page.locator("#call-feed").getByRole("button", { name }).click({ trial: true, timeout: 5000 });
      const [name, time, end] = await Promise.all([".call-feed-title", ".call-time", ".call-end"].map((part) => who.page.locator(`#call-feed ${part}`).boundingBox()));
      expect(time!.y).toBeGreaterThanOrEqual(name!.y + name!.height - 2);
      expect(end!.x).toBeGreaterThan(name!.x + name!.width);
      expect(await call(who)).toBeLessThan(160);
      expect(await who.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    };
    const isLarge = async (): Promise<void> => {
      await frames(who);
      expect(await who.page.locator("#call-feed.along, #call-feed.as-row").count()).toBe(0);
      expect(await height(who, ".call-player")).toBeGreaterThan(60);
      expect(await chat(who)).toBeGreaterThan(60);
    };
    await visit(other);
    await isAlong();
    await who.page.locator(".call-tiles .talking").first().waitFor({ timeout: 5000 });
    await shot(who, `along-${who.page.viewportSize()!.width}`);
    // By hand, then by the arrows, then by the keyboard.
    const row = await call(who);
    await drag(who, 130);
    await isLarge();
    const large = await call(who);
    expect(Math.abs(large - row - 130)).toBeLessThanOrEqual(2);
    await shot(who, `along-large-${who.page.viewportSize()!.width}`);
    await drag(who, -130);
    await isAlong();
    await button(who, "Close the chat").click();
    await isLarge();
    expect(Math.abs((await call(who)) - large)).toBeLessThanOrEqual(2);
    await button(who, "Open the chat fully").click();
    await isAlong();
    await line(who).focus();
    await who.page.keyboard.press("ArrowDown");
    await isLarge();
    await who.page.keyboard.press("Home");
    await isAlong();
    expect(await plays(who)).toBe(true);
    // None of it moved the line in the call's own room, nor the other way round.
    await visit(launch);
    expect(Math.abs((await call(who)) - inRoom)).toBeLessThanOrEqual(2);
    await button(who, "Close the chat").click();
    await frames(who);
    expect(await chat(who)).toBe(0);
    await visit(other);
    await isAlong();
    await visit(launch);
    expect(await chat(who)).toBe(0);
  }
  // A camera and a screen of one person at once are one of the tiles, the screen; the note of a whisper is under them.
  await button(can, "Share your screen").click();
  await umit.page.evaluate((id) => (location.hash = `#/c/${id}`), other);
  await umit.page.locator('.call-screen:not(.blank)').waitFor({ timeout: 10_000 });
  await frames(umit);
  const labels = () => umit.page.locator(".call-tiles :is(figcaption, .call-face-name)").filter({ visible: true }).allInnerTexts();
  await until(async () => String((await labels()).sort()) === String(["You", "can's screen", "codex"].sort()), "one tile for each");
  const tiles = await umit.page.locator(".call-tiles :is(.call-picture, .call-face)").filter({ visible: true }).evaluateAll((all) => all.map((el) => [el.getBoundingClientRect().width, Math.round(el.getBoundingClientRect().height)]));
  expect(new Set(tiles.map(String)).size).toBe(1);
  expect(await umit.page.locator("#composer-input").getAttribute("placeholder")).toBe("Hold to whisper");
  await deaf(umit);
  await shot(umit, "along-screen-and-camera-320");
  codex.connection.close();
  return [can, umit];
}, 90_000);

callTest("with the Workspace under the chat the message box, a few messages and the call's buttons stay in sight: the call is its row first, then the Workspace its head", ["can", "umit"], async () => {
  const { launch } = await rooms("can", "umit");
  const can = await open("can", { size: [1000, 700] });
  await enter(can, launch);
  await begin(can, launch);
  await cameraOn(can);
  await can.page.locator("#composer-input").fill("a draft");
  const rail = can.page.locator('#ws-rail [data-ext="search"]');
  const pane = () => height(can, "#pane");
  const head = () => height(can, ".ws-head");
  /** Everything one needs is whole in the window, one under the other. */
  const inSight = async (): Promise<void> => {
    await frames(can);
    expect(await chat(can)).toBeGreaterThanOrEqual(86);
    expect(await below(can)).toBeLessThanOrEqual(1);
    for (const part of ["#composer-input", "#send-btn", "#call-feed .call-end"]) {
      await can.page.locator(part).click({ trial: true, timeout: 5000 });
      const box = (await can.page.locator(part).boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual((await can.page.locator("#pane").boundingBox())!.y);
    }
    expect(await pane()).toBeGreaterThanOrEqual(await head());
  };
  for (const [width, tall] of [[1000, 700], [900, 600]] as const) {
    await can.page.setViewportSize({ width, height: tall });
    await frames(can);
    // Low windows: the messages give way for the call's pictures; too low for both, it is its row, with the line, whose arrow
    // closes the chat (Ümit #44248).
    const usual = await call(can);
    if (tall === 700) expect(usual).toBe(240);
    else expect(usual).toBeLessThanOrEqual(52);
    await button(can, "Close the chat").click();
    await frames(can);
    expect(await chat(can)).toBe(0);
    await button(can, "Open the chat fully").click();
    await frames(can);
    expect(await call(can)).toBe(usual);
    await rail.click();
    await inSight();
    expect(await can.page.locator("#call-feed.as-row").count()).toBe(1);
    expect(await pane()).toBeGreaterThanOrEqual(140);
    expect(await plays(can)).toBe(true);
    await shot(can, `ws-call-${width}x${tall}`);
    // The box dragged as tall as it goes: the Workspace gives way, down to its head.
    const before = await height(can, "#composer-input");
    const grip = (await can.page.getByRole("separator", { name: "Message box height" }).boundingBox())!;
    await can.page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await can.page.mouse.down();
    await can.page.mouse.move(grip.x + grip.width / 2, 60, { steps: 12 });
    await can.page.mouse.up();
    await inSight();
    expect(await height(can, "#composer-input")).toBeGreaterThan(before + 60);
    await shot(can, `ws-call-${width}x${tall}-tall-box`);
    await can.page.getByRole("separator", { name: "Message box height" }).dblclick();
    await inSight();
    expect(await pane()).toBeGreaterThanOrEqual(140);
    // Without the Workspace the call is as it was.
    await rail.click();
    await frames(can);
    expect(Math.abs((await call(can)) - usual)).toBeLessThanOrEqual(2);
    expect(await can.page.locator("#call-strip").isVisible()).toBe(true);
  }

  // A window with room for all: the call stays large, its line moves, and the Workspace takes nothing back.
  await can.page.setViewportSize({ width: 1000, height: 1300 });
  await rail.click();
  await inSight();
  expect(await can.page.locator("#call-feed.as-row").count()).toBe(0);
  const [large, under] = [await call(can), await pane()];
  await drag(can, -80);
  expect(Math.abs((await call(can)) - (large - 80))).toBeLessThanOrEqual(2);
  expect(await pane()).toBe(under);
  await inSight();
  await shot(can, "ws-call-1000x1300");
  await button(can, "Hang up").click();
  await line(can).waitFor({ state: "hidden", timeout: 5000 });
  expect(await below(can)).toBeLessThanOrEqual(1);
  return [can];
});

callTest("the call's buttons are 48 px with a word under each that is part of them, one line at 320 px; in the row 40 px, 44 on a phone, without words", ["can", "umit"], async () => {
  const { launch } = await rooms("can", "umit");
  const [can, umit] = [await open("can"), await open("umit", { phone: 320 })];
  await enter(can, launch);
  await enter(umit, launch);
  await begin(can, launch);
  await umit.page.getByRole("alertdialog").getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
  // In one step: they are drawn anew with every change of the call.
  const look = (who: Someone) => who.page.evaluate(() =>
    [...document.querySelectorAll("#call-feed .call-feed-buttons > button")].filter((b) => b.getClientRects().length > 0).map((b) => {
      const [box, circle] = [b.getBoundingClientRect(), b.querySelector("svg")!.getBoundingClientRect()];
      const word = getComputedStyle(b, "::after").content;
      return { name: b.getAttribute("aria-label"), word: word === "none" ? "" : word.replaceAll('"', ""), circle: [circle.width, circle.height], box: [box.width, box.height], top: box.top, left: box.left, right: box.right };
    }));
  const inFeed = (who: Someone, name: string) => who.page.locator("#call-feed .call-feed-buttons").getByRole("button", { name, exact: true });
  /** The colours of a button's circle: the button itself where there are no words. */
  const colours = async (who: Someone, name: string) => {
    await inFeed(who, name).waitFor({ timeout: 5000 });
    return who.page.evaluate((name) => {
      const b = document.querySelector(`#call-feed .call-feed-buttons > [aria-label="${name}"]`)!;
      const inner = getComputedStyle(b.querySelector("svg")!);
      const circle = inner.borderTopWidth === "0px" ? getComputedStyle(b) : inner;
      const root = getComputedStyle(document.documentElement);
      const named = (value: string) => {
        const probe = document.body.appendChild(Object.assign(document.createElement("i"), { style: `color: ${value}` }));
        const colour = getComputedStyle(probe).color;
        probe.remove();
        return colour;
      };
      return { red: circle.backgroundColor === "rgb(201, 60, 55)" && circle.color === "rgb(255, 255, 255)", green: circle.borderTopColor === named(root.getPropertyValue("--success")), muted: circle.backgroundColor === named(root.getPropertyValue("--error-soft")) && circle.color === named(root.getPropertyValue("--error")) };
    }, name);
  };
  /** Hang up is red (Can #40926), a camera that is on has a green edge, a microphone that is off is red on pink. */
  const states = async (who: Someone): Promise<void> => {
    expect(await colours(who, "Hang up")).toEqual({ red: true, green: false, muted: false });
    expect(await colours(who, "Camera off")).toEqual({ red: false, green: true, muted: false });
    expect(await colours(who, "Turn your microphone off")).toEqual({ red: false, green: false, muted: false });
    await inFeed(who, "Turn your microphone off").click();
    expect(await colours(who, "Your microphone is off: turn it on")).toEqual({ red: false, green: false, muted: true });
    await inFeed(who, "Your microphone is off: turn it on").click();
    await inFeed(who, "Turn your microphone off").waitFor({ timeout: 5000 });
  };
  for (const who of [can, umit]) {
    await cameraOn(who);
    await states(who);
    const all = await look(who);
    expect(all.map(({ name, word }) => [name, word])).toEqual([
      ...(who === umit ? [["Use the other camera", "Flip"]] : []),
      ["Camera off", "Camera"],
      ["Background", "Background"],
      ...(who === can ? [["Share your screen", "Share screen"]] : []),
      ["Turn your microphone off", "Mic"],
      ["Hang up", "Hang up"],
    ]);
    for (const { circle, box } of all) expect([circle, box[1]! >= 62]).toEqual([[48, 48], true]);
    expect(new Set(all.map(({ top }) => top)).size).toBe(1);
    for (const { left, right } of all) expect([left >= 0, right <= who.page.viewportSize()!.width]).toEqual([true, true]);
    await shot(who, `ws-buttons-${who.page.viewportSize()!.width}`);
    // Pressed on its word, once the last change of the call is drawn.
    await who.page.evaluate(() => new Promise<void>((done) => {
      const quiet = (): ReturnType<typeof setTimeout> => setTimeout(() => (watch.disconnect(), done()), 300);
      let timer = quiet();
      const watch = new MutationObserver(() => (clearTimeout(timer), (timer = quiet())));
      watch.observe(document.querySelector("#call-feed .call-feed-buttons")!, { childList: true });
    }));
    const mic = (await look(who)).find(({ word }) => word === "Mic")!;
    const [x, y] = [mic.left + mic.box[0]! / 2, mic.top + mic.box[1]! - 6];
    await (who === can ? who.page.mouse.click(x, y) : who.page.touchscreen.tap(x, y));
    await inFeed(who, "Your microphone is off: turn it on").click({ timeout: 5000 });
    await button(who, "Open the chat fully").click();
    await isRow(who);
    const low = await look(who);
    expect(low.map(({ word }) => word).join("")).toBe("");
    for (const { box } of low) expect(Math.min(...box)).toBeGreaterThanOrEqual(who === can ? 40 : 44);
    await states(who);
  }
  await button(can, "Close the chat").click();
  await button(can, "Share your screen").click();
  await button(can, "Stop sharing your screen").waitFor({ timeout: 5000 });
  expect(await colours(can, "Stop sharing your screen")).toEqual({ red: false, green: true, muted: false });
  return [can, umit];
});

type HubState = { conversations: { id: string; seen?: Record<string, number> }[]; readMarks: { conversations: Record<string, number>; threads: Record<string, Record<number, number>> } };
const hubState = async (who: Someone): Promise<HubState> => (await (await fetch(`${hub.url}/api/state`, { headers: hub.as(who.person) })).json()) as HubState;
/** What the Hub has `who` as having read in `room`: the time others see as "Seen", and their mark for their other browsers. */
async function marks(who: Someone, room: string): Promise<number[]> {
  const state = await hubState(who);
  return [state.conversations.find((c) => c.id === room)?.seen?.[who.person] ?? 0, state.readMarks.conversations[room] ?? 0];
}

const UNSEEN = {
  "on coming back to the room": async ({ can, launch, other, press, visit, comes, unread, read }) => {
    await press("Close the chat");
    const { at } = await comes("while closed");
    await visit(other);
    await visit(launch);
    expect(await chat(can)).toBe(0);
    await unread(at);
    // Open again at the newest message, which shows.
    await press("Open the chat fully");
    await read(at);
  },
  "by writing there": async ({ can, press, comes, unread, read }) => {
    await press("Close the chat");
    const { at } = await comes("while closed");
    await can.page.locator("#composer-input").fill("written with the chat closed");
    await can.page.locator("#send-btn").click();
    await can.page.locator("#message-list li", { hasText: "written with the chat closed" }).waitFor({ state: "attached", timeout: 5000 });
    expect(await chat(can)).toBe(0);
    await unread(at);
    await press("Open the chat fully");
    await read(at);
  },
  "on opening it far from the newest message": async ({ can, launch, other, press, visit, comes, unread, read }) => {
    await can.page.locator("#message-scroll").evaluate((el) => (el.scrollTop = 0));
    await Bun.sleep(200);
    await press("Close the chat");
    const { at } = await comes("far below");
    await press("Open the chat fully");
    expect(await below(can)).toBeGreaterThan(300);
    await unread(at);
    // The next one too, and leaving and coming back to the same place changes nothing.
    const later = await comes("and one more");
    await visit(other);
    await visit(launch);
    expect(await below(can)).toBeGreaterThan(300);
    await unread(at);
    await can.page.locator("#message-scroll").evaluate((el) => (el.scrollTop = 1e9));
    await read(later.at);
  },
  "in an open thread": async ({ can, launch, press, visit, comes, unread, read }) => {
    const root = (await post(hub, "/api/messages", "can", { from: "can", to: "#launch", text: "the budget" })).message.seq as number;
    await post(hub, `/api/messages/${root}/title`, "can", { from: "can", title: "Budget" });
    await visit(`${launch}/t/${root}`);
    await can.page.locator("#thread-crumb").waitFor({ timeout: 5000 });
    const mark = async (): Promise<number> => (await hubState(can)).readMarks.threads[launch]?.[root] ?? 0;
    await press("Close the chat");
    const { seq, at } = await comes("said in the thread", root);
    await unread(at);
    expect(await mark()).toBeLessThan(seq);
    await press("Open the chat fully");
    await read(at);
    await until(async () => (await mark()) >= seq, "the thread's mark");
  },
} satisfies Record<string, (at: {
  can: Someone;
  launch: string;
  other: string;
  press(name: string): Promise<void>;
  visit(id: string): Promise<void>;
  /** Umit writes in the room, or answers message `to`; can's page says so. */
  comes(text: string, to?: number): Promise<{ seq: number; at: number }>;
  /** Neither place on the Hub has what came at `at` as read, nor does this page say so. */
  unread(at: number): Promise<void>;
  read(at: number): Promise<void>;
}) => Promise<void>>;

for (const phone of [0, 390]) {
  for (const [way, run] of Object.entries(UNSEEN)) {
    callTest(`what came while the chat was closed for a call is not read ${way}, ${phone ? "on a phone" : "on a computer"}, but once it is in sight (Codex #44061)`, ["can", "umit"], async () => {
      const { launch, other } = await rooms("can", "umit");
      await post(hub, "/api/settings", "can", { from: "can", key: "threads", value: true });
      const can = await open("can", { phone });
      await enter(can, launch);
      await begin(can, launch);
      await cameraOn(can);
      await until(async () => (await below(can)) <= 1, "the newest message");
      const badge = can.page.locator("#room-list .side-item", { hasText: "launch" }).locator(".badge, .unread-badge").first();
      await run({
        can,
        launch,
        other,
        press: async (name) => {
          await button(can, name).click({ timeout: 5000 });
          await frames(can);
        },
        visit: async (id) => {
          await can.page.evaluate((to) => (location.hash = `#/c/${to}`), id);
          await frames(can);
        },
        comes: async (text, to) => {
          const { message } = await post(hub, "/api/messages", "umit", { from: "umit", text, ...(to ? { replyToSeq: to } : { to: "#launch" }) });
          await badge.waitFor({ state: "attached", timeout: 5000 });
          return { seq: message.seq, at: message.createdAt };
        },
        unread: async (at) => {
          await Bun.sleep(400);
          for (const mark of await marks(can, launch)) expect(mark).toBeLessThan(at);
          expect(await badge.count()).toBe(1);
        },
        read: async (at) => {
          await until(async () => (await marks(can, launch)).every((mark) => mark >= at), "the marks");
          await until(async () => (await badge.count()) === 0, "the badge gone");
        },
      });
      expect(await plays(can)).toBe(true);
      return [can];
    });
  }
}

callTest("in a very low window nothing covers the message box or Send, in a call or not: the Workspace's head goes first, and all is back with the height (Codex #44067)", ["can", "umit"], async () => {
  const { launch } = await rooms("can", "umit");
  const can = await open("can", { size: [960, 640] });
  await enter(can, launch);
  await can.page.locator("#composer-input").fill("reply");
  const rail = can.page.locator('#ws-rail [data-ext="search"]');
  const lows = [[768, 420], [720, 405], [700, 390], [650, 375]] as const;
  /** The messages' height in each low window, after pressing (not sending) in the box and on Send. */
  const inReach = async (): Promise<number[]> => {
    const heights: number[] = [];
    for (const [width, height] of lows) {
      await can.page.setViewportSize({ width, height });
      await frames(can);
      for (const part of ["#composer-input", "#send-btn"]) {
        await can.page.locator(part).click({ trial: true, timeout: 3000 });
        const box = (await can.page.locator(part).boundingBox())!;
        expect([box.y >= 0, box.y + box.height <= height]).toEqual([true, true]);
      }
      expect(await below(can)).toBeLessThanOrEqual(1);
      heights.push(await chat(can));
      await shot(can, `low-${width}x${height}${(await can.page.locator("#call-feed").isVisible()) ? "-call" : ""}`);
    }
    await can.page.setViewportSize({ width: 960, height: 640 });
    await frames(can);
    return heights;
  };
  const alone = await inReach();
  await rail.click();
  const pane = await height(can, "#pane");
  // As much of the messages as without the Workspace.
  expect(await inReach()).toEqual(alone);
  expect(await height(can, "#pane")).toBe(pane);
  expect(await can.page.locator(".search-input").isVisible()).toBe(true);
  // Lower and lower: all of it, its tabs alone, and at 450 px, where the room's bar and the message box get to be one line
  // each (Ümit #43760), all of it again, then nothing of it; three lines of messages as long as any of it shows.
  const forms: string[] = [];
  for (let height = 640; height >= 400; height -= 10) {
    await can.page.setViewportSize({ width: 960, height });
    await frames(can);
    await can.page.locator("#send-btn").click({ trial: true, timeout: 3000 });
    const shown = await can.page.locator("#pane-close").isVisible();
    const form = !shown ? "away" : (await can.page.locator(".ws-label").isVisible()) ? "whole" : "tabs";
    if (forms.at(-1) !== form) forms.push(form);
    if (!shown) continue;
    await can.page.locator("#pane-close").click({ trial: true, timeout: 3000 });
    expect(await chat(can)).toBeGreaterThanOrEqual(86);
  }
  expect(forms).toEqual(["whole", "tabs", "whole", "away"]);
  await can.page.setViewportSize({ width: 960, height: 640 });
  await frames(can);

  await rail.click();
  await begin(can, launch);
  await cameraOn(can);
  await inReach();
  await rail.click();
  await inReach();
  expect(await plays(can)).toBe(true);
  return [can];
});
