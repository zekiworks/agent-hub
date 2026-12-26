// Signing in with a password (Can #35625) as a person sees it, on a desktop and on a phone: the sign-in page asks for
// name and password beside the passkey, the first screen offers a passkey once, the account page asks who is there before
// it adds a device or changes the password, and a page that is not secure says why it takes no password.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { storePassword } from "../../packages/server/src/auth";
import { hashPassword } from "../../packages/server/src/passwords";
import { browserTest, chromePath, fullChromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a new long password";
/** A folder for pictures of each step, for people to look at. */
const SHOTS = process.env.PASSWORD_SHOTS;

let hub: TestHub;
let origin: string;
let clock: { now: number };
const browsers: Browser[] = [];
const contexts: BrowserContext[] = [];

beforeEach(async () => {
  clock = { now: Date.now() };
  // Passkeys are bound to the host name: the page is opened at localhost, the Hub's default rp ID.
  hub = startHub({ humans: ["maya", "carol"], auth: { rpId: "localhost", now: () => clock.now } });
  origin = `http://localhost:${new URL(hub.url).port}`;
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  storePassword(db, "maya", await hashPassword(PASSWORD));
  db.close();
});
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
  await hub.stop();
});
afterAll(async () => {
  for (const browser of browsers) await browser.close();
});

/** A new device with a fingerprint reader or the like, `width` wide; `session` signs it in. */
async function device(width: number, options: { session?: string; full?: boolean } = {}): Promise<{ page: Page; errors: string[] }> {
  const at = options.full ? 1 : 0;
  // hub.lan stands for this computer's name on the network, opened over plain http.
  browsers[at] ??= await chromium.launch(
    options.full ? { executablePath: fullChromePath, args: ["--headless=new"] } : { executablePath: chromePath, args: ["--host-resolver-rules=MAP hub.lan 127.0.0.1"] }
  );
  const phone = width < 600;
  const context = await browsers[at].newContext({
    viewport: { width, height: phone ? 844 : 900 },
    isMobile: phone,
    hasTouch: phone,
    ...(options.full ? { permissions: ["notifications"] } : {}),
  });
  contexts.push(context);
  if (options.session) {
    await context.addInitScript((session) => localStorage.setItem("agent-bus.session", session), options.session);
  }
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { page, errors };
}

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${page.viewportSize()!.width}.png`) });
}

/** Not "New password" on the account page. */
const passwordField = (within: Page | Locator): Locator => within.getByLabel("Password", { exact: true });

async function signIn(page: Page, password: string): Promise<void> {
  await page.goto(`${origin}/auth`);
  await page.getByLabel("Username").fill("maya");
  await passwordField(page).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

const me = (page: Page): Promise<string | null> =>
  page.evaluate(() => fetch("/api/auth/state", { headers: { Authorization: `Bearer ${localStorage.getItem("agent-bus.session")}` } }).then(async (r) => (await r.json()).me));

const passkeyOffer = (page: Page) => page.getByRole("dialog", { name: "Add a passkey on this device?" });
const question = (page: Page) => page.getByRole("dialog", { name: "Confirm that it is you" });
/** Nothing of the page or a dialog is wider than the screen. */
const fits = (page: Page): Promise<boolean> =>
  page.evaluate(() => [document.documentElement, ...document.querySelectorAll("dialog[open], .push-offer")].every((e) => e.scrollWidth <= e.clientWidth + 1));

for (const width of [1280, 390]) {
  browserTest(`at ${width} px someone signs in with name and password and is offered a passkey once`, async () => {
    const { page, errors } = await device(width);
    await signIn(page, "not the password");
    await page.getByText("Wrong name or password").waitFor({ timeout: 10_000 });
    // The passkey is there beside it, and a password manager can tell the fields.
    expect(await page.getByRole("button", { name: "Sign in with a passkey" }).isVisible()).toBe(true);
    expect(await page.getByLabel("Username").getAttribute("autocomplete")).toBe("username");
    expect(await passwordField(page).getAttribute("autocomplete")).toBe("current-password");
    expect(await fits(page)).toBe(true);
    await shot(page, "sign-in-wrong-password");

    await passwordField(page).fill(PASSWORD);
    await passwordField(page).press("Enter");
    await page.waitForURL(`${origin}/`, { timeout: 10_000 });
    expect(await me(page)).toBe("maya");
    await passkeyOffer(page).waitFor({ timeout: 10_000 });
    expect(await fits(page)).toBe(true);
    await shot(page, "passkey-offer");
    await passkeyOffer(page).getByRole("button", { name: "Not now" }).click();
    await passkeyOffer(page).waitFor({ state: "detached", timeout: 5_000 });

    // Signed out and in again on this device: not offered again.
    await page.goto(`${origin}/auth`);
    await page.getByRole("button", { name: "Sign out on this browser" }).click({ timeout: 10_000 });
    await passwordField(page).waitFor({ timeout: 10_000 });
    await signIn(page, PASSWORD);
    await page.waitForURL(`${origin}/`, { timeout: 10_000 });
    await page.waitForLoadState("networkidle", { timeout: 10_000 });
    expect(await passkeyOffer(page).count()).toBe(0);
    expect(errors).toEqual([]);
  }, 60_000);

  browserTest(`at ${width} px the account page asks for the password before it adds a device or changes the password, then goes on`, async () => {
    const other = await device(1280, { session: hub.session("maya") });
    await other.page.goto(`${origin}/auth`);
    await other.page.getByRole("heading", { name: "Signed in as maya" }).waitFor({ timeout: 10_000 });

    const { page, errors } = await device(width);
    await signIn(page, PASSWORD);
    await page.waitForURL(`${origin}/`, { timeout: 10_000 });
    clock.now += 6 * 60_000;
    await page.goto(`${origin}/auth`);
    await page.getByRole("button", { name: "Add a device" }).click({ timeout: 10_000 });
    await passwordField(question(page)).fill("not the password");
    await question(page).getByRole("button", { name: "Continue" }).click();
    await question(page).getByText("Wrong password").waitFor({ timeout: 10_000 });
    expect(await page.locator("#auth-link-qr svg").count()).toBe(0);
    expect(await fits(page)).toBe(true);
    await shot(page, "confirm-password");
    // maya has no passkey: only the password is asked for.
    expect(await question(page).getByRole("button", { name: "Use a passkey" }).count()).toBe(0);
    await passwordField(question(page)).fill(PASSWORD);
    await question(page).getByRole("button", { name: "Continue" }).click();
    await page.locator("#auth-link-qr svg").waitFor({ timeout: 10_000 });

    clock.now += 6 * 60_000;
    await page.getByRole("button", { name: "Change password" }).click();
    await page.getByLabel("New password").fill(NEW_PASSWORD);
    await page.getByLabel("Again").fill(`${NEW_PASSWORD}!`);
    await page.getByRole("button", { name: "Save password" }).click();
    await page.getByText("The two passwords are not the same.").waitFor({ timeout: 5_000 });
    await page.getByLabel("Again").fill(NEW_PASSWORD);
    await page.getByRole("button", { name: "Save password" }).click();
    await shot(page, "change-password-confirm");
    // Cancelled, nothing changes and what was typed stays.
    await question(page).getByRole("button", { name: "Cancel" }).click({ timeout: 10_000 });
    expect(await page.getByLabel("New password").inputValue()).toBe(NEW_PASSWORD);
    await page.getByRole("button", { name: "Save password" }).click();
    await passwordField(question(page)).fill(PASSWORD);
    await question(page).getByRole("button", { name: "Continue" }).click();
    await page.getByText("Password saved. You were signed out on your other device.").waitFor({ timeout: 10_000 });
    expect(await fits(page)).toBe(true);
    await shot(page, "password-changed");
    expect([await me(page), await me(other.page)]).toEqual(["maya", null]);
    expect(errors).toEqual([]);
  }, 60_000);
}

browserTest("a person with a passkey and no password sets a password after showing the passkey", async () => {
  const { page, errors } = await device(390, { session: hub.session("carol") });
  await page.goto(`${origin}/auth`);
  await page.getByRole("button", { name: "Add a passkey on this device" }).click({ timeout: 10_000 });
  await page.getByText("This device has a passkey for you now.").waitFor({ timeout: 10_000 });
  clock.now += 6 * 60_000;
  await page.getByRole("button", { name: "Set a password" }).click();
  await page.getByLabel("New password").fill(NEW_PASSWORD);
  await page.getByLabel("Again").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Save password" }).click();
  await question(page).getByRole("button", { name: "Use a passkey" }).waitFor({ timeout: 10_000 });
  await shot(page, "confirm-passkey");
  expect(await passwordField(question(page)).count()).toBe(0);
  await question(page).getByRole("button", { name: "Use a passkey" }).click();
  await page.getByText("Password saved.").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Change password" }).waitFor({ timeout: 10_000 });
  expect(errors).toEqual([]);
}, 60_000);

browserTest("on a plain http address of the network the sign-in page takes no password, says why, and names the secure address", async () => {
  const { page } = await device(390);
  const lan = `http://hub.lan:${new URL(origin).port}`;
  await page.goto(`${lan}/auth`);
  await page.getByText("Passwords are not taken on this page, because it is not secure").waitFor({ timeout: 10_000 });
  expect(await passwordField(page).isVisible()).toBe(false);
  expect(await page.locator("#auth-secure-link").getAttribute("href")).toBe(`${origin}/auth`);
  expect(await fits(page)).toBe(true);
  await shot(page, "plain-http");
  // Come for a file by its link, the secure address opens that link (Ümit #44209).
  await page.goto(`${lan}/#/m/7?file=f_ab12`);
  await page.waitForURL(`${lan}/auth`, { timeout: 10_000 });
  await page.locator("#auth-secure-link[href]").waitFor({ timeout: 10_000 });
  expect(await page.locator("#auth-secure-link").getAttribute("href")).toBe(`${origin}/#/m/7?file=f_ab12`);
}, 30_000);

// Chrome's headless shell says no to every notification, so this one needs the full browser (support/browser.ts).
(fullChromePath ? test : test.skip)("after a first sign-in with a password the passkey made from the offer signs in, and notifications are offered next", async () => {
  const { page, errors } = await device(390, { full: true });
  await signIn(page, PASSWORD);
  await passkeyOffer(page).getByRole("button", { name: "Add a passkey" }).click({ timeout: 15_000 });
  await page.getByRole("dialog", { name: "Turn on notifications?" }).waitFor({ timeout: 10_000 });
  await shot(page, "notifications-offer");
  await page.goto(`${origin}/auth`);
  await page.getByRole("button", { name: "Sign out on this browser" }).click({ timeout: 10_000 });
  await page.getByRole("button", { name: "Sign in with a passkey" }).click({ timeout: 10_000 });
  await page.waitForURL(`${origin}/`, { timeout: 10_000 });
  expect(await me(page)).toBe("maya");
  expect(errors).toEqual([]);
}, 60_000);
