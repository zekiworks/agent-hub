// A Workspace Home tab a person pinned before the Home page became the status extension's agent tab is still shown.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let statusPage: Bun.Server<undefined>;
let agent: { connection: { close(): void } };
let dm: string;

beforeAll(async () => {
  statusPage = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("<h1>Status</h1>", { headers: { "content-type": "text/html" } }),
  });
  // As `--ext status=<url>,agents=Home`: the status page is each agent's Home tab.
  hub = startHub({
    humans: ["maya"],
    extensions: { status: `http://127.0.0.1:${statusPage.port}` },
    agentTabs: { status: "Home" },
  });
  agent = await connectAgent(hub, "alpha");
  const sent = await post<{ conversationId?: string; message?: { conversationId?: string }; conversation?: string }>(
    hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: "hello" });
  dm = sent.conversationId ?? sent.message?.conversationId ?? sent.conversation ?? "";
  expect(dm).not.toBe("");
});

afterAll(async () => {
  agent?.connection.close();
  await closeBrowser();
  await hub?.stop();
  statusPage?.stop(true);
});

browserTest("pinned Home tab from before the upgrade is still shown_case146", async () => {
  const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}` });
  try {
    // What an older website left in the browser: the Workspace open with a pinned Home tab on the DM with alpha.
    await context.addInitScript((id: string) => {
      if (window.top !== window || sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("agent-bus.paneOpen", "1");
      localStorage.setItem("agent-bus.workspaceTabs",
        JSON.stringify({ tabs: [{ ext: "home", view: { kind: "conversation", id }, pinned: true }], active: 0 }));
    }, dm);
    for (let load = 0; load < 2; load++) {
      await page.reload();
      // The tab strip shows the pinned Home tab about @alpha, and the Workspace shows alpha's status page.
      const tab = page.getByText(/Home.*@alpha/).first();
      await tab.waitFor({ state: "visible", timeout: 10_000 });
      // Still pinned: its pin button offers to unpin it.
      expect(await page.getByRole("button", { name: /^Unpin Home.*@alpha/ }).count()).toBe(1);
      const frame = page.locator(`iframe[src*="/ext/status/"][src*="agent=alpha"]`);
      await frame.first().waitFor({ state: "attached", timeout: 10_000 });
      expect(await frame.count()).toBe(1);
    }
  } finally {
    await context.close();
  }
}, 30_000);
