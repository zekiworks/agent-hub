// Ümit #38513, a Mac: after a stray click the whole page stood moved up, its top bar gone and as much empty below. What
// scrolls is inside the page (messages, sidebar, Workspace); the page itself has nowhere to go.
import { afterAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub } from "../support/hub";

const hub = startHub({ humans: ["carol"] });
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("the page itself does not scroll, also after a copy adds its spoken note to it", async () => {
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: "all", text: "Copy my number" });
  const { page, context } = await openSite(hub, { width: 913, height: 1079, hash: "#/c/all" });
  // From the keyboard: on a one-line message the hover buttons cover the number.
  await page.locator(".msg-seq-copy").first().press("Enter");
  await page.waitForFunction(() => /Copied/.test(document.querySelector("body > .visually-hidden")?.textContent ?? ""));
  const moved = await page.evaluate(() => {
    const top = () => document.querySelector(".app")!.getBoundingClientRect().top;
    const before = top();
    window.scrollTo(0, 9999); // read at once: the page's own scroll listener would put it back later
    return [before, top(), window.scrollY];
  });
  expect(moved).toEqual([0, 0, 0]);
  await context.close();
});
