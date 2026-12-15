// On a phone, an empty message box opens compact even after the person dragged it tall earlier, while a deliberate drag still holds.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const rooms: string[] = [];

beforeAll(async () => {
  hub = startHub({ humans: ["maya", "umit", "lena"] });
  for (const to of ["umit", "lena"]) {
    const r = await post<{ conversationId?: string; message?: { conversationId?: string } }>(hub, "/api/messages", "maya", {
      from: "maya",
      to: `@${to}`,
      text: `hello ${to}`,
    });
    rooms.push(r.conversationId ?? r.message?.conversationId ?? "");
  }
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const box = (page: Page) => page.getByRole("textbox", { name: /^Message/ });
const height = (page: Page) => box(page).evaluate((el) => (el as HTMLElement).offsetHeight);

async function waitForRoom(page: Page, text: string): Promise<void> {
  await page.getByText(text).first().waitFor({ timeout: 15_000 });
  await box(page).waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForTimeout(300);
}

/** Drags the message box's height handle up by `dy` px with real pointer input. */
async function dragUp(page: Page, dy: number): Promise<void> {
  const r = (await page.getByRole("separator", { name: "Message box height" }).boundingBox())!;
  const x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x, y - (dy * i) / 10);
  await page.mouse.up();
  await page.waitForTimeout(200);
}

async function tapBox(page: Page): Promise<void> {
  const r = (await box(page).boundingBox())!;
  await page.touchscreen.tap(r.x + 30, r.y + 15);
  await page.waitForTimeout(1000);
}

async function blur(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(900);
}

browserTest("empty phone message box reopens compact after a tall drag on an earlier visit_case176", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${encodeURIComponent(rooms[0]!)}` });
  try {
    await waitForRoom(page, "hello umit");
    await dragUp(page, 300);
    expect(await height(page)).toBeGreaterThanOrEqual(250);
    await blur(page);

    // A later visit: the empty box, once tapped, is compact.
    await page.reload();
    await waitForRoom(page, "hello umit");
    await tapBox(page);
    expect(await height(page)).toBeLessThanOrEqual(60);

    // The first letter does not bring the old height back.
    await page.keyboard.type("h");
    await page.waitForTimeout(300);
    expect(await height(page)).toBeLessThanOrEqual(60);

    // A deliberate resize now still holds.
    await dragUp(page, 150);
    expect(await height(page)).toBeGreaterThanOrEqual(150);
    await page.waitForTimeout(1200);
    expect(await height(page)).toBeGreaterThanOrEqual(150);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("empty phone message box in another room opens compact after a tall drag_case176", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${encodeURIComponent(rooms[0]!)}` });
  try {
    await waitForRoom(page, "hello umit");
    await dragUp(page, 300);
    expect(await height(page)).toBeGreaterThanOrEqual(250);
    await blur(page);

    await page.evaluate((id) => (location.hash = `#/c/${encodeURIComponent(id)}`), rooms[1]!);
    await waitForRoom(page, "hello lena");
    await tapBox(page);
    expect(await height(page)).toBeLessThanOrEqual(60);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
