// Making the message box taller in one room leaves the box in other rooms at its normal height, also after a reload.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const rooms: Record<string, string> = {};
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dan"] });
  for (const name of ["room-a", "room-b", "room-c"]) {
    const sent = await post<{ conversationId?: string; message?: { conversationId?: string } }>(hub, "/api/messages", "carol", { from: "carol", to: `#${name}`, text: `hello from ${name}` });
    rooms[name] = sent.conversationId ?? sent.message?.conversationId ?? name;
  }
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const frames = (page: Page) =>
  page.evaluate(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    return promise;
  });

/** Opens `name` the way a link to it does and returns the message box height once the room shows. */
async function visit(page: Page, name: string): Promise<number> {
  await page.evaluate((h) => { location.hash = h; }, `#/c/${rooms[name]}`);
  await page.getByText(`hello from ${name}`).first().waitFor({ state: "visible", timeout: 10_000 });
  await frames(page);
  return (await page.getByRole("textbox", { name: "Message" }).boundingBox())!.height;
}

browserTest("dragging the message box taller in one room leaves other rooms at the normal height_case177", async () => {
  const first = await openSite(hub, { width: 390, height: 750, hash: `#/c/${rooms["room-a"]}` });
  let stored: Record<string, string>;
  let normal: number;
  try {
    const page = first.page;
    normal = await visit(page, "room-a");
    const grip = page.getByRole("separator", { name: "Message box height" });
    await grip.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowUp");
    await frames(page);
    const dragged = (await page.getByRole("textbox", { name: "Message" }).boundingBox())!.height;
    expect(dragged).toBeGreaterThanOrEqual(normal + 20);

    expect(Math.abs((await visit(page, "room-b")) - normal)).toBeLessThanOrEqual(1);
    expect(Math.abs((await visit(page, "room-c")) - normal)).toBeLessThanOrEqual(1);
    stored = await page.evaluate(() => ({ ...localStorage }));
  } finally {
    await first.context.close();
  }

  // A fresh tab with what the first one stored, opening another room.
  const second = await openSite(hub, { width: 390, height: 750 });
  try {
    await second.page.evaluate((s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); }, stored);
    await second.page.goto(`${hub.url}/#/c/${rooms["room-b"]}`);
    await second.page.reload();
    expect(Math.abs((await visit(second.page, "room-b")) - normal)).toBeLessThanOrEqual(1);
  } finally {
    await second.context.close();
  }
}, 30_000);
