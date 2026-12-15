// On a phone, touching the grey completion words inserts them once and the message box keeps the focus (the
// keyboard), both for a clean tap and for a tap whose finger slips a little while on the words.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page, BrowserContext } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const DRAFT = "Please check";
const WORDS = " whether the tests pass";

let hub: TestHub;
let conversation: string;
const agents: { connection: { close(): void } }[] = [];
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  agents.push(await connectAgent(hub, "alpha"));
  const r = await post(hub, "/api/messages", "carol", { from: "carol", to: "@alpha", text: "hello" });
  conversation = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId) as string;
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

/** carol on a phone in her conversation, DRAFT typed on the keyboard and the suggested WORDS showing. */
async function withSuggestion(): Promise<{ page: Page; context: BrowserContext; box: Locator; chip: Locator }> {
  const { page, context } = await openSite(hub, { hash: `#/c/${conversation}`, phone: true, height: 750 });
  await context.addInitScript(() => {
    localStorage.setItem("agent-bus.suggestions", "1");
    // A touchscreen without a mouse.
    const match = window.matchMedia.bind(window);
    window.matchMedia = ((q: string) =>
      q.includes("hover: none")
        ? ({ matches: true, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false } as MediaQueryList)
        : match(q)) as typeof window.matchMedia;
  });
  await context.route((url) => url.pathname === "/api/state", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, boxes: { ...(body.boxes ?? {}), complete: "complete" } } });
  });
  await context.route((url) => url.pathname.startsWith("/api/box/"), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: WORDS }) }),
  );
  await page.reload();
  const box = page.getByRole("textbox").last();
  await box.tap();
  await page.keyboard.type(DRAFT);
  const chip = page.getByRole("button").filter({ hasText: WORDS.trim() }).first();
  await chip.waitFor({ state: "visible", timeout: 10_000 });
  return { page, context, box, chip };
}

async function outcome(page: Page, box: Locator) {
  // The words go in on the tap's own events; give any late click time to land too.
  await page.waitForTimeout(500);
  const value = await box.inputValue();
  return {
    text: value.trimEnd(),
    times: value.split(WORDS.trim()).length - 1,
    focused: await box.evaluate((el) => document.activeElement === el),
  };
}

const expected = { text: DRAFT + WORDS, times: 1, focused: true };

browserTest("tapping the completion on a phone inserts it once and keeps the keyboard_case132", async () => {
  const { page, context, box, chip } = await withSuggestion();
  try {
    await chip.tap();
    expect(await outcome(page, box)).toEqual(expected);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a completion tap whose finger slips a little still inserts it and keeps the keyboard_case132", async () => {
  const { page, context, box, chip } = await withSuggestion();
  try {
    const r = (await chip.boundingBox())!;
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let d = 5; d <= 30; d += 5) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - d }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(await outcome(page, box)).toEqual(expected);
  } finally {
    await context.close();
  }
}, 30_000);
