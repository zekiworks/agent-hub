// A browser that allowed the site's notifications earlier, but is not subscribed to notifications while Agent Hub is
// closed, is still offered them in the top bar; one click subscribes it with the Hub, and the offer goes away.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { startHub, type TestHub } from "../support/hub";

// Chrome's headless shell reports every notification permission as "denied", even a granted one; the full browser
// in its new headless mode keeps the grant.
function findFullChrome(): string | undefined {
  if (process.env.CHROME_FULL_PATH && existsSync(process.env.CHROME_FULL_PATH)) return process.env.CHROME_FULL_PATH;
  const cache = path.join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return undefined;
  for (const dir of readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
    const exe = path.join(cache, dir, "chrome-linux64/chrome");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}
const chromePath = findFullChrome();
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
 * already when the page opens.
 */
async function openWithGrant(endpoint: string, subscribed: boolean): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["notifications"] });
  const session = hub.session("carol");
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
      PushManager.prototype.subscribe = async () => (current = sub) as unknown as PushSubscription;
    },
    [session ?? "", endpoint, deviceKeys(), subscribed] as const,
  );
  const page = await context.newPage();
  await page.goto(`${hub.url}/#/c/all`);
  return page;
}

/** The top bar's control that offers notifications. */
const offer = (page: Page) => page.getByRole("banner").getByRole("button", { name: /notif|push|when closed/i });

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

browserTest("allowed notifications without a push subscription still offer push in the top bar_case136", async () => {
  const id = crypto.randomUUID();
  const endpoint = `${pushService.url}push/${id}`;
  const page = await openWithGrant(endpoint, false);
  try {
    expect(await page.evaluate(() => Notification.permission)).toBe("granted");
    const button = offer(page);
    await button.waitFor({ state: "visible", timeout: 5_000 });
    expect(await button.isEnabled()).toBe(true);
    expect((await hubTest(endpoint)).ok).toBe(false);

    await button.click();
    await button.waitFor({ state: "hidden", timeout: 5_000 });
    // The Hub now sends this device notifications while Agent Hub is closed.
    expect(await hubTest(endpoint)).toEqual({ ok: true, status: 201 });
    expect(delivered).toContain(`/push/${id}`);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("a device already subscribed to push is not offered it again_case136", async () => {
  const page = await openWithGrant(`${pushService.url}push/${crypto.randomUUID()}`, true);
  try {
    // Once the page has looked at this device's subscription (a page that never does has no reason to offer it).
    await page.waitForFunction(() => Reflect.get(window, "pushAsked") === true, null, { timeout: 3_000 }).catch(() => undefined);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(await offer(page).isVisible()).toBe(false);
  } finally {
    await page.context().close();
  }
}, 30_000);
