// On a Mac, where the system keeps Ctrl+Space and ⌘Space for itself, holding Option+Space in the message box starts
// hold-to-talk (asks for the microphone, types nothing), and the shortcuts window names that combination.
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

/** A Mac browser whose microphone counts requests and refuses them. */
function macWithCountingMicrophone() {
  const w = window as unknown as { micRequests: number };
  w.micRequests = 0;
  Object.defineProperty(navigator, "platform", { configurable: true, get: () => "MacIntel" });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: () => {
        w.micRequests++;
        return Promise.reject(new DOMException("denied", "NotAllowedError"));
      },
      enumerateDevices: () => Promise.resolve([]),
      addEventListener() {},
      removeEventListener() {},
    },
  });
}

async function openMac(): Promise<{ page: Page; close(): Promise<void> }> {
  const { page, context } = await openSite(hub, { hash: "#/c/all" });
  await context.addInitScript(macWithCountingMicrophone);
  await page.reload();
  await page.getByRole("textbox").first().waitFor({ timeout: 10_000 });
  return { page, close: () => context.close() };
}

const micRequests = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { micRequests: number }).micRequests);

/** Holds `modifier`+Space in the message box; returns whether the microphone was asked for and what got typed. */
async function hold(page: Page, modifier: string): Promise<{ microphone: boolean; typed: string }> {
  const box = page.getByRole("textbox").first();
  await box.fill("");
  await box.focus();
  const before = await micRequests(page);
  await page.keyboard.down(modifier);
  await page.keyboard.down("Space");
  const microphone = await page
    .waitForFunction((n) => (window as unknown as { micRequests: number }).micRequests > n, before, { timeout: 2_000 })
    .then(() => true, () => false);
  await page.keyboard.up("Space");
  await page.keyboard.up(modifier);
  await page.keyboard.press("Escape");
  return { microphone, typed: await box.inputValue() };
}

browserTest("holding Option+Space on a Mac starts hold-to-talk_case277", async () => {
  const { page, close } = await openMac();
  try {
    expect(await hold(page, "Alt")).toEqual({ microphone: true, typed: "" });
  } finally {
    await close();
  }
}, 30_000);

browserTest("the Mac shortcuts window names Option+Space for hold-to-talk_case277", async () => {
  const { page, close } = await openMac();
  try {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("?");
    const dialog = page.getByRole("dialog").filter({ hasText: /Space/ });
    await dialog.waitFor({ timeout: 5_000 });
    expect(await dialog.innerText()).toMatch(/(Option|Alt|⌥)\s*\+?\s*Space/);
  } finally {
    await close();
  }
}, 30_000);
