// The sidebar's Minimal toggle (Can #31850), a leaf, and Only unread, in the Tools menu: as an envelope above the list it
// was taken for the Inbox (Ümit #49554). Minimal shows every entry as its name only, without the second line (an agent's folder and host, a room's members),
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
    const minimal = sidebar.getByRole("button", { name: "Minimal", exact: true });
    await minimal.waitFor({ timeout: 10_000 });
    // An icon, not words; the only one there.
    expect((await minimal.innerText()).trim()).toBe("");
    expect(await sidebar.locator(".side-unread-row button:visible").count()).toBe(1);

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

    // Only unread is in Tools; on, the list says what it hides, and a click there shows all again.
    const tools = page.getByRole("button", { name: "Tools", exact: true });
    const unread = page.getByRole("menuitemcheckbox", { name: /Only unread/ });
    await tools.click();
    expect(await unread.getAttribute("aria-checked")).toBe("false");
    await unread.click();
    const on = sidebar.getByText(/Only unread is on/);
    await on.waitFor();
    await tools.click();
    expect(await unread.getAttribute("aria-checked")).toBe("true");
    await page.keyboard.press("Escape");
    await on.click();
    await on.waitFor({ state: "hidden" });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
