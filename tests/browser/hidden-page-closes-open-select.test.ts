// When the page is backgrounded while a dropdown (select) is open, the dropdown lets go so the app isn't left frozen;
// it keeps the choice, stays open while the page is visible, and other fields keep their focus.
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

// Headless Chromium never hides a tab, so the page's visibility is made switchable for the test.
async function openWithSwitchableVisibility() {
  const opened = await openSite(hub, { hash: "#/c/all" });
  await opened.page.evaluate(() => {
    const w = window as unknown as { __hidden: boolean };
    w.__hidden = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (w.__hidden ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => w.__hidden });
  });
  return opened;
}

function setVisibility(page: Page, hidden: boolean): Promise<void> {
  return page.evaluate((h) => {
    (window as unknown as { __hidden: boolean }).__hidden = h;
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

const focusedTag = (page: Page) => page.evaluate(() => document.activeElement?.tagName ?? "");

browserTest("backgrounding the page releases an open select and keeps its choice_case264", async () => {
  const { page, context, errors } = await openWithSwitchableVisibility();
  try {
    // Tools → Stats shows a period dropdown.
    await page.getByRole("button", { name: "Tools" }).click({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: "Stats" }).click({ timeout: 5_000 });
    const select = page.getByRole("combobox", { name: "Period" });
    await select.waitFor({ state: "visible", timeout: 5_000 });
    await select.selectOption({ label: "last 30 days" });
    await select.focus();
    const value = await select.inputValue();
    expect(await focusedTag(page)).toBe("SELECT");

    await setVisibility(page, false);
    expect(await focusedTag(page)).toBe("SELECT");

    await setVisibility(page, true);
    expect(await focusedTag(page)).not.toBe("SELECT");
    expect(await select.inputValue()).toBe(value);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("backgrounding the page leaves a text field focused_case264", async () => {
  const { page, context } = await openWithSwitchableVisibility();
  try {
    const box = page.locator("textarea:visible").first();
    await box.waitFor({ state: "visible", timeout: 10_000 });
    await box.focus();
    await setVisibility(page, true);
    expect(await focusedTag(page)).toBe("TEXTAREA");
  } finally {
    await context.close();
  }
}, 30_000);
