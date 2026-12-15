// The Home Screen app, reopened at its start address, shows the conversation the person was last in.
import { afterAll, beforeAll, expect } from "bun:test";
import type { BrowserContext, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@@launch-plan", text: "launch notes" });
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@@budget-review", text: "budget notes" });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Launches the app again: a new page in the same profile, at the app's start address. */
async function launch(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${hub.url}/`);
  await page.waitForFunction(() => (document.querySelector("#conv-title")?.textContent ?? "").trim() !== "", null, { timeout: 10_000 });
  return page;
}

async function goTo(page: Page, name: string): Promise<void> {
  await page.locator("aside").getByText(name).first().click();
  await page.waitForFunction((n) => (document.querySelector("#conv-title")?.textContent ?? "").includes(n), name, { timeout: 5_000 });
}

/** What the reopened app settles on (it may move to the last place shortly after the first title appears). */
async function settled(page: Page, name: string): Promise<string> {
  try {
    await page.waitForFunction((n) => (document.querySelector("#conv-title")?.textContent ?? "").includes(n), name, { timeout: 3_000 });
  } catch {}
  return (await page.locator("#conv-title").textContent()) ?? "";
}

browserTest("reopened Home Screen app shows the last conversation_case247", async () => {
  const { page: first, context } = await openSite(hub, { human: "maya", width: 1280, height: 800 });
  try {
    // Run as an installed Home Screen app (iOS and the display-mode media query both report it).
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
      const original = window.matchMedia.bind(window);
      window.matchMedia = (query: string) => {
        const result = original(query);
        if (!/display-mode:\s*standalone/.test(query)) return result;
        return Object.defineProperty(result, "matches", { value: true });
      };
    });
    await first.close();

    let page = await launch(context);
    await goTo(page, "launch-plan");
    await page.close();

    page = await launch(context);
    expect(await settled(page, "launch-plan")).toContain("launch-plan");
    await goTo(page, "budget-review");
    await page.close();

    page = await launch(context);
    expect(await settled(page, "budget-review")).toContain("budget-review");
    await page.close();
  } finally {
    await context.close();
  }
}, 30_000);
