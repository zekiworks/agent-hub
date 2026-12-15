// A "#n" message reference previews message n under a mouse hover only while hovered: a phone tap never leaves a preview, and a click closes it.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const BODY = "hello preview body";
let hub: TestHub;
let room: string;
let seq: number;

type Posted = { conversation?: { id: string }; message?: { conversationId: string; seq: number }; conversationId?: string; seq?: number };

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  const r = await post<Posted>(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: BODY });
  room = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;
  seq = (r.message?.seq ?? r.seq)!;
  await post(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: `see #${seq} please` });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** How many places on screen show the referenced message's text (the message itself is one). */
const shown = (page: Page) =>
  page.evaluate((body) => document.body.innerText.split(body).length - 1, BODY);

async function open(phone: boolean) {
  const o = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(room)}`, phone, width: phone ? 390 : 1280, height: 750 });
  await o.page.getByText(`see #${seq} please`).waitFor({ timeout: 10_000 });
  const link = o.page.getByRole("link", { name: `#${seq}`, exact: true }).last();
  await link.waitFor({ timeout: 5000 });
  return { ...o, link };
}

/** Waits until the message text is shown `n` times. */
const until = (page: Page, n: number, timeout: number) =>
  page.waitForFunction(([body, n]) => document.body.innerText.split(body as string).length - 1 === n, [BODY, n] as const, { timeout });

browserTest("a mouse hover on #n previews the message and leaving removes it_case195", async () => {
  const { page, context, link } = await open(false);
  try {
    expect(await shown(page)).toBe(1);
    await link.hover();
    await until(page, 2, 3000);
    await page.mouse.move(5, 700);
    await page.waitForTimeout(200);
    await until(page, 1, 1000);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a phone tap on #n never leaves a message preview_case195", async () => {
  const { page, context, link } = await open(true);
  try {
    expect(await shown(page)).toBe(1);
    await page.evaluate((body) => {
      const w = window as unknown as { __most: number };
      w.__most = 0;
      new MutationObserver(() => {
        w.__most = Math.max(w.__most, document.body.innerText.split(body).length - 1);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    }, BODY);
    const box = (await link.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => (window as unknown as { __most: number }).__most)).toBeLessThanOrEqual(1);
    expect(await shown(page)).toBeLessThanOrEqual(1);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("clicking #n while its preview shows closes the preview_case195", async () => {
  const { page, context, link } = await open(false);
  try {
    await link.hover();
    await until(page, 2, 3000);
    await link.click();
    await page.waitForTimeout(300);
    expect(await shown(page)).toBeLessThanOrEqual(1);
  } finally {
    await context.close();
  }
}, 30_000);
