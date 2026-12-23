// Live given on the Hub's machine (Ümit #33597, Codex #33811): a person signed in before their machine's first agent
// joins watches its Live as it joins; taken back, the page says Live is private; given again, it shows Live again,
// all without a reload.
import { afterAll, beforeAll, expect } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { BusConnection } from "../../packages/client/src/connection";
import { setLiveGrant } from "../../packages/server/src/auth";
import { tokenHash } from "../../packages/server/src/context";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const token = `live-grant-${crypto.randomUUID()}`;
let agent: BusConnection | undefined;

beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
  hub.approveAgent(token);
});
afterAll(async () => {
  agent?.close();
  await closeBrowser();
  await hub.stop();
});

/** Gives carol (on) or takes back (off) the Live of every agent of the test machine, as `agent-hub live` does. */
function machineGrant(on: boolean): void {
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  setLiveGrant(db, "carol", "machine", tokenHash(token), on);
  db.close();
}

browserTest("a machine's Live: shown as its first agent joins, refused when taken back, shown again when given again", async () => {
  machineGrant(true);
  const { page, context, errors } = await openSite(hub, { width: 1280 });
  try {
    await page.getByText("#all", { exact: true }).first().waitFor({ timeout: 10_000 });
    // The machine's first agent joins after the page loaded; it shows its prompt to whoever watches.
    agent = await new Promise<BusConnection>((resolve) => {
      const connection: BusConnection = new BusConnection({
        url: hub.url,
        host: "h",
        harness: "test",
        name: "shop",
        token,
        onDeliver: async () => {},
        onJoined: () => resolve(connection),
        onWatch: (on: boolean) => {
          if (on) connection.sendActivity([{ id: "u1", at: Date.now(), kind: "user", text: "Fix the coupon bug" }], true);
        },
      } as never);
      connection.connect();
    });
    // In the list first: a page sent to an agent it has not heard of yet has no Workspace for it (CI, a1285e7).
    await page.locator(".side-item-title", { hasText: "shop" }).first().waitFor({ timeout: 10_000 });
    await page.evaluate(() => (location.hash = "#/to/shop"));
    await page.getByText("Workspace").first().click();
    await page.getByText("Live", { exact: true }).last().click();
    const pane = page.locator(".live-pane");
    await pane.getByText("Fix the coupon bug").waitFor({ timeout: 10_000 });

    machineGrant(false);
    await pane.getByText("@shop's Live is private to it.", { exact: false }).waitFor({ timeout: 10_000 });
    expect(await pane.getByText("Fix the coupon bug").count()).toBe(0);

    machineGrant(true);
    await pane.getByText("Fix the coupon bug").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
