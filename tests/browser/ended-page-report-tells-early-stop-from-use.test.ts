// After a crash, the "page ended" report tells a page that stopped right after opening apart from one that was used.
import { afterAll, beforeAll, expect } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Server } from "bun";
import { browserTest, browser, closeBrowser } from "../support/browser";

interface Posted { kind?: string; text?: string; stack?: string }

let server: Server<undefined>;
beforeAll(async () => {
  // The crash log as the website runs it, with its reports to the Hub captured in the page.
  const entry = `
    import { startCrashLog } from ${JSON.stringify(path.resolve(import.meta.dir, "../../packages/server/ui/crashlog"))};
    const posts = [];
    window.posts = posts;
    window.fetch = async (url, init = {}) => {
      if (String(url).includes("bug-reports")) posts.push(JSON.parse(init.body));
      return Response.json({ sent: true });
    };
    location.hash = "#/fixture";
    startCrashLog();
  `;
  const dir = path.join(import.meta.dir, `.tmp-crashlog-${process.pid}`);
  const file = path.join(dir, "entry.js");
  await Bun.write(file, entry);
  try {
    const built = await Bun.build({ entrypoints: [file], target: "browser", format: "iife" });
    if (!built.success) throw new Error(built.logs.join("\n"));
    const [output] = built.outputs;
    if (!output) throw new Error("no bundle");
    const js = await output.text();
    const html = `<html><body><button>Do something</button><textarea></textarea><script>${js}</script></body></html>`;
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(html, { headers: { "content-type": "text/html" } }) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
// A browser with crashed pages takes longer to close than the 5 s a hook gets by default on a busy machine.
afterAll(async () => {
  await closeBrowser();
  server?.stop(true);
}, 30_000);

/** Open the page, use it for `useMs`, crash it, reopen it 2 s later in the same browser profile: the ended reports. */
async function crashAndReopen(useMs: number): Promise<Posted[]> {
  const context = await (await browser()).newContext();
  try {
    const page = await context.newPage();
    await page.goto(server.url.href);
    const start = Date.now();
    while (Date.now() - start < useMs) {
      await page.getByRole("button", { name: "Do something" }).click();
      await page.getByRole("textbox").press("a");
      await page.waitForTimeout(1000);
    }
    // The same real crash-to-restart gap in both scenarios: the report compares against the wall clock.
    const cdp = await context.newCDPSession(page);
    cdp.send("Page.crash").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 2000));
    const again = await context.newPage();
    await again.goto(server.url.href);
    await again.waitForTimeout(500);
    return await again.evaluate(() =>
      ((window as unknown as { posts: Posted[] }).posts).filter((p) => p.kind === "ended").map((p) => ({ text: p.text, stack: p.stack })),
    );
  } finally {
    await context.close();
  }
}

browserTest("ended-page report tells a heartbeat that stopped early from a page that was used_case261", async () => {
  const [early, used] = await Promise.all([crashAndReopen(0), crashAndReopen(13_000)]);
  expect(early).toHaveLength(1);
  expect(used).toHaveLength(1);
  for (const r of [...early, ...used]) expect(`${r.text} ${r.stack}`).toContain("#/fixture");
  expect(JSON.stringify(used[0])).not.toBe(JSON.stringify(early[0]));
}, 30_000);
