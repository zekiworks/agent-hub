// The sidebar's agent count ("12/14 online") stays readable on one line at every sidebar width the website uses.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const agents: { connection: { close(): void } }[] = [];
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  // A few agents online, so the sidebar shows its count; the test then sets the count to a realistic long value.
  for (const name of ["alpha", "beta", "gamma"]) agents.push(await connectAgent(hub, name));
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

// 1280 px gives the widest sidebar, 800 px the narrowest desktop one.
for (const width of [1280, 800]) {
  browserTest(`agent count stays whole on one line at ${width} px_case001`, async () => {
    const { page, context } = await openSite(hub, { width });
    try {
      // The count the sidebar shows, found by what it says, set to a realistic long value.
      const count = page.getByText(/^\d+\/\d+ online$/).first();
      await count.waitFor({ state: "attached", timeout: 10_000 });
      const shape = await count.evaluate((el) => {
        el.textContent = "12/14 online";
        const range = document.createRange();
        range.selectNodeContents(el);
        const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
        return { visible: el.checkVisibility(), lines, clipped: el.scrollWidth > el.clientWidth };
      });
      expect(shape).toEqual({ visible: true, lines: 1, clipped: false });
    } finally {
      await context.close();
    }
  }, 30_000);
}
