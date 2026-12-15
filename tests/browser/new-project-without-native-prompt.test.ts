// "+ Project" asks for the name in the page's own dialog (works where window.prompt/alert are unavailable, e.g. a
// Home Screen app), asks again with the reason after an invalid name, and opens the project for a valid one.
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

// Native dialog calls the page made, recorded by the stand-ins below.
declare global {
  interface Window {
    __native: string[];
  }
}

const nativeCalls = (page: Page) => page.evaluate(() => window.__native);

browserTest("+ Project asks for the name in the page, not a native prompt_case263", async () => {
  const { page, context } = await openSite(hub);
  try {
    // A browser without native dialogs: prompt() gives nothing back; every call is recorded.
    await page.evaluate(() => {
      const w = window;
      w.__native = [];
      window.prompt = (...a: unknown[]) => (w.__native.push(`prompt ${JSON.stringify(a)}`), null);
      window.alert = (...a: unknown[]) => void w.__native.push(`alert ${JSON.stringify(a)}`);
      window.confirm = (...a: unknown[]) => (w.__native.push(`confirm ${JSON.stringify(a)}`), false);
    });
    const button = page.getByRole("button", { name: /^\+\s*Project$/ });
    await button.waitFor({ state: "visible", timeout: 10_000 });
    await button.click();

    const dialog = page.getByRole("dialog").filter({ has: page.getByRole("textbox") });
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    expect(await nativeCalls(page)).toEqual([]);

    // An invalid name: nothing opens, the dialog asks again and names what was wrong.
    const hashBefore = await page.evaluate(() => location.hash);
    await dialog.getByRole("textbox").fill("Bad Name!");
    await dialog.getByRole("textbox").press("Enter");
    await dialog.filter({ hasText: /bad name/i }).waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.evaluate(() => location.hash)).toBe(hashBefore);

    // A valid name opens the project.
    await dialog.getByRole("textbox").fill("launch");
    await dialog.getByRole("button", { name: /create|ok|start/i }).click();
    await page.waitForFunction(() => decodeURIComponent(location.hash).includes("launch"), undefined, { timeout: 5_000 });
    expect(await dialog.isVisible()).toBe(false);
    expect(await nativeCalls(page)).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
