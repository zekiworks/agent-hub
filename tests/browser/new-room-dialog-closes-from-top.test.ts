// On a phone, the New room dialog offers a close control at its top that can be pressed and closes the dialog.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "dave"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("New room dialog can be closed from its top on a phone_case266", async () => {
  const { page, context } = await openSite(hub, { width: 390, height: 750 });
  try {
    const open = page.getByRole("button", { name: "+ Room", exact: true });
    await open.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await open.click({ timeout: 5_000 });
    const dialog = page.getByRole("dialog").filter({ hasText: "New room" });
    await dialog.waitFor({ state: "visible", timeout: 5_000 });

    // Close controls a person recognises: named "Close…" (label, title or text) or shown as ✕ / ×.
    const found = await dialog.evaluate((d) => {
      const box = d.getBoundingClientRect();
      const top = box.top + Math.min(box.height / 4, 120);
      return [...d.querySelectorAll("button")].flatMap((b, index) => {
        const name = `${b.getAttribute("aria-label") ?? ""} ${b.getAttribute("title") ?? ""} ${b.textContent ?? ""}`;
        if (!/close|✕|×/i.test(name)) return [];
        const r = b.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const onScreen = r.width > 0 && y >= 0 && y < innerHeight && x >= 0 && x < innerWidth;
        const pressable = onScreen && b.contains(document.elementFromPoint(x, y));
        return pressable && y <= top ? [index] : [];
      });
    });
    expect(found.length).toBeGreaterThan(0);

    await dialog.locator("button").nth(found[0]!).click({ timeout: 5_000 });
    await dialog.waitFor({ state: "hidden", timeout: 5_000 });
  } finally {
    await context.close();
  }
}, 30_000);
