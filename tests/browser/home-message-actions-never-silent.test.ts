// A message link or ↩ in an agent's Home tab either acts in the website or, when the open website is too old to act on
// it, Home visibly says something instead of ignoring the click.
import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { FrameLocator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

// Home as the status extension serves it (packages/status-ext/src/server.ts): its page script and stylesheet from this
// tree, with one update by @alpha that mentions a real message. Only the stored updates are made up.
const HOME_SRC = path.join(import.meta.dir, "../../packages/status-ext/src");
const HOME_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Status</title><link rel="stylesheet" href="page.css"></head>
<body><main id="panes"><p class="note">Loading…</p></main><script type="module" src="page.js"></script></body></html>`;

const TARGET_TEXT = "orange kettle descaling plan";
let hub: TestHub;
let home: Bun.Server<undefined>;
let agent: { connection: { close(): void } };
let dm = "";
let update = "";

beforeAll(async () => {
  const built = await Bun.build({ entrypoints: [path.join(HOME_SRC, "page.ts")], target: "browser", format: "esm" });
  if (!built.success || !built.outputs[0]) throw new Error(built.logs.map((l) => l.message).join("; "));
  const js = await built.outputs[0].text();
  const css = readFileSync(path.join(HOME_SRC, "page.css"), "utf8");
  home = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const route = new URL(req.url).pathname;
      if (route === "/page.js") return new Response(js, { headers: { "content-type": "application/javascript" } });
      if (route === "/page.css") return new Response(css, { headers: { "content-type": "text/css" } });
      if (route === "/updates.json")
        return Response.json({ agent: "alpha", updates: [{ seq: 1000, at: Date.now(), text: update, files: [] }], asked: null, every: 3_600_000 });
      return new Response(HOME_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  hub = startHub({ humans: ["maya"], extensions: { status: `http://127.0.0.1:${home.port}` }, agentTabs: { status: "Home" } });
  agent = await connectAgent(hub, "alpha");
  // The message Home refers to, in the DM with alpha but scrolled out of sight by later ones, so showing it is visible.
  const target = await post<{ message: { seq: number; conversationId: string } }>(hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: TARGET_TEXT });
  update = `Worked on #${target.message.seq} today.`;
  dm = target.message.conversationId;
  for (let i = 1; i <= 40; i++) await post(hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: `later note ${i}` });
});

afterAll(async () => {
  agent?.connection.close();
  await closeBrowser();
  await hub?.stop();
  home?.stop(true);
});

/** Home opened in the Workspace the way a person opens it, once it shows alpha's update; returns its frame. */
async function openHome(page: Page): Promise<FrameLocator> {
  await page.getByRole("button", { name: /Workspace/ }).click({ timeout: 10_000 });
  // Older websites list the Workspace's pages in a menu; newer ones show them as tabs.
  const item = page.getByRole("menuitem", { name: "Home", exact: true });
  const tab = page.getByText("Home", { exact: true });
  await item.or(tab).first().waitFor({ state: "visible", timeout: 10_000 });
  await ((await item.isVisible()) ? item : tab.first()).click({ timeout: 5_000 });
  const frame = page.frameLocator(`iframe[src*="/ext/status"]`).last();
  await frame.getByText(/^#\d+$/).waitFor({ state: "visible", timeout: 10_000 });
  return frame;
}

/** Home's visible text lines, trimmed. */
async function visibleLines(frame: FrameLocator): Promise<string[]> {
  const text = await frame.locator("body").innerText();
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** Lines of at least 10 characters Home shows now that it did not show in `before`, polling the page up to `ms`. */
async function newText(page: Page, frame: FrameLocator, before: string[], ms: number): Promise<string[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const added = (await visibleLines(frame)).filter((l) => !before.includes(l) && l.length >= 10);
    if (added.length > 0 || Date.now() > deadline) return added;
    await page.waitForTimeout(100);
  }
}

/** Whether the message with `text` is on screen in the website, not scrolled away, covered or not loaded at all. */
async function onScreen(page: Page, text: string): Promise<boolean> {
  return page.evaluate((wanted) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent?.trim() !== wanted) continue;
      const el = node.parentElement!;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + Math.min(r.width / 2, 20), r.top + r.height / 2);
      if (hit && (el.contains(hit) || hit.contains(el))) return true;
    }
    return false;
  }, text);
}

browserTest("Home message link and ↩ act in the website without a notice_case157", async () => {
  const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}` });
  try {
    const frame = await openHome(page);
    const before = await visibleLines(frame);
    expect(await onScreen(page, TARGET_TEXT)).toBe(false);
    await frame.getByText(/^#\d+$/).click({ timeout: 5_000 });
    const deadline = Date.now() + 3_000;
    while (!(await onScreen(page, TARGET_TEXT)) && Date.now() < deadline) await page.waitForTimeout(100);
    expect(await onScreen(page, TARGET_TEXT)).toBe(true);
    await frame.getByRole("button", { name: /reply/i }).click({ timeout: 5_000 });
    await page.getByText(new RegExp(`Replying to.*${TARGET_TEXT}`)).first().waitFor({ state: "visible", timeout: 3_000 });
    // Longer than a stale-website notice would take to appear: the website did act, so Home says nothing.
    expect(await newText(page, frame, before, 2_000)).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

for (const action of ["link", "↩"] as const) {
  browserTest(`Home message ${action} on a website too old to act on it shows a notice_case157`, async () => {
    const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}` });
    try {
      // A website opened before Home learnt message actions: it never handles what Home sends.
      await context.addInitScript(() => {
        if (window.top !== window) return;
        window.addEventListener(
          "message",
          (event) => {
            const type = (event.data as { type?: unknown } | null)?.type;
            if (type === "agent-bus:show-message" || type === "agent-bus:reply-message") event.stopImmediatePropagation();
          },
          true,
        );
      });
      await page.reload();
      const frame = await openHome(page);
      const before = await visibleLines(frame);
      if (action === "link") await frame.getByText(/^#\d+$/).click({ timeout: 5_000 });
      else await frame.getByRole("button", { name: /reply/i }).click({ timeout: 5_000 });
      expect((await newText(page, frame, before, 5_000)).length).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  }, 30_000);
}
