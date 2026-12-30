// A Mac can keep Ctrl+Space and ⌘Space for itself. Follow the Voice instructions in the shortcuts window
// and check that a shortcut the page can receive asks for the microphone without typing in the message box.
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

/** Translate the displayed Mac key names and symbols to Playwright keys. */
function availableShortcut(instructions: string): string[] {
  const modifiers: Record<string, string> = {
    ctrl: "Control", control: "Control", "⌃": "Control",
    cmd: "Meta", command: "Meta", meta: "Meta", "⌘": "Meta",
    option: "Alt", opt: "Alt", alt: "Alt", "⌥": "Alt",
    shift: "Shift", "⇧": "Shift",
  };
  const text = instructions.replace(
    /(\b(?:ctrl|control|cmd|command|meta|option|opt|alt|shift)|[⌃⌘⌥⇧])\s*\+?\s*/gi,
    (_, name: string) => `${modifiers[name.toLowerCase()]}+`,
  );
  const chords = /(?:(?:Control|Meta|Alt|Shift)\+)+(?:Space(?:bar)?|Enter|Return|Tab|F\d{1,2}|[a-z0-9])\b|\bF\d{1,2}\b/gi;
  for (const [chord] of text.matchAll(chords)) {
    const keys = chord.split("+");
    const key = keys.pop()!.toLowerCase();
    const names: Record<string, string> = { space: "Space", spacebar: "Space", enter: "Enter", return: "Enter", tab: "Tab" };
    const trigger = names[key] ?? (key.length === 1 ? key : key.toUpperCase());
    // Headless Chromium would deliver both of these even though macOS doesn't.
    if (trigger === "Space" && keys.length === 1 && (keys[0] === "Control" || keys[0] === "Meta")) continue;
    return [...keys, trigger];
  }
  throw new Error(`No hold-to-talk shortcut available when macOS takes Ctrl+Space and ⌘Space: ${instructions}`);
}

async function hold(page: Page, keys: string[]): Promise<{ microphone: boolean; typed: string }> {
  const box = page.getByRole("textbox").first();
  await box.fill("");
  await box.focus();
  const before = await micRequests(page);
  for (const key of keys) await page.keyboard.down(key);
  const microphone = await page
    .waitForFunction((n) => (window as unknown as { micRequests: number }).micRequests > n, before, { timeout: 2_000 })
    .then(() => true, () => false);
  for (const key of keys.toReversed()) await page.keyboard.up(key);
  return { microphone, typed: await box.inputValue() };
}

browserTest("holding the advertised Mac voice shortcut requests the microphone without typing_case277", async () => {
  const { page, close } = await openMac();
  try {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("?");
    const dialog = page.getByRole("dialog").filter({ hasText: /Keyboard shortcuts/i });
    await dialog.waitFor({ timeout: 5_000 });
    const voice = dialog.locator('h3:text-is("Voice") + table tr').filter({ hasText: /\b(hold|talk|speak)\b/i });
    const keys = availableShortcut((await voice.allInnerTexts()).join("\n"));
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 5_000 });
    expect(await hold(page, keys)).toEqual({ microphone: true, typed: "" });
  } finally {
    await close();
  }
}, 30_000);
