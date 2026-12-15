// Cancelling a voice message with Escape while the microphone is still starting releases the microphone and records
// nothing, whether the browser is still handing the microphone over or the microphone has yet to send any sound.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** The fake microphone, as the test sees it in the page (`window.mic`). */
interface FakeMic {
  /** The browser does not hand the microphone over until `handOver()`: the permission prompt is still up. */
  hold: boolean;
  handOver: () => void;
  /** Whether the microphone sends any sound. */
  loud: boolean;
  /** Every track the page was given; "ended" once stopped. */
  tracks: { readyState: string }[];
  /** Times the page asked for the microphone, and listened to it. */
  asked: number;
  sampled: number;
}
type MicWindow = Window & { mic: FakeMic };

/** An iPhone (where nothing keeps a microphone open after use) with a fake microphone. */
function fakeIPhoneMicrophone() {
  const w = window as unknown as MicWindow & Record<string, unknown>;
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    get: () =>
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1",
  });
  const mic: FakeMic = { hold: false, handOver: () => {}, loud: true, tracks: [], asked: 0, sampled: 0 };
  w.mic = mic;
  const getUserMedia = () => {
    mic.asked++;
    const track = {
      kind: "audio",
      label: "iPhone Microphone",
      muted: false,
      enabled: true,
      readyState: "live",
      stop() {
        this.readyState = "ended";
      },
    };
    mic.tracks.push(track);
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    const { promise, resolve } = Promise.withResolvers<typeof stream>();
    if (mic.hold) mic.handOver = () => resolve(stream);
    else resolve(stream);
    return promise;
  };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia, enumerateDevices: async () => [], addEventListener() {}, removeEventListener() {} },
  });
  class FakeRecorder extends EventTarget {
    state = "inactive";
    mimeType = "audio/mp4";
    static isTypeSupported() {
      return true;
    }
    start() { this.state = "recording"; }
    pause() { this.state = "paused"; }
    resume() { this.state = "recording"; }
    requestData() {}
    stop() {
      this.state = "inactive";
      setTimeout(() => this.dispatchEvent(new Event("stop")), 0);
    }
  }
  w.MediaRecorder = FakeRecorder;
  class FakeAudio {
    state = "running";
    currentTime = 0;
    destination = {};
    async resume() {}
    async close() { this.state = "closed"; }
    createAnalyser() {
      return {
        fftSize: 1024,
        frequencyBinCount: 512,
        connect() {},
        getByteTimeDomainData(a: Uint8Array) {
          mic.sampled++;
          for (let i = 0; i < a.length; i++) a[i] = mic.loud ? (i % 2 ? 200 : 60) : 128;
        },
      };
    }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { connect() {}, gain: { value: 1 } }; }
  }
  w.AudioContext = FakeAudio;
  w.webkitAudioContext = FakeAudio;
}

async function open(): Promise<Page> {
  const { page, context } = await openSite(hub, { hash: "#/c/all", phone: true });
  await context.addInitScript(fakeIPhoneMicrophone);
  // Loaded, signed in and connected, as when a person reaches for 🎤.
  await page.reload({ waitUntil: "networkidle" });
  await micButton(page).waitFor({ timeout: 10_000 });
  return page;
}

const micButton = (page: Page) => page.getByTitle(/^Voice message/);
/** Resolves once every microphone track the page was given has been stopped; throws after `ms`. */
const released = (page: Page, ms: number) =>
  page.waitForFunction(() => (window as unknown as MicWindow).mic.tracks.every((t) => t.readyState === "ended"), null, { timeout: ms });
/** A recording is on: its panel, with the button that deletes it, is shown. */
const recordingShown = (page: Page) => page.getByTitle(/^Delete the recording/).isVisible();

browserTest("Escape while the microphone is being handed over releases it and records nothing_case052", async () => {
  const page = await open();
  await page.evaluate(() => ((window as unknown as MicWindow).mic.hold = true));
  await micButton(page).click();
  await page.waitForFunction(() => (window as unknown as MicWindow).mic.asked > 0, null, { timeout: 5_000 });
  await page.keyboard.press("Escape");
  await page.evaluate(() => (window as unknown as MicWindow).mic.handOver());
  await released(page, 2_000);
  // A real wait, since nothing is meant to happen: this microphone sends sound, so a recording would start at once.
  await page.waitForTimeout(500);
  expect(await recordingShown(page)).toBe(false);
  expect(await page.evaluate(() => (window as unknown as MicWindow).mic.asked)).toBe(1);
  await page.context().close();
}, 30_000);

browserTest("Escape while the microphone has yet to send sound releases it and records nothing_case052", async () => {
  const page = await open();
  await page.evaluate(() => ((window as unknown as MicWindow).mic.loud = false));
  const pressed = Date.now();
  await micButton(page).click();
  // Started: the microphone is open and the page listens for its first sound.
  await page.waitForFunction(() => (window as unknown as MicWindow).mic.sampled > 0, null, { timeout: 5_000 });
  await page.keyboard.press("Escape");
  await released(page, 1_500);
  // A real wait, since nothing is meant to happen: past the 3 s the page gives a silent microphone, still no recording.
  await page.waitForTimeout(Math.max(0, pressed + 3_800 - Date.now()));
  expect(await recordingShown(page)).toBe(false);
  expect(await page.evaluate(() => (window as unknown as MicWindow).mic.asked)).toBe(1);
  await page.context().close();
}, 30_000);
