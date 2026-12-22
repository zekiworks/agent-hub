// Email settings in Tools (Can #37896): the Hub's admin has Tools → Email settings…, the mail bridge's own page in the
// Workspace; anyone else has no such item. Exercise the sandboxed frame through the Hub to the real bridge with
// empty settings, no mailbox and sending off.
import { afterAll, beforeAll, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { MailService, realConnector } from "../../packages/mail-ext/src/service";
import path from "node:path";
import { setRole } from "../../packages/server/src/auth";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const SHOTS = process.env.EMAIL_SETTINGS_SHOTS;
let hub: TestHub;
let bridge: ReturnType<typeof Bun.serve>;
let db: Database;
let mail: MailService;
let ahead = 0;

beforeAll(() => {
  bridge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => (await mail.handle(req)) ?? new Response(null, { status: 404 }),
  });
  const url = `http://127.0.0.1:${bridge.port}`;
  hub = startHub({
    humans: ["can", "carol"],
    auth: { now: () => Date.now() + ahead },
    boxes: { mail: { url, role: "mail" } },
    extensions: { mail: url },
    launchers: { mail: "Email settings…" },
    extensionPosts: ["mail"],
    extensionAdmins: ["mail"],
  });
  const roles = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  setRole(roles, "can", "admin", true);
  roles.close();
  const dir = path.join(hub.dataDir, "mail");
  mkdirSync(dir, { mode: 0o700 });
  db = new Database(":memory:");
  const token = crypto.randomUUID();
  hub.approveAgent(token);
  mail = new MailService({ dir, db, busUrl: hub.url, token, secretFile: path.join(hub.dataDir, "mail-extension.secret"), connector: realConnector });
});

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  bridge.stop(true);
  db.close();
});

browserTest("The admin opens and saves Email settings through Tools; other people have no such item", async () => {
  const admin = await openSite(hub, { human: "can", width: 1280 });
  try {
    await admin.page.clock.install();
    await admin.page.reload();
    await admin.page.getByRole("button", { name: "Tools" }).click();
    await admin.page.getByRole("menuitem", { name: "Email settings…" }).click();
    const frame = admin.page.frameLocator("iframe[title='Email settings…']");
    await frame.getByLabel("Sender name").fill("Dispatch desk", { timeout: 15_000 });
    // Keep the form open across a key change. The original URL must stop working even as Save succeeds.
    const original = await admin.page.locator("iframe[title='Email settings…']").getAttribute("src");
    ahead = 2 * 3600_000;
    const expired = await fetch(new URL(original!, hub.url));
    expect(expired.status).toBe(403);
    expect(await expired.text()).toContain("This link expired or needs admin access");
    const renewed = admin.page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/state" && r.ok());
    await admin.page.clock.fastForward("01:00:00");
    await renewed;
    await frame.getByRole("button", { name: "Save", exact: true }).click();
    await frame.getByText("Saved, and in use.").waitFor({ timeout: 5000 });
    expect(mail.settings.outgoing.senderName).toBe("Dispatch desk");
    // A sleeping tab missed the timer but kept its socket. Move wall time without running interval callbacks.
    await frame.getByLabel("Sender name").fill("Morning dispatch");
    ahead += 2 * 3600_000;
    const wake = admin.page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/state" && r.ok(), { timeout: 5000 });
    await admin.page.clock.setSystemTime(new Date(Date.now() + ahead));
    await admin.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await wake;
    const saved = admin.page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/api/settings") && r.ok(), { timeout: 5000 });
    await frame.getByRole("button", { name: "Save", exact: true }).click();
    await saved;
    expect(mail.settings.outgoing.senderName).toBe("Morning dispatch");
    expect(mail.settings.outgoing.sending).toBe(false);
    // A forwarding mailbox's rule for all mail says whose: a stranger's never comes through it (Can #38597).
    const rule = frame.getByLabel("Match", { exact: true }).first();
    const chosen = () => rule.evaluate((select: HTMLSelectElement) => select.selectedOptions[0]!.text);
    await frame.getByRole("button", { name: "Add a mailbox" }).click();
    await frame.getByRole("button", { name: "Add rule" }).click();
    expect(await chosen()).toBe("All mail from allowed senders");
    await frame.getByLabel("Kind", { exact: true }).first().selectOption("public");
    expect(await chosen()).toBe("All mail");
    if (SHOTS) await admin.page.screenshot({ path: path.join(SHOTS, "email-settings-1280.png") });
  } finally {
    await admin.context.close();
    ahead = 0;
  }

  const other = await openSite(hub, { human: "carol", width: 1280 });
  try {
    await other.page.getByRole("button", { name: "Tools" }).click();
    await other.page.getByRole("menu").waitFor();
    expect(await other.page.getByRole("menuitem", { name: "Email settings…" }).count()).toBe(0);
  } finally {
    await other.context.close();
  }
}, 60_000);
