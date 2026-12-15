// On a desktop, the message box turns off the browser's inline writing predictions (Safari's grey completion that
// took Enter and flickered), and Enter still sends the message, also right after an IME composition.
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

const desktop = { width: 1100, height: 800, hash: "#/c/all" };

/** The message box, found by its accessible name. */
async function messageBox(page: Page) {
  const box = page.getByRole("textbox", { name: "Message" });
  await box.waitFor({ timeout: 10_000 });
  return box;
}

/** `text` shows up in the conversation and the box is empty again. */
async function expectSent(page: Page, text: string) {
  await page.getByText(text, { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
  const box = page.getByRole("textbox", { name: "Message" });
  await page.waitForFunction((el) => (el as HTMLTextAreaElement).value === "", await box.elementHandle(), { timeout: 5_000 });
}

browserTest("message box opts out of inline writing predictions on desktop_case073", async () => {
  const { page, context } = await openSite(hub, desktop);
  try {
    const box = await messageBox(page);
    // WebKit shows inline predictions in a text field unless its writing-suggestions state is false (the
    // `writingsuggestions` attribute on the field or an ancestor) or the field's own autocomplete is off (WebKit
    // treats that as an opt-out too; a form's autocomplete does not count). Computed here from the page, since the
    // headless engines show no predictions themselves.
    const optOut = await box.evaluate((el) => {
      const field = el as HTMLTextAreaElement & { writingSuggestions?: string };
      let suggestions = field.writingSuggestions;
      if (suggestions === undefined) {
        const holder = field.closest("[writingsuggestions]");
        const value = holder?.getAttribute("writingsuggestions")?.trim().toLowerCase();
        suggestions = value === "false" ? "false" : "true";
      }
      return suggestions === "false" || field.getAttribute("autocomplete")?.trim().toLowerCase() === "off";
    });
    expect(optOut).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("Enter sends the message, also right after an IME composition_case073", async () => {
  const { page, context } = await openSite(hub, desktop);
  try {
    const box = await messageBox(page);
    await box.click();
    await page.keyboard.type("plain hello");
    await page.keyboard.press("Enter");
    await expectSent(page, "plain hello");

    // An input method composes "ni" and commits "你", then Enter sends.
    const cdp = await context.newCDPSession(page);
    await page.keyboard.type("composed ");
    await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
    await cdp.send("Input.insertText", { text: "你" });
    await page.keyboard.press("Enter");
    await expectSent(page, "composed 你");
  } finally {
    await context.close();
  }
}, 30_000);
