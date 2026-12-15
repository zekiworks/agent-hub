// On a phone, tapping Copy on a message gives a confirmation a person can see past their fingertip, and a refused copy
// never says Copied but leaves the text where it can be copied by hand.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

declare global {
  interface Window {
    /** Texts saying "Copied" seen on screen since the watch began. */
    __copied: string[];
  }
}

let hub: TestHub;
let notes: string;
const TEXT = "The quick brown fox jumps over the lazy dog";

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  const r = await post<{ conversation?: { id: string }; message?: { conversationId: string }; conversationId?: string }>(
    hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: TEXT });
  notes = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Starts recording, every frame, the texts saying "Copied" that a person can actually see in the viewport. */
async function watchVisibleCopied(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: string[] = [];
    window.__copied = seen;
    const hidden = (el: Element | null): boolean => {
      for (; el; el = el.parentElement) {
        const s = getComputedStyle(el);
        if ((s.clipPath && s.clipPath !== "none") || (s.clip && s.clip !== "auto")) return true;
        if (Number(s.opacity) < 0.1) return true;
      }
      return false;
    };
    const tick = () => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!/(?<!\bnot\s+)\bcopied\b/i.test(n.textContent ?? "")) continue;
        const el = n.parentElement;
        if (!el || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || hidden(el)) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        const r = range.getBoundingClientRect();
        if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
        seen.push(n.textContent!.trim());
      }
      requestAnimationFrame(tick);
    };
    tick();
  });
}

const copiedSeen = (page: Page) => page.evaluate(() => window.__copied);

/** Maya's notes on a phone, with the message tapped so its actions show; returns the message's Copy button. */
async function openAndTapMessage(refuse: boolean) {
  const opened = await openSite(hub, { human: "maya", phone: true, height: 750, hash: `#/c/${encodeURIComponent(notes)}` });
  const { page, context } = opened;
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
  const message = page.getByText(TEXT).first();
  await message.waitFor({ timeout: 10_000 });
  if (refuse)
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError")) },
      });
      document.execCommand = () => false;
    });
  await message.tap();
  const copy = page.getByRole("button", { name: /^cop(y|ied)(?!.*number)/i }).filter({ visible: true }).first();
  await copy.waitFor({ timeout: 5_000 });
  return { ...opened, copy };
}

/** How many screen pixels differ clearly between two screenshots of the same page. */
async function changedPixels(page: Page, before: Buffer, after: Buffer): Promise<number> {
  return page.evaluate(async ([a, b]) => {
    const load = async (b64: string) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const g = canvas.getContext("2d")!;
      g.drawImage(bitmap, 0, 0);
      return g.getImageData(0, 0, bitmap.width, bitmap.height).data;
    };
    const [x, y] = [await load(a), await load(b)];
    let n = 0;
    const diff = (i: number) => Math.abs((x[i] ?? 0) - (y[i] ?? 0));
    for (let i = 0; i < x.length; i += 4) if (diff(i) + diff(i + 1) + diff(i + 2) > 30) n++;
    return n;
  }, [before.toString("base64"), after.toString("base64")] as const);
}

browserTest("phone: Copy visibly confirms the copy beyond the icon under the finger_case163", async () => {
  const { page, context, copy } = await openAndTapMessage(false);
  try {
    await page.waitForTimeout(300);
    const before = await page.screenshot({ animations: "disabled", caret: "hide" });
    await copy.tap();
    await page.waitForTimeout(300);
    const after = await page.screenshot({ animations: "disabled", caret: "hide" });
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(TEXT);
    const changed = await changedPixels(page, before, after);
    // A fingertip covers the button's icon; the confirmation shows over a larger area than the icon swapping glyphs.
    expect(changed).toBeGreaterThan(1200);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("phone: a refused copy never says Copied and leaves the text to copy by hand_case163", async () => {
  const { page, context, copy } = await openAndTapMessage(true);
  try {
    await watchVisibleCopied(page);
    await copy.tap();
    // A box holding the whole message appears for copying by hand.
    await page.waitForFunction(
      (t) => [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")]
        .some((f) => f.value === t && f.checkVisibility()),
      TEXT,
      { timeout: 3_000 },
    );
    await page.waitForTimeout(500);
    expect(await copiedSeen(page)).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
