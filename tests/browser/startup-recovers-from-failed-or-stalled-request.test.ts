// A phone user can reach a working conversation after a startup fault, either automatically or via an in-app retry.
import { afterAll, beforeAll, expect } from "bun:test";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "dana"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

for (const fault of ["fails", "stalls"] as const) {
  browserTest(`can read and reply when the first startup request ${fault}_case204`, async () => {
    const question = `Are you online after the request ${fault}?`;
    const { conversation } = await post(hub, "/api/messages", "dana", { from: "dana", to: "@carol", text: question });
    const context = await (await browser()).newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      // Seed once: a retry that reloads the page must preserve the session itself.
      storageState: {
        cookies: [],
        origins: [{ origin: hub.url, localStorage: [
          { name: "agent-bus.session", value: hub.session("carol")! },
          { name: "agent-bus.profile", value: "carol" },
        ] }],
      },
    });
    try {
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
      // Never reload from the test: an instruction to reload without a usable control leaves the phone user stuck.
      const name = /\b(retry|reload|refresh|reconnect|restart|try again|try once more)\b/i;
      const retry = page.getByRole("button", { name }).or(page.getByRole("link", { name })).filter({ visible: true }).first();
      const dm = page.getByRole("button", { name: /\bdana\b/i }).filter({ visible: true }).first();
      await dm.or(retry).first().waitFor({ state: "visible", timeout: 25_000 });
      expect(faulted).toBe(true);
      // Auto-recovery may remove the control mid-tap. The conversation must still work.
      if (await retry.isVisible()) {
        try {
          await retry.tap({ timeout: 2_000 });
        } catch (error) {
          if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
        }
      }

      await dm.tap({ timeout: 10_000 });
      await page.getByText(question, { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
      const answer = `Back online after the request ${fault}.`;
      await page.getByRole("textbox", { name: /^Message\b/i }).fill(answer, { timeout: 5_000 });
      await page.getByRole("button", { name: "Send", exact: true }).tap({ timeout: 5_000 });
      await page.getByText(answer, { exact: true }).waitFor({ state: "visible", timeout: 5_000 });

      // A cached profile or local echo isn't enough: Dana must receive Carol's authenticated reply in this DM.
      const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(conversation.id)}/messages`, {
        headers: hub.as("dana"),
      });
      expect(res.ok).toBe(true);
      const { messages } = await res.json() as { messages: { from: string; text: string }[] };
      expect(messages.some((m) => m.from === "carol" && m.text === answer)).toBe(true);
    } finally {
      await context.close();
    }
  }, 45_000);
}
