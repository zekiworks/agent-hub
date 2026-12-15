// On a phone, one finger tap on an answer banner's Voice button starts the voice reply (asks for the microphone) even
// when the browser's click for that tap never arrives; a touch that slid away does nothing.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Carol's phone with maya's message showing as a banner; the microphone request is counted, never answered. */
async function phone(text: string) {
  const { page, context } = await openSite(hub, { human: "carol", phone: true, width: 390, height: 750 });
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => {
    Object.assign(window, { __mic: 0 });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () => {
          (window as unknown as { __mic: number }).__mic++;
          return new Promise(() => {});
        },
        enumerateDevices: async () => [],
        addEventListener() {},
        removeEventListener() {},
      },
    });
  });
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text });
  // The banner's Voice button, by the tooltip a person sees on it.
  const voice = page.locator('button[title^="Reply to @maya with a voice message"]').first();
  await voice.waitFor({ timeout: 10_000 });
  return { page, voice, close: () => context.close() };
}

/** A finger down on the button and up `dy` px lower, with no browser click following (as when the banner moved). */
async function tapWithoutClick(page: Page, selector: string, dy: number): Promise<void> {
  await page.evaluate(({ selector, dy }) => {
    const b = document.querySelector(selector) as HTMLElement;
    const r = b.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const fire = (type: string, at: number, down: boolean) => {
      const t = new Touch({ identifier: 1, target: b, clientX: x, clientY: at });
      b.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: down ? [t] : [], targetTouches: down ? [t] : [], changedTouches: [t] }));
    };
    fire("touchstart", y, true);
    fire("touchend", y + dy, false);
  }, { selector, dy });
}

const mic = (page: Page) => page.evaluate(() => (window as unknown as { __mic: number }).__mic);
const VOICE = 'button[title^="Reply to @maya with a voice message"]';

browserTest("one tap on a banner's Voice starts the voice reply even without the browser's click_case133", async () => {
  const p = await phone("answer by voice");
  try {
    await tapWithoutClick(p.page, VOICE, 0);
    await p.page.waitForFunction(() => (window as unknown as { __mic: number }).__mic > 0, null, { timeout: 3_000 }).catch(() => {});
    expect(await mic(p.page)).toBe(1);
  } finally {
    await p.close();
  }
}, 30_000);

browserTest("a touch that slides off a banner's Voice does not start a voice reply_case133", async () => {
  const p = await phone("just scrolling");
  try {
    await tapWithoutClick(p.page, VOICE, 60);
    // Nothing should happen; absence has no event to await.
    await p.page.waitForTimeout(300);
    expect(await mic(p.page)).toBe(0);
  } finally {
    await p.close();
  }
}, 30_000);
