// An inbox card's time never breaks across lines, the sticky title of a room's settings stays visibly apart from the
// rows scrolling under it, and a direct conversation's message search never calls it a room.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const HUMANS = ["maya", "ali", "bea", "cem", "dora"];
const QUESTION = "Which port should the staging server listen on?";
let hub: TestHub;
let box: Bun.Server<undefined>;
let agent: { connection: { close(): void } } | undefined;
let room = "";
let dm = "";
beforeAll(async () => {
  // A decision-model box that says a question needs the person: the agent's question then waits in maya's Inbox.
  box = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as { message: { text: string } };
      const needs = body.message.text.includes("?");
      return Response.json({ verdicts: { d1: { needs, p: needs ? 0.9 : 0.1 }, glide: { needs, p: needs ? 0.9 : 0.1 } } });
    },
  });
  hub = startHub({ humans: HUMANS, boxes: { needs: { url: `http://127.0.0.1:${box.port}`, role: "needs" } } });
  writeFileSync(path.join(hub.dataDir, "attention-people.txt"), "maya\n");
  type Sent = { conversationId?: string; message?: { conversationId?: string } };
  const first = await post<Sent>(hub, "/api/messages", "maya", { from: "maya", to: "#design", text: "hello room" });
  room = (first.conversationId ?? first.message?.conversationId)!;
  // Everyone writes in the room, so its settings list enough people to scroll.
  for (const h of HUMANS.slice(1)) await post(hub, "/api/messages", h, { from: h, to: "#design", text: `hi from ${h}` });
  const direct = await post<Sent>(hub, "/api/messages", "maya", { from: "maya", to: "@ali", text: "hello dm" });
  dm = (direct.conversationId ?? direct.message?.conversationId)!;
  // An agent with a long name asks maya; its card head ("#n from @… · <time>") wraps on a phone.
  const asker = await connectAgent(hub, "staging-release-coordinator");
  agent = asker;
  await asker.connection.write({ to: "@maya" }, QUESTION, { wake: [] });
  for (let i = 0; i < 250; i++) {
    const res = await fetch(`${hub.url}/api/needs?from=maya`, { headers: hub.as("maya") });
    if ((await res.text()).includes(QUESTION)) break;
    await Bun.sleep(20);
  }
});
afterAll(async () => {
  agent?.connection.close();
  await closeBrowser();
  await hub.stop();
  box.stop(true);
});

browserTest("inbox card time stays on one line when the card head wraps_case257", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 390, height: 750 });
  try {
    const inboxButton = page.getByRole("button", { name: /^Your inbox/ }).locator("visible=true").first();
    await inboxButton.waitFor({ state: "visible", timeout: 10_000 });
    await inboxButton.click();
    const card = page.getByRole("listitem").filter({ hasText: QUESTION }).first();
    await card.waitFor({ state: "visible", timeout: 10_000 });
    // The card's time: the piece of its head after "·".
    const time = card.getByText(/^\s*·\s*\S/).first();
    let wrapped = false;
    // Phone widths from wide to narrow, so the head wraps at different points.
    for (let width = 390; width >= 240; width -= 5) {
      await page.setViewportSize({ width, height: 750 });
      const shape = await time.evaluate((el) => {
        const lines = (node: Node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
        };
        return { headLines: lines(el.parentElement!), timeLines: lines(el), text: el.textContent };
      });
      wrapped ||= shape.headLines > 1;
      expect(shape.timeLines, `"${shape.text}" at ${width} px`).toBe(1);
    }
    expect(wrapped, "the card head wraps at some phone width").toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);

/** Rows of the screenshot `png` as RGBA arrays, decoded by the page itself. */
async function pixelRows(page: Page, png: Buffer): Promise<{ width: number; height: number; data: number[] }> {
  return page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return { width: img.width, height: img.height, data: [...ctx.getImageData(0, 0, img.width, img.height).data] };
  }, png.toString("base64"));
}

browserTest("room settings title is visibly separated from rows scrolled under it_case257", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 390, height: 750, hash: `#/c/${room}` });
  try {
    await page.getByText("hello room").first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("#conv-more-btn").tap();
    await page.getByRole("menuitem", { name: "People and agents, settings…" }).tap();
    const dialog = page.getByRole("dialog").filter({ hasText: "design" }).first();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    const title = dialog.getByRole("heading").first();
    await title.waitFor({ state: "visible", timeout: 5_000 });
    const max = await dialog.evaluate((d) => d.scrollHeight - d.clientHeight);
    expect(max, "the settings scroll").toBeGreaterThan(40);
    // The title's sticky bar: the heading's nearest ancestor that stays put while the dialog scrolls.
    const steps: number[] = [];
    for (let y = 0; y <= max; y += 10) steps.push(y);
    steps.push(max);
    // For each candidate row near the title's bottom edge: is it a visible line at every scroll position?
    let constant: Record<number, boolean> | undefined;
    let cutSeen = false;
    for (const y of steps) {
      const geo = await dialog.evaluate((d, y) => {
        d.scrollTop = y;
        const h = d.querySelector("h1,h2,h3")!;
        let bar = h as HTMLElement;
        while (bar.parentElement && bar.parentElement !== d && getComputedStyle(bar).position !== "sticky") bar = bar.parentElement;
        const r = bar.getBoundingClientRect();
        // Is something of the body cut by the title's bottom edge?
        let cut = false;
        for (const el of d.querySelectorAll<HTMLElement>("input,button,li,label,p,select,textarea")) {
          if (bar.contains(el) || !el.checkVisibility()) continue;
          const e = el.getBoundingClientRect();
          if (e.height > 0 && e.top < r.bottom - 1 && e.bottom > r.bottom + 1) cut = true;
        }
        return { left: r.left, right: r.right, bottom: r.bottom, cut };
      }, y);
      cutSeen ||= geo.cut;
      const bottom = Math.round(geo.bottom);
      const png = await page.screenshot({ clip: { x: geo.left, y: bottom - 6, width: geo.right - geo.left, height: 9 } });
      const px = await pixelRows(page, png);
      const at = (x: number, row: number) => px.data.slice((row * px.width + x) * 4, (row * px.width + x) * 4 + 3);
      // The title's own background: inside its bottom padding, away from its text.
      const bg = at(2, 1);
      const rows: Record<number, boolean> = {};
      // Rows: the title's last two and the first two under it.
      for (const row of [4, 5, 6, 7]) {
        let differ = 0;
        for (let x = 0; x < px.width; x++) if (at(x, row).some((c, i) => Math.abs(c - bg[i]!) > 12)) differ++;
        rows[row] = differ >= 0.8 * px.width;
      }
      constant = constant ? Object.fromEntries(Object.entries(constant).map(([k, v]) => [k, v && rows[Number(k)]!])) : rows;
    }
    expect(cutSeen, "some row passes under the title while scrolling").toBe(true);
    expect(Object.values(constant!).some(Boolean), "a line marks the title's bottom edge at every scroll position").toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("message search in a direct conversation does not call it a room_case257", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 390, height: 750, hash: `#/c/${dm}` });
  try {
    await page.getByText("hello dm").first().waitFor({ state: "visible", timeout: 10_000 });
    // The conversation's name in the header opens its menu, where the website has one.
    const name = page.getByRole("heading", { level: 1 }).getByRole("button").first();
    await name.tap();
    const items = page.getByRole("menuitem");
    const opened = await items
      .first()
      .waitFor({ state: "visible", timeout: 2_000 })
      .then(() => true, () => false);
    const labels = opened ? await items.allTextContents() : [];
    const search = labels.filter((t) => /search/i.test(t));
    for (const label of search) expect(label).not.toMatch(/\broom\b/i);
  } finally {
    await context.close();
  }
}, 30_000);
