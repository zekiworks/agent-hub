// In Safari on the Mac the tab keeps the icon the page arrived with when messages become unread: Safari drops a tab
// icon the page sets later and shows a letter instead, so the page must not change it there.
import { afterAll, beforeAll, expect } from "bun:test";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const SAFARI_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
/** What the page records about its tab icon, kept on `window` by the init script. */
type IconLog = { __iconChanges: string[] };

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("Safari tab keeps the page's own icon while messages are unread_case128", async () => {
  const context = await (await browser()).newContext({ userAgent: SAFARI_MAC, viewport: { width: 1280, height: 900 } });
  try {
    const session = hub.session("carol");
    await context.addInitScript(
      ([s, h]) => {
        if (s) localStorage.setItem("agent-bus.session", s);
        localStorage.setItem("agent-bus.profile", h);
        // Every change the page makes to its tab icon after it has loaded: a new, removed or re-pointed icon link.
        const changes: string[] = ((window as unknown as IconLog).__iconChanges = []);
        const isIcon = (n: Node) => n instanceof HTMLLinkElement && /icon/i.test(n.rel);
        document.addEventListener("DOMContentLoaded", () => {
          new MutationObserver((records) => {
            for (const r of records) {
              if (r.type === "attributes" && isIcon(r.target)) changes.push(`href ${(r.target as HTMLLinkElement).href}`);
              for (const n of r.addedNodes) if (isIcon(n)) changes.push(`added ${(n as HTMLLinkElement).href}`);
              for (const n of r.removedNodes) if (isIcon(n)) changes.push(`removed ${(n as HTMLLinkElement).href}`);
            }
          }).observe(document.head, { subtree: true, childList: true, attributes: true, attributeFilter: ["href", "rel"] });
        });
      },
      [session ?? "", "carol"] as const,
    );
    const page = await context.newPage();
    await page.goto(`${hub.url}/`);
    await page.waitForLoadState("networkidle");

    // A message from Maya arrives while Carol looks elsewhere: the tab's title counts it as unread.
    await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text: "@carol the build is done" });
    await page.waitForFunction(() => /\(\d+\)/.test(document.title), undefined, { timeout: 10_000 });
    // Give an icon swap (which may wait for an image to load) time to happen, then nothing may have changed.
    await page.waitForTimeout(1_500);
    expect(await page.evaluate(() => (window as unknown as IconLog).__iconChanges)).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
