// A page whose app.js never arrives (Can #33392: Ümit's Mac stayed blank, the report said nothing more) reports what
// became of the script, and tries once more on its own; the second try starts the app.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["umit"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("a blank page whose app.js stalls says so in its report and reloads once, which starts the app", async () => {
  const { page, context } = await openSite(hub, { human: "umit", hash: "#/c/all" });
  try {
    await page.waitForFunction(() => (window as { agentHubStarted?: boolean }).agentHubStarted === true, undefined, { timeout: 10_000 });
    const reports: Array<{ text: string; stack?: string }> = [];
    await context.route("**/api/bug-reports", async (route) => {
      reports.push(JSON.parse(route.request().postData() ?? "{}"));
      await route.fulfill({ json: { sent: true } });
    });
    // The next load's app.js never answers; the one after gets it.
    let stalls = 1;
    await context.route("**/app.js", async (route) => {
      if (stalls-- > 0) return; // left hanging
      await route.continue();
    });
    await page.reload();
    await page.waitForFunction(() => (window as { agentHubStarted?: boolean }).agentHubStarted === true, undefined, { timeout: 40_000 });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.text).toBe("The page stayed blank: the app had not drawn anything 20 s after it opened.");
    expect(reports[0]!.stack).toMatch(/^app\.js: neither loaded nor failed yet; not in the page's resource timing .*\nonline: true; service worker: /);
  } finally {
    await context.close();
  }
}, 60_000);
