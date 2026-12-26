// When the Workspace is stacked under the conversation, the divider between them is visible and is the drag handle.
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

/** Opens the Workspace the way a person does: its header button, then the first choice if it offers a menu. */
async function openWorkspace(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^Workspace/ }).click();
  const choice = page.locator('[role="menuitem"]:visible, [role="menuitemcheckbox"]:visible').first();
  const pane = page.locator("#pane");
  await Promise.race([choice.waitFor({ timeout: 10_000 }), pane.waitFor({ state: "visible", timeout: 10_000 })]);
  if (await choice.isVisible()) await choice.click();
  await pane.waitFor({ state: "visible", timeout: 10_000 });
  return pane;
}

/** Decodes a PNG screenshot in the page and returns its RGBA pixels. */
async function pixels(page: Page, png: Buffer): Promise<{ width: number; height: number; data: number[] }> {
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = "data:image/png;base64," + b64;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext("2d")!;
    g.drawImage(img, 0, 0);
    return { width: c.width, height: c.height, data: Array.from(g.getImageData(0, 0, c.width, c.height).data) };
  }, png.toString("base64"));
}

browserTest("stacked Workspace divider is visible and drags_case270", async () => {
  const { page, context } = await openSite(hub, { hash: "#/c/all", width: 900, height: 900 });
  try {
    await page.getByRole("textbox", { name: /^Message/ }).waitFor({ timeout: 10_000 });
    const pane = await openWorkspace(page);
    await page.evaluate(() => document.fonts.ready);
    const geo = await pane.evaluate((p) => {
      const r = p.getBoundingClientRect();
      const m = document.getElementById("main")!.getBoundingClientRect();
      return { top: r.top, left: r.left, width: r.width, height: r.height, mainTop: m.top };
    });
    // Stacked: the Workspace sits below the conversation, across most of the window.
    expect(geo.top).toBeGreaterThan(geo.mainTop + 100);
    expect(geo.width).toBeGreaterThan(400);

    const clip = { x: geo.left, y: Math.floor(geo.top) - 8, width: geo.width, height: 16 };
    const shown = await pixels(page, await page.screenshot({ clip, animations: "disabled" }));
    // The same band with the divider's own appearance removed.
    const hide = await page.addStyleTag({
      content:
        "#ws-resize, #ws-resize::before, #ws-resize::after { background:none!important; border:none!important; box-shadow:none!important; opacity:0!important }",
    });
    const plain = await pixels(page, await page.screenshot({ clip, animations: "disabled" }));
    await hide.evaluate((el) => (el as ChildNode).remove());

    let count = 0;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < shown.data.length; i += 4) {
      const at = (p: number[], k: number) => p[k] ?? 0;
      const d = Math.max(
        Math.abs(at(shown.data, i) - at(plain.data, i)),
        Math.abs(at(shown.data, i + 1) - at(plain.data, i + 1)),
        Math.abs(at(shown.data, i + 2) - at(plain.data, i + 2)),
      );
      if (d > 20) {
        count++;
        sx += (i / 4) % shown.width;
        sy += Math.floor(i / 4 / shown.width);
      }
    }
    // A visible mark: enough pixels that contrast with the page when the divider is drawn.
    expect(count).toBeGreaterThanOrEqual(24);

    // The mark is the drag handle: it shows a resize cursor and dragging it up makes the Workspace taller.
    const x = clip.x + sx / count;
    const y = clip.y + sy / count;
    const cursor = await page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      return el ? getComputedStyle(el).cursor : "";
    }, [x, y] as const);
    expect(["row-resize", "ns-resize"]).toContain(cursor);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 30, { steps: 5 });
    await page.mouse.move(x, y - 60, { steps: 5 });
    await page.mouse.up();
    const after = await pane.evaluate((p) => p.getBoundingClientRect().height);
    expect(after - geo.height).toBeGreaterThanOrEqual(40);
  } finally {
    await context.close();
  }
}, 30_000);
