// A bug's ETA on its page (Can #34883): an ETA box beside Verifier offers 1 h to 30 days and Clear, and the page says
// when it is due ("ETA in 6 h (…)") or that it passed ("overdue"), as the Bugs list does, shorter.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let alpha: string;
let close: () => void;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-eta-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol"], dataDir, taskExtension: taskExt.url, bugNudgeMinutes: 0 });
  const agent = await connectAgent(hub, "alpha");
  alpha = agent.id;
  close = () => agent.connection.close();
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await agent.connection.write({ to: "@@shop" }, "here", { wake: [] });
});

afterAll(async () => {
  close?.();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const fileBug = async (title: string): Promise<number> =>
  (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: title, task: { type: "bug", title, assignees: [alpha] } })).message.seq;
const bugOf = async (seq: number): Promise<Message | undefined> =>
  ((await (await fetch(`${hub.url}/api/bugs?conversation=${shop}&status=open`, { headers: hub.as("carol") })).json()) as BugsResponse).messages.find((m) => m.seq === seq);

async function openBug(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.getByRole("button", { name: new RegExp(title) }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
}

browserTest("the ETA box beside Verifier sets a bug's ETA, the page says when it is due, and Clear takes it away", async () => {
  const seq = await fileBug("Checkout button hidden");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Checkout button hidden");
    const verifier = page.getByLabel("Verifier", { exact: true });
    const eta = page.getByLabel("ETA", { exact: true });
    await eta.waitFor({ timeout: 10_000 });
    const [v, e] = [(await verifier.boundingBox())!, (await eta.boundingBox())!];
    expect(v.x < e.x && Math.abs(v.y - e.y) < 20).toBe(true);
    expect(await eta.locator("option").allTextContents()).toEqual(["none", "1 h", "6 h", "1 day", "3 days", "1 week", "30 days"]);

    const before = Date.now();
    await eta.selectOption({ label: "6 h" });
    await page.getByText(/^ETA in 6 h \(/).waitFor({ timeout: 10_000 });
    const due = (await bugOf(seq))?.task?.bug?.eta;
    expect(due).toBeGreaterThanOrEqual(before + 6 * 3_600_000);

    await page.getByLabel("ETA", { exact: true }).selectOption({ label: "Clear" });
    await page.getByText("✓ Saved: no ETA").waitFor({ timeout: 10_000 });
    expect((await bugOf(seq))?.task?.bug?.eta).toBeUndefined();
    expect(await page.getByText(/^ETA in /).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a bug past its ETA says overdue on its page and in the Bugs list", async () => {
  const seq = await fileBug("Wishlist loses items");
  const set = await post<{ message: Message }>(hub, `/api/tasks/${seq}/eta`, "carol", { from: "carol", hours: 0.5 / 3600 });
  await Bun.sleep(Math.max(0, set.message.task!.bug!.eta! - Date.now() + 50));
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    const row = page.getByRole("button", { name: /Wishlist loses items/ });
    await row.locator(".bug-overdue", { hasText: "overdue" }).waitFor({ timeout: 10_000 });
    await row.click();
    await page.getByRole("heading", { name: "Wishlist loses items" }).waitFor({ timeout: 10_000 });
    await page.locator(".bug-page .bug-eta.bug-overdue", { hasText: /^ETA .* ago \(.*\) · overdue$/ }).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
