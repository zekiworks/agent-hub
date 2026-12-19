// Related bugs on a bug's page (Ümit #35344): under its fields, each related bug as "#M title · status" opening it, a ×
// that unlinks it from both, and "Add a related bug: number" with Add (Enter too); one the viewer cannot read shows only
// its number. A bug may be a part of a bigger bug instead (Ümit #35348): the Add box's choice says which, the part
// shows "Part of" and the bigger bug lists its "Parts".
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugFields, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let vault: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-related-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url, bugNudgeMinutes: 0 });
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: "uma too", wake: [] });
  await post(hub, "/api/messages", "uma", { from: "uma", conversationId: shop, text: "hi", wake: [] });
  // A project only uma is in: carol cannot read its bugs.
  vault = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@vault", text: "the vault" })).conversation.id;
  await post(hub, `/api/conversations/${vault}/project`, "uma", { from: "uma", visibility: "private" });
});

afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const fileBug = async (title: string, who = "carol", where = shop): Promise<number> =>
  (await post<PostMessageResponse>(hub, "/api/messages", who, { from: who, conversationId: where, text: title, task: { type: "bug", title } })).message.seq;
const fields = async (seq: number): Promise<BugFields> =>
  ((await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") })).json()) as { message: Message }).message.task!.bug!;

async function openBug(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.getByRole("button", { name: new RegExp(title) }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
}

browserTest("a related bug added with Enter shows on both bug pages as a link to it, and × unlinks it from both (Ümit #35344)", async () => {
  const cart = await fileBug("Cart total wrong");
  const receipt = await fileBug("Receipt total wrong");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Cart total wrong");
    const related = page.getByRole("list", { name: "Related bugs" });
    await page.getByLabel("Add a related bug: number").fill(String(receipt));
    await page.getByLabel("Add a related bug: number").press("Enter");
    await related.getByRole("button", { name: `#${receipt} Receipt total wrong · Open` }).waitFor({ timeout: 10_000 });
    expect((await fields(receipt)).related).toEqual([cart]);

    // The link opens the other bug, whose page lists this one.
    await related.getByRole("button", { name: `#${receipt} Receipt total wrong · Open` }).click();
    await page.getByRole("heading", { name: "Receipt total wrong" }).waitFor({ timeout: 10_000 });
    await related.getByRole("button", { name: `#${cart} Cart total wrong · Open` }).waitFor({ timeout: 10_000 });

    await page.getByRole("button", { name: `Unlink bug #${cart}` }).click();
    await page.locator(".bug-links", { hasText: "Related bugs" }).getByText("none", { exact: true }).waitFor({ timeout: 10_000 });
    expect([(await fields(cart)).related, (await fields(receipt)).related]).toEqual([[], []]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a related bug in a room the viewer cannot read shows as its number with (no access), without its title (Ümit #35344)", async () => {
  const login = await fileBug("Login slow");
  const hidden = await fileBug("Vault login slow", "uma", vault);
  await post(hub, `/api/tasks/${login}/related`, "uma", { from: "uma", add: hidden });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Login slow");
    const related = page.getByRole("list", { name: "Related bugs" });
    await related.getByText(`#${hidden} (no access)`, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await related.getByRole("button", { name: new RegExp(`^#${hidden}`) }).count()).toBe(0);
    expect(await page.getByText("Vault login slow").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Add with Part of makes the bug a part of a bigger bug: the part shows Part of, the bigger bug lists its Parts (Ümit #35348)", async () => {
  const piece = await fileBug("Dark mode buttons");
  const whole = await fileBug("Dark mode everywhere");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    await openBug(page, "Dark mode buttons");
    await page.getByLabel("Add a related bug: number").fill(`#${whole}`);
    await page.getByLabel("Link as").selectOption({ label: "Part of" });
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const partOf = page.getByRole("list", { name: "Part of" });
    await partOf.getByRole("button", { name: `#${whole} Dark mode everywhere · Open` }).waitFor({ timeout: 10_000 });
    expect((await fields(piece)).partOf).toBe(whole);

    await partOf.getByRole("button", { name: `#${whole} Dark mode everywhere · Open` }).click();
    await page.getByRole("heading", { name: "Dark mode everywhere" }).waitFor({ timeout: 10_000 });
    const parts = page.getByRole("list", { name: "Parts" });
    await parts.getByRole("button", { name: `#${piece} Dark mode buttons · Open` }).waitFor({ timeout: 10_000 });
    await parts.getByRole("button", { name: `Unlink bug #${piece}` }).click();
    await parts.waitFor({ state: "detached", timeout: 10_000 });
    expect((await fields(piece)).partOf).toBeUndefined();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a related bug's line follows it: fixed by another person it shows Fixed, and once the viewer may no longer read it, its number with (no access) (Codex #35409)", async () => {
  // An open project carol is not in: she reads its bugs, and sees them in her list of every bug.
  const lab = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@lab", text: "the lab" })).conversation.id;
  const office = await fileBug("Office printer jams");
  const printer = await fileBug("Lab printer jams", "uma", lab);
  await post(hub, `/api/tasks/${office}/related`, "uma", { from: "uma", add: printer });
  const { page, context, errors } = await openSite(hub, { hash: "#/c/all", width: 1400 });
  try {
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    // Opened from that list, which has the related bug too.
    await page.getByRole("button", { name: /Lab printer jams/ }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /Office printer jams/ }).click({ timeout: 10_000 });
    await page.getByRole("heading", { name: "Office printer jams" }).waitFor({ timeout: 10_000 });
    const related = page.getByRole("list", { name: "Related bugs" });
    await related.getByRole("button", { name: `#${printer} Lab printer jams · Open` }).waitFor({ timeout: 10_000 });

    await post(hub, `/api/tasks/${printer}/fixed`, "uma", { from: "uma" });
    await related.getByRole("button", { name: `#${printer} Lab printer jams · Fixed` }).waitFor({ timeout: 10_000 });

    await post(hub, `/api/conversations/${lab}/project`, "uma", { from: "uma", visibility: "private" });
    await related.getByText(`#${printer} (no access)`, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByText("Lab printer jams").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a related bug still being fetched for the first time when the viewer may no longer read it ends as its number with (no access), never its title (Codex #35452)", async () => {
  const annex = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@annex", text: "the annex" })).conversation.id;
  const desk = await fileBug("Desk lamp flickers");
  const lamp = await fileBug("Annex lamp flickers", "uma", annex);
  await post(hub, `/api/tasks/${desk}/related`, "uma", { from: "uma", add: lamp });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${shop}`, width: 1400 });
  try {
    // Its first fetch, answered as carol could read it then, arrives only once she may no longer read it.
    const asked = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let first = true;
    await page.route(
      (url) => url.pathname === `/api/messages/${lamp}`,
      async (route) => {
        if (!first) return route.continue();
        first = false;
        const response = await route.fetch();
        asked.resolve();
        await held.promise;
        await route.fulfill({ response });
      }
    );
    await openBug(page, "Desk lamp flickers");
    await asked.promise;
    // The page has heard that who reads what changed once it loads its state again.
    const heard = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/state", { timeout: 10_000 });
    await post(hub, `/api/conversations/${annex}/project`, "uma", { from: "uma", visibility: "private" });
    await heard;
    held.resolve();
    const related = page.getByRole("list", { name: "Related bugs" });
    await related.getByText(`#${lamp} (no access)`, { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByText("Annex lamp flickers").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
