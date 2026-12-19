// A room is "#something" wherever the website names it, its title too (Ümit #35340: "if adding new model is a room
// then it should have # in front of it"); a project, a DM and a group DM keep their names, and renaming a room edits
// its title as stored, without that "#" (Codex #35346).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let dataDir: string;
let taskExt: TaskExtension;
let models: string;

beforeAll(async () => {
  // The task extension gives the Workspace its Bugs.
  dataDir = mkdtempSync(path.join(tmpdir(), "titled-room-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["umit", "carol", "dora"], dataDir, taskExtension: taskExt.url });
  const make = async (to: string, title?: string): Promise<string> => {
    const id = (await post(hub, "/api/messages", "umit", { from: "umit", to, text: "Here." })).conversation.id;
    if (title) await post(hub, `/api/conversations/${id}/project`, "umit", { from: "umit", title });
    return id;
  };
  models = await make("#models", "Adding new models");
  await make("#hub", "#agent hub");
  await make("#plain");
  await make("@@webapp", "Web app");
  await make("@carol");
  await make("@{carol,dora}");
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  await taskExt.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("a titled room shows as #Title in the room list, its header and the New bug room list; projects and DMs do not", async () => {
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${models}`, width: 1400 });
  try {
    await page.waitForFunction(() => document.getElementById("conv-title")?.textContent === "#Adding new models", null, { timeout: 10_000 });
    const sidebar = await page.locator("#sidebar .side-item-title, aside .side-item-title").allTextContents();
    expect(sidebar).toEqual(expect.arrayContaining(["#Adding new models", "#agent hub", "#plain", "Web app", "carol", "carol, dora"]));
    expect(sidebar).not.toContain("Adding new models");
    expect(sidebar).not.toContain("##agent hub");
    // The Workspace (and its Bugs) shows with threads on.
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await page.reload();
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    await page.getByRole("button", { name: "+ New bug" }).first().click({ timeout: 10_000 });
    const room = page.getByLabel("Room", { exact: true }).locator("visible=true").first();
    await room.waitFor({ timeout: 10_000 });
    const options = await room.locator("option").allTextContents();
    // In name order, a leading # or @ aside, as before.
    expect(options).toEqual(["#Adding new models", "#agent hub", "#plain", "Web app"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("renaming a room shows and saves its title as typed: no added #, all 80 characters kept", async () => {
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${models}`, width: 1400 });
  try {
    await page.getByRole("button", { name: "Pin, rename or archive #Adding new models" }).click();
    await page.getByRole("button", { name: "Rename room…" }).click();
    const input = page.locator(".entry-rename input");
    expect(await input.inputValue()).toBe("Adding new models");
    const long = `Models ${"x".repeat(73)}`;
    await input.fill(long);
    await page.getByRole("button", { name: "Save" }).click();
    await page.waitForFunction((t) => document.getElementById("conv-title")?.textContent === t, `#${long}`, { timeout: 10_000 });
    // Stored as typed: the Hub has the title without the "#" the website adds.
    const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("umit") });
    const body = (await res.json()) as { conversations: Array<{ id: string; title?: string }> };
    expect(body.conversations.find((c) => c.id === models)?.title).toBe(long);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
