// Pasting rich text whose clipboard also carries a picture of it puts the text in the message box and attaches nothing;
// pasting an image alone (a screenshot, "Copy Image") still attaches it.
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

/** A tiny real PNG, the picture a copy from Notes, Mail or a web page carries along with its text. */
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PICTURE = "clipping.png";

interface Clipboard {
  plain?: string;
  html?: string;
}

/**
 * Pastes a clipboard holding `clip`'s text and the picture into carol's message box, as Ctrl/⌘+V does: a paste event
 * with that clipboard, and, unless the page took the paste over, the browser putting the plain text in.
 */
async function paste(page: Page, clip: Clipboard): Promise<void> {
  const box = page.getByRole("textbox", { name: /^Message/ });
  await box.focus();
  await box.evaluate(
    (el: HTMLTextAreaElement, { plain, html, png, name }) => {
      const data = new DataTransfer();
      if (plain !== undefined) data.setData("text/plain", plain);
      if (html !== undefined) data.setData("text/html", html);
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      data.items.add(new File([bytes], name, { type: "image/png" }));
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      if (!event.defaultPrevented && plain) {
        el.setRangeText(plain, el.selectionStart, el.selectionEnd, "end");
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
      }
    },
    { ...clip, png: PNG_BASE64, name: PICTURE },
  );
}

/** What carol sees after the paste: the message box's text and whether the picture sits in the box as an attachment. */
async function seen(page: Page): Promise<{ text: string; attached: boolean }> {
  return {
    text: await page.getByRole("textbox", { name: /^Message/ }).inputValue(),
    attached: await page.getByText(PICTURE, { exact: true }).isVisible(),
  };
}

async function open(): Promise<Page> {
  const { page } = await openSite(hub, { hash: "#/c/all" });
  await page.getByRole("textbox", { name: /^Message/ }).waitFor();
  return page;
}

browserTest("pasting rich text with a picture of it puts the text in the box and attaches nothing_case096", async () => {
  const page = await open();
  await paste(page, { plain: "fixture words", html: "<p>fixture <b>words</b></p>" });
  expect(await seen(page)).toEqual({ text: "fixture words", attached: false });
  await page.context().close();
}, 30_000);

browserTest("pasting a screenshot attaches it_case096", async () => {
  const page = await open();
  await paste(page, {});
  expect(await seen(page)).toEqual({ text: "", attached: true });
  await page.context().close();
}, 30_000);

browserTest("pasting a copied image (its HTML and the picture, no text) attaches it_case096", async () => {
  const page = await open();
  await paste(page, { html: `<img src="https://example.org/${PICTURE}">` });
  expect(await seen(page)).toEqual({ text: "", attached: true });
  await page.context().close();
}, 30_000);

browserTest("addressed iPhone prose pastes once at the cursor while links keep escapes", async () => {
  const page = await open();
  const box = page.getByRole("textbox", { name: /^Message/ });
  for (const [plain, expected] of [
    ["carol:%20we'd%20like%20to%20run%0A1.%20%C3%9Cmit", "carol: we'd like to run\n1. Ümit"],
    ["Carol: normal text with https://example.org/a%20b", "Carol: normal text with https://example.org/a%20b"],
    ["https://example.org/a%20b%20c", "https://example.org/a%20b%20c"],
    ["carol:%20broken%20%FF", "carol:%20broken%20%FF"],
    ["other:%20custom%20url", "other:%20custom%20url"],
  ] as const) {
    await box.fill("@review replace!");
    await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 15));
    await paste(page, { plain });
    expect(await seen(page)).toEqual({ text: "@review " + expected + "!", attached: false });
  }
  await page.context().close();
}, 30_000);

browserTest("iPhone direct insertion without clipboard data restores prose after a mention", async () => {
  const page = await open();
  const box = page.getByRole("textbox", { name: /^Message/ });
  await box.evaluate((el: HTMLTextAreaElement) => {
    el.value = "@codex carol:%20drop%20the%20first%20model.%0AJust%20the%20five.";
    el.setSelectionRange(el.value.length, el.value.length);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: null }));
  });
  expect(await box.inputValue()).toBe("@codex carol: drop the first model.\nJust the five.");
  await page.context().close();
}, 30_000);
