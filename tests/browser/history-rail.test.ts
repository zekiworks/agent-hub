// History (Can #34322): the rail button below Bugs opens my own last messages from every room and DM, newest first;
// a message I send while it is open comes in at the top, and a message's place opens it in its conversation.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { BrowserContext, Page, WebSocketRoute } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let lab: PostMessageResponse;

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "uma"] });
  lab = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#lab", text: "lab opens" });
  await post(hub, "/api/messages", "uma", { from: "uma", conversationId: lab.conversation.id, text: "uma was here" });
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@uma", text: "a word in private" });
  await post(hub, "/api/messages", "carol", { from: "carol", to: "#kitchen", text: "kettle is on" });
});

afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
});

browserTest("History lists my messages from every place, newest first, keeps up, and opens one where it is", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab.conversation.id}`, width: 1440, height: 900 });
  try {
    const rail = page.locator("#ws-rail");
    await rail.locator('[data-ext="history"]').waitFor();
    const order = await rail.locator("[data-ext]").evaluateAll((buttons) => buttons.map((b) => (b as HTMLElement).dataset.ext));
    expect(order.indexOf("history")).toBe(order.indexOf("bugs") + 1);

    await rail.locator('[data-ext="history"]').click();
    const items = page.locator(".bookmark-item");
    await page.waitForFunction(() => document.querySelectorAll(".bookmark-item").length === 3);
    const texts = async () => (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
    const shown = await texts();
    expect(shown[0]).toContain("kettle is on");
    expect(shown[1]).toContain("a word in private");
    expect(shown[2]).toContain("lab opens");
    expect(shown.join("\n")).not.toContain("uma was here");
    expect(await items.locator(".bookmark-open").allInnerTexts()).toEqual([expect.stringContaining("kitchen"), expect.stringContaining("uma"), expect.stringContaining("lab")]);

    const later = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: lab.conversation.id, text: "sent while it was open" });
    await page.waitForFunction(() => document.querySelector(".bookmark-item")?.textContent?.includes("sent while it was open"));
    expect(await items.count()).toBe(4);

    await items.nth(0).locator(".bookmark-open").click();
    await page.locator(`#message-scroll li.msg-selected[data-seq="${later.message.seq}"]`).waitFor();
    await items.nth(2).locator(".bookmark-open").click();
    await page.locator(`#message-scroll`).getByText("a word in private").waitFor();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

const historyButton = (page: Page) => page.locator('#ws-rail [data-ext="history"]');
const historyTexts = (page: Page) => page.locator(".bookmark-item .bookmark-message").allInnerTexts();

/** The viewer socket through a relay that can lose what the Hub sends (`cut`), then reconnect (`restore`). */
async function relay(context: BrowserContext, page: Page) {
  let losing = false;
  const sockets: WebSocketRoute[] = [];
  await context.routeWebSocket(/\/ws\/viewer/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (!losing) ws.send(m);
    });
    sockets.push(ws);
  });
  await page.reload();
  return {
    cut: () => (losing = true),
    restore: async () => {
      const opened = sockets.length;
      losing = false;
      await sockets.at(-1)?.close();
      for (let i = 0; i < 100 && sockets.length === opened; i++) await Bun.sleep(100);
    },
  };
}

browserTest("leaving a private room with History open drops its messages, and a late answer from before does not bring them back", async () => {
  const secret = await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "#vault", text: "vault opens" });
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: secret.conversation.id, text: "the vault code is 1234" });
  await post(hub, `/api/conversations/${secret.conversation.id}/project`, "uma", { from: "uma", visibility: "private" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab.conversation.id}`, width: 1440, height: 900 });
  try {
    // The first answer is held until after the leave.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    let asked!: () => void;
    const hit = new Promise<void>((resolve) => (asked = resolve));
    await page.route(/\/api\/sent\?/, async (route) => {
      if (!first) return route.continue().catch(() => undefined);
      first = false;
      asked();
      const response = await route.fetch();
      await held;
      await route.fulfill({ response }).catch(() => undefined);
    });
    await historyButton(page).click();
    await hit;
    await post(hub, `/api/conversations/${secret.conversation.id}/leave`, "carol", { from: "carol" });
    await page.waitForFunction(() => [...document.querySelectorAll(".bookmark-item")].some((i) => i.textContent?.includes("kettle is on")));
    expect((await historyTexts(page)).join("\n")).not.toContain("vault code");
    release();
    await page.waitForTimeout(500);
    expect((await historyTexts(page)).join("\n")).not.toContain("vault code");
    expect(await page.locator("#sidebar, nav").first().innerText()).not.toContain("vault");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a message of mine deleted on another device while the connection was down is gone from History after it comes back", async () => {
  const doomed = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: lab.conversation.id, text: "typo-laden draft" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab.conversation.id}`, width: 1440, height: 900 });
  try {
    const link = await relay(context, page);
    await historyButton(page).click();
    await page.waitForFunction(() => document.querySelector(".bookmark-item")?.textContent?.includes("typo-laden draft"));
    link.cut();
    await post(hub, `/api/messages/${doomed.message.seq}/delete`, "carol", { from: "carol" });
    await page.waitForTimeout(300);
    expect((await historyTexts(page))[0]).toContain("typo-laden draft");
    await link.restore();
    await page.waitForFunction(() => {
      const list = document.querySelector(".bookmark-list")?.textContent ?? "";
      return list.includes("kettle is on") && !list.includes("typo-laden draft");
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a star pressed in History turns on there and can be pressed again", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab.conversation.id}`, width: 1440, height: 900 });
  try {
    await historyButton(page).click();
    const item = page.locator(".bookmark-item").first();
    await item.locator(".msg-bookmark-btn").waitFor({ state: "attached" });
    await item.locator(".msg-bookmark-btn").focus();
    await page.keyboard.press("Enter");
    const star = page.locator(".bookmark-item").first().locator(".msg-bookmark-btn");
    await page.waitForFunction(() => document.querySelector(".bookmark-item .msg-bookmark-btn")?.getAttribute("aria-pressed") === "true");
    expect(await star.isDisabled()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a quoted message edited while History is being read is not shown as it was from the late answer", async () => {
  const original = await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", conversationId: lab.conversation.id, text: "uma's secret recipe" });
  await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: original.message.seq, text: "noted, thanks" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab.conversation.id}`, width: 1440, height: 900 });
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let asked!: () => void;
    const fetched = new Promise<void>((resolve) => (asked = resolve));
    let first = true;
    await page.route(/\/api\/sent\?/, async (route) => {
      if (!first) return route.continue().catch(() => undefined);
      first = false;
      const response = await route.fetch();
      asked();
      await held;
      await route.fulfill({ response }).catch(() => undefined);
    });
    await historyButton(page).click();
    await fetched;
    // An edit sends only a "changed" frame about uma's message (a deletion also redraws the list of conversations).
    await post(hub, `/api/messages/${original.message.seq}/edit`, "uma", { from: "uma", text: "uma's public recipe" });
    await page.waitForTimeout(300);
    release();
    await page.waitForFunction(() => {
      const list = document.querySelector(".bookmark-list")?.textContent ?? "";
      return list.includes("public recipe") && !list.includes("secret recipe");
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
