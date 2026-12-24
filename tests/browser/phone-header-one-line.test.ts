// On a phone the top of a conversation is one line with the room's name in one piece, and one line for the open thread
// with its title (Ümit #41535: a row of tabs, the name cut in two, and no thread title to see).
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "uma", "eda"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});
const say = (to: object, text: string) => post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", ...to, text });

browserTest("a phone shows the room's name on one line and the open thread's title, without tabs; ⋯ has the settings and Files", async () => {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const first = (await say({ to: "#decision-models-new" }, "Which model decides?")).message;
  const room = first.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "carol", { from: "carol", ids: ["uma", "eda"] });
  await say({ replyToSeq: first.seq }, "the first answer");
  await post(hub, `/api/messages/${first.seq}/title`, "carol", { from: "carol", title: "v3 decision models" });
  await post(hub, `/api/conversations/${room}/pinned`, "carol", { from: "carol", seq: first.seq, pinned: true });
  await post(hub, `/api/conversations/${room}/pin`, "carol", { from: "carol", pinned: true });
  for (const width of [360, 402]) {
    const { page, context, errors } = await openSite(hub, { human: "carol", phone: true, width, hash: `#/c/${room}/t/${first.seq}` });
    try {
      await page.locator("#message-list").getByText("the first answer").waitFor({ timeout: 10_000 });
      await page.evaluate(() => {
        const badge = document.querySelector<HTMLElement>("#back-badge")!;
        badge.hidden = false;
        badge.textContent = "99+";
      });
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/head-${width}.png` });
      // Nothing above the name, which stands on one line.
      const name = page.locator("#conv-title");
      const lines = await name.evaluate((el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight));
      expect([width, lines < 1.5]).toEqual([width, true]);
      expect((await page.locator(".conv-header").boundingBox())!.y).toBeLessThanOrEqual(1);
      expect((await page.locator("#thread-crumb").boundingBox())!.y).toBeLessThan(70);
      // The thread's title whole, on the screen.
      const title = page.locator("#thread-crumb").getByText("v3 decision models");
      expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);

      await page.locator("#conv-more-btn").tap();
      await page.getByRole("menuitem", { name: "People and agents, settings…" }).waitFor({ timeout: 5000 });
      await page.getByRole("menuitem", { name: "Files" }).waitFor({ timeout: 5000 });
      expect(await page.getByRole("menuitem", { name: /top tabs/ }).count()).toBe(0);
      await page.getByRole("menuitem", { name: "People and agents, settings…" }).tap();
      await page.getByRole("dialog").getByRole("heading").first().waitFor({ timeout: 5000 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 60_000);
