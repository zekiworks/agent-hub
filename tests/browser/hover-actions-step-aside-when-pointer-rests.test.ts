// Hover actions must stay usable without obscuring message text or intercepting links at rest.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const LINK = "https://example.com/" + "a-very-long-link-that-runs-to-the-end-of-the-line-".repeat(5);
const TEXT = "Please read the notes about the upcoming release. ".repeat(5).trim();
const PRIMARY = /^(Copy the whole message|Mark this message as read|Reply to whole message|More buttons for message #\d+)$/;

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dave"] });
  // Consecutive messages have no intervening sender header: both first lines run under the old toolbar.
  for (const text of ["Here are the notes:", LINK, TEXT]) {
    await post(hub, "/api/messages", "dave", { from: "dave", conversationId: "all", text });
  }
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Check every primary action, including ones to the right of the first button. */
async function expectUsable(actions: Locator) {
  const usable = await actions.evaluateAll((buttons) => buttons.map((button) => {
    const r = button.getBoundingClientRect();
    return button.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      !button.matches(":disabled") && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }));
  expect(usable).toEqual([true, true, true, true]);
}

/** Use actual laid-out text fragments, not the bounding box (which includes whitespace on wrapped lines). */
async function expectClear(content: Locator, actions: Locator) {
  const visibleButtons = await actions.evaluateAll((buttons) => buttons
    .filter((b) => b.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    .map((b) => b.getBoundingClientRect().toJSON()));
  const result = await content.evaluate((el, buttons) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    let sampled = false;
    for (const line of range.getClientRects()) {
      const y = line.top + line.height / 2;
      for (let x = line.left + 2; x < line.right; x += 4) {
        sampled = true;
        const hit = document.elementFromPoint(x, y);
        if (!el.contains(hit)) return `Blocked by ${hit?.tagName} at ${x}, ${y}`;
        // A button with pointer-events:none can still hide the words beneath it.
        if (buttons.some((r) => x >= r.left && x < r.right && y >= r.top && y < r.bottom)) {
          return `Visible button over text at ${x}, ${y}`;
        }
      }
    }
    return sampled;
  }, visibleButtons);
  expect(result).toBe(true);
}

browserTest("hover actions leave text and links clear at rest and remain usable_case275", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1280, height: 800, hash: "#/c/all" });
  try {
    const link = page.getByRole("link", { name: LINK, exact: true });
    const text = page.getByText(TEXT, { exact: true });
    for (const content of [link, text]) {
      await content.waitFor({ state: "visible", timeout: 10_000 });
      const message = page.locator("li").filter({ has: content });
      const actions = message.getByRole("button", { name: PRIMARY });
      const start = await content.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const r = range.getClientRects()[0]!;
        return { x: r.left + 12, y: r.top + r.height / 2 };
      });
      await page.mouse.move(start.x, start.y);
      await page.mouse.move(start.x + 8, start.y);
      await page.waitForTimeout(400);
      await expectUsable(actions);

      // Leave the pointer on the first line, away from the actions themselves.
      await page.waitForTimeout(3000);
      await expectClear(content, actions);

      await page.mouse.move(start.x + 16, start.y);
      await page.waitForTimeout(400);
      await expectUsable(actions);
    }

    const message = page.locator("li").filter({ has: text });
    const actions = message.getByRole("button", { name: PRIMARY });
    const more = message.getByRole("button", { name: /^More buttons for message/ });
    await more.hover();
    await page.waitForTimeout(3000);
    // Check before any click could revive the actions with another pointer move.
    await expectUsable(actions);

    await page.mouse.move(5, 790);
    await page.waitForTimeout(400);
    await more.focus();
    await page.waitForTimeout(400);
    await expectUsable(actions);
    await page.keyboard.press("Enter");
    expect(await more.getAttribute("aria-expanded")).toBe("true");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
