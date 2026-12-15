// With messages unread, the tab icon shows a red dot and the whole logo stays visible: the dot hides no part of it.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("unread dot hides no part of the tab logo_case127", async () => {
  // Carol is reading her own notes, so a message from Maya stays unread.
  const notes = await post<{ conversationId?: string; conversation?: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: "@@notes", text: "to do" });
  const notesId = notes.conversationId ?? notes.conversation!.id;
  const { page, context } = await openSite(hub, { hash: `#/c/${encodeURIComponent(notesId)}` });
  try {
    await page.waitForLoadState("networkidle");
    const iconHref = () => page.evaluate(() => (document.querySelector('link[rel="icon"]') as HTMLLinkElement).href);
    const plainHref = await iconHref();

    await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text: "@carol the build is done" });
    await page.waitForFunction((before) => (document.querySelector('link[rel="icon"]') as HTMLLinkElement).href !== before, plainHref, { timeout: 10_000 });
    const unreadHref = await iconHref();

    // Both icons drawn at 64 px. The logo's pixels (its copper colour) in the plain icon are laid onto where the logo
    // sits in the unread one, wherever and however large it is drawn there; the share of them the unread icon lacks
    // is the part of the logo the dot hides.
    const seen = await page.evaluate(
      async ([plainSrc, unreadSrc]) => {
        const load = async (src: string) => {
          const img = new Image();
          img.src = src;
          await img.decode();
          return img;
        };
        const [plainImg, unreadImg] = await Promise.all([load(plainSrc), load(unreadSrc)]);
        const look = (img: HTMLImageElement, x = 0, y = 0, w = 64, h = 64) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 64;
          const g = canvas.getContext("2d")!;
          g.drawImage(img, x, y, w, h);
          const d = g.getImageData(0, 0, 64, 64).data;
          const logo = new Uint8Array(64 * 64);
          let red = 0, x0 = 64, y0 = 64, x1 = -1, y1 = -1;
          for (let p = 0; p < 64 * 64; p++) {
            const [r, gr, b, a] = [d[p * 4]!, d[p * 4 + 1]!, d[p * 4 + 2]!, d[p * 4 + 3]!];
            if (a < 128) continue;
            if (r > 180 && gr < 120 && b < 120 && r - gr > 90) {
              red++;
              continue;
            }
            const max = Math.max(r, gr, b), min = Math.min(r, gr, b);
            // Orange-brown (hue 10°–50°), clearly saturated: the leaves, not the red dot, its white ring or a background.
            const hue = max === r && max > min ? (((gr - b) / (max - min)) * 60 + 360) % 360 : -1;
            if (hue < 10 || hue > 50 || (max - min) / max <= 0.25) continue;
            logo[p] = 1;
            const px = p % 64, py = (p - px) / 64;
            x0 = Math.min(x0, px), y0 = Math.min(y0, py), x1 = Math.max(x1, px), y1 = Math.max(y1, py);
          }
          return { logo, red, box: { x0, y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } };
        };
        const plain = look(plainImg);
        const unread = look(unreadImg);
        // The plain icon scaled and moved so its logo's box lands on the unread icon's logo box.
        const sx = unread.box.w / plain.box.w, sy = unread.box.h / plain.box.h;
        const laid = look(plainImg, unread.box.x0 - plain.box.x0 * sx, unread.box.y0 - plain.box.y0 * sy, 64 * sx, 64 * sy);
        let logo = 0, missing = 0;
        for (let p = 0; p < 64 * 64; p++) {
          if (!laid.logo[p]) continue;
          logo++;
          // Within a pixel counts: scaling moves edges by that much.
          const x = p % 64, y = (p - x) / 64;
          let found = false;
          for (let dy = -1; dy <= 1 && !found; dy++)
            for (let dx = -1; dx <= 1 && !found; dx++) {
              const nx = x + dx, ny = y + dy;
              found = nx >= 0 && ny >= 0 && nx < 64 && ny < 64 && unread.logo[ny * 64 + nx] === 1;
            }
          if (!found) missing++;
        }
        return { plainRed: plain.red, plainLogo: plain.box.w, red: unread.red, missing: missing / logo };
      },
      [plainHref, unreadHref] as const,
    );

    // The plain icon is the logo alone; the unread one has a red dot.
    expect(seen.plainRed).toBe(0);
    expect(seen.plainLogo).toBeGreaterThan(32);
    expect(seen.red).toBeGreaterThanOrEqual(20);
    // And none of the logo is hidden.
    expect(seen.missing).toBeLessThanOrEqual(0.05);
  } finally {
    await context.close();
  }
}, 30_000);
