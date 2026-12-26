// Each conversation remembers whether the Workspace is open there, and its own tabs; only pinned tabs come along into
// others (Ümit #43759). Under the conversation, in a window under 1100 px, it leaves the message box and a few messages in
// sight (Ümit #43760; during a call: call-and-chat-share-the-height.test.ts).
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const agents: Awaited<ReturnType<typeof connectAgent>>[] = [];
beforeAll(async () => {
  hub = startHub({ humans: ["umit"] });
  for (const name of ["alpha", "beta"]) agents.push(await connectAgent(hub, name));
});
afterAll(async () => {
  for (const { connection } of agents) connection.close();
  await closeBrowser();
  await hub.stop();
});

const room = async (name: string): Promise<string> => (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to: `#${name}`, text: `the ${name} room` })).conversation.id;
const rail = (page: Page, ext: string) => page.locator(`#ws-rail [data-ext="${ext}"]`);
/** The tabs of the Workspace, the one shown marked; "closed" without it. */
const shows = (page: Page) =>
  page.evaluate(() => {
    if (document.querySelector<HTMLElement>("#pane")!.hidden) return "closed";
    return [...document.querySelectorAll("#pane-tabs .tab")].map((t) => `${t.classList.contains("active") ? "*" : ""}${t.classList.contains("pinned") ? "📌" : ""}${t.querySelector(".tab-open")!.textContent!.split(" · ")[0]}`).join(" ");
  });
async function go(page: Page, id: string, name: string): Promise<void> {
  await page.evaluate((hash) => (location.hash = hash), `#/c/${id}`);
  await page.locator("#message-list").getByText(`the ${name} room`).waitFor({ timeout: 10_000 });
}
async function until(page: Page, what: string): Promise<void> {
  for (const end = Date.now() + 5000; (await shows(page)) !== what; await Bun.sleep(30)) if (Date.now() > end) return expect(await shows(page)).toBe(what);
}
const started = (page: Page) => page.locator("#ws-rail [data-ext]").first().waitFor({ timeout: 10_000 });

browserTest("each room has the Workspace as it was left there, open or closed, after a refresh and in a new browser tab too", async () => {
  const [a, b, c] = [await room("ws-a"), await room("ws-b"), await room("ws-c")];
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
  try {
    await rail(page, "search").click({ timeout: 10_000 });
    await until(page, "*Search");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/ws-room-open.png` });
    await go(page, b, "ws-b");
    await until(page, "closed");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/ws-room-not-visited.png` });
    await rail(page, "history").click();
    await go(page, a, "ws-a");
    await until(page, "*Search");
    await go(page, b, "ws-b");
    await until(page, "*Your last messages");
    await page.reload();
    await started(page);
    await until(page, "*Your last messages");
    await go(page, a, "ws-a");
    await until(page, "*Search");
    await page.locator("#pane-close").click();
    await go(page, b, "ws-b");
    await until(page, "*Your last messages");
    await go(page, a, "ws-a");
    await until(page, "closed");
    await go(page, c, "ws-c");
    await until(page, "closed");

    const second = await context.newPage();
    await second.goto(`${hub.url}/#/c/${b}`);
    await started(second);
    await until(second, "*Your last messages");
    await go(second, a, "ws-a");
    await until(second, "closed");
    // Its last tab closed is the Workspace closed.
    await go(second, b, "ws-b");
    await second.locator("#pane-tabs .tab-close").click();
    await go(second, a, "ws-a");
    await go(second, b, "ws-b");
    await until(second, "closed");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a pinned tab comes along into every room but those where the Workspace was closed; the others stay in their room, an agent's Live too", async () => {
  const [a, b, c, d] = [await room("pin-a"), await room("pin-b"), await room("pin-c"), await room("pin-d")];
  await post(hub, `/api/conversations/${a}/members`, "umit", { from: "umit", ids: agents.map(({ id }) => id) });
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
  try {
    await rail(page, "history").click({ timeout: 10_000 });
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await rail(page, "search").click();
    await page.getByRole("button", { name: /^Workspace/ }).click();
    await page.getByRole("menuitemcheckbox", { name: "Live · @alpha" }).click();
    await until(page, "📌Your last messages Search *Live");
    await go(page, b, "pin-b");
    await until(page, "*📌Your last messages");
    // Closed here, it stays closed here.
    await page.locator("#pane-close").click();
    await go(page, a, "pin-a");
    await until(page, "📌Your last messages Search *Live");
    await go(page, b, "pin-b");
    await until(page, "closed");
    await go(page, a, "pin-a");
    await go(page, c, "pin-c");
    await until(page, "*📌Your last messages");
    // Unpinned, it stays where it is.
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await go(page, a, "pin-a");
    await until(page, "Search *Live");
    await go(page, d, "pin-d");
    await until(page, "closed");
    await go(page, c, "pin-c");
    await until(page, "*Your last messages");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a new message to someone keeps the Workspace opened beside it, and what is remembered does not grow for ever", async () => {
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: "#/to/beta", width: 1400 });
  try {
    await rail(page, "search").click({ timeout: 10_000 });
    await page.locator("#composer-input").fill("hello beta");
    await page.locator("#send-btn").click();
    await page.waitForFunction(() => location.hash.startsWith("#/c/"));
    await until(page, "*Search");
    await page.evaluate(() => localStorage.setItem("agent-bus.workspaceIn.umit", JSON.stringify(Array.from({ length: 300 }, (_, i) => [`#/c/g_${i}`, false]))));
    await page.locator("#pane-close").click();
    const kept = await page.evaluate(() => JSON.parse(localStorage.getItem("agent-bus.workspaceIn.umit")!) as [string, unknown][]);
    expect(kept.length).toBe(100);
    expect(kept.at(-1)).toEqual([await page.evaluate(() => location.hash), false]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("on a phone, where the Workspace covers the room, another room opens on its messages", async () => {
  const [a, b] = [await room("phone-a"), await room("phone-b")];
  const { page, context, errors } = await openSite(hub, { human: "umit", phone: true, hash: `#/c/${a}` });
  try {
    await page.locator("#back-btn").tap({ timeout: 10_000 });
    await rail(page, "search").tap();
    await page.locator("#pane").waitFor({ timeout: 5000 });
    await page.reload();
    await page.locator("#pane").waitFor({ timeout: 10_000 });
    await go(page, b, "phone-b");
    await until(page, "closed");
    await go(page, a, "phone-a");
    await until(page, "closed");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("under the conversation the Workspace leaves the message box and three lines of messages, however far it or the box is dragged", async () => {
  const id = await room("low-window");
  for (let i = 0; i < 20; i++) await post(hub, "/api/messages", "umit", { from: "umit", conversationId: id, text: `line ${i}` });
  for (const [width, height] of [[1000, 700], [900, 600]] as const) {
    const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${id}`, width, height });
    try {
      await rail(page, "search").click({ timeout: 10_000 });
      const inSight = async (): Promise<{ messages: number; box: number; workspace: number; head: number }> => {
        await page.waitForTimeout(100);
        const m = await page.evaluate(() => {
          const r = (s: string) => document.querySelector(s)!.getBoundingClientRect();
          const scroll = document.querySelector("#message-scroll")!;
          return { messages: r("#message-scroll").height, box: r("#composer-input").height, under: r("#composer").bottom, workspace: r("#pane").height, top: r("#pane").top, end: r("#pane").bottom, head: r(".ws-head").height, below: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight };
        });
        expect(m.messages).toBeGreaterThanOrEqual(86);
        expect(m.below).toBeLessThanOrEqual(1);
        expect(m.under).toBeLessThanOrEqual(m.top + 1);
        expect(m.end).toBeLessThanOrEqual(height + 1);
        expect(m.workspace).toBeGreaterThanOrEqual(m.head);
        return m;
      };
      const usual = await inSight();
      expect(usual.workspace).toBeGreaterThan(130);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/ws-${width}x${height}.png` });
      const drag = async (name: string, to: number): Promise<void> => {
        const grip = (await page.getByRole("separator", { name }).boundingBox())!;
        await page.mouse.move(grip.x + 200, grip.y + grip.height / 2);
        await page.mouse.down();
        await page.mouse.move(grip.x + 200, to, { steps: 10 });
        await page.mouse.up();
      };
      await drag("Workspace height", 60);
      await inSight();
      await drag("Message box height", 60);
      const tall = await inSight();
      expect(tall.box).toBeGreaterThan(usual.box + 60);
      expect(tall.workspace).toBeLessThan(usual.workspace);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/ws-${width}x${height}-tall-box.png` });
      // Automatic again, the Workspace has its height back; and lower, it stays lower.
      await page.getByRole("separator", { name: "Message box height" }).dblclick();
      expect((await inSight()).workspace).toBeGreaterThanOrEqual(usual.workspace - 1);
      await drag("Workspace height", height - 170);
      expect(Math.abs((await inSight()).workspace - Math.min(170, usual.workspace))).toBeLessThanOrEqual(8);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 60_000);
