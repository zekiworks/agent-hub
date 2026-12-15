// On a phone, a word suggestion appearing or going away leaves the message box and its buttons where they were; and
// letting go of a held 🎤 before anyone spoke sends nothing, while a spoken hold is sent.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  // A bus with a completion service; the browser's requests to it are answered by the test (see `phone`).
  hub = startHub({ humans: ["carol"], boxes: { words: { url: "http://127.0.0.1:9", role: "complete" } } });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

interface Site {
  page: Page;
  /** Messages and recordings the page has sent so far. */
  sent: string[];
  close(): Promise<void>;
}

/**
 * The website, on a phone (390×750, touch screen) or a computer, with suggestions on, whose completion service
 * finishes "…conf" with "igure", and a microphone that gives a tone at `gain` (0: exact digital silence).
 */
async function open(gain: number, phone: boolean): Promise<Site> {
  const { page, context } = await openSite(hub, phone ? { phone, width: 390, height: 750, hash: "#/c/all" } : { hash: "#/c/all" });
  await context.addInitScript((g) => {
    localStorage.setItem("agent-bus.suggestions", "1");
    const mic = async () => {
      const ac = new AudioContext();
      await ac.resume().catch(() => {});
      const dest = ac.createMediaStreamDestination();
      const osc = ac.createOscillator();
      const level = ac.createGain();
      level.gain.value = g;
      osc.connect(level).connect(dest);
      osc.start();
      return dest.stream;
    };
    if (!navigator.mediaDevices) Object.defineProperty(navigator, "mediaDevices", { value: {}, configurable: true });
    (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = mic;
  }, gain);
  await context.route((url) => url.pathname.startsWith("/api/box/"), async (route) => {
    const draft = String(JSON.parse(route.request().postData() ?? "{}").text ?? "");
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: draft.endsWith("conf") ? "igure" : "" }) });
  });
  await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "hello there" }) }),
  );
  const sent: string[] = [];
  page.on("request", (r) => {
    const p = new URL(r.url()).pathname;
    if (r.method() === "POST" && (p === "/api/files" || p.startsWith("/api/messages") || /^\/api\/conversations\/[^/]+\/messages/.test(p))) sent.push(p);
  });
  // The page with the init scripts applied.
  await page.reload();
  await messageBox(page).waitFor();
  await page.waitForLoadState("networkidle");
  return { page, sent, close: () => context.close() };
}

const messageBox = (page: Page) => page.getByRole("textbox", { name: /^Message/ });
const composer = (page: Page) => page.locator("form").filter({ has: messageBox(page) });

/** Where the message box and each of its buttons are on screen: [top, height] each. */
async function layout(page: Page): Promise<number[][]> {
  const boxes = [messageBox(page), page.getByRole("button", { name: "Attach files" }), page.getByRole("button", { name: "Voice message" }), composer(page).getByRole("button", { name: "Send", exact: true })];
  const out: number[][] = [];
  for (const b of boxes) {
    const r = (await b.first().boundingBox())!;
    out.push([Math.round(r.y), Math.round(r.height)]);
  }
  return out;
}

browserTest("suggestion chip leaves the phone message box and its buttons in place_case110", async () => {
  const { page, close } = await open(0, true);
  try {
    await messageBox(page).click();
    const before = await layout(page);
    await page.keyboard.type("Let's conf", { delay: 20 });
    const chip = page.getByRole("button", { name: /igure/ });
    await chip.waitFor({ timeout: 5_000 });
    expect(await layout(page)).toEqual(before);
    // It can be seen and tapped: nothing covers it.
    const seen = await chip.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.top >= 0 && r.bottom <= innerHeight && r.width > 0 && !!at && el.contains(at);
    });
    expect(seen).toBe(true);
    await chip.tap();
    expect(await messageBox(page).inputValue()).toContain("configure");
    // Gone again: the box is still where it was.
    await page.keyboard.type(" x");
    await chip.waitFor({ state: "hidden", timeout: 5_000 });
    expect(await layout(page)).toEqual(before);
  } finally {
    await close();
  }
}, 30_000);

/** Holds 🎤 with the mouse for `ms`, lets go, and returns what was sent within 2 s of letting go. */
async function hold(gain: number, ms: number): Promise<string[]> {
  const { page, sent, close } = await open(gain, false);
  try {
    const b = (await page.getByRole("button", { name: "Voice message" }).boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(ms);
    await page.mouse.up();
    await page.waitForTimeout(2_000);
    return [...sent];
  } finally {
    await close();
  }
}

browserTest("letting go of 🎤 before speaking sends nothing, with a silent microphone_case110", async () => {
  expect(await hold(0, 2_500)).toEqual([]);
}, 30_000);

browserTest("letting go of 🎤 before speaking sends nothing, with a faintly hissing microphone_case110", async () => {
  expect(await hold(0.002, 2_500)).toEqual([]);
}, 30_000);

browserTest("holding 🎤 while speaking sends the voice message_case110", async () => {
  expect((await hold(0.5, 2_500)).length).toBeGreaterThan(0);
}, 30_000);
