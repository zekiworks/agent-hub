// After forwarding a message, the "Forwarded to" confirmation never covers a message or a date line the person can see.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const COUNT = 30;

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "ben"] });
  for (let i = 1; i <= COUNT; i++) {
    await post(hub, "/api/messages", "ben", { from: "ben", conversationId: "all", text: `message number ${i} from ben` });
  }
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

interface Seen {
  statusText: string;
  toastShown: boolean;
  forwardLineShown: boolean;
  covered: string[];
}

const cases = [
  { width: 390, height: 750, seq: COUNT, where: "newest" },
  { width: 390, height: 750, seq: 15, where: "scrolled to the middle" },
  { width: 1280, height: 800, seq: COUNT, where: "newest" },
];

for (const { width, height, seq, where } of cases) {
  browserTest(`forward confirmation covers no message at ${width} px, ${where}_case256`, async () => {
    const { page, context, errors } = await openSite(hub, { human: "maya", hash: "#/c/all", width, height });
    try {
      // On a narrow screen the message actions show only on demand, so the button is found by its accessible name.
      const button = page.locator(`button[aria-label="Forward message #${seq}"]`);
      await button.waitFor({ state: "attached", timeout: 10_000 });
      // The newest message sits at the bottom as the page opens; an older one is scrolled to the middle.
      if (seq !== COUNT) await button.evaluate((b) => b.closest("#message-list > *")?.scrollIntoView({ block: "center" }));
      await button.evaluate((b) => (b as HTMLElement).click());
      const search = page.getByRole("combobox", { name: "Forward to" });
      await search.fill("ben");
      await page.getByRole("option", { name: /ben/ }).first().waitFor({ timeout: 5_000 });
      await page.getByRole("dialog").getByRole("button", { name: /^Forward\b/ }).click();
      const status = page.getByRole("status").filter({ hasText: "Forwarded to" });
      await status.first().waitFor({ state: "attached", timeout: 5_000 });
      // One frame for layout to settle, well inside the time the notice is up.
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
      const seen: Seen = await status.first().evaluate((toast, seq) => {
        const r = toast.getBoundingClientRect();
        const cs = getComputedStyle(toast);
        const toastShown =
          r.width > 4 && r.height > 4 && cs.visibility !== "hidden" && cs.clipPath === "none" && cs.clip === "auto" && Number(cs.opacity) > 0;
        const scroll = document.getElementById("message-scroll")!.getBoundingClientRect();
        const list = document.getElementById("message-list")!;
        const covered: string[] = [];
        if (toastShown) {
          for (const row of list.children) {
            const m = row.getBoundingClientRect();
            // Only the part of the row inside the scroll area is on screen.
            const top = Math.max(m.top, scroll.top);
            const bottom = Math.min(m.bottom, scroll.bottom);
            if (bottom <= top) continue;
            if (r.left < m.right && r.right > m.left && r.top < bottom && r.bottom > top) covered.push((row.textContent ?? "").trim().slice(0, 40));
          }
        }
        const forwarded = list.querySelector(`[aria-label="Forward message #${seq}"]`)?.closest("#message-list > *");
        const forwardLineShown = /Forwarded to[^]*ben/.test((forwarded as HTMLElement | null)?.innerText ?? "");
        return { statusText: toast.textContent ?? "", toastShown, forwardLineShown, covered };
      }, seq);
      expect(seen.statusText).toContain("ben");
      // Some confirmation the person can see: the notice itself or the forwarded message's own line.
      expect(seen.toastShown || seen.forwardLineShown).toBe(true);
      expect(seen.covered).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
}
