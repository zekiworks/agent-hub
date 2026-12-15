// On a narrow phone or a strongly zoomed window, every control in the message box stays inside the box's frame and
// on the screen.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** The message box's frame (the bordered box around the draft) and where its visible controls sit. */
async function measure(page: Page) {
  return page.getByRole("textbox", { name: "Message" }).evaluate((draft) => {
    let frame = draft.parentElement!;
    for (; frame.parentElement; frame = frame.parentElement) {
      const s = getComputedStyle(frame);
      if (parseFloat(s.borderLeftWidth) > 0 && parseFloat(s.borderRightWidth) > 0) break;
    }
    const box = frame.getBoundingClientRect();
    const viewport = document.documentElement.clientWidth;
    const controls = [...frame.querySelectorAll<HTMLElement>("button, select, input:not([type=hidden])")]
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ el, r }) => r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden")
      .map(({ el, r }) => ({
        name: el.getAttribute("aria-label") || el.title || el.textContent?.trim() || el.tagName,
        insideBox: r.left >= box.left - 1 && r.right <= box.right + 1,
        onScreen: r.left >= -1 && r.right <= viewport + 1,
      }));
    return {
      controls,
      boxOnScreen: box.left >= -1 && box.right <= viewport + 1,
      pageScrollsSideways: document.documentElement.scrollWidth > viewport,
    };
  });
}

// A 280 px phone (the narrowest in use), and a 1280 × 800 window zoomed to 500 % (256 × 160 CSS px).
for (const [label, view] of [
  ["a 280 px phone", { width: 280, height: 653, phone: true }],
  ["a desktop window zoomed to 500 %", { width: 256, height: 160 }],
] as const) {
  browserTest(`message box controls stay inside the box on ${label}_case067`, async () => {
    const { page, context, errors } = await openSite(hub, { ...view, hash: "#/c/all" });
    try {
      const draft = page.getByRole("textbox", { name: "Message" });
      await draft.waitFor();
      await page.getByRole("button", { name: "Attach files" }).waitFor();
      await draft.fill("Hello");
      const m = await measure(page);
      // The box holds its controls (at least Attach files), and none of them crosses its frame or the screen edge.
      expect(m.controls.map((c) => c.name)).toContain("Attach files");
      for (const c of m.controls) expect(c).toEqual({ name: c.name, insideBox: true, onScreen: true });
      expect(m.boxOnScreen).toBe(true);
      expect(m.pageScrollsSideways).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
}
