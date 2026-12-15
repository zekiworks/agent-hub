// Renaming an agent works in a Home Screen app that has no native prompt(), and a selected message's ring on a phone
// sits visibly inside the screen instead of running into its edges.
import { afterAll, beforeAll, expect } from "bun:test";
import type { BrowserContext, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let helper: { id: string; connection: { close(): void } };
let dmId = "";

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  helper = await connectAgent(hub, "helper");
  const r = await post<{ conversation?: { id: string }; message?: { conversationId: string } }>(hub, "/api/messages", "maya", {
    from: "maya",
    to: `@${helper.id}`,
    text: "hello helper, a message long enough to fill a row",
  });
  dmId = (r.conversation?.id ?? r.message?.conversationId)!;
  await post(hub, "/api/messages", "maya", { from: "maya", conversationId: dmId, text: "second message to select" });
}, 30_000);

afterAll(async () => {
  helper.connection.close();
  await closeBrowser();
  await hub.stop();
});

/**
 * The website with prompt/confirm/alert doing nothing, as in a Home Screen app that lacks them; `nativeDialogs` records
 * each call (kept across the page reloading itself).
 */
async function openWithoutNativeDialogs(options: { phone?: boolean; width?: number }): Promise<{ page: Page; context: BrowserContext; nativeDialogs: string[] }> {
  const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${dmId}`, ...options });
  const nativeDialogs: string[] = [];
  await context.exposeFunction("recordNativeDialog", (call: string) => nativeDialogs.push(call));
  await context.addInitScript(() => {
    const record: (call: string) => void = Reflect.get(window, "recordNativeDialog");
    window.prompt = (message?: string) => (record(`prompt: ${message ?? ""}`), null);
    window.confirm = (message?: string) => (record(`confirm: ${message ?? ""}`), false);
    window.alert = (message?: unknown) => record(`alert: ${String(message)}`);
  });
  await page.reload();
  await page.getByText("second message to select").waitFor({ timeout: 10_000 });
  return { page, context, nativeDialogs };
}

browserTest("Rename agent… renames it in a Home Screen app without native prompts_case252", async () => {
  const { page, context, nativeDialogs } = await openWithoutNativeDialogs({ phone: true });
  try {
    // Remember the editable fields already on screen, so the one the rename brings up can be told apart.
    await page.evaluate(() => Reflect.set(window, "editablesBefore", new Set(document.querySelectorAll("input, textarea, [contenteditable]"))));
    // The conversation's name in the header opens its menu.
    await page.getByRole("heading", { level: 1 }).getByRole("button").first().click();
    await page.getByRole("menuitem", { name: /rename/i }).click();

    // A field to type the name into comes up in the page, the focused one if there are several.
    const field = await page
      .waitForFunction(
        () => {
          const before: Set<Element> = Reflect.get(window, "editablesBefore");
          const fresh = [...document.querySelectorAll<HTMLElement>("input, textarea, [contenteditable]")].filter(
            (el) => !before.has(el) && el.checkVisibility() && el.getBoundingClientRect().width > 0,
          );
          return fresh.find((el) => el === document.activeElement) ?? fresh[0] ?? null;
        },
        undefined,
        { timeout: 3_000 },
      )
      .then((handle) => handle.asElement())
      .catch(() => null);
    expect(nativeDialogs).toEqual([]);
    expect(field).not.toBeNull();
    await field!.fill("Trainer");
    await field!.press("Enter");

    // The conversation's heading shows the new name (the page shows it once the Hub saved it), and the Hub has it.
    await page.getByRole("heading", { level: 1, name: /Trainer/ }).waitFor({ timeout: 5_000 });
    const state = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") })).json()) as {
      participants?: { id: string; settings?: { displayName?: string } }[];
    };
    expect(state.participants?.find((p) => p.id === helper.id)?.settings?.displayName).toBe("Trainer");
    expect(nativeDialogs).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

interface Ring {
  /** Viewport width. */
  width: number;
  /** First and last pixel columns of the ring's left and right sides; null where that side is missing. */
  left: number | null;
  right: number | null;
  /** Whether the ring's top and bottom sides show. */
  top: boolean;
  bottom: boolean;
}

/** A screenshot of the page's full width from page row `y0` down, as RGBA bytes. */
interface Band {
  w: number;
  h: number;
  y0: number;
  data: Uint8Array;
}

/** The colours that make a horizontal run of at least `minRun` pixels in the band's page rows `top` to `bottom`, most common first. */
function longRunColours(img: Band, top: number, bottom: number, minRun: number): Uint8Array[] {
  const found = new Map<number, { colour: Uint8Array; count: number; run: number }>();
  for (let y = Math.max(0, top - img.y0); y < Math.min(img.h, bottom - img.y0); y++) {
    let runKey = -1;
    let run = 0;
    for (let x = 0; x < img.w; x++) {
      const at = (y * img.w + x) * 4;
      const key = ((img.data[at]! >> 3) << 10) | ((img.data[at + 1]! >> 3) << 5) | (img.data[at + 2]! >> 3);
      run = key === runKey ? run + 1 : 1;
      runKey = key;
      const entry = found.get(key) ?? { colour: img.data.slice(at, at + 3), count: 0, run: 0 };
      entry.count++;
      entry.run = Math.max(entry.run, run);
      found.set(key, entry);
    }
  }
  return [...found.values()]
    .filter((c) => c.run >= minRun)
    .sort((p, q) => q.count - p.count)
    .map((c) => c.colour);
}

/**
 * Selects the message with `text` the way a person does (tap on a phone, click elsewhere) and finds its selection ring
 * in screenshots: a colour new to the row that draws long straight lines around it, other than its background.
 */
async function selectAndFindRing(page: Page, context: BrowserContext, text: string, phone: boolean): Promise<Ring> {
  const message = page.getByText(text);
  await message.scrollIntoViewIfNeeded();
  const { width, height } = page.viewportSize()!;
  // The message's row and 6 px around it, across the whole screen.
  const shoot = async () => {
    const row = await message.evaluate((el) => {
      const r = el.closest("li")!.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    });
    const y0 = Math.max(0, Math.floor(row.top) - 6);
    const png = await page.screenshot({ clip: { x: 0, y: y0, width, height: Math.min(height, Math.ceil(row.bottom) + 6) - y0 } });
    return { row, y0, png };
  };
  await page.mouse.move(0, 0);
  const before = await shoot();
  if (phone) await message.tap();
  else await message.click();
  await page.mouse.move(0, 0);
  // A tap on a phone also brings up the message's buttons, which may scroll it; the ring is drawn by the next frame.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const after = await shoot();

  // Decode both screenshots in a blank page of the same browser.
  const blank = await context.newPage();
  try {
    const decode = async (shot: { y0: number; png: Buffer }): Promise<Band> => {
      const { w, h, b64 } = await blank.evaluate(async (png) => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const g = canvas.getContext("2d")!;
        g.drawImage(bitmap, 0, 0);
        const bytes = new Uint8Array(g.getImageData(0, 0, bitmap.width, bitmap.height).data.buffer);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { w: bitmap.width, h: bitmap.height, b64: btoa(binary) };
      }, shot.png.toString("base64"));
      return { w, h, y0: shot.y0, data: new Uint8Array(Buffer.from(b64, "base64")) };
    };
    const a = await decode(after);
    const b = await decode(before);
    const { row } = after;
    const rowWidth = row.right - row.left;
    const rowHeight = row.bottom - row.top;
    const middle = Math.round((row.top + row.bottom) / 2);
    const centre = Math.round((row.left + row.right) / 2);

    // Colours drawing lines across the row once it is selected that no line around it had before, other than the
    // row's own background (the colour most of its middle pixel row shows): the most common is the ring.
    const old = longRunColours(b, Math.floor(before.row.top) - 6, Math.ceil(before.row.bottom) + 6, rowWidth * 0.25);
    const background = longRunColours(a, middle, middle + 1, 0)[0]!;
    // How far apart two colours are: the largest difference in one channel.
    const gap = (c: ArrayLike<number>, d: ArrayLike<number>) => Math.max(Math.abs(c[0]! - d[0]!), Math.abs(c[1]! - d[1]!), Math.abs(c[2]! - d[2]!));
    const ring = longRunColours(a, 0, Infinity, rowWidth * 0.5).find((c) => gap(c, background) > 24 && !old.some((o) => gap(o, c) <= 24));
    if (!ring) return { width, left: null, right: null, top: false, bottom: false };

    // Columns and pixel rows the ring draws a side along, within 6 px of the row.
    const isRing = (x: number, y: number) => gap(a.data.subarray((y * a.w + x) * 4), ring) <= 40;
    const columns: number[] = [];
    for (let x = Math.max(0, Math.floor(row.left) - 6); x < Math.min(a.w, Math.ceil(row.right) + 6); x++) {
      let n = 0;
      for (let y = 0; y < a.h; y++) if (isRing(x, y)) n++;
      if (n >= rowHeight * 0.5) columns.push(x);
    }
    const lines: number[] = [];
    for (let y = 0; y < a.h; y++) {
      let n = 0;
      for (let x = 0; x < a.w; x++) if (isRing(x, y)) n++;
      if (n >= rowWidth * 0.4) lines.push(y + a.y0);
    }
    const leftSide = columns.filter((x) => x < centre);
    const rightSide = columns.filter((x) => x >= centre);
    return {
      width,
      left: leftSide.length ? Math.min(...leftSide) : null,
      right: rightSide.length ? Math.max(...rightSide) : null,
      top: lines.some((y) => y < middle),
      bottom: lines.some((y) => y > middle),
    };
  } finally {
    await blank.close();
  }
}

browserTest("selected message's ring sits inside the phone screen's edges_case252", async () => {
  const { page, context } = await openWithoutNativeDialogs({ phone: true });
  try {
    const ring = await selectAndFindRing(page, context, "hello helper, a message long enough to fill a row", true);
    // All four sides show, and at least 2 px of screen lie outside the ring on the left and on the right.
    expect({ top: ring.top, bottom: ring.bottom, left: ring.left !== null, right: ring.right !== null }).toEqual({
      top: true,
      bottom: true,
      left: true,
      right: true,
    });
    expect(ring.left!).toBeGreaterThanOrEqual(2);
    expect(ring.width - 1 - ring.right!).toBeGreaterThanOrEqual(2);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("selected message's ring shows all four sides on a desktop_case252", async () => {
  const { page, context } = await openWithoutNativeDialogs({ width: 1280 });
  try {
    const ring = await selectAndFindRing(page, context, "hello helper, a message long enough to fill a row", false);
    expect({ top: ring.top, bottom: ring.bottom, left: ring.left !== null, right: ring.right !== null }).toEqual({
      top: true,
      bottom: true,
      left: true,
      right: true,
    });
  } finally {
    await context.close();
  }
}, 30_000);
