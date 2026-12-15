// The voice recorder says "Speak now" only once the microphone actually delivers sound, and cancelling a recording
// while the microphone is still starting does not disturb the recording started right after it.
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

/** A microphone that is silent until `window.__sound = true`; the recorder's status text is sampled every 40 ms. */
function fakeMicrophone() {
  const w = window as any;
  w.__sound = false;
  w.seen = [] as string[];
  const stream = { getTracks: () => [{ stop() {} }], getAudioTracks: () => [{ stop() {} }] };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => stream } });
  class FakeRecorder extends EventTarget {
    state = "inactive";
    mimeType = "audio/webm";
    static isTypeSupported() { return true; }
    constructor(public stream: unknown) { super(); }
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
    async resume() {}
    async close() {}
    createAnalyser() {
      return {
        fftSize: 1024,
        frequencyBinCount: 512,
        connect() {},
        getByteTimeDomainData(a: Uint8Array) {
          for (let i = 0; i < a.length; i++) a[i] = w.__sound ? (i % 2 ? 200 : 60) : 128;
        },
      };
    }
    createMediaStreamSource() { return { connect() {} }; }
    createGain() { return { connect() {}, gain: { value: 1 } }; }
  }
  w.AudioContext = FakeAudio;
  w.webkitAudioContext = FakeAudio;
  setInterval(() => {
    const t = document.getElementById("voice-time");
    if (t && !(t.closest("[hidden]"))) w.seen.push(t.textContent ?? "");
  }, 40);
}

async function open(): Promise<Page> {
  const { page, context } = await openSite(hub, { hash: "#/c/all", width: 390, height: 750 });
  await context.addInitScript(fakeMicrophone);
  await page.reload();
  await mic(page).waitFor({ timeout: 10_000 });
  return page;
}

const mic = (page: Page) => page.getByRole("button", { name: "Voice message", exact: true });
const seen = (page: Page): Promise<string[]> => page.evaluate(() => (window as any).seen);

browserTest("a silent microphone never announces Speak now_case100", async () => {
  const page = await open();
  await mic(page).click();
  await page.waitForTimeout(5_000);
  const texts = await seen(page);
  expect(texts.some((t) => t.includes("Wait"))).toBe(true);
  expect(texts.some((t) => t.includes("Speak now"))).toBe(false);
  // The recording clock does run once the wait is over.
  expect(texts.some((t) => /\d:\d\d/.test(t))).toBe(true);
  await page.context().close();
}, 30_000);

browserTest("a microphone with sound gets past the wait_case100", async () => {
  const page = await open();
  await page.evaluate(() => ((window as any).__sound = true));
  await mic(page).click();
  await page.waitForFunction(() => (window as any).seen.some((t: string) => t.includes("Speak now") || /\d:\d\d/.test(t)), null, { timeout: 3_000 });
  await page.context().close();
}, 30_000);

browserTest("deleting a recording while the microphone starts leaves the next recording waiting for sound_case100", async () => {
  const page = await open();
  await mic(page).click();
  await page.waitForTimeout(250);
  // 🗑 and then 🎤 straight after, the way a quick hand does it.
  const centre = async (button: ReturnType<Page["getByRole"]>) => {
    const box = (await button.boundingBox())!;
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };
  const trash = await centre(page.getByRole("button", { name: "Delete the recording" }));
  const again = await centre(mic(page));
  await page.mouse.click(...trash);
  await page.mouse.click(...again);
  await page.waitForTimeout(700);
  const now = await page.evaluate(() => {
    const rec = document.getElementById("voice-rec") as HTMLElement;
    return { hidden: rec.hidden, time: document.getElementById("voice-time")!.textContent };
  });
  expect(now).toEqual({ hidden: false, time: expect.stringContaining("Wait") });
  await page.context().close();
}, 30_000);
