// With the Workspace open in a narrow desktop window (641–1100 px), the conversation stays visible and usable beside or
// around it: the message box and a just-sent message are on screen and not covered by the Workspace.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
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

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Opens the Workspace the way a person does: its header button, then the first choice if it offers a menu. */
async function openWorkspace(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^Workspace/ }).click();
  // The choices are plain menu items on some versions and checkable ones on others.
  const choice = page.locator('[role="menuitem"]:visible, [role="menuitemcheckbox"]:visible').first();
  const pane = page.locator("#pane");
  await Promise.race([choice.waitFor({ timeout: 10_000 }), pane.waitFor({ state: "visible", timeout: 10_000 })]);
  if (await choice.isVisible()) await choice.click();
  await pane.waitFor({ state: "visible", timeout: 10_000 });
  return pane;
}

/** The element's box, and whether a click at its centre would land on it (nothing covers it). */
function reachable(el: Element): { box: Box; onTop: boolean } {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return {
    box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
    onTop: !!hit && (hit === el || el.contains(hit) || hit.contains(el)),
  };
}

function expectInside(box: Box, width: number, height: number): void {
  expect(box.left).toBeGreaterThanOrEqual(-1);
  expect(box.top).toBeGreaterThanOrEqual(-1);
  expect(box.right).toBeLessThanOrEqual(width + 1);
  expect(box.bottom).toBeLessThanOrEqual(height + 1);
}

const HEIGHT = 800;
for (const width of [900, 1000, 1100]) {
  browserTest(`conversation stays visible and usable next to the open Workspace at ${width} px_case156`, async () => {
    const { page, context } = await openSite(hub, { hash: "#/c/all", width, height: HEIGHT });
    try {
      const box = page.getByRole("textbox", { name: /^Message/ });
      await box.waitFor({ timeout: 10_000 });
      const pane = await openWorkspace(page);
      const paneBox = (await pane.boundingBox())!;
      expect(paneBox.width).toBeGreaterThan(100);
      expect(paneBox.height).toBeGreaterThan(100);

      // The message box is on screen, wide enough to type in, and not under the Workspace.
      expect(await box.isVisible()).toBe(true);
      const input = await box.evaluate(reachable);
      expect(input.box.right - input.box.left).toBeGreaterThan(150);
      expectInside(input.box, width, HEIGHT);
      expect(input.onTop).toBe(true);

      // Sending works, and the sent message shows in the conversation, uncovered.
      const text = `still here at ${width}`;
      await box.fill(text);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const sent = page.getByText(text, { exact: true }).last();
      await sent.waitFor({ state: "visible", timeout: 10_000 });
      await sent.scrollIntoViewIfNeeded();
      const message = await sent.evaluate(reachable);
      expectInside(message.box, width, HEIGHT);
      expect(message.onTop).toBe(true);
      expect(await pane.isVisible()).toBe(true);
    } finally {
      await context.close();
    }
  }, 30_000);
}
