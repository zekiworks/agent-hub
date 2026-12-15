// A moved answer banner with a long, expanded text keeps its close and Less controls reachable above
// the message box in a short landscape phone window.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let agent: { connection: BusConnection };
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  agent = await connectAgent(hub, "helper");
});
afterAll(async () => {
  agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

const LONG = Array.from({ length: 250 }, (_, i) => `word${i}`).join(" ");

/**
 * Brings the control into view as a person scrolling inside the banner would, then checks it is on screen, above the
 * lowest message box, and is what a tap at its centre hits.
 */
function reachable(page: Page, label: string): Promise<boolean> {
  return page.evaluate((label) => {
    const b = [...document.querySelectorAll("button")].find(
      (x) => x.textContent?.trim() === label || x.getAttribute("aria-label") === label,
    );
    if (!b) return false;
    b.scrollIntoView({ block: "nearest" });
    const r = b.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const boxes = [...document.querySelectorAll("textarea")]
      .map((t) => t.getBoundingClientRect())
      .filter((t) => t.height > 0 && t.top < innerHeight);
    const limit = Math.min(innerHeight, ...boxes.map((t) => t.top));
    if (r.top < 0 || r.left < 0 || r.right > innerWidth || r.bottom > limit + 1) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === b || b.contains(hit));
  }, label);
}

browserTest("moved banner with a long answer keeps its controls reachable at 667x320_case061", async () => {
  const { page, context, errors } = await openSite(hub, { width: 667, height: 320 });
  // The person dragged the banners near the top-left corner earlier; the browser remembers that.
  await page.evaluate(() => localStorage.setItem("agent-bus.bannerPosition", JSON.stringify({ x: 20, y: 20 })));
  await page.reload();
  await page.getByText(/helper/).first().waitFor({ timeout: 10_000 });

  await agent.connection.write({ to: "@carol" }, LONG, { wake: [] });
  await page.getByRole("button", { name: "More", exact: true }).first().waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "More", exact: true }).first().evaluate((b) => (b as HTMLButtonElement).click());
  await page.getByRole("button", { name: "Less", exact: true }).first().waitFor({ state: "attached", timeout: 5_000 });

  expect(await reachable(page, "Close this notification")).toBe(true);
  expect(await reachable(page, "Less")).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
}, 30_000);
