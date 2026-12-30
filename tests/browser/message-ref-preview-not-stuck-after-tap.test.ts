// Mouse hover previews a message reference. A phone tap must not leave a preview behind.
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

/** Count the message and any visible preview, not hidden cards retained for reuse. */
function visibleCopies(body: string) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let count = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.textContent?.includes(body) && node.parentElement?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) count++;
  }
  return count;
}

async function open(phone: boolean) {
  const o = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(room)}`, phone, width: phone ? 390 : 1280, height: 750 });
  await o.page.getByText(`see #${seq} please`).waitFor({ timeout: 10_000 });
  const link = o.page.getByRole("link", { name: `#${seq}`, exact: true }).last();
  await link.waitFor({ timeout: 5000 });
  return { ...o, link };
}

async function expectCopies(page: Page, n: number) {
  const copies = page.getByText(BODY, { exact: true });
  await copies.first().waitFor({ state: "visible", timeout: 3000 });
  expect(await page.evaluate(visibleCopies, BODY)).toBe(n);
}

async function leaveReference(page: Page) {
  await page.mouse.move(5, 700);
  await page.waitForTimeout(300);
  await expectCopies(page, 1);
}

browserTest("a mouse hover on #n previews the message and leaving removes it_case195", async () => {
  const { page, context, link } = await open(false);
  try {
    await expectCopies(page, 1);
    await link.hover();
    await page.getByText(BODY, { exact: true }).nth(1).waitFor({ timeout: 3000 });
    await expectCopies(page, 2);
    await leaveReference(page);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a phone tap on #n never leaves a message preview_case195", async () => {
  const { page, context, link } = await open(true);
  try {
    await expectCopies(page, 1);
    await link.tap();
    await page.locator(".msg-selected").getByText(BODY, { exact: true }).waitFor({ timeout: 3000 });
    // Allow the compatibility hover, click and asynchronous preview fetch to settle without moving the pointer.
    await page.waitForTimeout(800);
    await expectCopies(page, 1);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("clicking a hovered #n selects the message and leaving clears any preview_case195", async () => {
  const { page, context, link } = await open(false);
  try {
    await link.hover();
    await page.getByText(BODY, { exact: true }).nth(1).waitFor({ timeout: 3000 });
    await expectCopies(page, 2);
    await link.click();
    await page.locator(".msg-selected").getByText(BODY, { exact: true }).waitFor({ timeout: 3000 });
    await leaveReference(page);
  } finally {
    await context.close();
  }
}, 30_000);
