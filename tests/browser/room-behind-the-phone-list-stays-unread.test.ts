// On a phone the list of conversations covers the one last open (#39818): a message there is not read until it is opened,
// through a reconnect and a reload too. It counted as read the moment it came.
import { afterAll, beforeAll, expect } from "bun:test";
import type { WebSocketRoute } from "playwright-core";
import type { StateResponse } from "@agent-bus/protocol";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let helper: BusConnection;
let dm: string;
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  helper = (await connectAgent(hub, "helper")).connection;
  dm = (await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: "@helper", text: "Run the tests", wake: [] })).conversation.id;
});
afterAll(async () => {
  helper.close();
  await closeBrowser();
  await hub.stop();
});

const say = (text: string) => helper.write({ to: "@carol" }, text, { wake: [] });

/** Whether the Hub tells the others that carol saw the DM's newest message. */
async function seen(): Promise<boolean> {
  const { conversations } = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") })).json()) as StateResponse;
  const conv = conversations.find((c) => c.id === dm)!;
  return (conv.seen?.carol ?? 0) >= conv.lastMessageAt;
}

browserTest("a message to the room behind a phone's list stays unread until the room is opened", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${dm}` });
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\/viewer/, (ws) => {
    ws.connectToServer();
    sockets.push(ws);
  });
  await page.reload();
  await page.locator("#message-list").getByText("Run the tests").waitFor({ timeout: 10_000 });
  const list = page.locator(".phone-list");
  const badge = page.locator(".sidebar .badge").filter({ hasText: /^\d+$/ });
  const banner = page.locator(".answer-toast");

  await page.locator("#back-btn").click();
  await list.waitFor();
  await say("All tests pass.");
  await banner.filter({ hasText: "All tests pass." }).waitFor({ timeout: 5_000 });
  expect(await badge.allTextContents()).toEqual(["1"]);
  expect(await seen()).toBe(false);

  // A reconnect, then a reload, both on the list.
  let states = 0;
  page.on("response", (r) => void (r.url().endsWith("/api/state") && states++));
  await sockets.at(-1)!.close();
  for (let i = 0; i < 100 && states < 1; i++) await Bun.sleep(100);
  await page.waitForTimeout(500);
  expect(await badge.allTextContents()).toEqual(["1"]);
  await page.reload();
  await badge.first().waitFor({ timeout: 10_000 });
  await page.waitForTimeout(500);
  expect(await list.count()).toBe(1);
  expect(await badge.allTextContents()).toEqual(["1"]);
  expect(await seen()).toBe(false);

  // Its banner opens it: the list makes way, and it is read.
  await say("And the build is green.");
  await banner.filter({ hasText: "And the build is green." }).waitFor({ timeout: 5_000 });
  await banner.getByText("And the build is green.").tap();
  await page.locator("#message-list").getByText("And the build is green.").waitFor({ timeout: 5_000 });
  expect(await list.count()).toBe(0);
  await page.waitForTimeout(300);
  expect(await seen()).toBe(true);
  await page.locator("#back-btn").click();
  await list.waitFor();
  expect(await badge.count()).toBe(0);

  // So does its row.
  await say("Deployed.");
  await badge.first().waitFor({ timeout: 5_000 });
  // Closing the banner, which covers the row, does not read it.
  await banner.filter({ hasText: "Deployed." }).getByRole("button", { name: "Close this notification" }).tap();
  expect(await seen()).toBe(false);
  await page.locator(".sidebar button:has(.badge)").first().tap();
  await page.locator("#message-list").getByText("Deployed.").waitFor({ timeout: 5_000 });
  await page.waitForTimeout(300);
  expect(await seen()).toBe(true);

  // And a link to a message in it (the morning summary's are such).
  await page.locator("#back-btn").click();
  await list.waitFor();
  const linked = (await say("Rolled back.")).message.seq;
  await banner.filter({ hasText: "Rolled back." }).waitFor({ timeout: 5_000 });
  await page.evaluate((seq) => (location.hash = `#/m/${seq}`), linked);
  await page.locator("#message-list").getByText("Rolled back.").waitFor({ timeout: 5_000 });
  await banner.first().waitFor({ state: "detached", timeout: 5_000 });
  expect(await seen()).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
}, 60_000);

browserTest("behind a Workspace opened from a phone's list the room stays unread, until the Workspace is hidden (Codex #39880)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${dm}` });
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\/viewer/, (ws) => {
    ws.connectToServer();
    sockets.push(ws);
  });
  let states = 0;
  page.on("response", (r) => void (r.url().endsWith("/api/state") && states++));
  await page.reload();
  await page.locator("#message-list").getByText("Run the tests").waitFor({ timeout: 10_000 });
  const list = page.locator(".phone-list");
  const banners = page.locator(".answer-toast");
  const hide: Array<[string, () => Promise<void>]> = [
    ["Esc", () => page.keyboard.press("Escape")],
    ["✕", () => page.locator("#pane-close").evaluate((b) => (b as HTMLButtonElement).click())],
  ];
  for (const [how, press] of hide) {
    await page.locator("#back-btn").click();
    await list.waitFor();
    await say(`Before the inbox, ${how}`);
    await banners.filter({ hasText: `Before the inbox, ${how}` }).waitFor({ timeout: 5_000 });
    // The banner covers part of the list: its button is pressed all the same.
    await page.getByRole("button", { name: /inbox/i }).locator("visible=true").first().evaluate((b) => (b as HTMLButtonElement).click());
    await page.locator("#pane").waitFor({ state: "visible" });
    await say(`In the inbox, ${how}`);
    await banners.filter({ hasText: `In the inbox, ${how}` }).waitFor({ timeout: 5_000 });
    const before = states;
    await sockets.at(-1)!.close();
    for (let i = 0; i < 100 && states === before; i++) await Bun.sleep(100);
    await page.waitForTimeout(500);
    expect([how, await page.locator("#pane").isVisible(), await seen()]).toEqual([how, true, false]);
    // Reloaded, the inbox comes back in front of it (Codex #39895).
    await page.reload();
    await page.locator("#pane").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("#link-status[data-state=live]").waitFor({ state: "attached", timeout: 10_000 });
    // Before the next message, which would hide that the start had read it (Codex #39907).
    await page.waitForTimeout(500);
    expect([how, await seen()]).toEqual([how, false]);
    await say(`After a reload, ${how}`);
    await banners.filter({ hasText: `After a reload, ${how}` }).waitFor({ timeout: 5_000 });
    await page.waitForTimeout(500);
    expect([how, await page.locator("#pane").isVisible(), await seen()]).toEqual([how, true, false]);

    await press();
    await page.locator("#message-list").getByText(`After a reload, ${how}`).waitFor({ timeout: 5_000 });
    await banners.first().waitFor({ state: "detached", timeout: 5_000 });
    expect([how, await seen()]).toEqual([how, true]);
  }
  expect(errors).toEqual([]);
  await context.close();
}, 60_000);

browserTest("a phone reloaded with a Workspace that does not come back shows the room, and it is read (Codex #39895)", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${dm}` });
  await page.locator("#message-list").getByText("Run the tests").waitFor({ timeout: 10_000 });
  await page.locator("#back-btn").click();
  await page.locator(".phone-list").waitFor();
  await page.getByRole("button", { name: /inbox/i }).locator("visible=true").first().evaluate((b) => (b as HTMLButtonElement).click());
  await page.locator("#pane").waitFor({ state: "visible" });
  await say("While the inbox was open");
  await page.locator(".answer-toast").filter({ hasText: "While the inbox was open" }).waitFor({ timeout: 5_000 });
  expect(await seen()).toBe(false);
  await page.addInitScript(() => {
    for (const key of Object.keys(sessionStorage)) if (/workspace/i.test(key)) sessionStorage.removeItem(key);
    for (const key of Object.keys(localStorage)) if (/workspace/i.test(key)) localStorage.removeItem(key);
  });
  await page.reload();
  await page.locator("#message-list").getByText("While the inbox was open").waitFor({ timeout: 10_000 });
  await page.waitForTimeout(500);
  expect(await page.locator("#pane").isVisible()).toBe(false);
  expect(await seen()).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
}, 60_000);
