// In Safari, which shows only the tab icon a page loaded with, unread messages never swap the tab icon for one set
// later (Safari shows a letter for it); the unread count still shows in the title. Other browsers still get an unread icon.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect } from "bun:test";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const UA = {
  safari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};
const scratch = mkdtempSync(path.join(tmpdir(), "tab-icon-"));
afterAll(async () => {
  await closeBrowser();
  rmSync(scratch, { recursive: true, force: true });
});

function hubWith(brandIcon: boolean): TestHub {
  if (!brandIcon) return startHub({ humans: ["maya", "ali", "zed"] });
  const icon = path.join(scratch, "brand.png");
  copyFileSync(path.join(import.meta.dir, "../../packages/server/ui/logo-64.png"), icon);
  return startHub({ humans: ["maya", "ali", "zed"], brand: { name: "Team Hub", icon } });
}

/** maya views another conversation while ali sends her 3 messages; returns every tab-icon href seen, and the title. */
async function unreadTab(hub: TestHub, userAgent: string) {
  const html = await (await fetch(`${hub.url}/`)).text();
  const loadHrefs = [...html.matchAll(/<link\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => /rel="[^"]*icon/.test(tag))
    .map((tag) => /href="([^"]*)"/.exec(tag)![1]!.replace(/&amp;/g, "&"));
  type Sent = { message?: { conversationId: string }; conversationId?: string };
  const convId = (r: Sent) => (r.message?.conversationId ?? r.conversationId)!;
  const other = convId(await post<Sent>(hub, "/api/messages", "maya", { from: "maya", to: "zed", text: "elsewhere" }));
  const dm = convId(await post<Sent>(hub, "/api/messages", "maya", { from: "maya", to: "ali", text: "hi ali" }));

  const context = await (await browser()).newContext({ viewport: { width: 1280, height: 800 }, userAgent });
  try {
    await context.addInitScript((s) => {
      localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", "maya");
      const seen: string[] = ((window as Window & { __iconHrefs?: string[] }).__iconHrefs = []);
      const note = (n: Node) => {
        if (n instanceof HTMLLinkElement && /icon/i.test(n.rel)) seen.push(n.getAttribute("href") ?? "");
      };
      new MutationObserver((ms) => {
        for (const m of ms) (m.type === "attributes" ? [m.target] : [...m.addedNodes]).forEach(note);
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["href", "rel"] });
    }, hub.session("maya")!);
    const page = await context.newPage();
    // The page's live socket is up once it hears from the Hub; only then can it learn of new messages.
    const live = new Promise<void>((resolve) => page.on("websocket", (ws) => ws.on("framereceived", () => resolve())));
    await page.goto(`${hub.url}/#/c/${encodeURIComponent(other)}`);
    await page.getByText("elsewhere").first().waitFor({ timeout: 10_000 });
    await live;
    for (let i = 0; i < 3; i++) await post(hub, "/api/messages", "ali", { from: "ali", conversationId: dm, text: `@maya ping ${i}` });
    await page.waitForFunction(() => /\(3\)/.test(document.title), null, { timeout: 10_000 });
    // Give any icon update that follows the title a moment to land.
    await page.waitForTimeout(500);
    const state = await page.evaluate(() => ({
      title: document.title,
      seen: (window as unknown as Window & { __iconHrefs: string[] }).__iconHrefs,
      now: [...document.querySelectorAll<HTMLLinkElement>("link[rel~=icon]")].filter((l) => l.isConnected).map((l) => l.getAttribute("href")!),
    }));
    return { ...state, loadHrefs };
  } finally {
    await context.close();
  }
}

for (const brandIcon of [false, true]) {
  const which = brandIcon ? "a brand icon" : "the default icon";

  browserTest(`Safari keeps the tab icon it loaded with while messages are unread, with ${which}_case129`, async () => {
    const hub = hubWith(brandIcon);
    try {
      const { title, seen, now, loadHrefs } = await unreadTab(hub, UA.safari);
      expect(title).toContain("(3)");
      expect(seen.filter((h) => !loadHrefs.includes(h))).toEqual([]);
      expect(now.length).toBe(1);
      const res = await fetch(new URL(now[0]!, hub.url));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("image/");
    } finally {
      await hub.stop();
    }
  }, 30_000);

  browserTest(`Chrome shows an unread tab icon with ${which}_case129`, async () => {
    const hub = hubWith(brandIcon);
    try {
      const { title, now, loadHrefs } = await unreadTab(hub, UA.chrome);
      expect(title).toContain("(3)");
      expect(now.length).toBe(1);
      expect(loadHrefs).not.toContain(now[0]);
    } finally {
      await hub.stop();
    }
  }, 30_000);
}
