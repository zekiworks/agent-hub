// Text in a frame has its own Copy in the corner (Ümit #44367): exactly what is in it, over plain http too, where it lies
// over no word that cannot be scrolled from under it.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let room: string;
const MAIL = `Hello Nace team,\n\n  we run a benchmark: ${"https://example.com/a-long-address/".repeat(6)}END\n\n- Right: 504\n\nBest regards`;
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  room = (await post(hub, "/api/messages", "carol", { from: "carol", to: "#mail", text: `**Subject:** hello\n\`\`\`\n${MAIL}\n\`\`\`\nand run\n\`\`\`sh\nls\n\`\`\`\n| a | b |\n|---|---|\n| 1 | 2 |` })).message.conversationId;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const copied = (page: Page) => page.evaluate(() => (window as unknown as { copied?: string }).copied);

for (const phone of [false, true]) {
  browserTest(`each frame's button copies its own text on a ${phone ? "phone" : "computer"}, and hides none of it`, async () => {
    const { page, context, errors } = await openSite(hub, { phone, hash: `#/c/${room}` });
    try {
      // No clipboard for the page, as over plain http: a selected box is copied from.
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
        document.addEventListener("copy", () => ((window as unknown as { copied: string }).copied = (document.activeElement as HTMLTextAreaElement).value));
      });
      const message = page.locator(".msg", { hasText: "Subject:" });
      const buttons = message.getByRole("button", { name: "Copy this text" });
      await buttons.first().waitFor({ timeout: 10_000 });
      expect(await buttons.count()).toBe(2);
      if (process.env.SHOTS) await message.screenshot({ path: `${process.env.SHOTS}/copy-frame-${phone ? "phone" : "computer"}.png` });
      await buttons.first().click();
      await message.getByRole("button", { name: "Copied" }).waitFor({ timeout: 3000 });
      expect(await copied(page)).toBe(MAIL);
      await buttons.last().click();
      await page.waitForFunction(() => (window as unknown as { copied: string }).copied === "ls", undefined, { timeout: 3000 });
      await message.getByRole("button", { name: "Copy this table" }).click();
      await page.waitForFunction(() => (window as unknown as { copied: string }).copied.startsWith("| a | b |"), undefined, { timeout: 3000 });

      // Scrolled to the end of the longest line, its last word is beside the button; and the button is inside the frame.
      const seen = await message.locator(".md-pre-box").first().evaluate((box) => {
        const [pre, button] = [box.querySelector("pre")!, box.querySelector("button")!];
        pre.scrollLeft = pre.scrollWidth;
        const text = pre.querySelector("code")!.firstChild!;
        const range = document.createRange();
        const end = text.textContent!.indexOf("END");
        range.setStart(text, end);
        range.setEnd(text, end + 3);
        const [word, b, frame] = [range.getBoundingClientRect(), button.getBoundingClientRect(), box.getBoundingClientRect()];
        return { beside: word.right <= b.left, inside: b.right <= frame.right && b.bottom <= frame.bottom && b.top >= frame.top, size: b.width };
      });
      expect(seen).toEqual({ beside: true, inside: true, size: phone ? 40 : 30 });
      const low = await message.locator(".md-pre-box").last().evaluate((box) => box.querySelector("button")!.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom);
      expect(low).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}
