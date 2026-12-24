/**
 * Can #41199: a project's title bar wears the project's colour whatever the Workspace shows; it had it only while the
 * Workspace showed the same project. Can #41223: the Workspace's head never wears it.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

for (const [name, size] of [["a computer", { width: 1400 }], ["a phone", { width: 390, height: 844, touch: true }]] as const) {
  browserTest(`a project's title bar is in its colour on ${name}, a room's outside a project is not`, async () => {
    const say = async (to: string) => (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to, text: `hello ${to}` })).message.conversationId;
    const web = await say("@@web");
    const shop = await say("@@shop");
    const all = await say("#all");
    const { page, context } = await openSite(hub, { human: "carol", hash: `#/c/${web}`, ...size });
    const line = () => page.locator(".conv-header").evaluate((header) => getComputedStyle(header).boxShadow);
    const open = async (id: string, text: string) => {
      await page.evaluate((hash) => { location.hash = hash; }, `#/c/${id}`);
      await page.locator("#message-list").getByText(text).first().waitFor();
      return line();
    };
    const first = await open(web, "hello @@web");
    const second = await open(shop, "hello @@shop");
    expect(first).toContain("inset");
    expect(second).toContain("inset");
    expect(second).not.toBe(first);
    expect(await open(all, "hello #all")).toBe("none");
    if (name === "a computer") {
      // The Workspace on the project's files, then pinned there while another project is open.
      await open(web, "hello @@web");
      await page.locator("#conv-files-btn").click();
      await page.locator(".app.ws-linked").waitFor();
      expect(await line()).toBe(first);
      const head = () => page.locator(".ws-head").evaluate((el) => [getComputedStyle(el).boxShadow, getComputedStyle(el).backgroundColor]);
      const neutral = ["none", "rgba(0, 0, 0, 0)"];
      expect(await head()).toEqual(neutral);
      await page.locator("#pane .tab.active .tab-pin").click();
      expect(await open(shop, "hello @@shop")).toBe(second);
      expect(await head()).toEqual(neutral);
      // A room outside projects, with the Workspace on that room: neither has a colour.
      expect(await open(all, "hello #all")).toBe("none");
      await page.locator("#conv-files-btn").click();
      await page.locator(".app.ws-linked").waitFor();
      expect(await line()).toBe("none");
      expect(await head()).toEqual(neutral);
    }
    await context.close();
  }, 30_000);
}
