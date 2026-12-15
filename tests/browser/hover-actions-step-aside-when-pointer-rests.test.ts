// A message's hover buttons show while the mouse moves over it, but get out of the way of its text and links once the
// pointer rests there; they stay while the pointer rests on them or one of them has keyboard focus.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const TEXT =
  "Please read the notes at https://example.com/a-very-long-link-that-runs-to-the-end-of-the-line " +
  "and more words here and more words here and more words here";

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dave"] });
  await post(hub, "/api/messages", "dave", { from: "dave", conversationId: "all", text: TEXT });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** The first hover button of the message (the list item holding its text): its visible opacity, and whether it covers
 *  what lies under its centre. */
async function state(page: Page): Promise<{ opacity: number; covers: boolean }> {
  return page.evaluate(() => {
    const li = [...document.querySelectorAll("li")].find((l) => l.textContent?.includes("Please read the notes"))!;
    // The hover buttons float over the message: the first button inside an absolutely placed box.
    const floats = (b: HTMLElement) => { for (let el: HTMLElement | null = b; el && el !== li; el = el.parentElement) if (getComputedStyle(el).position === "absolute") return true; return false; };
    const button = [...li.querySelectorAll<HTMLElement>("button")].find(floats)!;
    let opacity = 1;
    for (let el: HTMLElement | null = button; el && el !== li; el = el.parentElement) opacity *= Number(getComputedStyle(el).opacity);
    const r = button.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { opacity: Math.round(opacity * 100) / 100, covers: !!hit && button.parentElement!.contains(hit) };
  });
}

browserTest("hover buttons step aside while the pointer rests on the message text_case275", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1280, height: 800, hash: "#/c/all" });
  try {
    const link = page.getByText("https://example.com/a-very-long-link", { exact: false }).first();
    await link.waitFor({ state: "visible", timeout: 10_000 });
    const box = (await link.boundingBox())!;
    const x = box.x + 20;
    const y = box.y + box.height / 2;

    // 1. Moving over the text: buttons show (hover still works).
    await page.mouse.move(x - 40, y);
    for (let i = 0; i < 6; i++) {
      await page.mouse.move(x + i * 4, y);
      await page.waitForTimeout(60);
    }
    await page.waitForTimeout(400);
    expect(await state(page)).toEqual({ opacity: 1, covers: true });

    // 2. Pointer rests on the text: buttons get out of the way of the text and links.
    await page.waitForTimeout(3000);
    expect(await state(page)).toEqual({ opacity: 0, covers: false });

    // 3. A small move brings them back.
    await page.mouse.move(x + 30, y);
    await page.mouse.move(x + 34, y);
    await page.waitForTimeout(400);
    expect((await state(page)).opacity).toBe(1);

    // 4. Resting on a button keeps them.
    const button = await page.evaluate(() => {
      const li = [...document.querySelectorAll("li")].find((l) => l.textContent?.includes("Please read the notes"))!;
      const floats = (b: HTMLElement) => { for (let el: HTMLElement | null = b; el && el !== li; el = el.parentElement) if (getComputedStyle(el).position === "absolute") return true; return false; };
      const r = [...li.querySelectorAll<HTMLElement>("button")].find(floats)!.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.move(button.x - 2, button.y);
    await page.mouse.move(button.x, button.y);
    await page.waitForTimeout(3000);
    expect((await state(page)).opacity).toBe(1);

    // 5. Pointer away, keyboard focus on a button: they show.
    await page.mouse.move(5, 790);
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const li = [...document.querySelectorAll("li")].find((l) => l.textContent?.includes("Please read the notes"))!;
      const floats = (b: HTMLElement) => { for (let el: HTMLElement | null = b; el && el !== li; el = el.parentElement) if (getComputedStyle(el).position === "absolute") return true; return false; };
      [...li.querySelectorAll<HTMLElement>("button")].find(floats)!.focus();
    });
    await page.waitForTimeout(400);
    expect((await state(page)).opacity).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
