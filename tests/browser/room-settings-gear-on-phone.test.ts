// On a phone, an open room shows its settings gear beside the room name, and tapping it opens the room's settings.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let room = "";
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dan"] });
  const sent = await post<{ conversationId?: string; message?: { conversationId?: string } }>(hub, "/api/messages", "carol", { from: "carol", to: "#garden", text: "hello garden" });
  room = sent.conversationId ?? sent.message?.conversationId ?? "garden";
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("room settings gear is visible and opens the settings on a phone_case181", async () => {
  const { page, context } = await openSite(hub, { phone: true, width: 390, height: 750, hash: `#/c/${room}` });
  try {
    await page.getByText("hello garden").first().waitFor({ state: "visible", timeout: 10_000 });
    const gear = page.getByRole("button", { name: /settings/i }).first();
    await gear.waitFor({ state: "visible", timeout: 5_000 });
    const box = (await gear.boundingBox())!;
    expect(box.width).toBeGreaterThan(0);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y).toBeGreaterThanOrEqual(0);
    await gear.tap();
    await page.getByRole("dialog").first().waitFor({ state: "visible", timeout: 5_000 });
  } finally {
    await context.close();
  }
}, 30_000);
