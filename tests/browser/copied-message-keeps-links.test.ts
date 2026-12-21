// A message with links, copied with its Copy button or by selecting it, keeps the links (Ümit #34455: pasted, the links
// of a message with "[Busy day · 2:03](https://…)" were gone): the rich text has them as links, and the plain text has
// each address in brackets after its words, so a place that pastes plain text keeps where they pointed.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let notes: string;
const FILM = "https://cdn.example.net/films/busy-day.mp4";
const PAGE = "https://zekiworks.github.io/agent-hub/demo.html";
const TEXT = `[Watch all seven films](${PAGE}) · see also ${PAGE} or [https://example.com](https://example.com/) · ask [maya@example.com](mailto:maya@example.com) · as in #1 and #notes\n\n1. [Busy day · 2:03](${FILM})\n\n/inline`;
const NOTHING = "(nothing copied)";
/** A 1×1 PNG. */
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), (c) => c.charCodeAt(0));

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  notes = (await post<{ conversation: { id: string } }>(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: "notes open" })).conversation.id;
  // A picture shown in the message (/inline): its address carries the viewer's file key.
  const upload = await fetch(`${hub.url}/api/files?from=maya&name=shot.png`, { method: "POST", headers: { ...hub.as("maya"), "Content-Type": "image/png" }, body: PNG });
  const { file } = (await upload.json()) as { file: { id: string } };
  await post(hub, "/api/messages", "maya", { from: "maya", conversationId: notes, text: TEXT, fileIds: [file.id] });
  await post(hub, "/api/messages", "maya", { from: "maya", conversationId: notes, text: "Only a picture here:\n\n/inline", fileIds: [file.id] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** What reached the clipboard once something other than NOTHING did: its plain text and the links of its rich text. */
async function clipboard(page: Page): Promise<{ text: string; html: string; links: Array<[string, string]> }> {
  // Asked from here until it changes: a page-side wait on an async check takes its promise for a yes.
  for (const end = Date.now() + 5_000; Date.now() < end && (await page.evaluate(() => navigator.clipboard.readText())) === NOTHING; ) {
    await Bun.sleep(50);
  }
  return page.evaluate(async () => {
    const text = await navigator.clipboard.readText();
    const item = (await navigator.clipboard.read()).find((i) => i.types.includes("text/html"));
    const html = item ? await (await item.getType("text/html")).text() : "";
    const doc = new DOMParser().parseFromString(html, "text/html");
    return { text, html, links: [...doc.querySelectorAll("a[href]")].map((a): [string, string] => [a.textContent!.trim(), a.getAttribute("href")!]) };
  });
}

browserTest("Copy and a copied selection keep each link: in the rich text as a link, in the plain text as its address", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(notes)}`, width: 1200, height: 800 });
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
    const message = page.locator("#message-list li.msg").filter({ hasText: "Busy day" }).last();
    await message.waitFor({ timeout: 10_000 });

    await page.evaluate((nothing) => navigator.clipboard.writeText(nothing), NOTHING);
    await message.hover();
    await message.locator(".msg-copy-btn").first().click();
    const copied = await clipboard(page);
    expect(copied.text).toContain(`Watch all seven films (${PAGE})`);
    expect(copied.text).toContain(`Busy day · 2:03 (${FILM})`);
    // An address written out is not written twice.
    expect(copied.text).toContain(`see also ${PAGE}`);
    expect(copied.text).not.toContain(`${PAGE} (${PAGE})`);
    expect(copied.text).toContain("or https://example.com · ask maya@example.com · as in #1 and #notes");
    // Only links written to other sites: no Hub address, no picture, no file key in either.
    expect([...new Set(copied.links.map(([, href]) => href))].sort()).toEqual([PAGE, "https://example.com/", "mailto:maya@example.com", FILM].sort());
    for (const copy of [copied.text, copied.html]) {
      expect(copy).not.toContain("/api/files");
      expect(copy).not.toContain("k=");
      expect(copy).not.toContain(new URL(hub.url).host);
    }
    expect(copied.html).not.toContain("<img");
    expect(copied.html).not.toContain("class=");
    expect(copied.links).toContainEqual(["Watch all seven films", PAGE]);
    expect(copied.links).toContainEqual(["Busy day · 2:03", FILM]);

    // Selected and copied with the keyboard.
    await page.evaluate((nothing) => navigator.clipboard.writeText(nothing), NOTHING);
    await message.locator(".msg-text").evaluate((text) => {
      const range = document.createRange();
      range.selectNodeContents(text);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await page.keyboard.press("ControlOrMeta+C");
    const selected = await clipboard(page);
    expect(selected.text).toContain(`Busy day · 2:03 (${FILM})`);
    expect(selected.links).toContainEqual(["Busy day · 2:03", FILM]);
    for (const copy of [selected.text, selected.html]) expect(copy).not.toContain("/api/files");

    // Only a link's words selected: copied as that link.
    await page.evaluate((nothing) => navigator.clipboard.writeText(nothing), NOTHING);
    await message.locator("a.md-link", { hasText: "Busy day" }).evaluate((link) => {
      const range = document.createRange();
      range.selectNodeContents(link.firstChild!);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await page.keyboard.press("ControlOrMeta+C");
    expect((await clipboard(page)).text).toBe(`Busy day · 2:03 (${FILM})`);

    // A selection with a picture and no link: its key stays behind too.
    await page.evaluate((nothing) => navigator.clipboard.writeText(nothing), NOTHING);
    const pictured = page.locator("#message-list li.msg").filter({ hasText: "Only a picture here" }).last();
    await pictured.locator("img").first().waitFor();
    await pictured.locator(".msg-text").evaluate((text) => {
      const range = document.createRange();
      range.selectNodeContents(text);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await page.keyboard.press("ControlOrMeta+C");
    const picture = await clipboard(page);
    expect(picture.text).toContain("Only a picture here:");
    for (const copy of [picture.text, picture.html]) expect(copy).not.toContain("/api/files");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
