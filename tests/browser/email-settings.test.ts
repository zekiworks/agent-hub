// Email settings in Tools (Can #37896): the Hub's owner opens Tools → Email settings…, the mail bridge's own page in the
// Workspace, and sees its form with every field and no password in it; anyone else has no such item. The bridge's
// service runs here on a fake IMAP and SMTP (nothing reaches a mail server), with this Hub's first values.
import { afterAll, beforeAll, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setRole } from "../../packages/server/src/auth";
import type { Mailbox, Mailer } from "../../packages/mail-ext/src/mailbox";
import { MailService } from "../../packages/mail-ext/src/service";
import { readLegacy } from "../../packages/mail-ext/src/settings";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const PASSWORD = "abcdefghijklmnop";
const SHOTS = process.env.EMAIL_SETTINGS_SHOTS;
let hub: TestHub;
let bridge: ReturnType<typeof Bun.serve>;
let db: Database;

beforeAll(() => {
  // The page's address is known before the Hub starts: the service listens first, then learns the Hub's secret file.
  let service: MailService | undefined;
  bridge = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (await service?.handle(req)) ?? new Response("Not found", { status: 404 }) });
  const url = `http://127.0.0.1:${bridge.port}`;
  hub = startHub({
    humans: ["can", "carol"],
    boxes: { mail: { url, role: "mail" } },
    extensions: { mail: url },
    launchers: { mail: "Email settings…" },
    extensionPosts: ["mail"],
    extensionOwners: ["mail"],
  });
  const roles = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  setRole(roles, "can", "owner", true);
  roles.close();
  const dir = path.join(hub.dataDir, "mail");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(path.join(dir, "gmail-app-password"), "abcd efgh ijkl mnop\n", { mode: 0o600 });
  writeFileSync(path.join(dir, "senders.txt"), "can@example.com can\n", { mode: 0o600 });
  db = new Database(path.join(dir, "mail.sqlite"), { create: true, strict: true });
  const closed: Mailbox = { open: () => Promise.reject(new Error("no mail server in this test")) };
  const mailer: Mailer = { send: () => Promise.reject(new Error("no mail server in this test")) };
  service = new MailService({
    dir,
    db,
    busUrl: hub.url,
    token: "none",
    secretFile: path.join(hub.dataDir, "mail-extension.secret"),
    connector: { mailbox: () => closed, mailer: () => mailer },
    legacy: readLegacy(dir, { MAIL_USER: "hub@example.org", MAIL_DEFAULT_AGENT: "message-bus", MAIL_GOOGLE_FORWARDS: "info@example.org/github.com=message-bus" }),
    log: () => {},
  });
});

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  bridge.stop(true);
  db.close();
});

browserTest("The Hub's owner opens Email settings from Tools and sees its form, the password never in it; anyone else has no such item", async () => {
  const owner = await openSite(hub, { human: "can", width: 1280 });
  try {
    await owner.page.getByRole("button", { name: "Tools" }).click();
    await owner.page.getByRole("menuitem", { name: "Email settings…" }).click();
    const form = owner.page.frameLocator("iframe[title='Email settings…']");
    await form.getByRole("heading", { name: "Email settings" }).waitFor({ timeout: 15_000 });
    await expect(form.getByLabel("Address").first().inputValue()).resolves.toBe("hub@example.org");
    await expect(form.getByLabel("IMAP host").inputValue()).resolves.toBe("imap.gmail.com");
    await expect(form.getByLabel("Trusted authserv-id").inputValue()).resolves.toBe("mx.google.com");
    const password = form.getByLabel("Password");
    await expect(password.getAttribute("type")).resolves.toBe("password");
    await expect(password.inputValue()).resolves.toBe("");
    await expect(password.getAttribute("placeholder")).resolves.toBe("Saved: leave empty to keep it");
    await form.getByText("Forwarded by Google from").first().waitFor();
    const html = await form.locator("html").evaluate((el) => el.outerHTML);
    expect(html).not.toContain(PASSWORD);
    if (SHOTS) await owner.page.screenshot({ path: path.join(SHOTS, "email-settings-1280.png") });
    expect(owner.errors).toEqual([]);
  } finally {
    await owner.context.close();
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

browserTest("On a phone the Email settings form fits the screen", async () => {
  const owner = await openSite(hub, { human: "can", phone: true });
  try {
    const key = await owner.page.evaluate(async () => {
      const res = await fetch("/api/auth/state", { headers: { Authorization: `Bearer ${localStorage.getItem("agent-bus.session")}` } });
      return ((await res.json()) as { fileKey: string }).fileKey;
    });
    await owner.page.goto(`${hub.url}/ext/mail/${encodeURIComponent(key)}/`);
    await owner.page.getByRole("heading", { name: "Email settings" }).waitFor({ timeout: 15_000 });
    const overflow = await owner.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    if (SHOTS) await owner.page.screenshot({ path: path.join(SHOTS, "email-settings-390.png"), fullPage: false });
  } finally {
    await owner.context.close();
  }
}, 60_000);
