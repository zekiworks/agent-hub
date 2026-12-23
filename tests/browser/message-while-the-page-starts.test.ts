// Messages that come while the page starts (#39740) show as any other: their DM in the sidebar, unread, and their banner.
// One between the page's state and its live connection showed nowhere until something else refreshed the page; one that
// came live while the page caught up was taken off again by the older answer (Codex #39751).
import { afterAll, beforeAll, expect } from "bun:test";
import type { WebSocketRoute } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const agents: Record<string, BusConnection> = {};
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  for (const name of ["helper", "builder", "tester"]) agents[name] = (await connectAgent(hub, name)).connection;
});
afterAll(async () => {
  for (const connection of Object.values(agents)) connection.close();
  await closeBrowser();
  await hub.stop();
});

const tell = (from: string, text: string) => agents[from]!.write({ to: "@carol" }, text, { wake: [] });

browserTest("messages that come while the page starts, catches up and counts get their banners and unread DMs", async () => {
  // Not the first visit, where all there is counts as read.
  const { page, context, errors } = await openSite(hub);
  await page.getByText(/helper/).first().waitFor({ timeout: 10_000 });
  const banner = (text: string) => page.locator(".answer-toast").filter({ hasText: text });
  const badges = page.locator(".badge", { hasText: /^1$/ });

  let states = 0;
  await page.route("**/api/state", async (route) => {
    const n = ++states;
    const answer = await route.fetch();
    // Between the first state and the connection.
    if (n === 1) await tell("helper", "The build is green.");
    // Live, while the page catches up: the answer held here does not know its DM.
    if (n === 2) {
      await tell("builder", "The image is pushed.");
      await banner("The image is pushed.").waitFor({ timeout: 10_000 });
    }
    await route.fulfill({ response: answer });
  });
  await page.reload();
  await banner("The build is green.").waitFor({ timeout: 10_000 });
  await badges.nth(1).waitFor({ timeout: 5_000 });
  await page.waitForTimeout(500);
  expect(await badges.count()).toBe(2);
  expect(await banner("The build is green.").count()).toBe(1);
  expect(await banner("The image is pushed.").count()).toBe(1);

  // Loaded again with nothing in between: one state, no catching up. A message that comes while the unread ones are
  // counted stays counted.
  const before = states;
  let held = false;
  await page.route(/\/conversations\/(?!all\/)[^/]+\/messages\?limit=/, async (route) => {
    const answer = await route.fetch();
    if (!held) {
      held = true;
      await page.locator("[data-state=live]").first().waitFor({ timeout: 10_000 });
      await tell("tester", "All tests pass.");
      await banner("All tests pass.").waitFor({ timeout: 10_000 });
    }
    await route.fulfill({ response: answer });
  });
  await page.reload();
  await badges.nth(2).waitFor({ timeout: 10_000 });
  await page.waitForTimeout(500);
  expect(held).toBe(true);
  expect(await badges.count()).toBe(3);
  expect(states).toBe(before + 1);
  expect(errors).toEqual([]);
  await context.close();
}, 60_000);

browserTest("a phone on the list of conversations stays on it when the page catches up, at the start and after a reconnect", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true });
  await page.locator(".phone-list").waitFor({ timeout: 10_000 });
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\/viewer/, (ws) => {
    ws.connectToServer();
    sockets.push(ws);
  });
  let states = 0;
  await page.route("**/api/state", async (route) => {
    const answer = await route.fetch();
    if (++states === 1) await tell("helper", "The deploy is done.");
    await route.fulfill({ response: answer });
  });
  await page.reload();
  await page.locator(".answer-toast").filter({ hasText: "The deploy is done." }).waitFor({ timeout: 10_000 });
  expect(states).toBe(2);
  expect(await page.locator(".phone-list").count()).toBe(1);

  await sockets.at(-1)!.close();
  for (let i = 0; i < 100 && states < 3; i++) await Bun.sleep(100);
  await page.waitForTimeout(500);
  expect(states).toBe(3);
  expect(await page.locator(".phone-list").count()).toBe(1);
  expect(errors).toEqual([]);
  await context.close();
}, 60_000);
