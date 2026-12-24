// On a phone the conversation's header shows the pin, with its count, once something is pinned there (Ümit #36854:
// "no pin icon next to attachment icon, where are the pinned texts?"); with nothing pinned it stays in ⋯ only.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let pinned = "";
let plain = "";
let room = "";
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "ali", "eda"] });
  // A room with a long name, its gear, Files and ⋯ all on the row, as #Bench upgrades in Ümit's screenshot.
  const a = await post(hub, "/api/messages", "maya", { from: "maya", to: "@@bench-upgrades-for-medium-and-big-models", text: "the plan to pin" });
  pinned = a.message.conversationId;
  const second = await post(hub, "/api/messages", "maya", { from: "maya", conversationId: pinned, text: "and its checklist note" });
  for (const seq of [a.message.seq, second.message.seq]) await post(hub, `/api/conversations/${encodeURIComponent(pinned)}/pinned`, "maya", { from: "maya", seq, pinned: true });
  const c = await post(hub, "/api/messages", "maya", { from: "maya", to: "#bench-upgrades", text: "a room of three, with a pin" });
  room = c.message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "maya", { from: "maya", ids: ["ali", "eda"] });
  await post(hub, `/api/conversations/${room}/pinned`, "maya", { from: "maya", seq: c.message.seq, pinned: true });
  const b = await post(hub, "/api/messages", "maya", { from: "maya", to: "eda", text: "nothing pinned here" });
  plain = b.message.conversationId;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("on a 375 px phone the pin shows between the paperclip and ⋯, with its count, where something is pinned, and opens the pinned list", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 375, hash: `#/c/${encodeURIComponent(pinned)}` });
  try {
    await page.getByText("the plan to pin").first().waitFor({ state: "visible", timeout: 10_000 });
    const pin = page.locator("#checklist-btn");
    await pin.waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.locator("#checklist-count").textContent()).toBe("2");
    // One row: the paperclip, then the pin, then ⋯, nothing overlapping, all inside the screen.
    const [p, clip, more] = await Promise.all([pin.boundingBox(), page.locator("#conv-files-btn").boundingBox(), page.locator("#conv-more-btn").boundingBox()]);
    expect(Math.abs(p!.y + p!.height / 2 - (clip!.y + clip!.height / 2))).toBeLessThan(8);
    expect(Math.abs(p!.y + p!.height / 2 - (more!.y + more!.height / 2))).toBeLessThan(8);
    expect(clip!.x + clip!.width).toBeLessThanOrEqual(p!.x + 0.5);
    expect(p!.x + p!.width).toBeLessThanOrEqual(more!.x + 0.5);
    expect(more!.x + more!.width).toBeLessThanOrEqual(375);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await pin.click({ timeout: 5_000 });
    await page.locator("#pane").getByText("the plan to pin").first().waitFor({ state: "visible", timeout: 5_000 });

    // Where nothing is pinned, no pin in the header.
    const other = await openSite(hub, { human: "maya", phone: true, width: 375, hash: `#/c/${encodeURIComponent(plain)}` });
    try {
      await other.page.getByText("nothing pinned here").first().waitFor({ state: "visible", timeout: 10_000 });
      expect(await other.page.locator("#checklist-btn").isVisible()).toBe(false);
    } finally {
      await other.context.close();
    }
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("the room's name keeps its place beside 99+ unread, 📞 and the pin on phones of every width; the gear is in ⋯ where it does not fit", async () => {
  for (const width of [320, 360, 375, 390, 409, 410, 440]) {
    const { page, context } = await openSite(hub, { human: "maya", phone: true, width, hash: `#/c/${encodeURIComponent(room)}` });
    try {
      await page.locator("#checklist-btn").waitFor({ state: "visible", timeout: 10_000 });
      await page.evaluate(() => {
        const badge = document.querySelector<HTMLElement>("#back-badge")!;
        badge.hidden = false;
        badge.textContent = "99+";
      });
      const name = (await page.locator("#conv-menu-btn").boundingBox())!;
      expect([width, name.width >= 48]).toEqual([width, true]);
      expect([width, await page.locator("#conv-call-btn").isVisible()]).toEqual([width, width >= 360]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (!(await page.locator("#conv-settings-btn").isVisible())) {
        await page.locator("#conv-more-btn").tap();
        await page.getByRole("menuitem", { name: "People and agents, settings…" }).waitFor({ timeout: 5_000 });
      } else expect(width).toBeGreaterThanOrEqual(410);
    } finally {
      await context.close();
    }
  }
}, 90_000);

browserTest("over a phone's open Workspace the room's files and pins stay one tap away, the latest pin first; on a desktop the header has them", async () => {
  const hash = `#/c/${encodeURIComponent(pinned)}`;
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 440, hash });
  try {
    await page.locator("#checklist-btn").click({ timeout: 10_000 });
    const titles = page.locator("#pane .pinned-title");
    await titles.filter({ hasText: "the plan to pin" }).waitFor({ timeout: 5_000 });
    await titles.filter({ hasText: "and its checklist note" }).waitFor({ timeout: 5_000 });
    expect(await titles.allTextContents()).toEqual(["@maya: and its checklist note", "@maya: the plan to pin"]);
    const rail = page.locator("#ws-rail");
    await rail.getByRole("button", { name: "Files" }).tap({ timeout: 5_000 });
    await titles.first().waitFor({ state: "hidden", timeout: 5_000 });
    await rail.getByRole("button", { name: "Pinned here, 2" }).tap({ timeout: 5_000 });
    await titles.first().waitFor({ state: "visible", timeout: 5_000 });
  } finally {
    await context.close();
  }
  const desk = await openSite(hub, { human: "maya", hash });
  try {
    await desk.page.locator("#checklist-btn").click({ timeout: 10_000 });
    await desk.page.locator("#pane .pinned-title").first().waitFor({ timeout: 5_000 });
    expect(await desk.page.locator("#ws-rail .ws-tool[data-ext=pinned], #ws-rail .ws-tool[data-ext=shared]").filter({ visible: true }).count()).toBe(0);
  } finally {
    await desk.context.close();
  }
}, 40_000);

browserTest("a pin whose message is no longer there is not listed, and can still be taken off", async () => {
  const room = await post(hub, "/api/messages", "maya", { from: "maya", to: "@@gone-pin", text: "stays pinned" });
  const lost = await post(hub, "/api/messages", "maya", { from: "maya", conversationId: room.message.conversationId, text: "will be gone" });
  const url = `/api/conversations/${encodeURIComponent(room.message.conversationId)}/pinned`;
  for (const seq of [room.message.seq, lost.message.seq]) await post(hub, url, "maya", { from: "maya", seq, pinned: true });
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  db.query("DELETE FROM messages WHERE seq = ?1").run(lost.message.seq);
  const pins = () => db.query<{ seq: number }, [string]>("SELECT seq FROM pinned_messages WHERE conversation_id = ?1").all(room.message.conversationId).map((p) => p.seq);
  const after = await post(hub, url, "maya", { from: "maya", seq: room.message.seq, pinned: true });
  expect(after.conversation.pinnedMessages.map((p: { seq: number }) => p.seq)).toEqual([room.message.seq]);
  await post(hub, url, "maya", { from: "maya", seq: lost.message.seq, pinned: false });
  expect(pins()).toEqual([room.message.seq]);
  db.close();
}, 20_000);
