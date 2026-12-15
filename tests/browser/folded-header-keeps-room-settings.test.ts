// On a phone, after folding the conversation header, a person can still reach the room's settings by touch.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let projectId: string;
beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  // Posting to a new project creates it.
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@@apollo", text: "hello" });
  const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") });
  const state = (await res.json()) as { conversations?: { id: string; kind: string }[] };
  const project = state.conversations?.find((c) => c.kind === "project");
  if (!project) throw new Error("project @@apollo was not created");
  projectId = project.id;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Whether the header's settings button is on screen, has a box, and is the topmost thing at its centre. */
function gearReachable(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const gear = document.getElementById("conv-settings-btn");
    if (!gear || gear.offsetParent === null) return false;
    const r = gear.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && gear.contains(hit);
  });
}

browserTest("room settings stay reachable by touch with the header folded on a phone_case262", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, height: 750, hash: `#/c/${projectId}` });
  try {
    await page.locator("#conv-settings-btn").waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForFunction(() => !(document.getElementById("conv-settings-btn") as HTMLButtonElement).hidden, null, { timeout: 10_000 });

    await page.locator("#fold-btn").tap();
    await page.waitForFunction(() => document.documentElement.classList.contains("header-folded"), null, { timeout: 5_000 });

    if (await gearReachable(page)) {
      await page.locator("#conv-settings-btn").tap();
    } else {
      // Otherwise the conversation name's menu must offer a way there.
      await page.locator("#conv-menu-btn").tap();
      const entry = page.getByRole("menuitem").or(page.locator(".name-menu button")).filter({ hasText: /settings|add people|members/i }).first();
      await entry.waitFor({ state: "visible", timeout: 3_000 });
      await entry.tap();
    }

    const dialog = page.locator("dialog[open]").filter({ has: page.locator("input") }).first();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    expect(await dialog.locator(".member-search").count()).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
