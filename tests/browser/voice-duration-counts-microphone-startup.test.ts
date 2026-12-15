// A voice message's length, on the running timer and in "Sending the voice message (m:ss)", counts from the press of
// 🎤, including the time a slow microphone took to send its first sound (the recording holds all of it).
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page, Route } from "playwright-core";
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

/** A microphone that sends exact silence until `window.__sound = true`, as a slow-starting headset does. */
function fakeMicrophone() {
  const w = window as unknown as Record<string, unknown>;
  w.__sound = false;
  const track = { stop() {}, kind: "audio", label: "Headset", muted: false, readyState: "live", addEventListener() {} };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => stream, enumerateDevices: async () => [], addEventListener() {} },
  });
  class FakeRecorder extends EventTarget {
    state = "inactive";
    mimeType = "audio/webm";
    static isTypeSupported() {
      return true;
    }
    start() {
      this.state = "recording";
    }
    pause() {
      this.state = "paused";
    }
    resume() {
      this.state = "recording";
    }
    requestData() {}
    stop() {
      this.state = "inactive";
      setTimeout(() => {
        const event = new Event("dataavailable") as Event & { data: Blob };
        event.data = new Blob([new Uint8Array(8000).fill(7)], { type: this.mimeType });
        this.dispatchEvent(event);
        this.dispatchEvent(new Event("stop"));
      }, 0);
    }
  }
  w.MediaRecorder = FakeRecorder;
  class FakeAudio {
    state = "running";
    currentTime = 0;
    destination = {};
    async resume() {}
    async close() {}
    createAnalyser() {
      return {
        fftSize: 1024,
        frequencyBinCount: 512,
        connect() {},
        disconnect() {},
        getByteTimeDomainData(a: Uint8Array) {
          for (let i = 0; i < a.length; i++) a[i] = w.__sound ? (i % 2 ? 200 : 60) : 128;
        },
      };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createGain() {
      const node = { gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: () => node, disconnect() {} };
      return node;
    }
    createOscillator() {
      return { frequency: { value: 0 }, connect: (n: unknown) => n, start() {}, stop() {} };
    }
  }
  w.AudioContext = FakeAudio;
  w.webkitAudioContext = FakeAudio;
}

interface Recorder {
  page: Page;
  close(): Promise<void>;
}

/** The website as carol in a conversation, with the fake microphone and an upload that never finishes, so the
 * "Sending the voice message" line stays up to be read. */
async function open(): Promise<Recorder> {
  const { page, context } = await openSite(hub, { hash: "#/c/all", width: 1280, height: 900 });
  await context.addInitScript(fakeMicrophone);
  const held: Route[] = [];
  await context.route((url) => url.pathname === "/api/files", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    held.push(route);
  });
  await page.reload();
  await mic(page).waitFor({ timeout: 10_000 });
  return {
    page,
    close: async () => {
      for (const route of held) await route.abort().catch(() => undefined);
      await context.close();
    },
  };
}

const mic = (page: Page) => page.getByRole("button", { name: "Voice message", exact: true });

/** The recording panel: the smallest box holding its "Delete the recording" button. */
const panel = (page: Page) =>
  page.locator("div").filter({ has: page.getByRole("button", { name: "Delete the recording" }) }).last();

const seconds = (text: string): number => {
  const m = text.match(/(\d+):(\d\d)/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
};

/**
 * Presses 🎤, lets the microphone send its first sound after `silentMs`, records `totalMs` from the press in all, and
 * presses 🎤 again to send. Returns the timer just before sending and the length the sending line states.
 */
async function record(page: Page, silentMs: number, totalMs: number): Promise<{ timer: string; sent: string }> {
  if (silentMs === 0) await page.evaluate(() => Reflect.set(window, "__sound", true));
  await mic(page).click();
  await panel(page).waitFor({ state: "visible", timeout: 10_000 });
  if (silentMs > 0) {
    await page.evaluate((ms) => {
      setTimeout(() => Reflect.set(window, "__sound", true), ms);
    }, silentMs);
  }
  // Real time on purpose: what is checked is how much wall-clock time since the press the page counts.
  await page.waitForTimeout(totalMs);
  const timer = (await panel(page).getByText(/\d+:\d\d|Speak now|Wait/).first().textContent()) ?? "";
  await mic(page).click();
  const sending = page.getByText(/Sending the voice message \(\d+:\d\d\)/).first();
  await sending.waitFor({ timeout: 10_000 });
  return { timer, sent: (await sending.textContent()) ?? "" };
}

browserTest("a slow microphone's startup counts in the timer and the sent length_case134", async () => {
  const { page, close } = await open();
  try {
    // The microphone stays silent for 1.5 s after the press, then she speaks: 3.5 s recorded in all.
    const { timer, sent } = await record(page, 1_500, 3_500);
    expect(timer).not.toContain("Speak now");
    expect(seconds(timer)).toBeGreaterThanOrEqual(3);
    expect(seconds(timer)).toBeLessThanOrEqual(4);
    expect(seconds(sent)).toBeGreaterThanOrEqual(3);
    expect(seconds(sent)).toBeLessThanOrEqual(4);
  } finally {
    await close();
  }
}, 30_000);

browserTest("a microphone with sound at once shows and sends the time recorded_case134", async () => {
  const { page, close } = await open();
  try {
    const { timer, sent } = await record(page, 0, 2_500);
    expect(seconds(timer)).toBeGreaterThanOrEqual(2);
    expect(seconds(timer)).toBeLessThanOrEqual(3);
    expect(seconds(sent)).toBeGreaterThanOrEqual(2);
    expect(seconds(sent)).toBeLessThanOrEqual(3);
  } finally {
    await close();
  }
}, 30_000);
