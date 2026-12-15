// Clicking a message in the Workspace's Pinned list shows that message, whole, in the panel where it was clicked.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const FIRST = "Release plan for the pinned check";
const LAST = "Signed off: tail line of the pinned plan";

let hub: TestHub;
let conv = "";
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "ali"] });
  const warm = await post(hub, "/api/messages", "maya", { from: "maya", to: "ali", text: "warm-up" });
  conv = warm.message?.conversationId ?? warm.conversationId;
  const text = [FIRST, ...Array.from({ length: 12 }, (_, i) => `step ${i + 1} of the plan`), LAST].join("\n");
  const long = await post(hub, "/api/messages", "maya", { from: "maya", conversationId: conv, text });
  const seq = long.message?.seq ?? long.seq;
  for (let i = 0; i < 60; i++) await post(hub, "/api/messages", "maya", { from: "maya", conversationId: conv, text: `filler ${i}\nmore\nmore` });
  // Two pins, so the header pin opens the Pinned list.
  for (const s of [seq, seq + 5]) await post(hub, `/api/conversations/${encodeURIComponent(conv)}/pinned`, "maya", { from: "maya", seq: s, pinned: true });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Whether the pane is on screen, and whether some visible element inside it shows `text`. */
function look(page: Page, text: string) {
  return page.evaluate((text) => {
    const onScreen = (e: Element) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth && (e as HTMLElement).checkVisibility?.() !== false;
    };
    const pane = document.getElementById("pane");
    const shown = !!pane && onScreen(pane);
    const walker = document.createTreeWalker(pane ?? document.createElement("div"), NodeFilter.SHOW_TEXT);
    let visible = false;
    for (let n = walker.nextNode(); n && !visible; n = walker.nextNode()) {
      const at = n.textContent?.indexOf(text) ?? -1;
      if (at < 0 || !onScreen(n.parentElement!)) continue;
      // A person scrolls the panel to read on; scrolling cannot reveal text a clamped preview cuts off.
      n.parentElement!.scrollIntoView({ block: "nearest" });
      const range = document.createRange();
      range.setStart(n, at);
      range.setEnd(n, at + text.length);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      // Only text really drawn counts: a clamped or scrolled preview leaves it outside a clipping ancestor's box.
      const inside = (r: DOMRect) => {
        if (!(r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth)) return false;
        for (let e: Element | null = n!.parentElement; e && e !== document.body; e = e.parentElement) {
          if (getComputedStyle(e).overflow === "visible") continue;
          const b = e.getBoundingClientRect();
          if (r.top < b.top - 1 || r.bottom > b.bottom + 1 || r.left < b.left - 1 || r.right > b.right + 1) return false;
        }
        return true;
      };
      visible = rects.length > 0 && rects.every(inside);
    }
    return { shown, visible };
  }, text);
}

for (const width of [1400, 900, 390]) {
  browserTest(`opening a pinned message shows it whole in the panel at ${width} px_case124`, async () => {
    const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(conv)}`, width, height: 800 });
    try {
      await page.getByText("filler 59").first().waitFor({ state: "visible", timeout: 10_000 });
      // The header pin opens the Pinned list; where the header is too narrow it sits in the conversation's title menu.
      const pin = page.getByRole("button", { name: /^Pinned here/ });
      if (await pin.isVisible()) await pin.click({ timeout: 5_000 });
      else {
        await page.locator("#conv-title").click({ timeout: 5_000 });
        await page.getByText("Pinned messages and checklist").click({ timeout: 5_000 });
      }
      const entry = page.locator("#pane").getByText(FIRST).first();
      await entry.waitFor({ state: "visible", timeout: 5_000 });
      expect(await look(page, LAST)).toEqual({ shown: true, visible: false });
      await entry.click({ timeout: 5_000 });
      await page.waitForTimeout(1_500);
      expect(await look(page, LAST)).toEqual({ shown: true, visible: true });
    } finally {
      await context.close();
    }
  }, 30_000);
}
