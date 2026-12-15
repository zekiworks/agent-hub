// A microphone that gives only exact silence (a headset still waking up) never sends an empty voice message, while a
// recording whose sound starts late, or at once, still goes out with that sound in it.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const RATE = 48_000;
let hub: TestHub;
let dir: string;

beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
  dir = mkdtempSync(path.join(tmpdir(), "silent-mic-"));
});
afterAll(async () => {
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A mono 16-bit WAV: `silentSeconds` of exact zeros, then `toneSeconds` of a 440 Hz tone (a stand-in for a voice). */
function wav(name: string, silentSeconds: number, toneSeconds: number): string {
  const silent = Math.round(silentSeconds * RATE);
  const n = silent + Math.round(toneSeconds * RATE);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = silent; i < n; i++) buf.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / RATE)), 44 + i * 2);
  const file = path.join(dir, name);
  writeFileSync(file, buf);
  return file;
}

/** A short press of `button` with the mouse, as a person clicks it. */
async function press(page: Page, button: Locator): Promise<void> {
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(80);
  await page.mouse.up();
}

/**
 * Carol clicks 🎤 with Chrome's microphone playing `file`, waits `waitMs`, clicks 🎤 again to send. Returns the
 * recordings that went up, as the loudest level found in each when decoded (0 for pure silence).
 */
async function recordAndSend(file: string, waitMs: number): Promise<number[]> {
  const browser: Browser = await chromium.launch({
    executablePath: chromePath,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${file}%noloop`],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const session = hub.session("carol");
    await context.addInitScript((s) => {
      if (s) localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", "carol");
    }, session ?? "");
    const uploads: Buffer[] = [];
    await context.route((url) => url.pathname === "/api/files", async (route) => {
      if (route.request().method() === "POST") uploads.push(route.request().postDataBuffer() ?? Buffer.alloc(0));
      await route.continue();
    });
    // Speech-to-text is not what this is about.
    await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "hello" }) }),
    );
    const page: Page = await context.newPage();
    await page.goto(`${hub.url}/#/c/all`);
    await page.waitForLoadState("networkidle");
    const mic = page.getByTitle(/^Voice message/).first();
    await mic.waitFor();
    await press(page, mic);
    await page.waitForTimeout(waitMs);
    await press(page, mic); // 🎤 again sends a click-started recording
    await page.waitForTimeout(2_500); // the recording, if any, goes up
    const levels: number[] = [];
    for (const bytes of uploads) {
      levels.push(await page.evaluate(async (b64) => {
        const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        try {
          const clip = await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(data.buffer);
          let peak = 0;
          for (const v of clip.getChannelData(0)) peak = Math.max(peak, Math.abs(v));
          return peak;
        } catch {
          return 0; // nothing decodable: no sound in it
        }
      }, bytes.toString("base64")));
    }
    await context.close();
    return levels;
  } finally {
    await browser.close();
  }
}

browserTest("a microphone giving only silence sends no voice message_case050", async () => {
  const sent = await recordAndSend(wav("dead.wav", 10, 0), 4_000);
  expect(sent).toEqual([]);
}, 30_000);

browserTest("a headset that wakes up late still sends the sound that followed_case050", async () => {
  const sent = await recordAndSend(wav("late.wav", 1.2, 6), 4_000);
  expect(sent.length).toBe(1);
  expect(sent[0]).toBeGreaterThan(0.05);
}, 30_000);

browserTest("sound from the first moment is sent_case050", async () => {
  const sent = await recordAndSend(wav("live.wav", 0, 7), 3_000);
  expect(sent.length).toBe(1);
  expect(sent[0]).toBeGreaterThan(0.05);
}, 30_000);
