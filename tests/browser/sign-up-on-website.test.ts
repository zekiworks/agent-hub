// Sign Up on the website (Can #33343, #39536) as people see it, on a computer and on a phone: someone with no account
// picks a name, makes a passkey and waits; an administrator gets a card and lets them in or refuses; the waiting page
// goes in by itself. Settings turns it on and off for administrators.
import { afterAll, afterEach, expect } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { setRole } from "../../packages/server/src/auth";
import { browser, browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

/** A folder for pictures of each step, for people to look at. */
const SHOTS = process.env.SHOTS;
const WAITING = "Waiting for an administrator to let you in";
const hubs: TestHub[] = [];
const contexts: BrowserContext[] = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
  await Promise.all(hubs.splice(0).map((hub) => hub.stop()));
});
afterAll(closeBrowser);

/** A Hub of maya's, its administrator unless `admin` is false, where leo is an ordinary person. */
function hubOf(admin = true, on = true): TestHub {
  // Passkeys are bound to the host name: the page is opened at localhost, the Hub's default rp ID.
  const hub = startHub({ humans: ["maya", "leo"], auth: { rpId: "localhost" }, signUp: on });
  hubs.push(hub);
  if (admin) {
    const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
    setRole(db, "maya", "admin", true);
    db.close();
  }
  return hub;
}
const originOf = (hub: TestHub): string => `http://localhost:${new URL(hub.url).port}`;

/** A newcomer's device with a platform authenticator (Touch ID and the like) that approves every request. */
async function newcomer(hub: TestHub, width = 1280): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const phone = width < 600;
  const context = await (await browser()).newContext({ viewport: { width, height: phone ? 844 : 900 }, isMobile: phone, hasTouch: phone });
  contexts.push(context);
  const errors: string[] = [];
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await page.goto(`${originOf(hub)}/auth`);
  return { page, context, errors };
}
async function signUp(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Sign up" }).click({ timeout: 10_000 });
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Create account" }).click();
}
async function maya(hub: TestHub, width = 1280): Promise<{ page: Page; errors: string[] }> {
  const site = await openSite(hub, { human: "maya", width, height: width < 600 ? 844 : 900, phone: width < 600 });
  contexts.push(site.context);
  await site.page.waitForFunction(() => document.getElementById("auth-link")?.textContent?.includes("maya"));
  return site;
}
const card = (page: Page, name: string) => page.locator("#sign-up-requests .agent-request", { hasText: `${name} wants to join this Hub` });
const me = (page: Page): Promise<string | null> =>
  page.evaluate(() => fetch("/api/auth/state", { headers: { Authorization: `Bearer ${localStorage.getItem("agent-bus.session")}` } }).then(async (r) => (await r.json()).me));
/** Nothing of the page is wider than the screen. */
const fits = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${page.viewportSize()!.width}.png`) });
}

for (const width of [1280, 390]) {
  browserTest(`someone new signs up and waits; the administrator's open page shows a card, one tap lets them in, and their page goes in by itself (${width} px)`, async () => {
    const hub = hubOf();
    const admin = await maya(hub, width);
    const { page, errors } = await newcomer(hub, width);
    // A name someone has: refused, and nothing asked.
    await signUp(page, "leo");
    await page.getByText("@leo is taken on this Hub; pick another name").waitFor({ timeout: 10_000 });
    await shot(page, "sign-up-form");
    await page.getByLabel("Your name").fill("Zoe");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByRole("heading", { name: WAITING }).waitFor({ timeout: 10_000 });
    await page.getByText("You asked to join as @zoe").waitFor();
    expect(await page.getByText("This Hub has no administrator yet").isVisible()).toBe(false);
    expect(await me(page)).toBeNull();
    expect(await fits(page)).toBe(true);
    await shot(page, "waiting");

    await card(admin.page, "zoe").waitFor({ timeout: 10_000 });
    expect(await card(admin.page, "zoe").innerText()).toContain("Chrome on");
    expect(await fits(admin.page)).toBe(true);
    await shot(admin.page, "administrator-card");
    // A tap on the notification: an open page stays where it is, under the card; a new one shows it too.
    const before = admin.page.url();
    await admin.page.evaluate(
      (url) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url } })),
      `${hub.url}/?sign-up`
    );
    expect(admin.page.url()).toBe(before);
    await admin.page.goto(`${hub.url}/?sign-up`);
    await card(admin.page, "zoe").waitFor({ timeout: 10_000 });
    await card(admin.page, "zoe").getByRole("button", { name: "Let in" }).click();
    await page.waitForURL(`${originOf(hub)}/`, { timeout: 10_000 });
    expect(await me(page)).toBe("zoe");
    // The page takes her for a person of the Hub.
    await page.waitForFunction(() => document.getElementById("auth-link")?.textContent?.includes("zoe"));
    await card(admin.page, "zoe").waitFor({ state: "detached" });
    expect(errors).toEqual([]);
    expect(admin.errors).toEqual([]);
  }, 60_000);
}

browserTest("the waiting page closed and opened again still waits, also after signing in with the passkey; refused, both say so", async () => {
  const hub = hubOf();
  const { page, errors } = await newcomer(hub);
  await signUp(page, "zoe");
  const heading = page.getByRole("heading", { name: WAITING });
  await heading.waitFor({ timeout: 10_000 });
  await page.goto("about:blank");
  await page.goto(`${originOf(hub)}/auth`);
  await heading.waitFor({ timeout: 10_000 });
  // Nothing kept in the browser: the passkey alone brings the request back.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await heading.waitFor({ timeout: 10_000 });
  await page.getByText("You asked to join as @zoe").waitFor();

  const admin = await maya(hub);
  await card(admin.page, "zoe").getByRole("button", { name: "Refuse" }).click();
  await page.getByText("An administrator did not let you in as @zoe. You can ask again with Sign up.").waitFor({ timeout: 10_000 });
  expect(await heading.isVisible()).toBe(false);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await page.getByText("An administrator did not let you in as @zoe").waitFor({ timeout: 10_000 });
  expect(await me(page)).toBeNull();
  expect(errors).toEqual([]);
}, 60_000);

browserTest("a Hub without an administrator: the waiting page gives the command for the Hub's computer, and an ordinary person sees no card", async () => {
  const hub = hubOf(false);
  const other = await openSite(hub, { human: "leo" });
  contexts.push(other.context);
  const { page } = await newcomer(hub, 390);
  await signUp(page, "zoe");
  await page.getByText("agent-hub sign-up allow zoe").waitFor({ timeout: 10_000 });
  expect(await fits(page)).toBe(true);
  await shot(page, "waiting-no-administrator");
  await other.page.reload();
  await other.page.waitForFunction(() => document.getElementById("auth-link")?.textContent?.includes("leo"));
  await other.page.waitForTimeout(500);
  expect(await other.page.locator(".agent-request").count()).toBe(0);
}, 60_000);

for (const width of [1280, 390]) {
  browserTest(`Settings: an administrator turns Sign up on, saved at once, and decides there; an ordinary person has no such setting (${width} px)`, async () => {
    const hub = hubOf(true, false);
    const admin = await maya(hub, width);
    await admin.page.evaluate(() => document.getElementById("settings-btn")!.click());
    const part = admin.page.locator(".sign-up-setting");
    const box = part.getByRole("checkbox", { name: "Let people ask to join on the sign-in page" });
    await admin.page.waitForFunction(() => document.querySelector<HTMLInputElement>(".sign-up-setting input")?.disabled === false);
    expect(await box.isChecked()).toBe(false);
    await box.click();
    await admin.page.waitForFunction(() => document.querySelector<HTMLInputElement>(".sign-up-setting input")?.disabled === false);
    expect(await box.isChecked()).toBe(true);
    const { page } = await newcomer(hub, width);
    await signUp(page, "zoe");
    await page.getByRole("heading", { name: WAITING }).waitFor({ timeout: 10_000 });
    // The open Settings follow.
    await part.getByText("zoe").waitFor({ timeout: 10_000 });
    await part.scrollIntoViewIfNeeded();
    await shot(admin.page, "settings");
    await part.getByRole("button", { name: "Let in" }).click();
    await page.waitForURL(`${originOf(hub)}/`, { timeout: 10_000 });
    await box.click();
    await admin.page.waitForFunction(() => document.querySelector<HTMLInputElement>(".sign-up-setting input")?.disabled === false);
    expect(await box.isChecked()).toBe(false);
    expect(await fetch(`${hub.url}/api/auth/state`).then(async (r) => (await r.json()).signUp)).toBe(false);
    const other = await openSite(hub, { human: "leo" });
    contexts.push(other.context);
    await other.page.waitForFunction(() => document.getElementById("auth-link")?.textContent?.includes("leo"));
    await other.page.evaluate(() => document.getElementById("settings-btn")!.click());
    await other.page.getByRole("heading", { name: "Signing in" }).waitFor({ timeout: 10_000 });
    expect(await other.page.locator(".sign-up-setting").count()).toBe(0);
    expect(admin.errors).toEqual([]);
  }, 60_000);
}

browserTest("Settings opened while the page still loads says so and fills in by itself, the administrator's part too", async () => {
  const admin = await maya(hubOf(true, false));
  const answer = Promise.withResolvers<void>();
  await admin.page.route("**/api/state*", async (route) => {
    await answer.promise;
    await route.continue();
  });
  await admin.page.reload({ waitUntil: "commit" });
  await admin.page.waitForFunction(() => {
    document.getElementById("settings-btn")?.click();
    return document.querySelector<HTMLDialogElement>("#settings-dialog")?.open;
  });
  const settings = admin.page.locator("#settings-dialog");
  await settings.getByText("Loading…").waitFor({ timeout: 5_000 });
  answer.resolve();
  await settings.locator(".sign-up-setting input:enabled").waitFor({ timeout: 10_000 });
  await settings.getByRole("heading", { name: "Who may notify me" }).waitFor({ timeout: 5_000 });
  expect(await settings.getByText("Loading…").count()).toBe(0);
  expect(await admin.page.evaluate(() => document.activeElement?.classList.contains("dialog-x"))).toBe(true);
  expect(admin.errors).toEqual([]);
}, 60_000);

browserTest("many at once: a machine's request first, then two cards and how many more wait, none over another, all within reach", async () => {
  const hub = hubOf();
  for (const name of ["ann", "bob", "cem", "dia", "eli"]) {
    const { page, context } = await newcomer(hub);
    await signUp(page, name);
    await page.getByRole("heading", { name: WAITING }).waitFor({ timeout: 10_000 });
    contexts.splice(contexts.indexOf(context), 1);
    await context.close();
  }
  const machine = new WebSocket(`${hub.url.replace(/^http/, "ws")}/ws/agent?${new URLSearchParams({ token: "a-new-machine", host: "studio", harness: "omp", path: "/tmp/x/webapp" })}`);
  try {
    const admin = await maya(hub, 390);
    await admin.page.getByText("3 more people are waiting: see Settings → Sign up.").waitFor({ timeout: 10_000 });
    await admin.page.getByText("A new machine wants to put agents on the Hub").waitFor({ timeout: 10_000 });
    const boxes = await admin.page.locator(".agent-request").evaluateAll((cards) => cards.map((c) => c.getBoundingClientRect()).map(({ top, bottom }) => ({ top, bottom })));
    expect(boxes).toHaveLength(4);
    for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.top).toBeGreaterThanOrEqual(boxes[i - 1]!.bottom);
    await shot(admin.page, "many-cards");
    expect(await admin.page.locator(".agent-request").first().innerText()).toContain("A new machine");
    // On a screen too low for them all the last ones are scrolled to.
    await admin.page.setViewportSize({ width: 390, height: 420 });
    const last = admin.page.locator("#sign-up-requests").getByRole("button", { name: "Refuse" }).last();
    await last.scrollIntoViewIfNeeded();
    const at = (await last.boundingBox())!;
    expect(at.y + at.height).toBeLessThanOrEqual(420);
  } finally {
    machine.close();
  }
}, 60_000);

browserTest("with Sign up off the sign-in page offers none and says who adds a newcomer", async () => {
  const hub = hubOf(true, false);
  const { page } = await newcomer(hub);
  await page.getByText("Ask the person who runs this Hub to add you.").waitFor({ timeout: 10_000 });
  expect(await page.getByRole("button", { name: "Sign up" }).isVisible()).toBe(false);
  expect(await page.getByText("New here? Choose Sign up").isVisible()).toBe(false);
});
