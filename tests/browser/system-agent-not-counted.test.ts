// The built-in @system agent is not one of the person's agents (Ümit #32806, film 1): with Tasks on it is online, and
// "2/2 online" said two agents were up while one was. It is out of the count and listed after the others.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let tasks: TaskExtension;
let agent: Awaited<ReturnType<typeof connectAgent>>;
beforeAll(async () => {
  tasks = await startTaskExtension(mkdtempSync(path.join(tmpdir(), "system-count-")));
  hub = startHub({ humans: ["maya"], taskExtension: tasks.url });
  agent = await connectAgent(hub, "alpha");
});
afterAll(async () => {
  agent.connection.close();
  await closeBrowser();
  await hub.stop();
  await tasks.stop();
});

browserTest("@system is not counted among the online agents and is listed after them", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya" });
  try {
    const rows = page.locator("#agent-list .agent-item .side-item-title");
    await rows.filter({ hasText: "system" }).waitFor({ timeout: 10_000 });
    expect(await rows.allInnerTexts()).toEqual(["alpha", "system"]);
    await page.getByText("1/1 online", { exact: true }).waitFor({ timeout: 5_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
