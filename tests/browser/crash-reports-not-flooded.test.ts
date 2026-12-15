// The website's crash reporter sends nothing for detail-free errors from other origins' scripts and sends an error
// that keeps repeating only once.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

declare global {
  interface Window {
    agentHubStarted?: boolean;
    __muted: number;
  }
}

let hub: TestHub;
// A script served from a second origin (as an extension or embed would be): the browser hides its errors' details.
let other: Bun.Server<undefined>;
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
  other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        "let n = 0; const t = setInterval(() => { if (++n >= 5) clearInterval(t); throw new TypeError('hidden detail'); }, 10);",
        { headers: { "content-type": "text/javascript" } },
      ),
  });
});
afterAll(async () => {
  await closeBrowser();
  other.stop(true);
  await hub.stop();
});

/** Runs `act` on the open website and returns the texts of the crash reports the page sent meanwhile. */
async function reportsDuring(page: Page, act: () => Promise<void>): Promise<string[]> {
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/bug-reports")) sent.push(String(JSON.parse(r.postData() || "{}").text));
  });
  await act();
  // A last, distinct error the page does report; requests go out in order, so once it is seen all earlier ones are.
  const marker = `end marker ${Date.now()}`;
  await Promise.all([
    page.waitForRequest((r) => r.url().includes("/api/bug-reports") && (r.postData() || "").includes(marker), { timeout: 10_000 }),
    page.evaluate((m) => setTimeout(() => { throw new Error(m); }), marker),
  ]);
  return sent.filter((t) => !t.includes(marker));
}

async function ready(page: Page): Promise<void> {
  await page.waitForFunction(() => window.agentHubStarted === true, null, { timeout: 10_000 });
}

browserTest("a cross-origin script that keeps failing sends no crash reports_case242", async () => {
  const { page, context } = await openSite(hub);
  try {
    await ready(page);
    const sent = await reportsDuring(page, async () => {
      await page.evaluate(() => window.__muted = 0);
      await page.evaluate(() => addEventListener("error", () => window.__muted++));
      await page.addScriptTag({ url: `http://127.0.0.1:${other.port}/ext.js` });
      await page.waitForFunction(() => window.__muted >= 5, null, { timeout: 10_000 });
    });
    expect(sent).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("an error that repeats is reported once, a different one separately_case242", async () => {
  const { page, context } = await openSite(hub);
  try {
    await ready(page);
    const sent = await reportsDuring(page, async () => {
      await page.evaluate(
        () =>
          new Promise<void>((done) => {
            const onTick = () => { throw new Error("handler failed"); };
            for (let i = 0; i < 4; i++) setTimeout(onTick, 5 * i);
            setTimeout(() => { throw new Error("a different failure"); }, 30);
            setTimeout(done, 40);
          }),
      );
    });
    // Each distinct error once, whatever prefix the browser puts on its message.
    expect(sent).toHaveLength(2);
    expect(sent.filter((t) => t.includes("handler failed"))).toHaveLength(1);
    expect(sent.filter((t) => t.includes("a different failure"))).toHaveLength(1);
  } finally {
    await context.close();
  }
}, 30_000);
