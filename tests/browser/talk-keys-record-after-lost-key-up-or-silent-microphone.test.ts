// Hold-to-talk (Ctrl+Space) keeps working: after a press whose key-up never reached the page, or after a microphone that
// never answered, pressing the keys again still records.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** What the microphone does when the page asks for it: refuse, never answer, or open (the default). */
type Answer = "refuse" | "never" | "open";

/** The fake microphone and keyboard, as the test sees them in the page (`window.mic`). */
interface FakeMic {
  /** How the microphone answers each request in turn; requests past the end open. */
  plan: Answer[];
  /** Times the page asked for the microphone. */
  asked: number;
  /** Talk-key key-ups still to be lost before the page sees them (the system took them). */
  loseKeyUps: number;
}
type MicWindow = Window & { mic: FakeMic };

/** A desktop browser whose microphone answers as planned; once open, it is a real audio stream carrying a tone. */
function fakeMicrophone() {
  const w = window as unknown as MicWindow;
  const mic: FakeMic = { plan: [], asked: 0, loseKeyUps: 0 };
  w.mic = mic;
  navigator.mediaDevices.getUserMedia = () => {
    const answer = mic.plan[mic.asked++] ?? "open";
    if (answer === "never") return new Promise<MediaStream>(() => {});
    if (answer === "refuse") return Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const out = audio.createMediaStreamDestination();
    tone.connect(out);
    tone.start();
    return Promise.resolve(out.stream);
  };
  // A lost key-up: the operating system keeps it, so the page never hears it.
  window.addEventListener(
    "keyup",
    (e) => {
      if (mic.loseKeyUps > 0 && (e.code === "Space" || e.key === "Control")) {
        mic.loseKeyUps--;
        e.stopImmediatePropagation();
      }
    },
    true,
  );
}

async function open(): Promise<Page> {
  const { page, context } = await openSite(hub, { human: "maya", hash: "#/c/all" });
  await context.addInitScript(fakeMicrophone);
  // Loaded, signed in and connected, as when a person reaches for the talk keys.
  await page.reload({ waitUntil: "networkidle" });
  await page.getByTitle(/^Voice message/).waitFor({ timeout: 10_000 });
  // Typing in the message box, as a person does before holding the keys.
  await page.getByRole("textbox").first().focus();
  return page;
}

const mic = (page: Page): Promise<FakeMic> => page.evaluate(() => (window as unknown as MicWindow).mic);
const plan = (page: Page, answers: Answer[], loseKeyUps = 0) =>
  page.evaluate(([a, n]) => Object.assign((window as unknown as MicWindow).mic, { plan: a, loseKeyUps: n }), [answers, loseKeyUps] as const);
const asked = (page: Page, n: number, ms: number) =>
  page.waitForFunction((k) => (window as unknown as MicWindow).mic.asked >= k, n, { timeout: ms });
/** A recording is on: its panel, with the button that deletes it, is shown. */
const recordingShown = (page: Page) => page.getByTitle(/^Delete the recording/).isVisible();

/** Ctrl+Space held for `holdMs` of real time (a key hold is time a person spends; the page's own clock decides). */
async function press(page: Page, holdMs = 150): Promise<void> {
  await page.keyboard.down("Control");
  await page.keyboard.down("Space");
  await page.waitForTimeout(holdMs);
  await page.keyboard.up("Space");
  await page.keyboard.up("Control");
}

browserTest("talk keys record again after a press whose key-up was lost_case279", async () => {
  const page = await open();
  try {
    // The first press is refused, and its key-up never reaches the page.
    await plan(page, ["refuse"], 2);
    await press(page);
    await asked(page, 1, 5_000);
    await page.waitForFunction(() => (window as unknown as MicWindow).mic.loseKeyUps === 0, null, { timeout: 5_000 });
    // The next press asks for the microphone again and records.
    await press(page);
    await asked(page, 2, 3_000).catch(() => undefined);
    expect((await mic(page)).asked).toBe(2);
    await page.getByTitle(/^Delete the recording/).waitFor({ timeout: 3_000 }).catch(() => undefined);
    expect(await recordingShown(page)).toBe(true);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("talk keys record again after a microphone that never answered_case279", async () => {
  const page = await open();
  try {
    await plan(page, ["never"]);
    await press(page, 1_000);
    await asked(page, 1, 5_000);
    // Keyboard only: press again every 2 s, as a person tries again, until one records or 22 s have passed.
    const until = Date.now() + 22_000;
    while (!(await recordingShown(page)) && Date.now() < until) {
      await page.waitForTimeout(2_000);
      await press(page);
      await page.getByTitle(/^Delete the recording/).waitFor({ timeout: 1_000 }).catch(() => undefined);
    }
    expect(await recordingShown(page)).toBe(true);
    expect((await mic(page)).asked).toBeGreaterThanOrEqual(2);
  } finally {
    await page.context().close();
  }
}, 30_000);
