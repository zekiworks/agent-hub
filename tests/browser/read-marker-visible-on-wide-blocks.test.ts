// A paragraph, code block or table the reader marked as read shows a visible green marker inside its message, also
// when the block is wide enough to scroll sideways, on a phone and on a desktop.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";

afterAll(closeBrowser);

const css = readFileSync(path.join(import.meta.dir, "../../packages/server/ui/styles.css"), "utf8");
const long = "x".repeat(200);

// One agent message as the website renders it: an unread paragraph, then read blocks; code and table overflow.
const markup = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>${css}</style></head><body>
<div id="app" class="app"><main id="main" class="main"><div id="chat" class="chat">
<div id="message-scroll" class="message-scroll"><ol id="message-list" class="message-list">
<li class="msg msg-agent" data-seq="1"><div class="msg-head"><span class="msg-sender">helper</span></div>
<div class="msg-text">
<p data-block="unread">${"A paragraph nobody has marked as read yet. ".repeat(3)}</p>
<p class="md-read" data-block="paragraph">${"A paragraph the reader marked as read. ".repeat(3)}</p>
<div class="md-pre md-read" data-block="code"><pre><code>${long}</code></pre></div>
<div class="md-table-wrap md-read" data-block="table"><table><thead><tr><th>Name</th><th>Value</th></tr></thead>
<tbody><tr><td>row</td><td>${long}</td></tr></tbody></table></div>
<p>${"A closing paragraph. ".repeat(2)}</p>
</div></li></ol></div></div></main></div></body></html>`;

/** Pixels clearly green (G at least 15 and 20 % above R and B; white text's anti-aliasing fringe is not) on the block's rows, across the message's visible width. */
async function greenPixels(page: Page, block: string): Promise<number> {
  const r = await page.evaluate((name) => {
    const b = document.querySelector(`[data-block="${name}"]`)!.getBoundingClientRect();
    const m = document.querySelector(".msg")!.getBoundingClientRect();
    const left = Math.max(0, m.left);
    // Whole rows strictly inside the block, so a neighbouring block's edge never bleeds in.
    const top = Math.ceil(b.top);
    return { x: left, y: top, w: Math.min(m.right, window.innerWidth) - left, h: Math.floor(b.bottom) - top };
  }, block);
  const clip = { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.max(1, Math.floor(r.w)), height: Math.max(1, Math.floor(r.h)) };
  const png = (await page.screenshot({ clip })).toString("base64");
  return page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const g = d[i + 1] ?? 0;
      const other = Math.max(d[i] ?? 0, d[i + 2] ?? 0);
      if (g - other >= 15 && g >= 1.2 * other) n++;
    }
    return n;
  }, png);
}

for (const [name, viewport] of [["phone", { width: 390, height: 750 }], ["desktop", { width: 1280, height: 800 }]] as const) {
  browserTest(`read paragraph, code block and table each show a green marker on ${name}_case162`, async () => {
    const context = await (await browser()).newContext({ viewport });
    try {
      const page = await context.newPage();
      await page.setContent(markup);
      // A painted frame first: a screenshot of a page that never painted fails.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      const counts = {
        unread: await greenPixels(page, "unread"),
        paragraph: await greenPixels(page, "paragraph"),
        code: await greenPixels(page, "code"),
        table: await greenPixels(page, "table"),
      };
      expect(counts.unread).toBe(0);
      expect({ paragraph: counts.paragraph > 0, code: counts.code > 0, table: counts.table > 0 }).toEqual({
        paragraph: true,
        code: true,
        table: true,
      });
    } finally {
      await context.close();
    }
  }, 30_000);
}
