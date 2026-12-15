// On a phone, a person can open a voice message's buttons (and reach 🗑) by tapping it, and its player still takes taps.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let chat: string;
beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  const first = await post(hub, "/api/messages", "maya", { from: "maya", to: "#general", text: "written note" });
  chat = (first.conversation?.id ?? first.message?.conversationId ?? first.conversationId)!;
  const upload = await fetch(`${hub.url}/api/files?from=maya&name=voice.webm`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", ...hub.as("maya") },
    body: new Uint8Array(2048).fill(7),
  });
  if (!upload.ok) throw new Error(`upload: ${upload.status}`);
  const { file } = (await upload.json()) as { file: { id: string } };
  await post(hub, "/api/messages", "maya", { from: "maya", to: "#general", text: "", fileIds: [file.id] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/**
 * Centres of the buttons of the message around `anchor` whose label matches `label` and that are at least `min` px
 * wide and high and on top where a finger lands there. A message is the outermost list item around what a person sees
 * of it (a voice message lists its files inside).
 */
function buttonsOf(anchor: Locator, label: RegExp, min = 1): Promise<{ x: number; y: number }[]> {
  return anchor.evaluate(
    (a, [source, min]) => {
      const pattern = new RegExp(source, "i");
      const message = [...document.querySelectorAll("li")].find((l) => l.contains(a))!;
      const out: { x: number; y: number }[] = [];
      for (const b of message.querySelectorAll("button")) {
        if (!pattern.test(`${b.title} ${b.getAttribute("aria-label") ?? ""} ${b.textContent}`)) continue;
        const r = b.getBoundingClientRect();
        if (r.width < min || r.height < min) continue;
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (hit && b.contains(hit)) out.push({ x, y });
      }
      return out;
    },
    [label.source, min] as const,
  );
}

const DELETE = /delete|🗑/;

// Two frames: the tap has been handled and the page has repainted.
const settle = (page: Page) =>
  page.evaluate(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    return promise;
  });

/** Whether 🗑 of the message is on screen, or one tap away behind the message's own "more buttons" (⋯) button. */
async function deleteWithinReach(page: Page, anchor: Locator): Promise<boolean> {
  if ((await buttonsOf(anchor, DELETE)).length > 0) return true;
  const [more] = await buttonsOf(anchor, /more|⋯/);
  if (!more) return false;
  await page.touchscreen.tap(more.x, more.y);
  await settle(page);
  return (await buttonsOf(anchor, DELETE)).length > 0;
}

browserTest("tapping a voice message on a phone opens its buttons and keeps the player usable_case122", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, width: 390, height: 750, hash: `#/c/${encodeURIComponent(chat)}` });
  try {
    const text = page.getByText("written note").first();
    await text.waitFor({ timeout: 10_000 });
    const audio = page.locator("audio").first();
    await audio.waitFor({ state: "visible", timeout: 10_000 });
    await settle(page);

    // Control: tapping a written message opens its buttons.
    expect(await buttonsOf(text, DELETE)).toEqual([]);
    const t = (await text.boundingBox())!;
    await page.touchscreen.tap(t.x + 5, t.y + t.height / 2);
    await settle(page);
    expect(await deleteWithinReach(page, text)).toBe(true);

    // The voice message: tap its player, then any finger-sized button of the message, until its 🗑 is within reach.
    expect(await buttonsOf(audio, DELETE)).toEqual([]);
    const a = (await audio.boundingBox())!;
    const targets = [{ x: a.x + a.width / 2, y: a.y + a.height / 2 }, ...(await buttonsOf(audio, /./, 40))];
    let opened = false;
    for (const p of targets) {
      await page.touchscreen.tap(p.x, p.y);
      await settle(page);
      if ((opened = await deleteWithinReach(page, audio))) break;
    }
    expect(opened).toBe(true);

    // The player itself still receives taps.
    const playerOnTop = await audio.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
    });
    expect(playerOnTop).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
