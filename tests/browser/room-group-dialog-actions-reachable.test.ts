// With many people on the Hub, the New room and New group dialogs keep their actions (Open…, and Cancel / Close window)
// in view on a short screen, when the dialog opens and after scrolling to the last participant.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const people = Array.from({ length: 30 }, (_, i) => `person${String(i + 1).padStart(2, "0")}`);
const last = people[people.length - 1]!;

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", ...people] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/**
 * Whether each action button can be pressed where the dialog stands now, without scrolling: its centre lies inside the
 * dialog and the screen, and a press there lands on the button (not on what the dialog clips it under).
 */
async function actions(page: Page, dialog: Locator) {
  const viewport = page.viewportSize()!;
  const box = (await dialog.boundingBox({ timeout: 5_000 }))!;
  const out: Record<string, { inDialog: boolean; onScreen: boolean; pressable: boolean }> = {};
  for (const [label, button] of [
    // The dismiss button says "Cancel" on older Hubs and "Close window" on newer ones.
    ["Cancel", dialog.getByRole("button", { name: /^(Cancel|Close window)$/ })],
    ["Open", dialog.getByRole("button", { name: /^Open\b/ })],
  ] as const) {
    const b = (await button.boundingBox({ timeout: 5_000 }))!;
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    out[label] = {
      inDialog: y > box.y && y < box.y + box.height,
      onScreen: y > 0 && y < viewport.height,
      pressable: await button.evaluate((el, [px, py]) => el.contains(document.elementFromPoint(px!, py!)), [x, y]),
    };
  }
  return out;
}

const reachable = { inDialog: true, onScreen: true, pressable: true };

for (const which of ["Room", "Group"] as const) {
  browserTest(`New ${which.toLowerCase()} dialog keeps its actions in view with 30 participants at 360x400_case056`, async () => {
    const { page, context } = await openSite(hub, { width: 360, height: 400 });
    try {
      // The people have loaded once the last of them is listed on the page.
      await page.getByText(last, { exact: true }).first().waitFor({ state: "attached", timeout: 10_000 });
      // The sidebar scrolls on a small screen: scroll down to the button, then press it.
      const open = page.getByRole("button", { name: `+ ${which}`, exact: true });
      await open.scrollIntoViewIfNeeded({ timeout: 5_000 });
      await open.click({ timeout: 5_000 });
      const dialog = page.getByRole("dialog").filter({ hasText: `New ${which.toLowerCase()}` });
      await dialog.waitFor({ state: "visible", timeout: 5_000 });
      const lastChoice = dialog.getByText(last, { exact: true });
      await lastChoice.waitFor({ state: "attached", timeout: 5_000 });

      expect({ atOpen: await actions(page, dialog) }).toEqual({ atOpen: { Cancel: reachable, Open: reachable } });

      // Scroll down to the last participant, as a person picking them would.
      await lastChoice.scrollIntoViewIfNeeded({ timeout: 5_000 });
      expect({ afterScroll: await actions(page, dialog) }).toEqual({ afterScroll: { Cancel: reachable, Open: reachable } });
    } finally {
      await context.close();
    }
  }, 30_000);
}
