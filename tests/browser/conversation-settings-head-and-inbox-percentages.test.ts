// Scrolled conversation settings keep their title and working ✕ in view, and showing an Inbox card's model percentages
// never pushes its "just now" timestamp onto a line of its own.
import { afterAll, beforeAll, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const QUESTION = "The release branch is cut. Should I tag v2.4 now or wait for the migration review?";
const TOKEN = `percentages-${crypto.randomUUID()}`;

let hub: TestHub;
let box: ReturnType<typeof Bun.serve>;
let conversationId = "";
const sockets: WebSocket[] = [];

beforeAll(async () => {
  // A decision-model box that says two models chose every message (83% and 71%).
  let asked!: () => void;
  const wasAsked = new Promise<void>((r) => (asked = r));
  box = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname !== "/needs") return new Response("no", { status: 404 });
      asked();
      return Response.json({ verdicts: { d1: { needs: true, p: 0.83 }, glide: { needs: true, p: 0.71 } } });
    },
  });
  hub = startHub({ humans: ["maya"], boxes: { needsbox: { url: `http://127.0.0.1:${box.port}`, role: "needs" } } });
  writeFileSync(path.join(hub.dataDir, "attention-people.txt"), "maya\n");
  hub.approveAgent(TOKEN);
  const ws = hub.url.replace(/^http/, "ws");
  for (const name of ["release-coordinator", "build-watcher"]) {
    const socket = new WebSocket(`${ws}/ws/agent?${new URLSearchParams({ token: TOKEN, host: "test-host", harness: "test", path: `/srv/${name}` })}`);
    const joined = Promise.withResolvers<void>();
    socket.addEventListener("message", (e) => {
      if ((JSON.parse(String(e.data)) as { type?: string }).type === "joined") joined.resolve();
    });
    socket.addEventListener("error", () => joined.reject(new Error(`${name} could not join`)));
    sockets.push(socket);
    await joined.promise;
  }
  // A question to maya and another agent: a group conversation, and a card waiting for maya's answer.
  const res = await fetch(`${hub.url}/api/messages`, {
    method: "POST",
    headers: { "X-Agent-Token": TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "release-coordinator", to: "@{maya,build-watcher}", text: QUESTION }),
  });
  if (!res.ok) throw new Error(`post: ${res.status} ${await res.text()}`);
  conversationId = ((await res.json()) as { message: { conversationId: string } }).message.conversationId;
  await wasAsked;
});

afterAll(async () => {
  for (const s of sockets) s.close();
  await closeBrowser();
  await hub.stop();
  box.stop(true);
});

for (const [width, height] of [[390, 750], [1280, 700]] as const) {
  browserTest(`scrolled conversation settings keep title and close at ${width} px_case254`, async () => {
    const { page, context } = await openSite(hub, { human: "maya", width, height, hash: `#/c/${encodeURIComponent(conversationId)}` });
    try {
      if (width < 640) {
        await page.locator("#conv-more-btn").click({ timeout: 10_000 });
        await page.getByRole("menuitem", { name: "People and agents, settings…" }).click({ timeout: 5_000 });
      } else await page.getByRole("button", { name: "People, agents and room settings" }).click({ timeout: 10_000 });
      const dialog = page.locator("dialog[open]");
      await dialog.waitFor({ timeout: 5_000 });
      const heading = dialog.getByRole("heading").first();
      const close = dialog.getByRole("button", { name: /^(✕|×|Close)/ }).first();
      await dialog.evaluate((d) => (d.scrollTop = d.scrollHeight));
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const box = await dialog.evaluate((d) => {
        const r = d.getBoundingClientRect();
        return { top: r.top, bottom: r.top + d.clientHeight, scrollTop: d.scrollTop };
      });
      expect(box.scrollTop).toBeGreaterThan(100);
      const inView = (el: Element, b: { top: number; bottom: number }) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return r.top >= b.top - 1 && r.bottom <= b.bottom && !!hit && (hit === el || el.contains(hit));
      };
      expect(await heading.evaluate(inView, box)).toBe(true);
      expect(await close.evaluate(inView, box)).toBe(true);
      await close.click({ timeout: 2_000 });
      expect(await page.locator("dialog[open]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 30_000);
}

/** One way of laying out the card's header: how many visual lines its text above the message takes. */
interface HeaderLayout {
  lines: number;
  /** The timestamp shares its visual line with no other header text. */
  timeAlone: boolean;
  /** The percentages sit on a line with the sender's header text, taking that line's room. */
  percentWithSender: boolean;
}

interface CardLayout {
  /** With the percentages as the page shows them. */
  shown: HeaderLayout;
  /** The same card with the percentages taken out of the layout: the counterfactual they must not worsen. */
  without: HeaderLayout;
  percentVisible: boolean;
  percentClipped: boolean;
}

/** The card waiting for maya's answer, located by the question's text, laid out with and without its percentages. */
function cardLayout(page: Page): Promise<CardLayout> {
  return page.evaluate((question) => {
    const texts = (root: Node) => {
      const out: Text[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
      return out;
    };
    const message = texts(document.body).find((n) => n.textContent?.includes(question) && n.parentElement!.checkVisibility())!.parentElement!;
    let card: HTMLElement = message;
    while (!/from\s*@release-coordinator/.test(card.textContent ?? "")) card = card.parentElement!;
    const isTime = (s: string) => /^·\s*(just now|.*\d)/.test(s) && !s.includes("%");
    const layout = (): HeaderLayout => {
      const messageTop = message.getBoundingClientRect().top;
      // A visual line: text fragments whose vertical centres lie within a few px of each other.
      const rows: { middle: number; parts: string[] }[] = [];
      for (const node of texts(card)) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          if (r.width < 0.5 || r.bottom > messageTop + 1) continue;
          const part = node.textContent!.trim();
          if (!part) continue;
          const middle = (r.top + r.bottom) / 2;
          const row = rows.find((x) => Math.abs(x.middle - middle) < 6);
          if (row) row.parts.push(part);
          else rows.push({ middle, parts: [part] });
        }
      }
      const timeRow = rows.find((x) => x.parts.some(isTime));
      return {
        lines: rows.length,
        timeAlone: !!timeRow && timeRow.parts.every(isTime),
        percentWithSender: rows.some((x) => x.parts.some((p) => p.includes("83%")) && x.parts.some((p) => p.includes("release-coordinator"))),
      };
    };
    const percent = texts(card).find((n) => n.textContent?.includes("83%"))!.parentElement!;
    const shown = layout();
    const percentVisible = percent.checkVisibility() && percent.getBoundingClientRect().width > 0 && percent.textContent!.includes("71%");
    const percentClipped = percent.scrollWidth > percent.clientWidth + 1;
    const display = percent.style.display;
    percent.style.display = "none";
    const without = layout();
    percent.style.display = display;
    return { shown, without, percentVisible, percentClipped };
  }, QUESTION);
}

browserTest("model percentages never leave the timestamp alone on its line_case254", async () => {
  const { page, context } = await openSite(hub, { human: "maya", width: 1280, height: 700 });
  try {
    await page.getByRole("button", { name: /^Your inbox/ }).first().click({ timeout: 10_000 });
    await page.getByText(QUESTION).first().waitFor({ timeout: 10_000 });
    // Where the percentages wait behind a tap on the model mark, tap it.
    if (!(await cardLayout(page)).percentVisible) await page.getByLabel(/decision models? chose this message/).first().click({ timeout: 5_000 });
    const widths = [...Array.from({ length: 176 }, (_, i) => 300 + i * 4), ...Array.from({ length: 17 }, (_, i) => 1000 + i * 25)];
    const checked: number[] = [];
    const bad: { width: number; layout: CardLayout }[] = [];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 700 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const layout = await cardLayout(page);
      // Judged where the header, without the percentages, fits on one line with the timestamp beside the rest.
      if (layout.without.lines !== 1) continue;
      checked.push(width);
      // Displaced: the timestamp alone on its line while the percentages crowd the sender's line above it.
      const displaced = layout.shown.timeAlone && layout.shown.percentWithSender;
      if (layout.without.timeAlone || displaced || !layout.percentVisible || layout.percentClipped) bad.push({ width, layout });
    }
    expect(checked.length).toBeGreaterThan(10);
    expect(bad).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
