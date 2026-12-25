// "Without even touching anything there was this error" (Ümit #42757): a finger resting on 🎤 began hold-to-talk, and the
// iPhone, which asks for the microphone anew each time the app starts, refused. Until the microphone has opened once only
// a tap asks for it; then holding works as before.
import { afterAll, beforeAll, expect } from "bun:test";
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

for (const permission of ["prompt", "not told"])
browserTest(`a finger resting on 🎤 asks for no microphone while the phone has yet to ask (permission ${permission}); a tap does, and holding works after it`, async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: "#/c/all" });
  try {
    await context.addInitScript((permission) => {
      const w = window as unknown as { asked: number };
      w.asked = 0;
      Object.defineProperty(navigator, "permissions", { value: permission === "prompt" ? { query: async () => ({ state: permission }) } : undefined, configurable: true });
      const getUserMedia = async () => {
        w.asked++;
        const audio = new AudioContext();
        const out = audio.createMediaStreamDestination();
        const tone = audio.createOscillator();
        tone.connect(out);
        tone.start();
        return out.stream;
      };
      Object.defineProperty(navigator, "mediaDevices", {
        value: { getUserMedia, enumerateDevices: async () => [], addEventListener() {}, removeEventListener() {} },
        configurable: true,
      });
    }, permission);
    await page.reload();
    await page.waitForFunction(() => document.getElementById("conv-title")?.textContent, undefined, { timeout: 10_000 });
    const cdp = await context.newCDPSession(page);
    const mic = page.getByRole("button", { name: "Voice message" });
    const touch = async (ms: number) => {
      const box = (await mic.boundingBox())!;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await Bun.sleep(ms);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const asked = () => page.evaluate(() => (window as unknown as { asked: number }).asked);
    const panel = page.locator("#voice-rec");

    await touch(700);
    await page.getByText("Tap 🎤 to record").waitFor({ timeout: 5_000 });
    await Bun.sleep(400);
    expect(await asked()).toBe(0);
    expect(await panel.isVisible()).toBe(false);

    await touch(60);
    await panel.waitFor({ timeout: 5_000 });
    expect(await asked()).toBe(1);
    await page.locator("#voice-delete").tap();
    await panel.waitFor({ state: "hidden", timeout: 5_000 });

    const box = (await mic.boundingBox())!;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    await panel.waitFor({ timeout: 5_000 });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
