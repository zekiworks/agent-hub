// An HTML file opened in the Workspace that takes the focus by itself, as it loads or later, leaves the message being
// written alone (Codex #45034); a press in it, and what is typed then, are the page's.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openFilesTab, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const PAGE = `<!doctype html><body style="margin:0"><input id="filter" autofocus style="display:block;height:60px;width:300px"><input id="other" style="display:block;height:60px;width:300px">
<script>document.getElementById("filter").focus();</script>`;
/** A report with a box of its own; `takes`: takes the focus that many ms after it loaded. */
const report = (name: string, takes?: number): string =>
  `<!doctype html><meta name="agent-hub-follow" content="latest"><h1>${name}</h1><input id="filter">${takes === undefined ? "" : `<script>setTimeout(() => document.getElementById("filter").focus(), ${takes})</script>`}`;
let hub: TestHub;
let room: string;

async function upload(name: string, body: string): Promise<string> {
  const res = await fetch(`${hub.url}/api/files?from=carol&name=${name}`, { method: "POST", headers: { "Content-Type": "text/html", ...hub.as("carol") }, body });
  return ((await res.json()) as { file: { id: string } }).file.id;
}
async function publish(name: string, body: string, to = room): Promise<void> {
  const fileId = await upload(`${name}.html`, body);
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: to, text: name, fileIds: [fileId] });
  await post(hub, `/api/conversations/${encodeURIComponent(to)}/published`, "carol", { from: "carol", fileId, name });
}

/**
 * Writes "Before and after." in the message box; between its words the open page takes the focus and has to lose it again.
 * Not while a key is pressed: one that comes in that very moment is the page's, in any browser.
 */
async function write(page: Page): Promise<void> {
  for (const words of ["Before", " and", " after."]) {
    await page.keyboard.type(words);
    await page.frameLocator("iframe.doc-frame").locator("#filter").evaluate(async (filter) => {
      for (const has of [true, false]) {
        if (has) filter.focus();
        for (const end = Date.now() + 5000; document.hasFocus() !== has; await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error(has ? "The page could not take the focus" : "The page kept the focus");
      }
    });
    await page.waitForFunction(() => document.activeElement?.id === "composer-input", undefined, { timeout: 5000 });
  }
}

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  room = (await post(hub, "/api/messages", "carol", { from: "carol", to: "#pages", text: "A page", fileIds: [await upload("page.html", PAGE)] })).message.conversationId;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("a page just opened does not take the keyboard from the message being written; a press in it does", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1400, height: 900, hash: `#/c/${encodeURIComponent(room)}` });
  try {
    const box = page.locator("#composer-input");
    const frame = page.frameLocator("iframe.doc-frame");
    for (const again of [false, true]) {
      await box.fill("");
      if (again) await page.reload();
      else await page.locator(".file-link", { hasText: "page.html" }).click();
      await frame.locator("#filter").waitFor({ timeout: 10_000 });
      await box.click();
      await box.fill("");
      await write(page);
      expect(await box.inputValue()).toBe("Before and after.");
      expect(await frame.locator("#filter").inputValue()).toBe("");
      // The reader goes there: one press is enough.
      const at = (await frame.locator("#other").boundingBox())!;
      await page.mouse.move(at.x + 40, at.y + 20, { steps: 8 });
      await page.mouse.click(at.x + 50, at.y + 25);
      await page.keyboard.type("83", { delay: 50 });
      expect(await frame.locator("#other").inputValue()).toBe("83");
      expect(await box.inputValue()).toBe("Before and after.");
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("so it is with one that keeps itself up to date (Codex #45066)", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1400, height: 900, hash: `#/c/${encodeURIComponent(room)}` });
  try {
    await publish("Follows", PAGE.replace("<body", `<meta name="agent-hub-follow" content="latest"><body`));
    await page.locator(".file-link", { hasText: "Follows.html" }).first().click();
    await page.locator(".doc-follows").waitFor({ timeout: 10_000 });
    const box = page.locator("#composer-input");
    await box.click();
    await write(page);
    expect(await box.inputValue()).toBe("Before and after.");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("what is written in one published page goes on there when another one comes that takes the focus (Codex #45067)", async () => {
  const reports = (await post(hub, "/api/messages", "carol", { from: "carol", to: "#reports", text: "Reports" })).message.conversationId as string;
  await publish("First", report("First"), reports);
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1480, height: 970, hash: `#/c/${encodeURIComponent(reports)}` });
  try {
    await openFilesTab(page);
    await page.locator(".shared-shell").getByRole("button", { name: "Published", exact: true }).click();
    const first = page.frameLocator('.pub-card:has(.pub-name:text-is("First")) iframe.doc-frame').first();
    await first.locator("#filter").waitFor({ timeout: 10_000 });
    // Chrome drops a press on a frame that came less than half a second ago.
    await Bun.sleep(700);
    await first.locator("#filter").click();
    await page.keyboard.type("before", { delay: 50 });
    await publish("Second", report("Second", 520), reports);
    await page.locator('.pub-card:has(.pub-name:text-is("Second")) iframe.doc-frame').first().waitFor({ timeout: 10_000 });
    await Bun.sleep(1200);
    await page.keyboard.type("-after", { delay: 50 });
    expect(await first.locator("#filter").inputValue()).toBe("before-after");
    // Left with a press beside it, it is not gone back to (Codex #45088).
    await first.locator("h1").click();
    await publish("Third", report("Third", 520), reports);
    await page.locator('.pub-card:has(.pub-name:text-is("Third")) iframe.doc-frame').first().waitFor({ timeout: 10_000 });
    await Bun.sleep(1200);
    await page.keyboard.type("lost", { delay: 50 });
    expect(await first.locator("#filter").inputValue()).toBe("before-after");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
