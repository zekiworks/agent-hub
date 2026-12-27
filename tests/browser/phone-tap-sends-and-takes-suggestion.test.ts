// On a phone with Safari's tap rules, one tap on Send sends the draft once and one tap on the suggestion chip takes the
// suggested words, and the message box keeps the focus (the keyboard stays up) either way.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Server } from "bun";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let box: Server<undefined>;
beforeAll(() => {
  // A suggestion extension that always offers " world".
  box = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ text: " world" }) });
  hub = startHub({ humans: ["maya"], boxes: { c: { url: `http://127.0.0.1:${box.port}`, role: "complete" } } });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  box.stop(true);
});

/**
 * Safari's rule, which the test browser (Chromium) does not follow by itself: after a touch whose pointerdown the page
 * kept (preventDefault), Safari sends no mouse events and no click for that tap. Otherwise it behaves like Chromium.
 */
function safariTapRule(): void {
  let dropped = false;
  window.addEventListener("pointerdown", () => (dropped = false), { capture: true });
  window.addEventListener("pointerdown", (e) => (dropped = e.pointerType === "touch" && e.defaultPrevented));
  for (const type of ["mousedown", "mouseup", "click"]) {
    window.addEventListener(
      type,
      (e) => {
        if (!dropped) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        if (type === "click") dropped = false;
      },
      { capture: true },
    );
  }
}

/** maya's phone on the all-messages view, suggestions on, Safari's tap rule; `hello` typed in the message box. */
async function phoneWithDraft(): Promise<{ page: Page; posts: string[]; close: () => Promise<void> }> {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, hash: "#/c/all" });
  await context.addInitScript(() => localStorage.setItem("agent-bus.suggestions", "1"));
  await context.addInitScript(safariTapRule);
  await page.reload();
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/messages") posts.push(r.postData() ?? "");
  });
  const input = page.getByRole("textbox", { name: /^Message/ });
  await input.waitFor({ timeout: 10_000 });
  await input.focus();
  await page.keyboard.type("hello");
  return { page, posts, close: () => context.close() };
}

browserTest("one tap on Send sends the draft once and keeps the keyboard_case126", async () => {
  const { page, posts, close } = await phoneWithDraft();
  try {
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/messages", { timeout: 3_000 }).catch(() => {});
    // Room for a second, unwanted send to show.
    await page.waitForTimeout(500);
    expect(posts.length).toBe(1);
    expect(posts[0]).toContain("hello");
    expect(await page.getByRole("textbox", { name: /^Message/ }).inputValue()).toBe("");
    expect(await page.getByRole("textbox", { name: /^Message/ }).evaluate((el) => el === document.activeElement)).toBe(true);
  } finally {
    await close();
  }
}, 30_000);

browserTest("one tap on the suggestion chip takes the words and keeps the keyboard_case126", async () => {
  const { page, posts, close } = await phoneWithDraft();
  try {
    const chip = page.getByRole("button", { name: /world/ });
    await chip.waitFor({ state: "visible", timeout: 10_000 });
    await chip.tap();
    const input = page.getByRole("textbox", { name: /^Message/ });
    await page.waitForFunction(() => /world/.test((document.activeElement as HTMLTextAreaElement | null)?.value ?? ""), null, { timeout: 3_000 }).catch(() => {});
    expect((await input.inputValue()).trimEnd()).toBe("hello world");
    expect(await page.getByRole("textbox", { name: /^Message/ }).evaluate((el) => el === document.activeElement)).toBe(true);
    expect(posts.length).toBe(0);
  } finally {
    await close();
  }
}, 30_000);

browserTest("in the message box as one thin row nothing is suggested on a phone: the chip has no room beside the text", async () => {
  const { page, close } = await phoneWithDraft();
  try {
    const chip = page.locator(".suggest-chip");
    await chip.filter({ hasText: "world" }).waitFor({ timeout: 10_000 });
    await page.evaluate(() => localStorage.setItem("agent-bus.box", "thin"));
    await page.reload();
    const asked: string[] = [];
    page.on("request", (r) => void (r.url().includes("/api/box/") && asked.push(r.url())));
    await page.locator("#composer-input").focus();
    await page.keyboard.type("hello");
    await Bun.sleep(700);
    expect([asked, await chip.isVisible(), (await page.locator(".composer-ghost").textContent())!.trim()]).toEqual([[], false, ""]);
  } finally {
    await close();
  }
}, 30_000);
