// One click copies a picture in a message, as a long press and Copy does on an iPhone (Ümit #33314): beside the
// picture and in the viewer. The clipboard gets a PNG, a JPEG redrawn as one.
import { afterAll, beforeAll, expect } from "bun:test";
import type { FileRef, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const bytes = (b64: string): Uint8Array<ArrayBuffer> => new Uint8Array([...atob(b64)].map((c) => c.charCodeAt(0)));
const PNG = bytes("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==");
const JPEG = bytes(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAEAAQDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z"
);
let hub: TestHub;
let room = "";

async function upload(name: string, type: string, body: Uint8Array<ArrayBuffer>): Promise<FileRef> {
  const res = await fetch(`${hub.url}/api/files?from=carol&name=${name}`, {
    method: "POST",
    headers: { "Content-Type": type, Authorization: `Bearer ${hub.session("carol")}` },
    body: new Blob([body], { type }),
  });
  return ((await res.json()) as { file: FileRef }).file;
}

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  const files = [await upload("dot.png", "image/png", PNG), await upload("red.jpg", "image/jpeg", JPEG)];
  room = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#shots", text: "two shots", fileIds: files.map((f) => f.id) }))
    .conversation.id;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** The clipboard's picture: its types and its size in pixels. */
function clipboardPicture(page: Page) {
  return page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    if (!item) return undefined;
    const bitmap = await createImageBitmap(await item.getType("image/png"));
    return { types: item.types, size: [bitmap.width, bitmap.height] };
  });
}

browserTest("one click copies a picture as PNG, beside it and in the viewer_case33314", async () => {
  const context = await (await browser()).newContext({ viewport: { width: 1280, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
  await context.addInitScript((s) => {
    localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", "carol");
  }, hub.session("carol") ?? "");
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${hub.url}/#/c/${room}`);

    await page.getByRole("button", { name: "Copy dot.png" }).click();
    await page.getByRole("button", { name: "Copied" }).waitFor({ timeout: 5_000 });
    expect(await clipboardPicture(page)).toEqual({ types: ["image/png"], size: [2, 2] });

    // A JPEG goes on the clipboard as a PNG of the same picture (once the first button reads Copy again).
    await page.getByRole("button", { name: "Copy dot.png" }).waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "Copy red.jpg" }).click();
    await page.getByRole("button", { name: "Copied" }).waitFor({ timeout: 5_000 });
    expect(await clipboardPicture(page)).toEqual({ types: ["image/png"], size: [4, 4] });

    // In the viewer: Copy copies the picture shown, and the viewer stays open.
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await page.locator(".image-preview").first().click();
    await page.getByRole("button", { name: "Copy the picture" }).click();
    await page.locator("#lightbox-copy", { hasText: "Copied" }).waitFor({ timeout: 5_000 });
    expect(await page.locator("#lightbox").evaluate((d) => (d as HTMLDialogElement).open)).toBe(true);
    expect(await clipboardPicture(page)).toEqual({ types: ["image/png"], size: [2, 2] });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
