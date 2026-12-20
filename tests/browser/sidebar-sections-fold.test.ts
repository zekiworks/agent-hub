// Every titled section of the sidebar folds on a tap of its title, as Agents does (Ümit #36478: on a phone a tap on
// Rooms or Mentions did nothing). Folded, a section keeps its title (and Mentions its count); it stays folded on reload.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let alpha: { id: string; connection: BusConnection };
let yardStart = 0;

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "uma"] });
  alpha = await connectAgent(hub, "alpha");
  const yard = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#yard", text: "the yard" });
  yardStart = yard.message.seq;
  await post(hub, `/api/conversations/${yard.conversation.id}/members`, "carol", { from: "carol", ids: [alpha.id] });
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@@site", text: "the site" });
});

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
});

browserTest("on a phone, Rooms, Projects and Agents fold and unfold on a tap of their title and stay folded on reload; Mentions folds too and keeps its count", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    for (const [title, list] of [
      ["Rooms", "room-list"],
      ["Projects", "conversation-list"],
      ["Agents", "agent-list"],
    ] as const) {
      const toggle = page.getByRole("button", { name: title, exact: true });
      await page.locator(`#${list}`).waitFor({ state: "visible", timeout: 10_000 });
      await toggle.click();
      await page.locator(`#${list}`).waitFor({ state: "hidden", timeout: 5_000 });
      expect([title, await toggle.getAttribute("aria-expanded"), await toggle.isVisible()]).toEqual([title, "false", true]);
      await page.reload();
      await page.getByRole("button", { name: title, exact: true }).waitFor({ timeout: 10_000 });
      expect([title, await page.locator(`#${list}`).evaluate((el) => (el as HTMLElement).checkVisibility())]).toEqual([title, false]);
      await page.getByRole("button", { name: title, exact: true }).click();
      await page.locator(`#${list}`).waitFor({ state: "visible", timeout: 5_000 });
    }

    // Mentions shows while something new names carol, arriving while she looks.
    await alpha.connection.write({ replyToSeq: yardStart }, "@carol the yard gate is open", { wake: [] });
    await page.locator("#mention-list").waitFor({ state: "visible", timeout: 10_000 });
    const mentions = page.getByRole("button", { name: "Mentions", exact: true });
    await mentions.click();
    await page.locator("#mention-list").waitFor({ state: "hidden", timeout: 5_000 });
    expect([await mentions.getAttribute("aria-expanded"), await page.locator("#mention-count").textContent()]).toEqual(["false", "1"]);
    await mentions.click();
    await page.locator("#mention-list").waitFor({ state: "visible", timeout: 5_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
