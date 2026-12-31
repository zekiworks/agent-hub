// The Workspace's rail (Inbox, Bugs, History) is in the window however narrow it is made with a wide Workspace open, by
// itself, without a reload (Ümit #49524); made wide again, the Workspace has the width it was dragged to.
import { afterAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub } from "../support/hub";

const hub = startHub({ humans: ["maya"] });
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("a window made smaller keeps the rail's icons in sight, and the conversation its place", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: "#/c/all", width: 1800, height: 800 });
  try {
    const history = page.getByRole("button", { name: "History", exact: true });
    await history.click();
    const pane = page.locator("#pane");
    const edge = (await page.locator("#ws-resize").boundingBox())!;
    await page.mouse.move(edge.x + edge.width / 2, 400);
    await page.mouse.down();
    await page.mouse.move(800, 400, { steps: 5 });
    await page.mouse.up();
    const width = async (selector: string) => Math.round((await page.locator(selector).boundingBox())!.width);
    await Bun.sleep(400);
    const dragged = await width("#pane");
    expect(dragged).toBeGreaterThan(900);
    for (const at of [1440, 1280, 1120, 1000, 700]) {
      await page.setViewportSize({ width: at, height: 800 });
      await Bun.sleep(400);
      const rail = (await page.locator("#ws-rail").boundingBox())!;
      expect({ at, right: Math.round(rail.x + rail.width) }).toEqual({ at, right: at });
      if (at > 1100) expect(await width("#main")).toBeGreaterThanOrEqual(371);
      if (at > 1100) expect(await page.locator("#ws-resize").getAttribute("aria-valuenow")).toBe(String(await width("#pane")));
      if (process.env.SHOTS && at === 1120) await page.screenshot({ path: `${process.env.SHOTS}/rail.png` });
    }
    // The divider goes on from what is seen, not from the width of the wide window.
    await page.setViewportSize({ width: 1280, height: 800 });
    await Bun.sleep(400);
    await page.locator("#ws-resize").focus();
    const before = await width("#pane");
    await page.setViewportSize({ width: 1800, height: 800 });
    await Bun.sleep(400);
    expect(await width("#pane")).toBe(dragged);
    await page.setViewportSize({ width: 1280, height: 800 });
    await Bun.sleep(400);
    await page.keyboard.press("ArrowRight");
    await Bun.sleep(400);
    expect(await width("#pane")).toBe(before - 16);
    // Kept, it is loaded in a small window and comes back in a wide one.
    await page.evaluate(() => localStorage.setItem("agent-bus.workspaceWidth", "950"));
    await page.reload();
    await pane.waitFor();
    await Bun.sleep(600);
    expect(await width("#main")).toBeGreaterThanOrEqual(371);
    await page.setViewportSize({ width: 1800, height: 800 });
    await Bun.sleep(400);
    expect(await width("#pane")).toBe(950);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
