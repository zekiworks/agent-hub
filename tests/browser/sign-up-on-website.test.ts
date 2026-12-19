// Sign Up on the website (Can #33343): someone with no account opens the sign-in page, chooses Sign up, picks a name,
// makes a passkey, and is in Agent Hub as that person; a name already taken is refused there, saying so.
import { afterAll, beforeAll, expect } from "bun:test";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let origin: string;
beforeAll(() => {
  // Passkeys are bound to the host name: the page is opened at localhost, the Hub's default rp ID.
  hub = startHub({ humans: ["maya"], auth: { rpId: "localhost" }, signUp: true });
  origin = `http://localhost:${new URL(hub.url).port}`;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("Sign up on the sign-in page makes an account with a passkey and opens Agent Hub as that person", async () => {
  const context = await (await browser()).newContext();
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // A device with a platform authenticator (Touch ID and the like) that approves every request.
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    await page.goto(`${origin}/auth`);
    await page.getByRole("button", { name: "Sign up" }).click({ timeout: 10_000 });
    const name = page.getByLabel("Your name");
    // A name someone has: refused, and nothing made.
    await name.fill("maya");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByText("@maya is taken on this Hub; pick another name").waitFor({ timeout: 10_000 });
    await name.fill("Zoe");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.waitForURL(`${origin}/`, { timeout: 10_000 });
    expect(await page.evaluate(() => fetch("/api/auth/state", { headers: { Authorization: `Bearer ${localStorage.getItem("agent-bus.session")}` } }).then((r) => r.json()))).toMatchObject({ me: "zoe" });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("without --sign-up the sign-in page offers no Sign up and says who adds a newcomer", async () => {
  const closed = startHub({ humans: ["maya"], auth: { rpId: "localhost" } });
  const context = await (await browser()).newContext();
  try {
    const page = await context.newPage();
    await page.goto(`http://localhost:${new URL(closed.url).port}/auth`);
    await page.getByText("Ask the person who runs this Hub to add you.").waitFor({ timeout: 10_000 });
    expect(await page.getByRole("button", { name: "Sign up" }).isVisible()).toBe(false);
    expect(await page.getByText("New here? Choose Sign up").isVisible()).toBe(false);
  } finally {
    await context.close();
    await closed.stop();
  }
});
