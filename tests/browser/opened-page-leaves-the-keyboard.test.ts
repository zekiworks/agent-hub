// An HTML file opened in the Workspace that takes the focus by itself, as it loads or later, leaves the message being
// written alone (Codex #45034); a press in it, and what is typed then, are the page's.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const PAGE = `<!doctype html><body style="margin:0"><input id="filter" autofocus style="display:block;height:60px;width:300px"><input id="other" style="display:block;height:60px;width:300px">
<script>const take = () => document.getElementById("filter").focus(); take(); for (const ms of [420, 1500]) setTimeout(take, ms);</script>`;
let hub: TestHub;
let room: string;

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  const res = await fetch(`${hub.url}/api/files?from=carol&name=page.html`, { method: "POST", headers: { "Content-Type": "text/html", ...hub.as("carol") }, body: PAGE });
  const { id } = ((await res.json()) as { file: { id: string } }).file;
  room = (await post(hub, "/api/messages", "carol", { from: "carol", to: "#pages", text: "A page", fileIds: [id] })).message.conversationId;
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
      await page.keyboard.type("Before a", { delay: 60 });
      await Bun.sleep(600);
      await page.keyboard.type("nd after", { delay: 120 });
      await Bun.sleep(1000);
      await page.keyboard.type(".");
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
