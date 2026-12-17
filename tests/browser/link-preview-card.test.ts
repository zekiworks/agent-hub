// A message with a web link shows the page's preview card under it (Can #33015): picture, site, title and
// description, opening the page in a new tab; a link whose page has no preview shows none.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0)
);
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
