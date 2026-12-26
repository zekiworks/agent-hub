// "Tapping create doesn't respond immediately" (Ümit #42984, iPhone, keyboard up): the press may bring no click, as the
// banners' buttons had it (#13664), and while the title was written and the bug filed nothing on the form changed.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "new-bug-create-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol"], dataDir, taskExtension: taskExt.url });
});
afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("New bug's Create files on a tap that brings no click, says so at once, and does not wait for what the bug's page needs not", async () => {
  const room = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@web", text: "the web project" })).message.conversationId;
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    let filed = 0;
    await page.route("**/api/messages", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      filed++;
      if (filed === 1) return route.fulfill({ status: 502, contentType: "application/json", body: '{"error":"not now"}' });
      await Bun.sleep(1200);
      await route.continue();
    });
    // The setup is kept for the next bug; this one does not wait for it.
    await page.route("**/api/settings", () => undefined);
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().tap({ timeout: 10_000 });
    await page.getByRole("button", { name: "+ New bug" }).tap({ timeout: 10_000 });
    await page.getByLabel("Room", { exact: true }).selectOption(room);
    await page.getByLabel("Title", { exact: true }).fill("The logo blinks");
    // The browser's own click goes astray, as on her iPhone.
    await page.evaluate(() => addEventListener("click", (event) => event.isTrusted && (event.preventDefault(), event.stopImmediatePropagation()), true));
    const create = page.locator(".bug-form button[type=submit]");
    await create.tap();
    await page.getByText("not now").waitFor({ timeout: 5_000 });
    expect([await create.textContent(), await create.isEnabled()]).toEqual(["Create", true]);

    await create.tap();
    await page.waitForFunction(() => document.querySelector(".bug-form button[type=submit]")?.textContent === "Creating…", undefined, { timeout: 500 });
    await page.getByRole("heading", { name: "The logo blinks" }).waitFor({ timeout: 5_000 });
    expect(filed).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
