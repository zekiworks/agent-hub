// Marking a message with a bulleted list as seen keeps its bullets clear of the seen rule, and the seen action's
// envelope, phone label and name switch to the undo action (and back), also after a reload.
import { afterAll, beforeAll, expect } from "bun:test";
import type { ElementHandle, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  await post(hub, "/api/messages", "carol", { from: "carol", to: "#all", text: "- first point\n- second point" });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

interface Row {
  pressed: string | null;
  indent: number;
  markerClearsRule: boolean;
  ruled: boolean;
  icon: string;
  label: string;
  name: string;
}

// The seen/read toggle of the message holding the list: the pressable action whose name speaks of seen or read.
// Resolves once it is there, the list laid out, and, when given, in the `pressed` state.
async function action(page: Page, pressed?: "true" | "false", timeout = 10_000): Promise<ElementHandle<HTMLButtonElement>> {
  const handle = await page.waitForFunction(
    (want) => {
      // The posted list, then the nearest enclosing message that carries the toggle.
      const ul = [...document.querySelectorAll("ul")].find((u) => u.firstElementChild?.textContent?.trim() === "first point");
      let button: HTMLButtonElement | undefined;
      for (let el = ul?.parentElement; el && !button; el = el.parentElement) {
        button = [...el.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((b) => /seen|read/i.test(b.getAttribute("aria-label") || b.title));
      }
      // Laid out: the list is on screen, its styles applied.
      const item = ul?.firstElementChild;
      const laidOut = !!item && item.getBoundingClientRect().width > 0 && item.getBoundingClientRect().left > ul!.getBoundingClientRect().left;
      return button && laidOut && (!want || button.getAttribute("aria-pressed") === want) ? button : undefined;
    },
    pressed,
    { timeout },
  );
  const button = handle.asElement();
  if (!button) throw new Error("no seen action");
  return button as ElementHandle<HTMLButtonElement>;
}

async function state(page: Page, pressed?: "true" | "false"): Promise<Row> {
  return (await action(page, pressed)).evaluate((button) => {
    const ul = [...document.querySelectorAll("ul")].find((u) => u.firstElementChild?.textContent?.trim() === "first point")!;
    const item = ul.firstElementChild!;
    const ulBox = ul.getBoundingClientRect();
    const itemLeft = item.getBoundingClientRect().left;
    const cs = getComputedStyle(ul);
    const border = cs.borderLeftStyle !== "none" ? parseFloat(cs.borderLeftWidth) : 0;
    // An outside bullet is drawn about 1.2em left of its item.
    const markerLeft = itemLeft - parseFloat(getComputedStyle(item).fontSize) * 1.2;
    return {
      pressed: button.getAttribute("aria-pressed"),
      indent: Math.round(itemLeft - ulBox.left),
      markerClearsRule: markerLeft >= ulBox.left + border,
      ruled: border > 0,
      icon: button.querySelector("svg")?.outerHTML ?? "",
      label: (button.textContent ?? "").trim(),
      name: button.getAttribute("aria-label") || button.title,
    };
  });
}

async function toggle(page: Page): Promise<void> {
  // A DOM click: on a phone the action may sit in a folded menu.
  await (await action(page)).evaluate((button) => button.click());
}

for (const [device, phone] of [["desktop", false], ["phone", true]] as const) {
  browserTest(`seen list keeps bullets clear and seen action shows its undo on ${device}_case173`, async () => {
    const { page, context } = await openSite(hub, phone ? { phone: true, width: 390, height: 750 } : { width: 1280, height: 800 });
    try {
      await page.goto(`${hub.url}/#/c/all`);
      const before = await state(page);
      expect(before.pressed).toBe("false");

      await toggle(page);
      const seen = await state(page, "true");
      expect(seen.ruled).toBe(true);
      expect(seen.indent).toBeGreaterThanOrEqual(before.indent);
      expect(seen.markerClearsRule).toBe(true);
      expect(seen.icon).not.toBe(before.icon);
      // Where the action shows a word beside its envelope, the word names the new action too.
      if (before.label) {
        expect(seen.label).not.toBe("");
        expect(seen.label).not.toBe(before.label);
      }
      expect(seen.name).not.toBe(before.name);

      await page.reload();
      expect(await state(page, "true")).toEqual(seen);

      await toggle(page);
      expect(await state(page, "false")).toEqual(before);
    } finally {
      await context.close();
    }
  }, 30_000);
}
