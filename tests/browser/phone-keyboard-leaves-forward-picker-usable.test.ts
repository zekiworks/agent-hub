// On a phone, with the on-screen keyboard up, the Forward recipient picker (search, recipients, Forward button) stays
// in the part of the screen the keyboard leaves visible.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const HEIGHT = 750;
/** What the keyboard leaves visible (a 336 px keyboard over a 750 px screen). */
const VISIBLE = 414;

let hub: TestHub;
let conversation: string;
const agents: { connection: { close(): void } }[] = [];
beforeAll(async () => {
  // Enough people and agents that the recipient list holds more rows than fit on screen.
  hub = startHub({ humans: ["maya", ...Array.from({ length: 10 }, (_, i) => `person${i}`)] });
  for (let i = 0; i < 8; i++) agents.push(await connectAgent(hub, `agent${i}`));
  const sent = await post<{ conversation: { id: string } }>(hub, "/api/messages", "maya", {
    from: "maya",
    to: "@agent0",
    text: "forward me",
  });
  conversation = sent.conversation.id;
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

interface Box {
  top: number;
  bottom: number;
}
interface Layout {
  dialog: Box;
  search: Box;
  /** Options fully inside both the visible strip and their list's box. */
  optionsSeen: number;
  firstOptionSeen: boolean;
  lastOptionReachable: boolean;
  forwardReachable: boolean;
}

/** Where the open picker's parts are against the visible strip 0..vis, then scrolled to the end as a finger would. */
function measure(page: Page, vis: number): Promise<Layout> {
  return page.evaluate((vis) => {
    const dialog = [...document.querySelectorAll("dialog")].find((d) => d.open)!;
    const box = (el: Element): { top: number; bottom: number } => {
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
    };
    const inView = (el: Element | undefined): boolean => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.top >= -1 && r.bottom <= vis + 1;
    };
    const search = dialog.querySelector('input[role="combobox"], input[type="search"]')!;
    const options = [...dialog.querySelectorAll('[role="option"]')];
    const listOf = (o: Element) => o.closest('[role="listbox"]') ?? o.parentElement!;
    const seen = (o: Element): boolean => {
      const r = o.getBoundingClientRect();
      const l = listOf(o).getBoundingClientRect();
      return r.height > 0 && r.top >= Math.max(0, l.top) - 1 && r.bottom <= Math.min(vis, l.bottom) + 1;
    };
    const forward = [...dialog.querySelectorAll("button")].find((b) => /^Forward\b/.test(b.textContent?.trim() ?? ""));
    const result = {
      dialog: box(dialog),
      search: box(search),
      optionsSeen: options.filter(seen).length,
      firstOptionSeen: options.length > 0 && seen(options[0]!),
      lastOptionReachable: false,
      forwardReachable: inView(forward),
    };
    // Scroll every scrollable ancestor of the last option to its end, then of the Forward button.
    const scrollEnd = (el: Element | undefined) => {
      for (let p = el?.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight) p.scrollTop = p.scrollHeight;
    };
    const last = options[options.length - 1];
    scrollEnd(last);
    result.lastOptionReachable = inView(last) && seen(last!);
    scrollEnd(forward);
    result.forwardReachable ||= inView(forward);
    return result;
  }, vis);
}

browserTest("phone keyboard leaves the Forward recipient picker visible and usable_case153", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, height: HEIGHT, hash: `#/c/${encodeURIComponent(conversation)}` });
  try {
    // The message's Forward action by its label; on a phone it is tucked away until a tap, so it is pressed directly.
    const action = page.locator('button[aria-label^="Forward message #"]').first();
    await action.waitFor({ state: "attached", timeout: 10_000 });
    await action.evaluate((b: HTMLElement) => b.click());
    const search = page.getByRole("dialog").getByRole("combobox").first();
    await search.waitFor({ timeout: 10_000 });
    await page.getByRole("option").first().waitFor({ timeout: 10_000 });

    // Control: without the keyboard the whole picker is on screen.
    const before = await measure(page, HEIGHT);
    expect(before.dialog.top).toBeGreaterThanOrEqual(0);
    expect(before.dialog.bottom).toBeLessThanOrEqual(HEIGHT + 1);
    expect(before.firstOptionSeen).toBe(true);

    // The keyboard comes up over the page: the visual viewport shrinks, the layout viewport does not (as on iOS).
    await search.focus();
    await page.evaluate((h) => {
      const vv = window.visualViewport!;
      Object.defineProperty(vv, "height", { configurable: true, get: () => h });
      vv.dispatchEvent(new Event("resize"));
    }, VISIBLE);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const up = await measure(page, VISIBLE);
    expect(up.dialog.top).toBeGreaterThanOrEqual(0);
    expect(up.dialog.bottom).toBeLessThanOrEqual(VISIBLE + 1);
    expect(up.search.top).toBeGreaterThanOrEqual(0);
    expect(up.search.bottom).toBeLessThanOrEqual(VISIBLE + 1);
    expect(up.optionsSeen).toBeGreaterThan(0);
    expect(up.lastOptionReachable).toBe(true);
    expect(up.forwardReachable).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);
