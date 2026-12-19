// Someone who makes their passkey from a setup link (agent-hub phone, agent-hub invite) is offered notifications on the
// first screen after it (Ümit #33323, i2: "with notifications switched on in the phone's first screen"): one tap turns
// them on with the Hub, Not now ends the offer for good, and an iPhone in Safari, which cannot take them, is told to
// add the Home Screen app first instead of getting a button that cannot work.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { createInvite } from "../../packages/server/src/index";
import { fullChromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

if (!fullChromePath) console.warn("first-screen notification offer tests skipped: no full Chromium (set CHROME_FULL_PATH)");
const browserTest: typeof test = (fullChromePath ? test : test.skip) as typeof test;

let hub: TestHub;
let origin: string;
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
  // Passkeys are bound to the host name: the page is opened at localhost, the Hub's default rp ID. The test's push
  // service is a local address, which the Hub accepts only with pushAnyEndpoint.
  hub = startHub({ humans: ["maya", "uma", "ezra"], auth: { rpId: "localhost" }, pushAnyEndpoint: true });
  origin = `http://localhost:${new URL(hub.url).port}`;
  if (fullChromePath) browser = await chromium.launch({ executablePath: fullChromePath, args: ["--headless=new"] });
});
afterAll(async () => {
  await browser?.close();
  await hub.stop();
  pushService.stop(true);
});

/** A device's push subscription as a browser would make it: a P-256 public key and a 16-byte secret. */
function deviceKeys(): { p256dh: string; auth: string } {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  return { p256dh: point.toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

/**
 * A new device (allowing notifications when asked, with Touch ID or the like) on which `human` opens their setup link
 * and makes their passkey; resolves on the first screen after it. Headless Chromium has no push service, so the page's
 * PushManager stands in for one, subscribing to `endpoint`.
 */
async function enrolled(human: string, endpoint: string, userAgent?: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ["notifications"], ...(userAgent ? { userAgent } : {}) });
  await context.addInitScript(
    ([endpoint, keys]) => {
      const made = { endpoint, expirationTime: null, keys };
      const sub = { ...made, options: { userVisibleOnly: true }, getKey: () => null, toJSON: () => made, unsubscribe: async () => ((current = null), true) };
      let current: typeof sub | null = null;
      PushManager.prototype.getSubscription = async () => current as unknown as PushSubscription | null;
      PushManager.prototype.subscribe = async () => (current = sub) as unknown as PushSubscription;
    },
    [endpoint, deviceKeys()] as const,
  );
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  let token: string;
  try {
    token = createInvite(db, human);
  } finally {
    db.close();
  }
  await page.goto(`${origin}/auth#invite=${token}`);
  await page.getByRole("button", { name: /create passkey/i }).click({ timeout: 10_000 });
  await page.waitForURL(`${origin}/`, { timeout: 10_000 });
  return page;
}

const offer = (page: Page) => page.getByRole("dialog", { name: /notification/i });

/** What the Hub answers when asked to send this device a test notification: its status and the push service's. */
async function hubTest(human: string, endpoint: string): Promise<{ ok: boolean; status?: number }> {
  const res = await fetch(`${hub.url}/api/push/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...hub.as(human) },
    body: JSON.stringify({ endpoint }),
  });
  const body = (await res.json()) as { status?: number };
  return { ok: res.ok, status: body.status };
}

browserTest("the first screen after making a passkey from a setup link offers notifications, and Not now ends the offer for good", async () => {
  const page = await enrolled("maya", `${pushService.url}push/${crypto.randomUUID()}`);
  try {
    await offer(page).waitFor({ state: "visible", timeout: 10_000 });
    expect(await offer(page).getByRole("button", { name: "Turn on" }).isVisible()).toBe(true);
    await offer(page).getByRole("button", { name: "Not now" }).click();
    await offer(page).waitFor({ state: "hidden", timeout: 5_000 });

    // Later visits: the page has looked at this device's push state (its service worker is ready) and offers nothing.
    await page.reload();
    await page.waitForLoadState("networkidle", { timeout: 10_000 });
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
    expect(await offer(page).isVisible()).toBe(false);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("Turn on in the first screen's offer subscribes the device with the Hub in one tap", async () => {
  const id = crypto.randomUUID();
  const endpoint = `${pushService.url}push/${id}`;
  const page = await enrolled("uma", endpoint);
  try {
    await offer(page).getByRole("button", { name: "Turn on" }).click({ timeout: 10_000 });
    await offer(page).getByText(/notifications are on/i).waitFor({ timeout: 5_000 });
    // The Hub now sends this device notifications while Agent Hub is closed.
    expect(await hubTest("uma", endpoint)).toEqual({ ok: true, status: 201 });
    expect(delivered).toContain(`/push/${id}`);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("on an iPhone in Safari the first screen says to add Agent Hub to the Home Screen, with no Turn on that cannot work", async () => {
  const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
  const page = await enrolled("ezra", `${pushService.url}push/${crypto.randomUUID()}`, safari);
  try {
    await offer(page).waitFor({ state: "visible", timeout: 10_000 });
    expect(await offer(page).innerText()).toContain("Add to Home Screen");
    expect(await offer(page).getByRole("button", { name: "Turn on" }).count()).toBe(0);
  } finally {
    await page.context().close();
  }
}, 30_000);
