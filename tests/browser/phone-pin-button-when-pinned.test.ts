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
  const a = await post(hub, "/api/messages", "maya", { from: "maya", to: "ali", text: "the plan to pin" });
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

browserTest("on a phone the pin shows beside the paperclip, with its count, where something is pinned, and opens the pinned list", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${encodeURIComponent(pinned)}` });
  try {
    await page.getByText("the plan to pin").first().waitFor({ state: "visible", timeout: 10_000 });
    const pin = page.locator("#checklist-btn");
    await pin.waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.locator("#checklist-count").textContent()).toBe("2");
    // Beside the paperclip, on the same row.
    const [p, clip] = await Promise.all([pin.boundingBox(), page.locator("#conv-files-btn").boundingBox()]);
    expect(Math.abs(p!.y - clip!.y)).toBeLessThan(8);
    expect(p!.x).toBeGreaterThan(clip!.x);
    await pin.click({ timeout: 5_000 });
    await page.locator("#pane").getByText("the plan to pin").first().waitFor({ state: "visible", timeout: 5_000 });

    // Where nothing is pinned, no pin in the header.
    const other = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${encodeURIComponent(plain)}` });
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
