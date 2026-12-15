// The sign-in page offers a passkey only at an address where the browser accepts the Hub's passkey name; elsewhere it
// offers no passkey button and still shows a way to sign in.
import { afterAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const hubs: TestHub[] = [];
afterAll(async () => {
  await closeBrowser();
  for (const hub of hubs) await hub.stop();
});

/** What the sign-in page at `http://<host>:<port>/auth` offers on a Hub whose passkey name is `rpId`. */
async function signInPage(rpId: string, host: "localhost" | "127.0.0.1") {
  const hub = startHub({ humans: ["carol"], auth: { rpId } });
  hubs.push(hub);
  const context = await (await browser()).newContext();
  try {
    const page: Page = await context.newPage();
    await page.goto(`http://${host}:${new URL(hub.url).port}/auth`);
    // The page has settled once some card with a heading or button is visible.
    await page.waitForFunction(
      () => [...document.querySelectorAll("button, a, h1, h2")].some((e) => (e as HTMLElement).checkVisibility() && e.textContent?.trim()),
      undefined,
      { timeout: 10_000 },
    );
    return await page.evaluate(() => {
      const visible = (e: Element) => (e as HTMLElement).checkVisibility();
      const passkeyButtons = [...document.querySelectorAll("button")].filter((b) => visible(b) && /passkey/i.test(b.textContent ?? ""));
      const links = [...document.querySelectorAll("a[href]")].filter(visible).map((a) => (a as HTMLAnchorElement).href);
      const text = document.body.innerText;
      return { passkeyButton: passkeyButtons.length > 0, routeToSignIn: /add a device/i.test(text) || links.some((l) => !l.startsWith(location.origin)) };
    });
  } finally {
    await context.close();
  }
}

browserTest("sign-in page offers a passkey at the passkey name's own address_case154", async () => {
  expect((await signInPage("localhost", "localhost")).passkeyButton).toBe(true);
}, 30_000);

// Addresses the browser refuses for the Hub's passkey name: another name for the same machine (like a tailnet name),
// including the Hub's default localhost address when the passkey name is something else.
for (const [rpId, host] of [
  ["passkeys.test", "127.0.0.1"],
  ["passkeys.test", "localhost"],
  ["localhost", "127.0.0.1"],
] as const) {
  browserTest(`no passkey offered at ${host} when the passkey name is ${rpId}_case154`, async () => {
    expect(await signInPage(rpId, host)).toEqual({ passkeyButton: false, routeToSignIn: true });
  }, 30_000);
}
