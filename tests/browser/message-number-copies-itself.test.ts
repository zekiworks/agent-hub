// A message's visible number (#N) is the one control that copies that number: clicking it puts "#N" on the clipboard.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let notes: string;
let seq: number;
const TEXT = "A message whose number gets copied";

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  const r = await post<{ conversation?: { id: string }; message?: { conversationId: string; seq: number }; conversationId?: string; seq?: number }>(
    hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: TEXT },
  );
  notes = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;
  seq = (r.message?.seq ?? r.seq)!;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

for (const phone of [false, true]) {
  browserTest(`clicking the message's #number copies it, and it is the only copy-number control${phone ? " on a phone" : ""}_case175`, async () => {
    const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(notes)}`, phone, width: phone ? 390 : 1280, height: 800 });
    try {
      const value = `#${seq}`;
      await page.getByText(TEXT, { exact: true }).waitFor({ timeout: 10_000 });
      await page.evaluate(() => {
        const copied: string[] = [];
        Object.assign(window, { __copied: copied });
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: (t: string) => (copied.push(t), Promise.resolve()) },
        });
      });
      // Every button on the page (shown or tucked in a tray) that offers to copy this message's number.
      const copyNumber = await page.evaluate((v) => {
        const re = new RegExp(`copy.{0,20}(${v}|number)|${v}.{0,20}copy`, "i");
        return [...document.querySelectorAll("button")].filter((b) =>
          re.test(`${b.textContent ?? ""} ${b.title} ${b.getAttribute("aria-label") ?? ""}`)).length;
      }, value);
      expect(copyNumber).toBe(1);
      // The number a person sees on the message, clicked.
      await page.getByText(value, { exact: true }).first().click({ timeout: 5000 });
      await page.waitForFunction(() => (window as unknown as { __copied: string[] }).__copied.length > 0, null, { timeout: 5000 });
      expect(await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied[0])).toBe(value);
    } finally {
      await context.close();
    }
  }, 30_000);
}
