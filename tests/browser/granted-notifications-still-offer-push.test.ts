// A browser that allowed the site's notifications earlier, but is not subscribed to notifications while Agent Hub is
// closed, still sees an opt-in. Following it enrolls this device once, even if it asks for confirmation.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright-core";
import { fullChromePath as chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

if (!chromePath) console.warn("push opt-in test skipped: no full Chromium (set CHROME_FULL_PATH)");
const browserTest: typeof test = (chromePath ? test : test.skip) as typeof test;

/** A device's push subscription as a browser would make it: a P-256 public key and a 16-byte secret. */
function deviceKeys(): { p256dh: string; auth: string } {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  return { p256dh: point.toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

let hub: TestHub;
let browser: Browser;
// The push service this device's subscription points at: it records what the Hub delivers to it.
let pushService: Bun.Server<undefined>;
const delivered: string[] = [];

beforeAll(async () => {
  pushService = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      delivered.push(new URL(req.url).pathname);
      return new Response(null, { status: 201 });
    },
  });
  // The test's push service is a local address, which the Hub accepts only with this option.
  hub = startHub({ humans: ["carol"], pushAnyEndpoint: true });
  if (chromePath) browser = await chromium.launch({ executablePath: chromePath, args: ["--headless=new"] });
});
afterAll(async () => {
  await browser?.close();
  await hub.stop();
  pushService.stop(true);
});

/**
 * The website as carol in a browser that granted the site notifications before this visit. Headless Chromium has no
 * push service, so the page's PushManager stands in for one: `subscribed` says whether this device is subscribed
 * already when the page opens, and the Hub has its subscription then.
 */
async function openWithGrant(endpoint: string, subscribed: boolean): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["notifications"] });
  const session = hub.session("carol");
  const keys = deviceKeys();
  if (subscribed) {
    const res = await fetch(`${hub.url}/api/push/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...hub.as("carol") },
      body: JSON.stringify({ subscription: { endpoint, expirationTime: null, keys } }),
    });
    expect(res.ok).toBe(true);
  }
  await context.addInitScript(
    ([s, endpoint, keys, subscribed]) => {
      if (s) localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", "carol");
      // Where the Hub keeps the top bar's 🔔 off unless asked for (Settings), carol has asked for it.
      localStorage.setItem("agent-bus.notifyButtonShown", "1");
      const made = { endpoint, expirationTime: null, keys };
      const sub = {
        ...made,
        options: { userVisibleOnly: true },
        getKey: () => null,
        toJSON: () => made,
        unsubscribe: async () => ((current = null), true),
      };
      let current: typeof sub | null = subscribed ? sub : null;
      PushManager.prototype.getSubscription = async () => {
        Reflect.set(window, "pushAsked", true);
        return current as unknown as PushSubscription | null;
      };
      let enrollments = 0;
      Reflect.set(window, "enrollments", enrollments);
      PushManager.prototype.subscribe = async () => {
        Reflect.set(window, "enrollments", ++enrollments);
        return (current = sub) as unknown as PushSubscription;
      };
    },
    [session ?? "", endpoint, keys, subscribed] as const,
  );
  const page = await context.newPage();
  await page.goto(`${hub.url}/#/c/all`);
  return page;
}

// Look for a discoverable opt-in, not the existing Settings path which even the broken site has.
function notificationControl(page: Page) {
  const name = /notif|push|when closed|while closed|🔔/i;
  return page.getByRole("button", { name })
    .or(page.getByRole("link", { name }))
    .or(page.getByRole("switch", { name }))
    .or(page.getByRole("checkbox", { name }));
}

async function offersEnrollment(page: Page): Promise<boolean> {
  return notificationControl(page).evaluateAll((controls) => controls.some((control) => {
    if (control.matches(":checked, :disabled, [aria-checked=true], [aria-pressed=true], [aria-disabled=true]")) return false;
    const label = control.getAttribute("aria-label") || control.textContent?.trim() || control.getAttribute("title") || "";
    return !/\b(?:turn off|disable|unsubscribe|enabled|subscribed|active)\b|\b(?:notifications?|push)\s*[:—-]?\s*on$/i.test(label);
  }));
}

/** What the Hub answers when asked to send this device a test notification: its status and the push service's. */
async function hubTest(endpoint: string): Promise<{ ok: boolean; status?: number }> {
  const res = await fetch(`${hub.url}/api/push/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...hub.as("carol") },
    body: JSON.stringify({ endpoint }),
  });
  const body = (await res.json()) as { status?: number };
  return { ok: res.ok, status: body.status };
}

browserTest("allowed notifications without a push subscription still offer working push enrollment_case136", async () => {
  const id = crypto.randomUUID();
  const endpoint = `${pushService.url}push/${id}`;
  const page = await openWithGrant(endpoint, false);
  try {
    expect(await page.evaluate(() => Notification.permission)).toBe("granted");
    const control = notificationControl(page).first();
    const offerDeadline = Date.now() + 5_000;
    while (!(await offersEnrollment(page)) && Date.now() < offerDeadline) await page.waitForTimeout(75);
    expect(await offersEnrollment(page)).toBe(true);
    expect(await control.isEnabled()).toBe(true);
    expect((await hubTest(endpoint)).ok).toBe(false);
    expect(await page.evaluate(() => Reflect.get(window, "enrollments"))).toBe(0);

    page.on("dialog", (dialog) => dialog.accept());
    await control.click({ timeout: 5_000 });
    // A direct opt-in, a confirmation, and opening Settings are all valid. Don't open Settings ourselves.
    const confirm = page.getByRole("dialog").or(page.getByRole("alertdialog")).or(page.locator(":popover-open"))
      .getByRole("button", { name: /\b(?:turn on|enable|subscribe|allow|yes|confirm|continue|ok)\b/i })
      .or(page.getByRole("button", { name: /^(?:turn on|enable|subscribe|allow|yes|confirm|continue|ok)$/i })).first();
    let confirmed = false;
    const deadline = Date.now() + 5_000;
    let result = await hubTest(endpoint);
    while (!result.ok && Date.now() < deadline) {
      if (!confirmed && await confirm.isVisible()) {
        await confirm.click({ timeout: 3_000 });
        confirmed = true;
      }
      await page.waitForTimeout(75);
      result = await hubTest(endpoint);
    }
    expect(result).toEqual({ ok: true, status: 201 });
    expect(delivered).toContain(`/push/${id}`);
    if (await page.getByRole("dialog").first().isVisible()) await page.keyboard.press("Escape");
    // The Hub may have accepted the subscription just before the browser receives its response.
    const until = Date.now() + 3_000;
    while (await offersEnrollment(page) && Date.now() < until) await page.waitForTimeout(50);
    expect(await offersEnrollment(page)).toBe(false);
    expect(await page.evaluate(() => Reflect.get(window, "enrollments"))).toBe(1);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("a device already subscribed to push is not offered it again_case136", async () => {
  const page = await openWithGrant(`${pushService.url}push/${crypto.randomUUID()}`, true);
  try {
    // Let Chromium finish the initial subscription lookup and render. A site that never checks still mustn't prompt.
    await page.waitForFunction(() => Reflect.get(window, "pushAsked") === true || performance.now() >= 3_000);
    await page.evaluate(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      return promise;
    });
    expect(await offersEnrollment(page)).toBe(false);
    expect(await page.evaluate(() => Reflect.get(window, "enrollments"))).toBe(0);
  } finally {
    await page.context().close();
  }
}, 30_000);
