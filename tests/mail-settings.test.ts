// Email settings (Can #37896; reviewed by Codex #37901 and antigravity-benchmark #37902): the mail bridge's
// mailboxes, its mail out and its intake, kept by the bridge in its data folder and set by the Hub's owner from Tools →
// Email settings. Here the bridge's service on its own (packages/mail-ext/src/service.ts), with no network: a fake
// IMAP and SMTP in place of the real adapters, and requests signed as the Hub signs them for its owners.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BoxMailBody } from "@agent-bus/protocol";
import type { Mailbox, MailboxSession, Mailer, OutgoingMail, ServerSettings } from "../packages/mail-ext/src/mailbox";
import { MailService, type Connector } from "../packages/mail-ext/src/service";
import { readLegacy, type MailSettings } from "../packages/mail-ext/src/settings";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SECRET = "s".repeat(40);
const PASSWORD = "abcdefghijklmnop";

/** IMAP and SMTP as the bridge would reach them: who signed in where, with which password, and what was sent. */
class FakeServers implements Connector {
  readonly signIns: Array<{ kind: "imap" | "smtp"; host: string; user: string; password: string }> = [];
  readonly sent: OutgoingMail[] = [];
  readonly fetched: number[] = [];
  /** Mails in each inbox (by host): UIDVALIDITY 640, UIDs from 1. */
  inbox: number[] = [];

  mailbox(server: ServerSettings, user: string, password: string): Mailbox {
    return {
      open: async (): Promise<MailboxSession> => {
        this.signIns.push({ kind: "imap", host: server.host, user, password });
        return {
          uidValidity: "640",
          uidNext: (this.inbox.at(-1) ?? 0) + 1,
          uids: async (from) => this.inbox.filter((uid) => uid >= from),
          fetch: async (uid) => {
            this.fetched.push(uid);
            return undefined;
          },
          markPosted: async () => {},
          close: async () => {},
        };
      },
    };
  }

  mailer(server: ServerSettings, user: string, password: string): Mailer {
    return {
      send: async (mail) => {
        this.signIns.push({ kind: "smtp", host: server.host, user, password });
        this.sent.push(mail);
        return { accepted: mail.to.split(", "), rejected: [] };
      },
      verify: async () => void this.signIns.push({ kind: "smtp", host: server.host, user, password }),
    };
  }
}

interface Bridge {
  dir: string;
  db: Database;
  servers: FakeServers;
  service: MailService;
  /** POSTs `route` of the settings page's API as the Hub forwards it for `viewer` (signed), or unsigned. */
  call(route: string, body: unknown, viewer?: string | null): Promise<{ status: number; body: any; text: string }>;
}

/**
 * The bridge's service in a fresh data folder, as server.ts starts it: with `files` in <data dir>/mail/ (mode 600) and
 * `env`, as what ran the bridge before, and `before` run on its database first (its records from before).
 */
function bridge(setup: { files?: Record<string, string>; env?: Record<string, string>; before?: (db: Database) => void } = {}): Bridge {
  const data = mkdtempSync(path.join(tmpdir(), "mail-settings-"));
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const dir = path.join(data, "mail");
  mkdirSync(dir, { mode: 0o700 });
  for (const [name, content] of Object.entries(setup.files ?? {})) writeFileSync(path.join(dir, name), content, { mode: 0o600 });
  const secretFile = path.join(data, "mail-extension.secret");
  writeFileSync(secretFile, SECRET, { mode: 0o600 });
  const db = new Database(path.join(dir, "mail.sqlite"), { create: true, strict: true });
  cleanups.push(() => db.close());
  setup.before?.(db);
  const servers = new FakeServers();
  const service = new MailService({
    dir,
    db,
    // No Hub answers here: the form's lists of people and agents are left out, and nothing is checked against them.
    busUrl: "http://127.0.0.1:9",
    token: "t",
    secretFile,
    connector: servers,
    legacy: readLegacy(dir, setup.env ?? {}),
    log: () => {},
  });
  return {
    dir,
    db,
    servers,
    service,
    async call(route, body, viewer = "can") {
      const text = JSON.stringify(body);
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (viewer !== null) {
        headers["X-Bus-Viewer"] = viewer;
        headers["X-Bus-Signature"] = createHmac("sha256", SECRET).update(`${viewer}\n${text}`).digest("base64url");
      }
      const res = (await service.handle(new Request(`http://127.0.0.1:7837${route}`, { method: "POST", headers, body: text })))!;
      const answer = await res.text();
      return { status: res.status, body: JSON.parse(answer), text: answer };
    },
  };
}

/** What ran this Hub's bridge before Email settings: the app password, the senders list, MAIL_DEFAULT_AGENT. */
const LEGACY = {
  files: { "gmail-app-password": "abcd efgh ijkl mnop\n", "senders.txt": "# who may send\ncan@example.com can\ncan.work@example.com can\numit@example.com umit\n" },
  env: { MAIL_USER: "hildeagenthub@gmail.com", MAIL_DEFAULT_AGENT: "@message-bus", MAIL_GOOGLE_FORWARDS: "info@zekiworks.ai/github.com=message-bus" },
};

/** A Gmail mailbox read and sent from, as the owner saves it. */
function gmail(): MailSettings {
  return {
    mailboxes: [
      {
        id: "m1",
        kind: "forward",
        address: "hub@example.org",
        displayName: "Team Hub",
        imap: { host: "imap.gmail.com", port: 993, security: "tls" },
        smtp: { host: "smtp.gmail.com", port: 465, security: "tls" },
        authservId: "mx.google.com",
        rules: [],
        wakesPerHour: 20,
      },
    ],
    outgoing: { mailbox: "m1", from: "", senderName: "Team Hub", replyTo: "", perHour: 30, sending: true, recipients: { can: "can@example.com" } },
    incoming: { senders: { "can@example.com": "can" }, maxAttachments: 5, maxAttachmentBytes: 25 * 1024 * 1024, everySeconds: 60 },
  };
}

/** A `POST /send` from the Hub (an agent's mail to `to`), signed as the Hub signs it. */
async function hubSend(b: Bridge, to: string[]): Promise<{ status: number; body: any }> {
  const body: BoxMailBody = { v: 1, kind: "mail", id: crypto.randomUUID(), agent: "alpha", to, subject: "Weekly numbers", text: "Up.", files: [], at: Date.now() };
  const text = JSON.stringify(body);
  const res = (await b.service.sender.handle(
    new Request("http://127.0.0.1:7837/send", { method: "POST", body: text, headers: { "X-Bus-Signature": createHmac("sha256", SECRET).update(text).digest("base64url") } })
  ))!;
  return { status: res.status, body: await res.json() };
}

test("On its first start, Email settings take what ran the bridge before, so it reads and sends on as it did", async () => {
  // This Hub's bridge ran without MAIL_USER: the address it read is the one its own records carry.
  const b = bridge({
    files: LEGACY.files,
    env: { MAIL_DEFAULT_AGENT: LEGACY.env.MAIL_DEFAULT_AGENT, MAIL_GOOGLE_FORWARDS: LEGACY.env.MAIL_GOOGLE_FORWARDS },
    before: (db) => {
      db.exec(`CREATE TABLE boxes (uid_validity TEXT PRIMARY KEY, first_uid INTEGER NOT NULL);
        CREATE TABLE mails (uid_validity TEXT NOT NULL, uid INTEGER NOT NULL, key TEXT, message_id TEXT, sender TEXT, person TEXT, state TEXT NOT NULL,
          reason TEXT, targets TEXT, text TEXT, files TEXT, at INTEGER NOT NULL, PRIMARY KEY (uid_validity, uid));
        INSERT INTO boxes VALUES ('640', 3);
        INSERT INTO mails (uid_validity, uid, key, sender, state, at) VALUES ('640', 4, 'mail:hildeagenthub@gmail.com:18851169868', 'can@example.com', 'posted', 1);`);
    },
  });
  const { settings } = b.service;
  expect(settings.mailboxes).toEqual([
    {
      id: "m1",
      kind: "forward",
      address: "hildeagenthub@gmail.com",
      displayName: "",
      imap: { host: "imap.gmail.com", port: 993, security: "tls" },
      smtp: { host: "smtp.gmail.com", port: 465, security: "tls" },
      authservId: "mx.google.com",
      // Google's forwards from info@ of GitHub's mail (MAIL_GOOGLE_FORWARDS) are there, off until the owner turns them on; the default agent is the rule for all mail.
      rules: [
        { id: "g1", match: "google-forward", value: "info@zekiworks.ai", senderDomain: "github.com", agent: "message-bus", enabled: false, wakesPerHour: null, bulk: "quiet" },
        { id: "all", match: "all", value: "", senderDomain: "", agent: "message-bus", enabled: true, wakesPerHour: null, bulk: "quiet" },
      ],
      wakesPerHour: 20,
    },
  ]);
  // Each person's mail to their first address on the old list, as it went; sending on, as it was.
  expect(settings.outgoing).toEqual({ mailbox: "m1", from: "", senderName: "", replyTo: "", perHour: 30, sending: true, recipients: { can: "can@example.com", umit: "umit@example.com" } });
  expect(settings.incoming.senders).toEqual({ "can@example.com": "can", "can.work@example.com": "can", "umit@example.com": "umit" });
  expect(b.service.status()).toEqual({ mailboxes: { m1: null }, sending: null });
  for (const file of ["settings.json", "credentials.json"]) expect(statSync(path.join(b.dir, file)).mode & 0o777).toBe(0o600);
  expect(readFileSync(path.join(b.dir, "settings.json"), "utf8")).not.toContain(PASSWORD);

  // It reads on where it stopped: from UID 3 of the same inbox, signed in with the old password, the spaces gone.
  b.servers.inbox = [2, 3, 5];
  await b.service.poll();
  expect(b.servers.signIns).toEqual([{ kind: "imap", host: "imap.gmail.com", user: "hildeagenthub@gmail.com", password: PASSWORD }]);
  expect(b.servers.fetched).toEqual([3, 5]);
  expect(b.db.query("SELECT uid_validity, first_uid FROM boxes").all()).toEqual([{ uid_validity: "hildeagenthub@gmail.com|640", first_uid: 3 }]);
  // Agents' mail goes out from it to the old first addresses.
  expect((await hubSend(b, ["can"])).body.state).toBe("sent");
  expect(b.servers.sent.map((m) => [m.to, m.replyTo])).toEqual([["can@example.com", "hildeagenthub@gmail.com"]]);
});

test("With nothing to start from, the bridge has no mailbox, reads nothing and sends nothing", async () => {
  const b = bridge();
  expect(b.service.settings.mailboxes).toEqual([]);
  expect(b.service.status()).toEqual({ mailboxes: {}, sending: "sending is off" });
  await b.service.poll();
  expect(b.servers.signIns).toEqual([]);
  expect((await hubSend(b, ["can"])).body).toEqual({ refused: true, error: "the Hub's mail is not sent now: sending is off (Email settings)" });
});

test("Email settings answer only requests the Hub signed for a viewer", async () => {
  const b = bridge(LEGACY);
  expect((await b.call("/api/settings/load", {}, null)).status).toBe(403);
  const forged = await b.service.handle(
    new Request("http://127.0.0.1:7837/api/settings", { method: "POST", headers: { "X-Bus-Viewer": "can", "X-Bus-Signature": "x".repeat(43) }, body: JSON.stringify({ settings: gmail() }) })
  );
  expect(forged!.status).toBe(403);
  expect(b.service.settings.mailboxes[0]!.address).toBe("hildeagenthub@gmail.com");
});

test("The password is only ever written: no answer of Email settings carries it, and it is kept mode 600", async () => {
  const b = bridge(LEGACY);
  const loaded = await b.call("/api/settings/load", {});
  expect(loaded.status).toBe(200);
  expect(loaded.body.passwords).toEqual({ m1: "saved" });
  expect(loaded.text).not.toContain(PASSWORD);
  const saved = await b.call("/api/settings", { settings: gmail(), passwords: { m1: "new pass word 1234" } });
  expect(saved.status).toBe(200);
  expect(saved.text).not.toContain("newpassword1234");
  expect(readFileSync(path.join(b.dir, "settings.json"), "utf8")).not.toContain("newpassword1234");
  expect(JSON.parse(readFileSync(path.join(b.dir, "credentials.json"), "utf8")).m1.password).toBe("newpassword1234");
  expect(statSync(path.join(b.dir, "credentials.json")).mode & 0o777).toBe(0o600);
});

test("A saved password is never sent to another server or account: a change of address, IMAP host or SMTP host needs it typed again", async () => {
  const b = bridge(LEGACY);
  for (const change of [
    (s: MailSettings) => (s.mailboxes[0]!.imap.host = "imap.example.org"),
    (s: MailSettings) => (s.mailboxes[0]!.smtp.host = "smtp.example.org"),
    (s: MailSettings) => (s.mailboxes[0]!.address = "other@gmail.com"),
  ]) {
    const settings = structuredClone(b.service.settings);
    change(settings);
    const saved = await b.call("/api/settings", { settings });
    expect(saved.status).toBe(400);
    expect(saved.body.errors["mailboxes.0.password"]).toStartWith(
      "Enter the password again: the saved one was given for hildeagenthub@gmail.com at imap.gmail.com and smtp.gmail.com, and is never sent to another account or server."
    );
    for (const server of ["imap", "smtp"]) {
      const tested = await b.call("/api/test", { settings, mailbox: "m1", server });
      expect(tested.body).toEqual({ ok: false, message: expect.stringMatching(/^Enter the password again/) });
    }
    expect((await b.call("/api/test-mail", { settings })).body.errors["mailboxes.0.password"]).toStartWith("Enter the password again");
  }
  expect(b.servers.signIns).toEqual([]);
  expect(b.service.settings.mailboxes[0]!.imap.host).toBe("imap.gmail.com");

  // Typed again, it is used there, and kept for that account and those servers.
  const settings = structuredClone(b.service.settings);
  settings.mailboxes[0]!.imap.host = "imap.example.org";
  settings.mailboxes[0]!.authservId = "mx.example.org";
  expect((await b.call("/api/settings", { settings, passwords: { m1: "fresh-password" } })).status).toBe(200);
  await b.service.poll();
  expect(b.servers.signIns).toEqual([{ kind: "imap", host: "imap.example.org", user: "hildeagenthub@gmail.com", password: "fresh-password" }]);
});

test("Gmail's verdict counts only while the mailbox is read at Gmail: elsewhere the mailbox is not read until its provider's is given", async () => {
  const b = bridge(LEGACY);
  const settings = structuredClone(b.service.settings);
  settings.mailboxes[0]!.imap = { host: "imap.example.org", port: 143, security: "starttls" };
  expect((await b.call("/api/settings", { settings, passwords: { m1: "pw-for-example" } })).status).toBe(200);
  expect(b.service.status().mailboxes.m1).toBe("mx.google.com is Gmail's verdict, and this mailbox is read at imap.example.org: give your provider's authserv-id");
  await b.service.poll();
  expect(b.servers.signIns).toEqual([]);
  settings.mailboxes[0]!.authservId = "";
  expect((await b.call("/api/settings", { settings })).status).toBe(200);
  expect(b.service.status().mailboxes.m1).toBe("no trusted authserv-id: give your provider's");
});

test("Saved settings apply at once, with no restart: sending off refuses the next mail, and the next poll reads the new mailbox", async () => {
  const b = bridge(LEGACY);
  const settings = structuredClone(b.service.settings);
  settings.outgoing.sending = false;
  settings.incoming.everySeconds = 30;
  expect((await b.call("/api/settings", { settings })).status).toBe(200);
  expect((await hubSend(b, ["can"])).body).toEqual({ refused: true, error: "the Hub's mail is not sent now: sending is off (Email settings)" });
  expect(b.service.everyMs).toBe(30_000);
  expect(b.servers.sent).toEqual([]);

  settings.outgoing.sending = true;
  settings.mailboxes[0]!.address = "hub@example.org";
  expect((await b.call("/api/settings", { settings, passwords: { m1: "pw" } })).status).toBe(200);
  await b.service.poll();
  expect(b.servers.signIns.map((s) => s.user)).toEqual(["hub@example.org"]);
  expect((await hubSend(b, ["can"])).body.state).toBe("sent");
  // From the new address, with its domain in the Message-ID; signed by the sender name, else by the address.
  expect(b.servers.sent[0]).toMatchObject({ replyTo: "hub@example.org", messageId: expect.stringMatching(/@example\.org>$/) });
  expect(b.servers.sent[0]!.text).toEndWith("— Sent by @alpha from hub@example.org\n");
});

test("An address a person may send from is no address their mail goes to: a new alias never redirects it", async () => {
  const b = bridge(LEGACY);
  const settings = structuredClone(b.service.settings);
  settings.incoming.senders = { "alias@example.net": "can", ...settings.incoming.senders };
  expect((await b.call("/api/settings", { settings })).status).toBe(200);
  await hubSend(b, ["can"]);
  expect(b.servers.sent.map((m) => m.to)).toEqual(["can@example.com"]);
  // A person whose mail is off gets none.
  settings.outgoing.recipients = { umit: "umit@example.com" };
  expect((await b.call("/api/settings", { settings })).status).toBe(200);
  expect((await hubSend(b, ["can"])).body.error).toBe("@can has no mail address in the mail bridge's settings (or their mail is off)");
});

test("Email settings are checked field by field, each wrong field with why, and nothing is saved", async () => {
  const b = bridge(LEGACY);
  const settings: any = structuredClone(b.service.settings);
  settings.mailboxes[0].address = "not an address";
  settings.mailboxes[0].imap = { host: "https://imap.gmail.com/", port: 70000, security: "none" };
  settings.mailboxes[0].authservId = "mx google";
  settings.mailboxes[0].rules = [
    { match: "all", agent: "message-bus" },
    { match: "subject-regex", value: "([", agent: "codex" },
  ];
  settings.mailboxes.push({ ...settings.mailboxes[0], id: "m2", kind: "public", address: "info@example.org", rules: [{ match: "google-forward", value: "a@b.org", agent: "x" }] });
  settings.outgoing.perHour = -1;
  settings.outgoing.recipients = { can: "can@" };
  settings.incoming.everySeconds = 1;
  const saved = await b.call("/api/settings", { settings });
  expect(saved.status).toBe(400);
  expect(saved.body.errors).toEqual({
    "mailboxes.0.address": '"not an address" is not a mail address',
    "mailboxes.0.imap.host": '"https://imap.gmail.com/" is not a host name (no https://, no path)',
    "mailboxes.0.imap.port": "a whole number of port from 1 to 65535",
    "mailboxes.0.imap.security": "TLS or STARTTLS: mail is never read or sent unencrypted",
    "mailboxes.0.authservId": '"mx google" is not an authserv-id (a host name, like mx.google.com)',
    "mailboxes.0.rules.1.value": expect.stringMatching(/^not a regular expression:/),
    "mailboxes.0.rules.1.match": "it comes after a rule for all mail, so it never matches: move it up",
    "mailboxes.1.imap.host": '"https://imap.gmail.com/" is not a host name (no https://, no path)',
    "mailboxes.1.imap.port": "a whole number of port from 1 to 65535",
    "mailboxes.1.imap.security": "TLS or STARTTLS: mail is never read or sent unencrypted",
    "mailboxes.1.authservId": '"mx google" is not an authserv-id (a host name, like mx.google.com)',
    "mailboxes.1.rules.0.match": "Google's forwards come to a forwarding mailbox",
    "mailboxes.1.rules.0.senderDomain": "give the domain its mail comes from, like github.com",
    "outgoing.perHour": "a whole number of mails from 0 to 1000",
    "outgoing.recipients.can": '"can@" is not a mail address',
    "incoming.everySeconds": "a whole number of seconds from 10 to 86400",
  });
  expect(b.service.settings.mailboxes[0]!.address).toBe("hildeagenthub@gmail.com");
  expect(JSON.parse(readFileSync(path.join(b.dir, "settings.json"), "utf8")).mailboxes[0].address).toBe("hildeagenthub@gmail.com");
});

test("Test connection signs in and out and sends nothing; only Send a test mail to me sends, to the viewer's own address", async () => {
  const b = bridge(LEGACY);
  const settings = b.service.settings;
  expect((await b.call("/api/test", { settings, mailbox: "m1", server: "imap" })).body).toEqual({
    ok: true,
    message: "Signed in to imap.gmail.com:993 as hildeagenthub@gmail.com. Nothing was sent.",
  });
  expect((await b.call("/api/test", { settings, mailbox: "m1", server: "smtp" })).body.ok).toBe(true);
  expect(b.servers.signIns.map((s) => [s.kind, s.host, s.password])).toEqual([
    ["imap", "imap.gmail.com", PASSWORD],
    ["smtp", "smtp.gmail.com", PASSWORD],
  ]);
  expect(b.servers.sent).toEqual([]);

  expect((await b.call("/api/test-mail", { settings }, "can")).body).toEqual({ ok: true, message: "Sent to can@example.com." });
  expect(b.servers.sent.map((m) => [m.to, m.subject])).toEqual([["can@example.com", "Test mail from the Hub's Email settings"]]);
  // Carol has no address here: nothing goes.
  expect((await b.call("/api/test-mail", { settings }, "carol")).body).toEqual({
    ok: false,
    message: `Your mail is off: give @carol an address under "Where each person's mail goes" first.`,
  });
  expect(b.servers.sent).toHaveLength(1);
});

test("A password file others can read stops the first start, as it always did, and a credentials file others can read stops any start", async () => {
  const data = mkdtempSync(path.join(tmpdir(), "mail-settings-"));
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  writeFileSync(path.join(data, "gmail-app-password"), PASSWORD);
  chmodSync(path.join(data, "gmail-app-password"), 0o644);
  expect(() => readLegacy(data, {})).toThrow("is open to group or others (mode 644)");
  const b = bridge(LEGACY);
  chmodSync(path.join(b.dir, "credentials.json"), 0o640);
  expect(() => new MailService({ dir: b.dir, db: b.db, busUrl: "http://127.0.0.1:9", token: "t", secretFile: "/nonexistent", connector: b.servers })).toThrow(
    "credentials.json is open to group or others (mode 640)"
  );
});

test("A rule for Google's forwards is turned on only after one real forward it takes was verified", async () => {
  const b = bridge(LEGACY);
  const settings = structuredClone(b.service.settings);
  settings.mailboxes[0]!.rules[0]!.enabled = true;
  const early = await b.call("/api/settings", { settings });
  expect(early.status).toBe(400);
  expect(early.body.errors["mailboxes.0.rules.0.enabled"]).toStartWith("Not yet: it is turned on after one real mail Google forwarded from info@zekiworks.ai from github.com has been verified");
  // The bridge verified one while the rule was off (mail-bridge.test.ts): now it may be turned on.
  b.db.query("INSERT INTO forward_proofs (forwarder, domain, at) VALUES ('info@zekiworks.ai', 'github.com', 1)").run();
  expect((await b.call("/api/settings", { settings })).status).toBe(200);
  expect(b.service.settings.mailboxes[0]!.rules[0]!.enabled).toBe(true);
  // Another sender domain is another rule, which waits for its own proof.
  settings.mailboxes[0]!.rules.unshift({ id: "g2", match: "google-forward", value: "info@zekiworks.ai", senderDomain: "slack.com", agent: "message-bus", enabled: true, wakesPerHour: null, bulk: "quiet" });
  expect((await b.call("/api/settings", { settings })).body.errors).toEqual({ "mailboxes.0.rules.0.enabled": expect.stringContaining("from slack.com") });
});
