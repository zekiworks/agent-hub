// A browser keeps one push subscription per site, whichever Hub made it (Can #36028): after a Hub at the same
// address was reinstalled with fresh data (a new key), the device's subscription is still the old Hub's, and the new
// Hub's pushes to it fail. The page must not say notifications are on then: it offers them, and Turn on replaces the old
// subscription with one for this Hub's key. A subscription this Hub has for the person is left alone.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { fullChromePath as chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

if (!chromePath) console.warn("push key tests skipped: no full Chromium (set CHROME_FULL_PATH)");
const browserTest: typeof test = (chromePath ? test : test.skip) as typeof test;

/** A P-256 public key as an uncompressed point, base64url: a device's p256dh, or another Hub's VAPID key. */
function p256(): string {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url");
}

const deviceKeys = (): { p256dh: string; auth: string } => ({ p256dh: p256(), auth: randomBytes(16).toString("base64url") });

let hub: TestHub;
let hubKey: string;
let browser: Browser;
// The push service the device's subscriptions point at: it answers the Hub's pushes. A device under /gone/ or
// /missing/ is no longer there (410, 404), as a push service says of an ended subscription; /broken/ is the push
// service failing (503), which says nothing about the device.
let pushService: Bun.Server<undefined>;
const PUSH_ANSWERS: Record<string, number> = { gone: 410, missing: 404, broken: 503 };

beforeAll(async () => {
  pushService = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => new Response(null, { status: PUSH_ANSWERS[new URL(req.url).pathname.split("/")[1] ?? ""] ?? 201 }),
  });
  // The test's push service is a local address, which the Hub accepts only with this option.
  hub = startHub({ humans: ["carol", "dave", "erin", "frank", "gina", "hal", "ivy", "jack", "kim", "lea"], pushAnyEndpoint: true });
  hubKey = ((await (await fetch(`${hub.url}/api/push/key`, { headers: hub.as("carol") })).json()) as { publicKey: string }).publicKey;
  if (chromePath) browser = await chromium.launch({ executablePath: chromePath, args: ["--headless=new"] });
});
afterAll(async () => {
  await browser?.close();
  await hub.stop();
  pushService.stop(true);
});

interface Device {
  /** The subscription the browser has when the page opens, and the key it was made for. */
  endpoint: string;
  madeFor: string;
  keys: { p256dh: string; auth: string };
  /** The endpoint the push service gives a new subscription. */
  next: string;
}

/**
 * The website as `human` on a device that allowed notifications and was just set up (the first screen's offer is due).
 * Headless Chromium has no push service, so the page's PushManager stands in for one; `pushLog` records the
 * subscriptions the page ended and the keys it subscribed with.
 */
async function open(
  human: string,
  device: Device,
  stored: Record<string, string> = { "agent-bus.pushOffer": "ask" },
  { width = 390, before }: { width?: number; before?: (page: Page) => Promise<unknown> } = {},
): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: 844 }, permissions: ["notifications"] });
  await context.addInitScript(
    ([s, human, device, stored]) => {
      if (s) localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", human);
      for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
      const bytes = (b64: string) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer;
      const text = (key: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const log = { unsubscribed: [] as string[], subscribedWith: [] as string[] };
      Reflect.set(window, "pushLog", log);
      const make = (endpoint: string, key: ArrayBuffer) => {
        const made = { endpoint, expirationTime: null, keys: device.keys };
        return {
          ...made,
          options: { userVisibleOnly: true, applicationServerKey: key },
          getKey: () => null,
          toJSON: () => made,
          unsubscribe: async () => (log.unsubscribed.push(endpoint), (current = null), true),
        };
      };
      let current: ReturnType<typeof make> | null = make(device.endpoint, bytes(device.madeFor));
      PushManager.prototype.getSubscription = async () => {
        // A test sets lookupFails to make the browser's own lookup fail.
        if (Reflect.get(window, "lookupFails")) throw new DOMException("lookup failed", "AbortError");
        return current as unknown as PushSubscription | null;
      };
      PushManager.prototype.subscribe = async (options?: PushSubscriptionOptionsInit) => {
        const key = new Uint8Array(options!.applicationServerKey as Uint8Array).buffer;
        log.subscribedWith.push(text(key));
        return (current = make(current?.endpoint ?? device.next, key)) as unknown as PushSubscription;
      };
    },
    [hub.session(human) ?? "", human, device, stored] as const,
  );
  const page = await context.newPage();
  await before?.(page);
  await page.goto(`${hub.url}/#/c/all`);
  return page;
}

function device(madeFor: string): Device {
  return {
    endpoint: `${pushService.url}push/${crypto.randomUUID()}`,
    madeFor,
    keys: deviceKeys(),
    next: `${pushService.url}push/${crypto.randomUUID()}`,
  };
}

/** Gives the Hub `device`'s subscription for `human`, as turning notifications on did. */
async function subscribed(human: string, d: Device): Promise<void> {
  const res = await fetch(`${hub.url}/api/push/subscribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...hub.as(human) },
    body: JSON.stringify({ subscription: { endpoint: d.endpoint, expirationTime: null, keys: d.keys } }),
  });
  expect(res.ok).toBe(true);
}

/** Whom the Hub sends each of these endpoints' pushes to. */
function hubHas(...endpoints: string[]): Record<string, string | undefined> {
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"), { readonly: true });
  try {
    const owner = db.query<{ human: string }, [string]>("SELECT human FROM push_subscriptions WHERE endpoint = ?1");
    return Object.fromEntries(endpoints.map((e) => [e, owner.get(e)?.human]));
  } finally {
    db.close();
  }
}

const pushLog = (page: Page) => page.evaluate(() => Reflect.get(window, "pushLog") as { unsubscribed: string[]; subscribedWith: string[] });
const offer = (page: Page) => page.getByRole("dialog", { name: /notification/i });

browserTest("a device subscribed for another Hub at this address is offered notifications, and Turn on subscribes it for this Hub instead", async () => {
  const d = device(p256());
  const page = await open("carol", d);
  try {
    await offer(page).getByRole("button", { name: "Turn on" }).click({ timeout: 10_000 });
    await offer(page).getByText(/notifications are on/i).waitFor({ timeout: 5_000 });
    // The old Hub's subscription is ended, and the new one is made for this Hub's key and given to it.
    expect(await pushLog(page)).toEqual({ unsubscribed: [d.endpoint], subscribedWith: [hubKey] });
    expect(hubHas(d.endpoint, d.next)).toEqual({ [d.endpoint]: undefined, [d.next]: "carol" });
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("a device marked as getting notifications from another Hub's subscription loses the mark when the page opens, without any offer", async () => {
  const d = device(p256());
  // The first-screen offer is long done: only the start-up check can notice.
  const page = await open("gina", d, { "agent-bus.pushOffer": "done", "agent-bus.push": "1" });
  try {
    await page.waitForFunction(() => localStorage.getItem("agent-bus.push") === null, null, { timeout: 10_000 });
    expect(await offer(page).count()).toBe(0);
    expect(await pushLog(page)).toEqual({ unsubscribed: [], subscribedWith: [] });
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("a device this Hub already notifies is not offered notifications again, and its subscription is kept", async () => {
  const d = device(hubKey);
  await subscribed("dave", d);
  const page = await open("dave", d);
  try {
    // The offer is settled once the page has looked at this device's subscription.
    await page.waitForFunction(() => localStorage.getItem("agent-bus.pushOffer") === "done", null, { timeout: 10_000 });
    expect(await offer(page).isVisible()).toBe(false);
    expect(await pushLog(page)).toEqual({ unsubscribed: [], subscribedWith: [] });
    expect(hubHas(d.endpoint)).toEqual({ [d.endpoint]: "dave" });
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("a subscription this Hub has for someone else on the browser is offered again, and Turn on gives it to who is signed in", async () => {
  const d = device(hubKey);
  await subscribed("frank", d);
  const page = await open("erin", d);
  try {
    await offer(page).getByRole("button", { name: "Turn on" }).click({ timeout: 10_000 });
    await offer(page).getByText(/notifications are on/i).waitFor({ timeout: 5_000 });
    // Made for this Hub's key: the same subscription, now erin's.
    expect(await pushLog(page)).toEqual({ unsubscribed: [], subscribedWith: [] });
    expect(hubHas(d.endpoint)).toEqual({ [d.endpoint]: "erin" });
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("a failed check with the Hub keeps the mark and the offer, Settings says so with Check again, and a later check finds it on", async () => {
  const d = device(hubKey);
  await subscribed("hal", d);
  let failing = true;
  const errors: string[] = [];
  // The Hub's answer fails from the start: the start-up check and the first-screen offer get no answer either.
  const page = await open("hal", d, { "agent-bus.pushOffer": "ask", "agent-bus.push": "1" }, {
    width: 1280,
    before: async (p) => {
      p.on("pageerror", (err) => errors.push(err.message));
      await p.route("**/api/push/known", (route) => (failing ? route.fulfill({ status: 503, body: "down" }) : route.continue()));
    },
  });
  try {
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    const again = page.getByRole("button", { name: "Check again" });
    await again.waitFor({ timeout: 10_000 });
    await page.getByText(/couldn't check whether this device/i).waitFor({ timeout: 5_000 });
    // Nothing was decided on the failed answer: still marked, the first-screen offer still due, no card shown.
    expect(await page.evaluate(() => [localStorage.getItem("agent-bus.push"), localStorage.getItem("agent-bus.pushOffer")])).toEqual(["1", "ask"]);
    expect(await offer(page).count()).toBe(0);
    failing = false;
    await again.click();
    await page.getByText(/on for this device/i).waitFor({ timeout: 5_000 });
    // The failure was not kept as the answer, and the device's subscription was neither replaced nor given up.
    expect(await page.evaluate(() => localStorage.getItem("agent-bus.push"))).toBe("1");
    expect(await pushLog(page)).toEqual({ unsubscribed: [], subscribedWith: [] });
    expect(hubHas(d.endpoint)).toEqual({ [d.endpoint]: "hal" });
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("a failed lookup in the browser is the same: the mark stays, Settings offers Check again, and a later check finds it on", async () => {
  const d = device(hubKey);
  await subscribed("hal", d);
  const errors: string[] = [];
  const page = await open("hal", d, { "agent-bus.pushOffer": "ask", "agent-bus.push": "1" }, {
    width: 1280,
    before: async (p) => {
      p.on("pageerror", (err) => errors.push(err.message));
      await p.addInitScript(() => Reflect.set(window, "lookupFails", true));
    },
  });
  try {
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    const again = page.getByRole("button", { name: "Check again" });
    await again.waitFor({ timeout: 10_000 });
    expect(await page.evaluate(() => [localStorage.getItem("agent-bus.push"), localStorage.getItem("agent-bus.pushOffer")])).toEqual(["1", "ask"]);
    await page.evaluate(() => Reflect.set(window, "lookupFails", false));
    await again.click();
    await page.getByText(/on for this device/i).waitFor({ timeout: 5_000 });
    expect(await pushLog(page)).toEqual({ unsubscribed: [], subscribedWith: [] });
    expect(errors).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 30_000);

// 1.2.2 new-user pass: the Hub forgot the subscription, but Settings said "On for this device" until a reload. And Turn
// on then gave the Hub the same dead endpoint again, so the next test failed too (Codex #37451): the browser's
// subscription is ended, and Turn on makes a new one.
for (const [status, path, human] of [[410, "gone", "ivy"], [404, "missing", "jack"]] as const) {
  browserTest(`a test the push service answers with ${status} turns Settings to Off at once, and Turn on subscribes anew so the next test works`, async () => {
    const d = { ...device(hubKey), endpoint: `${pushService.url}${path}/${crypto.randomUUID()}` };
    await subscribed(human, d);
    const page = await open(human, d, { "agent-bus.pushOffer": "done", "agent-bus.push": "1" }, { width: 1280 });
    try {
      await page.locator("#settings-btn").click({ timeout: 10_000 });
      const settings = page.locator("#settings-dialog");
      await settings.getByText(/on for this device/i).waitFor({ timeout: 10_000 });
      await settings.getByRole("button", { name: "Send me a test" }).click();
      await settings
        .getByText(
          `Off on this device. The test failed (the push service answered HTTP ${status}), so the Hub stopped sending to ` +
            "this device. Turn on to get them again."
        )
        .waitFor({ timeout: 10_000 });
      expect(await settings.getByRole("button", { name: "Send me a test" }).count()).toBe(0);
      expect(hubHas(d.endpoint)).toEqual({ [d.endpoint]: undefined });
      expect(await page.evaluate(() => localStorage.getItem("agent-bus.push"))).toBeNull();
      expect(await pushLog(page)).toEqual({ unsubscribed: [d.endpoint], subscribedWith: [] });

      await settings.getByRole("button", { name: "Turn on" }).click();
      await settings.getByText(/on for this device/i).waitFor({ timeout: 10_000 });
      // A new subscription, at a new endpoint, is the one the Hub has now.
      expect(d.next).not.toBe(d.endpoint);
      expect(await pushLog(page)).toEqual({ unsubscribed: [d.endpoint], subscribedWith: [hubKey] });
      expect(hubHas(d.endpoint, d.next)).toEqual({ [d.endpoint]: undefined, [d.next]: human });
      await settings.getByRole("button", { name: "Send me a test" }).click();
      await settings.getByText("Sent: it should show in a moment.", { exact: false }).waitFor({ timeout: 10_000 });
    } finally {
      await page.context().close();
    }
  }, 30_000);
}

// A push service that failed, or that the Hub could not reach, says nothing about the device: its subscription stays,
// in the browser and on the Hub, and Settings still says On.
for (const [what, endpoint, human] of [
  ["answers 503", () => `${pushService.url}broken/${crypto.randomUUID()}`, "kim"],
  ["does not answer", () => `http://127.0.0.1:9/push/${crypto.randomUUID()}`, "lea"],
] as const) {
  browserTest(`a test whose push service ${what} keeps the subscription and leaves Settings On`, async () => {
    const d = { ...device(hubKey), endpoint: endpoint() };
    await subscribed(human, d);
    const page = await open(human, d, { "agent-bus.pushOffer": "done", "agent-bus.push": "1" }, { width: 1280 });
    try {
      await page.locator("#settings-btn").click({ timeout: 10_000 });
      const settings = page.locator("#settings-dialog");
      await settings.getByText(/on for this device/i).waitFor({ timeout: 10_000 });
      await settings.getByRole("button", { name: "Send me a test" }).click();
      await settings.getByText(/The test failed: /).waitFor({ timeout: 15_000 });
      expect(await settings.getByText(/on for this device/i).count()).toBe(1);
      expect(await settings.getByRole("button", { name: "Send me a test" }).count()).toBe(1);
      expect(await pushLog(page)).toEqual({ unsubscribed: [], subscribedWith: [] });
      expect(hubHas(d.endpoint)).toEqual({ [d.endpoint]: human });
      expect(await page.evaluate(() => localStorage.getItem("agent-bus.push"))).toBe("1");
    } finally {
      await page.context().close();
    }
  }, 30_000);
}
