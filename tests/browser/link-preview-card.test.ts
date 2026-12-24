// A message with a web link shows the page's preview card under it (Can #33015): picture, site, title and
// description, opening the page in a new tab; a link whose page has no preview shows none. A wide picture is shown whole
// (Can #40066), and the card comes at its final height, with the newest message still in view.
import { afterAll, beforeAll, expect } from "bun:test";
import { deflateSync } from "node:zlib";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0)
);
/** A plain picture of this size. */
function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // bits per sample, grey
  const rows = Buffer.alloc((width + 1) * height, 128);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  return Uint8Array.from(
    Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))])
  );
}
/** Preview pages by path: their picture's size. */
const PICTURES: Record<string, [number, number]> = { "/wide": [1280, 640], "/small": [120, 40], "/tall": [600, 900] };
/** Holds the pictures back until resolved. */
let release = Promise.resolve();
/** Whether /broken has its picture now. */
let mended = false;
let site: ReturnType<typeof Bun.serve>;
let hub: TestHub;
let room = "";

beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/product") {
        return new Response(
          `<html><head><meta property="og:title" content="Blue kettle, 1.7 l"><meta property="og:description" content="Boils in three minutes.">
           <meta property="og:site_name" content="Shop"><meta property="og:image" content="/kettle.png"></head></html>`,
          { headers: { "Content-Type": "text/html" } }
        );
      }
      const picture = PICTURES[path.replace(/\.png$/, "")];
      if (picture && path.endsWith(".png")) return release.then(() => new Response(png(...picture), { headers: { "Content-Type": "image/png" } }));
      if (path === "/broken.png" && mended) return release.then(() => new Response(png(1280, 640), { headers: { "Content-Type": "image/png" } }));
      if (picture || path === "/broken") {
        return new Response(`<html><head><meta property="og:title" content="Page ${path}"><meta property="og:image" content="${path}.png"></head></html>`, {
          headers: { "Content-Type": "text/html" },
        });
      }
      if (path === "/kettle.png") return new Response(PNG, { headers: { "Content-Type": "image/png" } });
      return new Response("plain words", { headers: { "Content-Type": "text/plain" } });
    },
  });
  hub = startHub({ humans: ["carol"], linkPreviewHosts: [`127.0.0.1:${site.port}`] });
  const base = `http://127.0.0.1:${site.port}`;
  room = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#shop", text: `Look at this one: ${base}/product` })).conversation.id;
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: room, text: `And the notes: ${base}/notes.txt` });
});
afterAll(async () => {
  site.stop(true);
  await closeBrowser();
  await hub.stop();
});

browserTest("a message's link gets its page's card, with the picture through the Hub; a page without one gets none", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1280 });
  try {
    const card = page.getByRole("link", { name: "Link preview: Blue kettle, 1.7 l" });
    await card.waitFor({ timeout: 10_000 });
    expect(await card.innerText()).toBe("Shop\nBlue kettle, 1.7 l\nBoils in three minutes.");
    expect([await card.getAttribute("href"), await card.getAttribute("target")]).toEqual([`http://127.0.0.1:${site.port}/product`, "_blank"]);
    const img = card.locator("img");
    await page.waitForFunction((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth === 2, await img.elementHandle(), { timeout: 10_000 });
    expect(await img.getAttribute("src")).toStartWith("/api/link-preview/image?url=");
    // The notes are plain text: no card, ever.
    await page.getByText("And the notes:").waitFor();
    await page.waitForTimeout(500);
    expect(await page.locator(".link-preview").count()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

/** A new room with enough messages to scroll, then one linking each of the pages at `paths`. */
async function roomWith(name: string, paths: string[]): Promise<string> {
  let id = "";
  for (let i = 0; i < 25; i++) {
    id = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: `#${name}`, text: `line ${i}` })).conversation.id;
  }
  for (const path of paths) await post(hub, "/api/messages", "carol", { from: "carol", conversationId: id, text: `http://127.0.0.1:${site.port}${path}` });
  return id;
}

for (const phone of [false, true]) {
  browserTest(`a wide picture is shown whole, its card comes once with it, and the newest message stays in view (${phone ? "phone" : "desktop"})`, async () => {
    const id = await roomWith(phone ? "wide-phone" : "wide-desktop", ["/wide"]);
    const held = Promise.withResolvers<void>();
    release = held.promise;
    const { page, context, errors } = await openSite(hub, phone ? { hash: `#/c/${id}`, phone: true, width: 390, height: 750 } : { hash: `#/c/${id}`, width: 1280 });
    try {
      const card = page.locator(".link-preview");
      await card.locator("img").waitFor({ state: "attached", timeout: 10_000 });
      // The picture has not come: no card yet that would change its height.
      expect(await card.isVisible()).toBe(false);
      held.resolve();
      await card.waitFor({ timeout: 10_000 });
      const at = await card.evaluate(async (el) => {
        const first = el.getBoundingClientRect().height;
        for (let i = 0; i < 10; i++) await new Promise((r) => requestAnimationFrame(r));
        const box = el.getBoundingClientRect();
        const img = el.querySelector("img")!.getBoundingClientRect();
        return {
          grew: box.height - first,
          width: img.width,
          ratio: img.width / img.height,
          wordsBelow: el.querySelector(".link-preview-text")!.getBoundingClientRect().top >= img.bottom - 1,
          // How far the card reaches under the message box.
          covered: box.bottom - document.getElementById("composer")!.getBoundingClientRect().top,
        };
      });
      expect(at.width).toBeGreaterThan(phone ? 250 : 500);
      expect(at.ratio).toBeCloseTo(2, 1);
      expect(at.wordsBelow).toBe(true);
      expect(at.grew).toBe(0);
      expect(at.covered).toBeLessThanOrEqual(0);
      expect(errors).toEqual([]);
    } finally {
      held.resolve();
      release = Promise.resolve();
      await context.close();
    }
  }, 30_000);
}

browserTest("a small or tall picture stays a square beside the words, and a picture that does not load leaves the card without one", async () => {
  const id = await roomWith("others", ["/small", "/tall", "/broken"]);
  const { page, context } = await openSite(hub, { hash: `#/c/${id}`, width: 1280 });
  try {
    for (const path of ["/small", "/tall"]) {
      const box = (await page.getByRole("link", { name: `Link preview: Page ${path}` }).locator("img").boundingBox({ timeout: 10_000 }))!;
      expect([box.width, box.height]).toEqual([96, 96]);
    }
    const broken = page.getByRole("link", { name: "Link preview: Page /broken" });
    await broken.waitFor({ timeout: 10_000 });
    expect(await broken.locator("img").count()).toBe(0);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a picture that failed and works later never makes a card on screen grow: its link's next card does without it, and after ten minutes one waits for it", async () => {
  const id = await roomWith("mended", ["/broken"]);
  const { page, context } = await openSite(hub, { hash: `#/c/${id}`, width: 1280 });
  const held = Promise.withResolvers<void>();
  const again = () => post(hub, "/api/messages", "carol", { from: "carol", conversationId: id, text: `again: http://127.0.0.1:${site.port}/broken` });
  try {
    const cards = page.locator(".link-preview");
    await cards.first().waitFor({ timeout: 10_000 });
    mended = true;
    release = held.promise;
    await again();
    await cards.nth(1).waitFor({ timeout: 10_000 });
    expect(await cards.nth(1).locator("img").count()).toBe(0);

    await page.evaluate(() => {
      const later = Date.now() + 11 * 60_000;
      Date.now = () => later;
    });
    await again();
    const third = cards.nth(2);
    await third.locator("img").waitFor({ state: "attached", timeout: 10_000 });
    expect(await third.isVisible()).toBe(false);
    held.resolve();
    await third.waitFor({ timeout: 10_000 });
    expect((await third.locator("img").boundingBox())!.width).toBeGreaterThan(500);
  } finally {
    held.resolve();
    release = Promise.resolve();
    mended = false;
    await context.close();
  }
}, 30_000);
