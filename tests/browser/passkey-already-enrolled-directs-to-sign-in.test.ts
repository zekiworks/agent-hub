// Someone whose device already holds their passkey and who opens a new invite link is told so and pointed to sign in,
// and following that direction signs them in.
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { Page } from "playwright-core";
import { createInvite } from "../../packages/server/src/index";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let origin: string;
beforeAll(() => {
  // Passkeys are bound to the host name: the page is opened at localhost, the Hub's default rp ID.
  hub = startHub({ humans: ["maya"], auth: { rpId: "localhost" } });
  origin = `http://localhost:${new URL(hub.url).port}`;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** An invite link for `human`, as `agent-hub invite <human>` makes on the Hub's machine. */
function inviteLink(human: string): string {
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  try {
    return `${origin}/auth#invite=${createInvite(db, human)}`;
  } finally {
    db.close();
  }
}

const visibleLines = (page: Page) =>
  page.evaluate(() => document.body.innerText.split("\n").map((l) => l.trim()).filter(Boolean));

browserTest("new invite on a device that already has the passkey directs to a working sign in_case004", async () => {
  const context = await (await browser()).newContext();
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // A device with a platform authenticator (Touch ID and the like) that approves every request.
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const createPasskey = page.getByRole("button", { name: /create passkey/i });

    // Maya enrolls with her first invite and lands on the conversations.
    await page.goto(inviteLink("maya"));
    await createPasskey.click({ timeout: 10_000 });
    await page.waitForURL(`${origin}/`, { timeout: 10_000 });
    // The conversations page finishes starting up (its signed-in requests) before she signs out.
    await page.waitForLoadState("networkidle", { timeout: 10_000 });

    // Signed out on this browser, she opens a second invite and tries to create a passkey again; the device refuses
    // because it already holds hers. She signs out on the account page (/auth, which does not move on by itself) once
    // its last list, the machines, is shown: until then it still asks for her lists with her session after it has
    // loaded, and a list asked for after the session was gone got a 401 that failed the test (CI, browser shard 3).
    await page.goto(`${origin}/auth`);
    await page.locator("#auth-machines li").first().waitFor({ timeout: 10_000 });
    await context.clearCookies();
    await page.evaluate(() => localStorage.clear());
    await page.goto("about:blank");
    await page.goto(inviteLink("maya"));
    await createPasskey.waitFor({ timeout: 10_000 });
    const before = new Set(await visibleLines(page));
    await createPasskey.click();
    await page.waitForFunction(
      (known) => document.body.innerText.split("\n").some((l) => l.trim() && !known.includes(l.trim())),
      [...before],
      { timeout: 10_000 },
    );
    const shown = (await visibleLines(page)).filter((l) => !before.has(l)).join("\n");

    // What appeared tells her a passkey already exists and to sign in, not only the browser's own error.
    expect(shown).toMatch(/already/i);
    expect(shown).toMatch(/passkey/i);
    expect(shown).toMatch(/sign in/i);

    // Following it signs her in: a sign-in button on this page, or the sign-in page the message names.
    let signIn = page.getByRole("button", { name: /sign in/i });
    if ((await signIn.count()) === 0) {
      expect(shown).toMatch(/\/auth\b/);
      await page.goto(`${origin}/auth`);
      signIn = page.getByRole("button", { name: /sign in/i });
    }
    await signIn.first().click({ timeout: 10_000 });
    await page.waitForURL(`${origin}/`, { timeout: 10_000 });
    const me = await page.evaluate(async () => {
      const s = localStorage.getItem("agent-bus.session");
      const res = await fetch("/api/auth/state", { headers: s ? { Authorization: `Bearer ${s}` } : {} });
      return (await res.json()).me;
    });
    expect(me).toBe("maya");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
