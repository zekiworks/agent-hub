// With threads on, a new reply into an older thread shows up below the room's newer messages, not only far up the list.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["maya", "sam"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

interface Posted {
  conversation?: { id: string };
  message?: { conversationId: string; seq: number };
  conversationId?: string;
  seq?: number;
}
const conversationOf = (r: Posted): string => (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;
const seqOf = (r: Posted): number => (r.message?.seq ?? r.seq)!;

/** Turns threads on the way a person does: Settings, tick "Threads", close. */
async function turnThreadsOn(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("checkbox", { name: /Threads/ }).check();
  await page.keyboard.press("Escape");
}

/** Lowest bottom edge on the page of any visible element whose own text includes one of `texts`. */
async function lowestOf(page: Page, texts: string[]): Promise<number> {
  return page.evaluate((wanted) => {
    let lowest = -Infinity;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!wanted.some((t) => n!.textContent?.includes(t))) continue;
      const el = n.parentElement;
      if (!el || !el.checkVisibility()) continue;
      const r = el.getBoundingClientRect();
      if (r.height > 0) lowest = Math.max(lowest, r.bottom + window.scrollY);
    }
    return lowest;
  }, texts);
}

/** Top edge on the page of the visible element showing `text`. */
async function topOf(page: Page, text: string): Promise<number> {
  const box = await page.getByText(text, { exact: true }).first().boundingBox();
  if (!box) throw new Error(`${text} not shown`);
  return box.y;
}

browserTest("a new reply into an older thread shows below the room's newer messages_case249", async () => {
  const a = await post<Posted>(hub, "/api/messages", "sam", { from: "sam", to: "@@older-threads", text: "Alpha topic opener" });
  const room = conversationOf(a);
  await post(hub, "/api/messages", "sam", { from: "sam", replyToSeq: seqOf(a), text: "Bravo first answer" });
  await post(hub, "/api/messages", "sam", { from: "sam", to: "@@older-threads", text: "Charlie standalone" });
  await post(hub, "/api/messages", "sam", { from: "sam", to: "@@older-threads", text: "Delta standalone" });

  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(room)}` });
  try {
    await turnThreadsOn(page);
    await page.getByText("Delta standalone", { exact: true }).first().waitFor();
    // Control: before the new reply, the thread sits above the newest message.
    expect(await lowestOf(page, ["Alpha topic opener"])).toBeLessThan(await topOf(page, "Delta standalone"));

    // A live reply into the older thread.
    await post(hub, "/api/messages", "sam", { from: "sam", replyToSeq: seqOf(a), text: "Echo late answer" });
    // Either the reply itself or its thread must now show below the newest standalone message.
    const shownBelow = async () =>
      (await lowestOf(page, ["Echo late answer", "Alpha topic opener"])) > (await topOf(page, "Delta standalone"));
    const deadline = Date.now() + 5_000;
    while (!(await shownBelow()) && Date.now() < deadline) await page.waitForTimeout(100);
    expect(await shownBelow()).toBe(true);

    // The same after a reload (the full drawing of the room).
    await page.reload();
    await page.getByText("Delta standalone", { exact: true }).first().waitFor();
    expect(await shownBelow()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
