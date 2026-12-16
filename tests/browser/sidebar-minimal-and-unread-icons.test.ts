// The sidebar's Only unread and Minimal toggles (Can #31850): icons (a closed envelope, a leaf) beside each other;
// Minimal shows every entry as its name only, without the second line (an agent's folder and host, a room's members),
// and is remembered in this browser.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let close: () => void;

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  const alpha = await connectAgent(hub, "alpha", "build-box");
  close = () => alpha.connection.close();
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@@web", text: "the web app" });
});

afterAll(async () => {
  close?.();
  await closeBrowser();
  await hub.stop();
});

browserTest("Minimal leaves every sidebar entry its name only, and stays on after a reload", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1280 });
  try {
    const sidebar = page.locator("aside.sidebar");
    const unread = sidebar.getByRole("button", { name: "Only unread", exact: true });
    const minimal = sidebar.getByRole("button", { name: "Minimal", exact: true });
    await minimal.waitFor({ timeout: 10_000 });
    // Icons, not words, while off; both on one row.
    expect((await unread.innerText()).trim()).toBe("");
    expect((await minimal.innerText()).trim()).toBe("");
    expect(Math.abs((await unread.boundingBox())!.y - (await minimal.boundingBox())!.y)).toBeLessThan(4);

    const agentDetail = sidebar.getByText("build-box", { exact: false }).first();
    const roomDetail = sidebar.getByText(/\d+ members?/).first();
    await agentDetail.waitFor({ timeout: 10_000 });
    await roomDetail.waitFor();

    await minimal.click();
    expect(await minimal.getAttribute("aria-pressed")).toBe("true");
    await agentDetail.waitFor({ state: "hidden" });
    await roomDetail.waitFor({ state: "hidden" });
    await sidebar.getByText("alpha", { exact: true }).first().waitFor();
    await sidebar.getByText("@@web", { exact: true }).first().waitFor();

    await page.reload();
    await sidebar.getByText("alpha", { exact: true }).first().waitFor({ timeout: 10_000 });
    expect(await minimal.getAttribute("aria-pressed")).toBe("true");
    expect(await sidebar.getByText("build-box", { exact: false }).first().isVisible()).toBe(false);

    await minimal.click();
    await sidebar.getByText("build-box", { exact: false }).first().waitFor();

    // Only unread on still says what it hides.
    await unread.click();
    await unread.getByText(/Only unread is on/).waitFor();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
