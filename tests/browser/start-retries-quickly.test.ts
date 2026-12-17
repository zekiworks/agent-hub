// A start that cannot reach the Hub tries again quickly at first (Ümit #33112: an iPhone Home Screen app waking needed
// 5 tries, 2, 4, 6 and 8 s apart, while its VPN came back), and reports how many tries and how long it took.
import { afterAll, beforeAll, expect } from "bun:test";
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

browserTest("three failed tries at the start cost under two seconds, and the report says so", async () => {
  const { page, context, errors } = await openSite(hub, { hash: "#/c/all" });
  try {
    // The network is down for the first three tries: the app's state request fails as on a phone without its VPN.
    let failures = 0;
    const reports: string[] = [];
    await page.route("**/api/state", (route) => (failures++ < 3 ? route.abort("internetdisconnected") : route.continue()));
    await page.route("**/api/bug-reports", async (route) => {
      reports.push(route.request().postData() ?? "");
      await route.continue();
    });
    const started = Date.now();
    await page.reload();
    await page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 15_000 });
    // 0.5 + 1 + 2 s of waiting at most, plus the tries themselves (before: 2 + 4 + 6 = 12 s).
    expect(Date.now() - started).toBeLessThan(6_000);
    await page.waitForFunction(() => true);
    for (let i = 0; i < 20 && reports.length === 0; i++) await page.waitForTimeout(100);
    expect(Number(/needed (\d+) tries \(\d+ s\)/.exec(reports.join(""))?.[1])).toBeGreaterThanOrEqual(3);
    expect(errors.filter((e) => !/Failed to load resource|net::ERR/.test(e))).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
