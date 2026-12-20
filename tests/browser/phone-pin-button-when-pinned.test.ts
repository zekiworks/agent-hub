// On a phone the conversation's header shows the pin, with its count, once something is pinned there (Ümit #36854:
// "no pin icon next to attachment icon, where are the pinned texts?"); with nothing pinned it stays in ⋯ only.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let pinned = "";
let plain = "";
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "ali", "eda"] });
  // A room with a long name, its gear, Files and ⋯ all on the row, as #Bench upgrades in Ümit's screenshot.
  const a = await post(hub, "/api/messages", "maya", { from: "maya", to: "@@bench-upgrades-for-medium-and-big-models", text: "the plan to pin" });
  pinned = a.message.conversationId;
  const second = await post(hub, "/api/messages", "maya", { from: "maya", conversationId: pinned, text: "and its checklist note" });
  for (const seq of [a.message.seq, second.message.seq]) await post(hub, `/api/conversations/${encodeURIComponent(pinned)}/pinned`, "maya", { from: "maya", seq, pinned: true });
  const b = await post(hub, "/api/messages", "maya", { from: "maya", to: "eda", text: "nothing pinned here" });
  plain = b.message.conversationId;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("on a 375 px phone the pin shows between the paperclip and ⋯, with its count, where something is pinned, and opens the pinned list", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 375, hash: `#/c/${encodeURIComponent(pinned)}` });
  try {
    await page.getByText("the plan to pin").first().waitFor({ state: "visible", timeout: 10_000 });
    const pin = page.locator("#checklist-btn");
    await pin.waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.locator("#checklist-count").textContent()).toBe("2");
    // One row: the paperclip, then the pin, then ⋯, nothing overlapping, all inside the screen.
    const [p, clip, more] = await Promise.all([pin.boundingBox(), page.locator("#conv-files-btn").boundingBox(), page.locator("#conv-more-btn").boundingBox()]);
    expect(Math.abs(p!.y + p!.height / 2 - (clip!.y + clip!.height / 2))).toBeLessThan(8);
    expect(Math.abs(p!.y + p!.height / 2 - (more!.y + more!.height / 2))).toBeLessThan(8);
    expect(clip!.x + clip!.width).toBeLessThanOrEqual(p!.x + 0.5);
    expect(p!.x + p!.width).toBeLessThanOrEqual(more!.x + 0.5);
    expect(more!.x + more!.width).toBeLessThanOrEqual(375);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await pin.click({ timeout: 5_000 });
    await page.locator("#pane").getByText("the plan to pin").first().waitFor({ state: "visible", timeout: 5_000 });

    // Where nothing is pinned, no pin in the header.
    const other = await openSite(hub, { human: "maya", phone: true, width: 375, hash: `#/c/${encodeURIComponent(plain)}` });
    try {
      await other.page.getByText("nothing pinned here").first().waitFor({ state: "visible", timeout: 10_000 });
      expect(await other.page.locator("#checklist-btn").isVisible()).toBe(false);
    } finally {
      await other.context.close();
    }
  } finally {
    await context.close();
  }
}, 40_000);
