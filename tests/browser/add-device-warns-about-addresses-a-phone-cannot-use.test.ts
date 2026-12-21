// Add a device (1.2.2 new-user pass): the QR code encoded http://127.0.0.1 without a word, and a phone that scanned it
// opened nothing. Beside the QR, the page now says when its address is this computer's own or plain http, and how to
// give the Hub an HTTPS address, as `agent-hub phone` says it. The QR stays: the page can't know what a device reaches.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const PUBLIC = "https://hub.example.invalid";

beforeAll(() => {
  hub = startHub({ humans: ["carol"], publicUrls: [PUBLIC] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("Add a device warns beside the QR code when its address is this computer's own, and not for the Hub's HTTPS address", async () => {
  const { page, context, errors } = await openSite(hub);
  try {
    await page.goto(`${hub.url}/auth`);
    await page.getByRole("button", { name: "Add a device" }).click({ timeout: 10_000 });
    const qr = page.locator("#auth-link-qr svg");
    await qr.waitFor({ timeout: 10_000 });
    const warning = page.locator("#auth-link-warning");
    // The Hub's public HTTPS address comes first: nothing to warn about.
    expect(await page.locator("#auth-link-origin").inputValue()).toBe(PUBLIC);
    expect(await warning.isVisible()).toBe(false);

    // This page's own address, 127.0.0.1: still a QR code, and the warning says why a phone can't use it.
    await page.locator("#auth-link-origin").selectOption(new URL(hub.url).origin);
    await warning.waitFor({ state: "visible", timeout: 5_000 });
    expect(await warning.textContent()).toBe(
      "A phone can't open 127.0.0.1: it is this computer's own address. Choose another address above, or give the Hub an " +
        "HTTPS address first: on the Hub's computer, run agent-hub phone carol " +
        "(https://github.com/zekiworks/agent-hub/blob/main/docs/remote.md)."
    );
    expect(await qr.count()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
