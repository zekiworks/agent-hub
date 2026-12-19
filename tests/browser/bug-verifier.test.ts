// The bug form's Verifier (Can #34365): a box between Assignee and Priority that completes members' names and offers
// them in a drop-down, refuses anyone else, and is remembered for the next bug filed in that room; on a fixed bug's
// page only its verifier has Verified, and marks it so.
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
let close: () => void;

const bugs = async (query: string): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?${query}`, { headers: hub.as("carol") })).json()) as BugsResponse).messages;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-verifier-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  const alpha = await connectAgent(hub, "alpha");
  close = () => alpha.connection.close();
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await alpha.connection.write({ to: "@@shop" }, "here", { wake: [] });
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "uma too", wake: [] });
  await post(hub, "/api/messages", "uma", { from: "uma", conversationId: shop, text: "hi", wake: [] });
});

afterAll(async () => {
  close?.();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function openBugs(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
}

browserTest("Verifier sits between Assignee and Priority, takes only members, and is offered again for the room's next bug", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    const assignee = page.getByLabel("Assignee", { exact: true });
    const verifier = page.getByLabel("Verifier", { exact: true });
    const priority = page.getByLabel("Priority", { exact: true });
    await verifier.waitFor({ timeout: 10_000 });
    const box = async (field: typeof verifier) => (await field.boundingBox())!;
    const [a, v, p] = [await box(assignee), await box(verifier), await box(priority)];
    expect(a.x < v.x && v.x < p.x).toBe(true);
    expect(v.y).toBe(a.y);
    // The drop-down under it: the room's members.
    const listed = page.locator(`datalist#${await verifier.getAttribute("list")} option`);
    expect(await listed.evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value))).toEqual(["alpha", "carol", "uma"]);
    // Someone who is no member: refused, saying so, and the box keeps what it had.
    await verifier.fill("zed");
    await verifier.press("Tab");
    await page.getByText("@zed is not a member here: pick one from the list.").waitFor();
    expect(await verifier.inputValue()).toBe("");
    // An @ typed first is dropped as it is typed; the list holds each member once, without @ (Can #34623).
    await verifier.pressSequentially("@um");
    expect(await verifier.inputValue()).toBe("um");
    expect(await listed.evaluateAll((options) => options.map((o) => `${(o as HTMLOptionElement).value}|${(o as HTMLOptionElement).label}|${o.textContent}`))).toEqual(["alpha||", "carol||", "uma||"]);
    await verifier.fill("@uma");
    await verifier.press("Tab");
    expect(await verifier.inputValue()).toBe("uma");
    await page.getByLabel("Title", { exact: true }).fill("Receipt total rounds down");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Receipt total rounds down" }).waitFor({ timeout: 10_000 });
    const [filed] = await bugs(`conversation=${shop}&q=Receipt`);
    expect(filed?.task?.bug?.verifier).toBe("uma");

    // The next bug here: uma again.
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("button", { name: "+ New bug" }).click();
    await verifier.waitFor({ timeout: 10_000 });
    expect(await verifier.inputValue()).toBe("uma");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a fixed bug's page only its verifier has Verified; pressed, the bug is verified", async () => {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "Coupon shows twice", task: { type: "bug", title: "Coupon shows twice", verifier: "uma" } })).message.seq;
  await post(hub, `/api/tasks/${seq}/fixed`, "carol", { from: "carol" });
  const open = async (human: string) => {
    const site = await openSite(hub, { human, hash: `#/c/${shop}`, width: 1400 });
    const message = site.page.locator(`.msg[data-seq="${seq}"]`);
    await message.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await message.hover();
    await site.page.getByRole("button", { name: `More buttons for message #${seq}` }).click();
    await message.getByRole("button", { name: `Open bug #${seq}'s page` }).click();
    await site.page.getByRole("heading", { name: "Coupon shows twice" }).waitFor({ timeout: 10_000 });
    return site;
  };
  const carol = await open("carol");
  try {
    await carol.page.getByText("Fixed · @uma checks it").first().waitFor();
    expect(await carol.page.getByRole("button", { name: "Verified", exact: true }).count()).toBe(0);
  } finally {
    await carol.context.close();
  }
  const uma = await open("uma");
  try {
    await uma.page.getByRole("button", { name: "Verified", exact: true }).click();
    await uma.page.locator(".bug-status", { hasText: "Verified" }).first().waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${shop}&q=Coupon&status=verified`)).map((m) => m.seq)).toEqual([seq]);
    expect(uma.errors).toEqual([]);
  } finally {
    await uma.context.close();
  }
}, 60_000);
