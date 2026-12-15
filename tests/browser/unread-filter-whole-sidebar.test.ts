// The sidebar's unread filter reads as a filter for the whole list: it sits above the Rooms and Projects sections, not
// in the Projects heading, and stays reachable when Projects is folded.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "bob"] });
  // A room and a project, so both sections have something in them.
  await post(hub, "/api/messages", "carol", { from: "carol", to: "#quiet", text: "hello" });
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@@alpha", text: "hello" });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("unread filter sits above rooms and projects and survives folding Projects_case271", async () => {
  const { page, context } = await openSite(hub, { width: 1280, height: 800 });
  try {
    const unread = page.getByRole("button", { name: /unread/i }).first();
    await unread.waitFor({ state: "visible", timeout: 10_000 });
    const projects = page.getByRole("button", { name: /^\s*Projects\b/ }).first();
    const rooms = page.getByText(/^Rooms$/).first();
    await projects.waitFor({ state: "visible", timeout: 10_000 });
    const top = async (l: typeof unread) => (await l.boundingBox())!.y;
    const unreadTop = await top(unread);
    // Above both section titles on screen, so it does not read as part of either section.
    expect(unreadTop).toBeLessThan(await top(rooms));
    expect(unreadTop).toBeLessThan(await top(projects));
    // Folding Projects leaves the filter in place.
    await projects.click();
    await page.getByRole("button", { name: /^\s*Projects\b/, expanded: false }).first().waitFor({ timeout: 5_000 });
    expect(await unread.isVisible()).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);
