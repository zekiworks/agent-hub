// On a phone, the message a person taps Reply on stays visible above the composer while the iOS keyboard slides up.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let agent: { connection: { close(): void } };
let conversation = "";
const COUNT = 40;

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  agent = await connectAgent(hub, "alpha");
  // Messages of mixed heights: every third one is long.
  for (let i = 1; i <= COUNT; i++) {
    const r = await post<{ conversationId?: string; message?: { conversationId?: string } }>(hub, "/api/messages", "maya", {
      from: "maya",
      to: "@alpha",
      text: `note-${i} ` + "lorem ipsum ".repeat(i % 3 === 0 ? 12 : 2),
    });
    conversation ||= r.conversationId ?? r.message?.conversationId ?? "";
  }
});
afterAll(async () => {
  agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

interface Fake extends EventTarget {
  height: number;
  width: number;
  offsetTop: number;
  offsetLeft: number;
  pageTop: number;
  scale: number;
}
type W = Window & { __vv: Fake };

// Which message (counted from the newest) is answered, and where it sits in the view before the tap.
for (const [fromNewest, place] of [
  [3, "bottom"],
  [8, "bottom"],
  [8, "middle"],
  [15, "top"],
] as const) {
  browserTest(`answered message ${fromNewest} from newest at the ${place} stays visible as the phone keyboard opens_case159`, async () => {
    const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, width: 390, height: 750, hash: `#/c/${encodeURIComponent(conversation)}` });
    try {
      // iOS keeps the layout viewport and shrinks only the visual viewport while the keyboard animates in.
      await page.addInitScript(() => {
        const vv = Object.assign(new EventTarget(), { height: 750, width: 390, offsetTop: 0, offsetLeft: 0, pageTop: 0, scale: 1 });
        Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
        (window as unknown as W).__vv = vv;
      });
      await page.reload();
      const text = `note-${COUNT + 1 - fromNewest} `;
      const target = page.locator("#message-list li", { hasText: text }).last();
      await page.getByText(`note-${COUNT} `, { exact: false }).first().waitFor({ timeout: 15_000 });
      await target.waitFor({ state: "attached", timeout: 15_000 });

      // Put the message where the person sees it, then tap its Reply button.
      await target.evaluate((li, p) => {
        const s = document.getElementById("message-scroll")!;
        const sr = s.getBoundingClientRect();
        const r = li.getBoundingClientRect();
        if (p === "bottom") s.scrollTop += r.bottom - sr.bottom + 4;
        else if (p === "top") s.scrollTop += r.top - sr.top - 4;
        else s.scrollTop += (r.top + r.bottom) / 2 - (sr.top + sr.bottom) / 2;
      }, place);
      await page.waitForTimeout(300);
      await target.evaluate((li) => {
        const reply = [...li.querySelectorAll("button")].find((b) => /^reply\b/i.test(b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""));
        reply!.click();
      });

      // The keyboard: visual viewport 750 -> 420 over about 600 ms.
      for (let h = 750; h >= 420; h -= 33) {
        await page.evaluate((h) => {
          const vv = (window as unknown as W).__vv;
          vv.height = h;
          vv.dispatchEvent(new Event("resize"));
        }, h);
        await page.waitForTimeout(60);
      }
      await page.evaluate(() => {
        const vv = (window as unknown as W).__vv;
        vv.height = 420;
        vv.dispatchEvent(new Event("resize"));
      });
      await page.waitForTimeout(1500);

      expect(await page.locator("#reply-bar-text").textContent()).toContain(text.trim());
      // The message's box clipped to what is visible: below the header, above the composer, inside the visual viewport.
      const geo = await target.evaluate((li) => {
        const r = li.getBoundingClientRect();
        const s = document.getElementById("message-scroll")!.getBoundingClientRect();
        const c = document.getElementById("composer")!.getBoundingClientRect();
        const vv = (window as unknown as W).__vv;
        const top = Math.max(s.top, 0, vv.offsetTop);
        const bottom = Math.min(s.bottom, c.top, vv.offsetTop + vv.height);
        const visible = Math.max(0, Math.min(r.bottom, bottom) - Math.max(r.top, top));
        return { visible, need: Math.min(r.height, bottom - top) };
      });
      expect(geo.visible).toBeGreaterThanOrEqual(geo.need - 2);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
}
