// The line over the message box, pulled down, makes the box one thin row with its buttons beside the text, and pulled up it is
// as before (Ümit #45321: "that line to drag the box down doesn't work").
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const rooms: string[] = [];
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dave"], sttUrl: "http://127.0.0.1:9" });
  for (const name of ["one", "two"]) {
    const { message } = await post<{ message: { conversationId: string } }>(hub, "/api/messages", "carol", { from: "carol", to: `#${name}`, text: `Room ${name}` });
    rooms.push(message.conversationId);
    for (let i = 0; i < 20; i++) await post(hub, "/api/messages", "carol", { from: "carol", conversationId: message.conversationId, text: `Line ${i}` });
  }
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const hash = (i: number): string => `#/c/${encodeURIComponent(rooms[i]!)}`;
/** Drags the line by `by` px in small moves: with a finger on a phone. */
async function drag(page: Page, by: number, touch: boolean): Promise<void> {
  const grip = (await page.locator("#composer-grip").boundingBox())!;
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  if (!touch) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + by, { steps: 8 });
    await page.mouse.up();
  } else {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 8; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + (by * i) / 8 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  }
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}
/** The box: its height, whether all in it is one row, side by side and in the window; and how much the messages have. */
const look = (page: Page) =>
  page.evaluate(() => {
    const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
    const parts = ["attach-btn", "composer-input", "voice-btn", "send-btn"].map(box);
    const middle = (r: DOMRect) => r.bottom - 20;
    const s = document.getElementById("message-scroll")!;
    return {
      height: Math.round(document.querySelector(".composer-input-wrap")!.getBoundingClientRect().height),
      row: parts.every((r, i) => Math.abs(middle(r) - middle(parts[0]!)) < 8 && (i === 0 || r.left >= parts[i - 1]!.right - 1) && r.right <= innerWidth && r.bottom <= innerHeight),
      buttons: Math.min(...[0, 2, 3].map((i) => Math.min(parts[i]!.width, parts[i]!.height))),
      text: Math.round(parts[1]!.height),
      messages: s.clientHeight,
      atEnd: s.scrollHeight - s.scrollTop - s.clientHeight < 2,
    };
  });

for (const phone of [true, false]) {
  browserTest(`on a ${phone ? "phone, with a finger" : "computer"}, the line pulled down makes the message box one row, for all rooms and after a reload; pulled up it is as before, and taller`, async () => {
    const { page, context, errors } = await openSite(hub, { phone, ...(phone ? { width: 390, height: 750 } : { width: 1200, height: 800 }), hash: hash(0) });
    try {
      await page.locator("#message-list").getByText("Line 19").waitFor({ timeout: 10_000 });
      const before = await look(page);
      expect(before.row).toBe(false);
      // A slip changes nothing.
      await drag(page, 10, phone);
      expect(await look(page)).toEqual(before);
      await drag(page, 40, phone);
      const low = await look(page);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/thin-box-${phone ? "phone" : "computer"}.png` });
      expect([low.row, low.height <= before.height - 25, low.messages >= before.messages + 25, low.atEnd, low.buttons >= (phone ? 44 : 40)]).toEqual([true, true, true, true, true]);
      // Further down there is nothing.
      await drag(page, 40, phone);
      expect(await look(page)).toEqual(low);

      await page.evaluate((to) => (location.hash = to), hash(1));
      await page.locator("#message-list").getByText("Room two").waitFor({ state: "attached", timeout: 10_000 });
      expect((await look(page)).height).toBe(low.height);
      await page.reload();
      await page.locator("#message-list").getByText("Line 19").waitFor({ timeout: 10_000 });
      expect((await look(page)).height).toBe(low.height);

      // It grows with a long text, and is thin again without.
      const input = page.locator("#composer-input");
      await input.fill("one line\nand another\nand a third");
      const grown = await look(page);
      expect([grown.text >= 60, grown.row]).toEqual([true, true]);
      await input.fill("");
      expect((await look(page)).height).toBe(low.height);

      await drag(page, -30, phone);
      expect((await look(page)).height).toBe(before.height);
      await drag(page, 40, phone);
      expect((await look(page)).height).toBe(low.height);
      // In one pull it gets taller than it was.
      await drag(page, -160, phone);
      const tall = await look(page);
      expect([tall.row, tall.height > before.height + 60]).toEqual([false, true]);
      // And from there to one row, in one pull.
      await drag(page, 220, phone);
      expect((await look(page)).height).toBe(low.height);

      if (!phone) {
        await page.locator("#composer-grip").focus();
        await page.keyboard.press("ArrowUp");
        expect((await look(page)).height).toBe(before.height);
        await page.keyboard.press("ArrowDown");
        expect((await look(page)).height).toBe(low.height);
        await page.locator("#composer-grip").dblclick();
        expect((await look(page)).height).toBe(before.height);
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}
