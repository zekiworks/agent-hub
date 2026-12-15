// When the website's first startup request fails or never answers, the app gets through on its own (no reload)
// instead of staying blank or stuck.
import { afterAll, beforeAll, expect } from "bun:test";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

for (const fault of ["fails", "stalls"] as const) {
  browserTest(`app signs in by itself when the first startup request ${fault}_case204`, async () => {
    const context = await (await browser()).newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const session = hub.session("carol") ?? "";
      await context.addInitScript((s) => {
        if (s) localStorage.setItem("agent-bus.session", s);
        localStorage.setItem("agent-bus.profile", "carol");
      }, session);
      // Only the page's first account request is hit (as when a phone switches network or the Hub restarts).
      let faulted = false;
      await context.route(
        (url) => url.pathname === "/api/auth/state",
        (route) => {
          if (faulted) return route.continue();
          faulted = true;
          if (fault === "fails") return route.abort("failed");
          // stalls: left unanswered
        },
      );
      const page = await context.newPage();
      await page.goto(`${hub.url}/`);
      // Signed in: the top bar shows the account's name. Awaited directly: bun's `expect(promise).resolves` spins a
      // nested event loop that holds back Playwright's already queued browser messages until the promise settles.
      await page.getByText(/^(✓\s*)?carol$/).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 25_000 });
      expect(faulted).toBe(true);
    } finally {
      await context.close();
    }
  }, 30_000);
}
