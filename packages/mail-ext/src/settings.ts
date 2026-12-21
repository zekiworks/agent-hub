// Email settings (Can #37896): the mail bridge's mailboxes, its mail out and its intake, kept by the bridge in
// <data dir>/mail/settings.json and each mailbox's password in <data dir>/mail/credentials.json (both mode 600), set by
// the Hub's admin in Tools → Email settings (service.ts) and applied at once. Nothing here is a used default address
// or name: a bridge with no settings reads and sends nothing. Its first values come from what ran it before (the
// environment and files of <data dir>/mail/), once, so a bridge from before keeps working after the upgrade.
//
// A mailbox's password is written, never read back to anyone, and belongs to the account and servers it was given for
// (Codex #37901, antigravity #37902, #37955): a change of address, or of either server's host, port or security, needs
// it typed again, and the saved one is never sent to another server or account. A forwarding mailbox reads nothing
// until the receiving provider's authserv-id is trusted (Codex #37901): Gmail's (mx.google.com) counts only while the
// mailbox is read at Gmail.
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bridgeTables, readSenders, scopeLegacyRows, type MailboxKind } from "./bridge";
import { BULK_ACTIONS, GMAIL_AUTHSERV_ID, ofMailbox, RULE_MATCHES, trustedSealers, type Rule } from "./mail";
import { readPassword, type ServerSettings } from "./mailbox";

/** Gmail's servers: the servers a new mailbox starts with, as the form shows them (TLS, as every default is). */
export const GMAIL_IMAP: ServerSettings = { host: "imap.gmail.com", port: 993, security: "tls" };
export const GMAIL_SMTP: ServerSettings = { host: "smtp.gmail.com", port: 465, security: "tls" };

export interface MailboxSettings {
  /** Its own key (passwords, the sending mailbox), kept when its address changes. */
  id: string;
  kind: MailboxKind;
  address: string;
  displayName: string;
  imap: ServerSettings;
  smtp: ServerSettings;
  /** The receiving provider's authserv-id whose verdict on senders counts (Codex #37901). */
  authservId: string;
  rules: Rule[];
  /** Mail from outside wakes agents at most this often an hour (Can #37914). */
  wakesPerHour: number;
  /**
   * When it is read again after being off (Codex #37957): also the mail that came meanwhile; else (the default) only
   * what comes from then on.
   */
  readWhileOff: boolean;
}

export interface MailSettings {
  mailboxes: MailboxSettings[];
  outgoing: {
    /** The mailbox whose SMTP server sends (its id), "" for none. */
    mailbox: string;
    /** From; "" for the sending mailbox's address. */
    from: string;
    /** The name in From and in each mail's footer; "" for none (the address then signs). */
    senderName: string;
    /** Reply-To; "" for the from address. */
    replyTo: string;
    perHour: number;
    sending: boolean;
    /** Where each Hub person's mail may go (Codex #37901): person → their one address; a person not here gets none. */
    recipients: Record<string, string>;
  };
  incoming: {
    /** Who may write to a forwarding mailbox: address → Hub person (the old senders.txt). */
    senders: Record<string, string>;
    maxAttachments: number;
    maxAttachmentBytes: number;
    everySeconds: number;
  };
}

/** A mailbox's password and the account and servers (host, port and security each) it was given for. */
export interface Credential {
  password: string;
  address: string;
  imap: ServerSettings;
  smtp: ServerSettings;
}

/** By mailbox id. */
export type Credentials = Record<string, Credential>;

const SETTINGS = "settings.json";
const CREDENTIALS = "credentials.json";
const MB = 1024 * 1024;

export function blankSettings(): MailSettings {
  return {
    mailboxes: [],
    outgoing: { mailbox: "", from: "", senderName: "", replyTo: "", perHour: 30, sending: false, recipients: {} },
    incoming: { senders: {}, maxAttachments: 5, maxAttachmentBytes: 25 * MB, everySeconds: 60 },
  };
}

/** A new mailbox as the form adds it: Gmail's servers and verdict, no rules, no address. */
export function newMailbox(id: string, kind: MailboxKind = "forward"): MailboxSettings {
  return { id, kind, address: "", displayName: "", imap: { ...GMAIL_IMAP }, smtp: { ...GMAIL_SMTP }, authservId: GMAIL_AUTHSERV_ID, rules: [], wakesPerHour: 20, readWhileOff: false };
}

/** The authserv-id whose verdict counts for `m`, else undefined: none given, or Gmail's for a mailbox not at Gmail. */
export function trustedAuthserv(m: MailboxSettings): string | undefined {
  const id = m.authservId.trim().toLowerCase();
  if (!id) return undefined;
  if (id === GMAIL_AUTHSERV_ID && m.imap.host.toLowerCase() !== GMAIL_IMAP.host) return undefined;
  return id;
}

/** Whether `c` was given for `m`'s account and servers as they are: address, and each server's host, port and security. */
export function credentialFits(m: MailboxSettings, c: Credential | undefined): boolean {
  const same = (a: ServerSettings | undefined, b: ServerSettings) => a !== undefined && a.host === b.host && a.port === b.port && a.security === b.security;
  return c !== undefined && c.address === m.address && same(c.imap, m.imap) && same(c.smtp, m.smtp);
}

/** A server as the form shows it: "imap.gmail.com:993 (TLS)". */
export function serverLabel(s: ServerSettings): string {
  return `${s.host}:${s.port} (${s.security === "tls" ? "TLS" : "STARTTLS"})`;
}

/** Why `m` is not read now, else undefined. */
export function intakeOff(m: MailboxSettings, credentials: Credentials): string | undefined {
  if (!m.address) return "no address";
  const saved = credentials[m.id];
  if (!saved) return "no password saved";
  if (!credentialFits(m, saved)) return "the saved password was given for another account or server: enter it again";
  if (m.kind === "forward" && trustedAuthserv(m) === undefined) {
    return m.authservId.trim().toLowerCase() === GMAIL_AUTHSERV_ID
      ? `${GMAIL_AUTHSERV_ID} is Gmail's verdict, and this mailbox is read at ${m.imap.host}: give your provider's authserv-id`
      : "no trusted authserv-id: give your provider's";
  }
  if (m.kind === "public" && !m.rules.some((r) => r.enabled)) return "no rule is on";
  return undefined;
}

/** Why nothing is sent now, else undefined. */
export function sendingOff(s: MailSettings, credentials: Credentials): string | undefined {
  if (!s.outgoing.sending) return "sending is off";
  const m = s.mailboxes.find((b) => b.id === s.outgoing.mailbox);
  if (!m?.address) return "no mailbox to send from";
  if (!credentialFits(m, credentials[m.id])) return `no password for ${m.address} at ${m.smtp.host}`;
  return undefined;
}

/** What ran the bridge before Email settings (Can #37896): read once, when there are no settings yet. */
export interface Legacy {
  address?: string;
  password?: string;
  name?: string;
  senders: Map<string, string>;
  defaultAgent?: string;
  /**
   * MAIL_GOOGLE_FORWARDS: "address/sender-domain=agent,…": rules for mail Google forwards from those addresses, from
   * that one sender domain each (Can #37920, Codex #37936), off.
   */
  googleForwards: Array<{ address: string; domain: string; agent: string }>;
  perHour?: number;
  maxAttachments?: number;
  maxAttachmentBytes?: number;
  everyMs?: number;
}

/**
 * The environment and files that ran the bridge before (docs/operations.md): MAIL_USER, the password file
 * (MAIL_PASSWORD_FILE, else <dir>/gmail-app-password; one others can read throws, as it always did), the senders file
 * (MAIL_SENDERS_FILE, else <dir>/senders.txt), MAIL_DEFAULT_AGENT, MAIL_HUB_NAME, MAIL_SEND_PER_HOUR,
 * MAIL_MAX_ATTACHMENTS, MAIL_MAX_ATTACHMENT_BYTES, MAIL_EVERY_MS; and MAIL_GOOGLE_FORWARDS.
 */
export function readLegacy(dir: string, env: Record<string, string | undefined>): Legacy {
  const passwordFile = env.MAIL_PASSWORD_FILE ?? path.join(dir, "gmail-app-password");
  const sendersFile = env.MAIL_SENDERS_FILE ?? path.join(dir, "senders.txt");
  const number = (value: string | undefined): number | undefined => (value !== undefined && Number.isFinite(Number(value)) ? Number(value) : undefined);
  const googleForwards = (env.MAIL_GOOGLE_FORWARDS ?? "")
    .split(",")
    .map((pair) => pair.trim().split("="))
    .filter((pair): pair is [string, string] => pair.length === 2 && /^[^/@]+@[^/]+\/[^/]+$/.test(pair[0]!) && !!pair[1])
    .map(([from, agent]) => {
      const [address = "", domain = ""] = from.trim().toLowerCase().split("/");
      return { address, domain, agent: agent.trim().replace(/^@/, "").toLowerCase() };
    });
  const legacy: Legacy = { senders: existsSync(sendersFile) ? readSenders(sendersFile) : new Map(), googleForwards };
  if (existsSync(passwordFile)) legacy.password = readPassword(passwordFile);
  if (env.MAIL_USER) legacy.address = env.MAIL_USER.trim().toLowerCase();
  if (env.MAIL_HUB_NAME) legacy.name = env.MAIL_HUB_NAME.trim();
  if (env.MAIL_DEFAULT_AGENT) legacy.defaultAgent = env.MAIL_DEFAULT_AGENT.replace(/^@/, "").toLowerCase();
  const perHour = number(env.MAIL_SEND_PER_HOUR);
  const maxAttachments = number(env.MAIL_MAX_ATTACHMENTS);
  const maxAttachmentBytes = number(env.MAIL_MAX_ATTACHMENT_BYTES);
  const everyMs = number(env.MAIL_EVERY_MS);
  return {
    ...legacy,
    ...(perHour === undefined ? {} : { perHour }),
    ...(maxAttachments === undefined ? {} : { maxAttachments }),
    ...(maxAttachmentBytes === undefined ? {} : { maxAttachmentBytes }),
    ...(everyMs === undefined ? {} : { everyMs }),
  };
}

/**
 * The first settings, from `legacy` (Can #37896, antigravity #37902): the one Gmail mailbox the bridge read, as the
 * address it ran as (MAIL_USER; else the one its own records in mail.sqlite carry: it ran without MAIL_USER on the
 * address it was built with), its password, its senders, each person's mail to their first address on that list (as
 * it went before), the default agent as a rule for all mail, and sending on, as it was. Each Google forward becomes a
 * rule for mail delivered to the mailbox's plus address of its agent (Can #37958: hildeagenthub+message-bus@gmail.com,
 * which one Gmail filter forwards to), off until a real forward is verified. Without a password or an address:
 * nothing set, everything off.
 *
 * mail.sqlite is brought up to date and its rows put under that address in one transaction (antigravity-benchmark
 * #37955), after a copy of it from before is kept beside it (mail.sqlite.before-email-settings, made once): stopped
 * halfway, nothing of it happened, and the next start does it again; done twice, the second changes nothing. The
 * settings are written after it (MailService): until they are, every start does it again, the same way.
 */
export function seedSettings(legacy: Legacy, db: Database): { settings: MailSettings; credentials: Credentials } {
  const old = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('boxes', 'mails')").all().length > 0;
  const backup = `${db.filename}.before-email-settings`;
  if (old && db.filename && db.filename !== ":memory:" && !existsSync(backup)) {
    db.query("VACUUM INTO ?1").run(backup);
    chmodSync(backup, 0o600);
  }
  return db.transaction(() => {
    bridgeTables(db);
    const settings = blankSettings();
    const recorded = db.query<{ key: string }, []>("SELECT key FROM mails WHERE key LIKE 'mail:%@%:%' ORDER BY at DESC LIMIT 1").get()?.key.split(":")[1];
    const address = legacy.address ?? recorded;
    settings.incoming = {
      senders: Object.fromEntries(legacy.senders),
      maxAttachments: legacy.maxAttachments ?? settings.incoming.maxAttachments,
      maxAttachmentBytes: legacy.maxAttachmentBytes ?? settings.incoming.maxAttachmentBytes,
      everySeconds: legacy.everyMs !== undefined ? Math.round(legacy.everyMs / 1000) : settings.incoming.everySeconds,
    };
    const recipients: Record<string, string> = {};
    for (const [from, person] of legacy.senders) recipients[person] ??= from;
    settings.outgoing = { ...settings.outgoing, recipients, perHour: legacy.perHour ?? settings.outgoing.perHour, senderName: legacy.name ?? "" };
    const credentials: Credentials = {};
    if (address) {
      const at = address.lastIndexOf("@");
      const rules: Rule[] = legacy.googleForwards.map((f, i) => ({
        id: `g${i + 1}`,
        match: "google-forward",
        value: f.address,
        senderDomain: f.domain,
        sealers: trustedSealers(f.address, []),
        deliveredTo: `${address.slice(0, at)}+${f.agent}${address.slice(at)}`,
        agent: f.agent,
        enabled: false,
        wakesPerHour: null,
        bulk: "quiet",
      }));
      if (legacy.defaultAgent) {
        rules.push({ id: "all", match: "all", value: "", senderDomain: "", sealers: [], deliveredTo: "", agent: legacy.defaultAgent, enabled: true, wakesPerHour: null, bulk: "quiet" });
      }
      settings.mailboxes.push({ ...newMailbox("m1"), address, displayName: legacy.name ?? "", rules });
      settings.outgoing.mailbox = "m1";
      if (legacy.password) {
        credentials.m1 = { password: legacy.password, address, imap: { ...GMAIL_IMAP }, smtp: { ...GMAIL_SMTP } };
        settings.outgoing.sending = true;
      }
      scopeLegacyRows(db, address);
    }
    return { settings, credentials };
  })();
}

/** `content` written to `file` whole or not at all, mode 600 from the start. */
function writePrivate(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
}

/** The settings and passwords saved in `dir`; undefined when none were saved yet. Credentials others can read throw. */
export function loadSettings(dir: string): { settings: MailSettings; credentials: Credentials } | undefined {
  const file = path.join(dir, SETTINGS);
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, "utf8");
  const parsed = validate(JSON.parse(raw));
  // Written by this bridge, so valid; one edited by hand into something else is refused rather than half applied.
  if ("errors" in parsed) throw new Error(`${file}: ${Object.entries(parsed.errors).map(([field, why]) => `${field}: ${why}`).join("; ")}`);
  // A rule saved without its id (a file edited by hand) is given one now, once, and keeps it (Codex #37972): its room is
  // bound to it, so a new id at each start would make it a new room each time. A file as this bridge writes it is kept.
  const tidied = `${JSON.stringify(parsed.settings, null, 2)}\n`;
  if (tidied !== raw) writePrivate(file, tidied);
  const credentialsFile = path.join(dir, CREDENTIALS);
  let credentials: Credentials = {};
  if (existsSync(credentialsFile)) {
    const mode = statSync(credentialsFile).mode & 0o777;
    if ((mode & 0o077) !== 0) throw new Error(`${credentialsFile} is open to group or others (mode ${mode.toString(8)}): run chmod 600 ${credentialsFile}, then start again`);
    credentials = JSON.parse(readFileSync(credentialsFile, "utf8")) as Credentials;
  }
  return { settings: parsed.settings, credentials };
}

export function saveSettings(dir: string, settings: MailSettings, credentials: Credentials): void {
  writePrivate(path.join(dir, CREDENTIALS), `${JSON.stringify(credentials)}\n`);
  writePrivate(path.join(dir, SETTINGS), `${JSON.stringify(settings, null, 2)}\n`);
}

const EMAIL = /^[^\s@<>(),;:"\\[\]]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const HUB_ID = /^[a-z0-9][a-z0-9_-]*$/;
const KEY = /^[a-z0-9]{1,16}$/;
const SECURITIES = ["tls", "starttls"] as const;

/** Who is on the Hub, when it answered: people and agents' ids. */
export interface HubPeople {
  people: ReadonlySet<string>;
  agents: ReadonlySet<string>;
}

/**
 * `input` as settings, every field checked and tidied (addresses and hosts lowercased, @ dropped from ids), else each
 * wrong field (by its path, "mailboxes.0.imap.port") with why. With `hub`, the people and agents it names must be there.
 */
export function validate(input: unknown, hub?: HubPeople): { settings: MailSettings } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const fail = (field: string, why: string): void => {
    errors[field] ??= why;
  };
  const obj = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
  const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  const int = (field: string, value: unknown, min: number, max: number, unit: string): number => {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) fail(field, `a whole number of ${unit} from ${min} to ${max}`);
    return Number.isInteger(n) ? n : min;
  };
  const email = (field: string, value: unknown, required = false): string => {
    const v = text(value).toLowerCase();
    if (v ? !EMAIL.test(v) : required) fail(field, v ? `"${v}" is not a mail address` : "give a mail address");
    return v;
  };
  const host = (field: string, value: unknown): string => {
    const v = text(value).toLowerCase();
    if (!HOST.test(v)) fail(field, v ? `"${v}" is not a host name (no https://, no path)` : "give the server's host name");
    return v;
  };
  const person = (field: string, value: unknown): string => {
    const v = text(value).replace(/^@/, "").toLowerCase();
    if (!HUB_ID.test(v)) fail(field, v ? `"${v}" is not a Hub id` : "give a person's Hub id");
    else if (hub && !hub.people.has(v)) fail(field, `@${v} is not a person on this Hub`);
    return v;
  };
  const agent = (field: string, value: unknown): string => {
    const v = text(value).replace(/^@/, "").toLowerCase();
    if (!HUB_ID.test(v)) fail(field, v ? `"${v}" is not an agent's id` : "give an agent");
    else if (hub && !hub.agents.has(v)) fail(field, `@${v} is not an agent on this Hub`);
    return v;
  };
  const server = (field: string, value: unknown): ServerSettings => {
    const s = obj(value);
    const security = SECURITIES.find((x) => x === s.security);
    if (!security) fail(`${field}.security`, "TLS or STARTTLS: mail is never read or sent unencrypted");
    return { host: host(`${field}.host`, s.host), port: int(`${field}.port`, s.port, 1, 65535, "port"), security: security ?? "tls" };
  };

  const root = obj(input);
  const rawBoxes = Array.isArray(root.mailboxes) ? root.mailboxes : [];
  if (rawBoxes.length > 10) fail("mailboxes", "at most 10 mailboxes");
  const mailboxes: MailboxSettings[] = rawBoxes.slice(0, 10).map((raw, i) => {
    const m = obj(raw);
    const at = `mailboxes.${i}`;
    const id = text(m.id);
    if (!KEY.test(id)) fail(`${at}.id`, "a key of 1 to 16 letters and digits");
    const kind: MailboxKind = m.kind === "public" ? "public" : "forward";
    if (m.kind !== "public" && m.kind !== "forward") fail(`${at}.kind`, "forwarding or public");
    const authservId = text(m.authservId).toLowerCase();
    if (authservId && !HOST.test(authservId)) fail(`${at}.authservId`, `"${authservId}" is not an authserv-id (a host name, like ${GMAIL_AUTHSERV_ID})`);
    const displayName = text(m.displayName);
    if (/[\r\n]/.test(displayName) || displayName.length > 100) fail(`${at}.displayName`, "one line of at most 100 characters");
    const address = email(`${at}.address`, m.address, true);
    const rawRules = Array.isArray(m.rules) ? m.rules : [];
    if (rawRules.length > 50) fail(`${at}.rules`, "at most 50 rules");
    let catchAll = false;
    const rules: Rule[] = rawRules.slice(0, 50).map((rawRule, j) => {
      const r = obj(rawRule);
      const rat = `${at}.rules.${j}`;
      const ruleId = text(r.id) || crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      if (!KEY.test(ruleId)) fail(`${rat}.id`, "a key of 1 to 16 letters and digits");
      const match = RULE_MATCHES.find((x) => x === r.match);
      if (!match) fail(`${rat}.match`, `one of ${RULE_MATCHES.join(", ")}`);
      let value = text(r.value);
      // A forward's original senders' domain, one per rule (Codex #37936); no other rule has one.
      const senderDomain = match === "google-forward" ? text(r.senderDomain).toLowerCase().replace(/^@/, "") : "";
      if (match === "google-forward" && !HOST.test(senderDomain)) fail(`${rat}.senderDomain`, senderDomain ? `"${senderDomain}" is not a domain` : "give the domain its mail comes from, like github.com");
      switch (match) {
        case "all":
          value = "";
          break;
        case "sender":
        case "google-forward":
          value = email(`${rat}.value`, value, true);
          if (match === "google-forward" && kind !== "forward") fail(`${rat}.match`, "Google's forwards come to a forwarding mailbox");
          break;
        case "domain":
          value = value.toLowerCase().replace(/^@/, "");
          if (!HOST.test(value)) fail(`${rat}.value`, value ? `"${value}" is not a domain` : "give a domain");
          break;
        case "subject":
          if (!value || value.length > 200) fail(`${rat}.value`, "give the words, at most 200 characters");
          break;
        case "subject-regex":
          if (!value || value.length > 200) fail(`${rat}.value`, "give the expression, at most 200 characters");
          else {
            try {
              new RegExp(value, "i");
            } catch (error) {
              fail(`${rat}.value`, `not a regular expression: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          break;
      }
      // The ARC sealers a forward's rule trusts (antigravity-benchmark #37955): given, else its domain's and Google's.
      const rawSealers = typeof r.sealers === "string" ? r.sealers.split(/[\s,]+/) : Array.isArray(r.sealers) ? r.sealers : [];
      const given = rawSealers.map((s) => text(s).toLowerCase()).filter((s) => s !== "");
      if (given.some((s) => !HOST.test(s)) || given.length > 5) fail(`${rat}.sealers`, "up to 5 domains, like google.com");
      const sealers = match === "google-forward" ? trustedSealers(value, given) : [];
      // The address of this mailbox the rule is for (Can #37958): the mailbox or one of its plus addresses, or any.
      const deliveredTo = text(r.deliveredTo).toLowerCase();
      if (deliveredTo && address && !ofMailbox(deliveredTo, address)) {
        const sign = address.lastIndexOf("@");
        fail(`${rat}.deliveredTo`, `"${deliveredTo}" is not ${address} or one of its plus addresses, like ${address.slice(0, sign)}+agent${address.slice(sign)}`);
      }
      const enabled = r.enabled !== false;
      // A rule after an enabled one for all mail never matches (Google's forwards are looked at first, whatever their
      // place); one for mail delivered to an address takes only that, so it is no rule for all mail.
      if (catchAll && match !== "google-forward") fail(`${rat}.match`, "it comes after a rule for all mail, so it never matches: move it up");
      if (match === "all" && enabled && !deliveredTo) catchAll = true;
      const bulk = BULK_ACTIONS.find((x) => x === r.bulk);
      if (r.bulk !== undefined && !bulk) fail(`${rat}.bulk`, `one of ${BULK_ACTIONS.join(", ")}`);
      const capped = r.wakesPerHour !== null && r.wakesPerHour !== undefined && r.wakesPerHour !== "";
      return {
        id: ruleId,
        match: match ?? "all",
        value,
        senderDomain,
        sealers,
        deliveredTo,
        agent: agent(`${rat}.agent`, r.agent),
        enabled,
        wakesPerHour: capped ? int(`${rat}.wakesPerHour`, r.wakesPerHour, 0, 1000, "wakes") : null,
        bulk: bulk ?? "quiet",
      };
    });
    return {
      id,
      kind,
      address,
      displayName,
      imap: server(`${at}.imap`, m.imap),
      smtp: server(`${at}.smtp`, m.smtp),
      authservId,
      rules,
      wakesPerHour: int(`${at}.wakesPerHour`, m.wakesPerHour ?? 20, 0, 1000, "wakes"),
      readWhileOff: m.readWhileOff === true,
    };
  });
  mailboxes.forEach((m, i) => {
    if (mailboxes.findIndex((n) => n.id === m.id) !== i) fail(`mailboxes.${i}.id`, "two mailboxes have this key");
    if (m.address && mailboxes.findIndex((n) => n.address === m.address) !== i) fail(`mailboxes.${i}.address`, "another mailbox has this address");
    // Each rule's mail has a room of its own, bound to its id (Codex #37972): two rules of one id would share one.
    m.rules.forEach((r, j) => {
      if (m.rules.findIndex((other) => other.id === r.id) !== j) fail(`mailboxes.${i}.rules.${j}.id`, "two rules of this mailbox have this key");
    });
  });

  const out = obj(root.outgoing);
  const sendingMailbox = text(out.mailbox);
  if (sendingMailbox && !mailboxes.some((m) => m.id === sendingMailbox)) fail("outgoing.mailbox", "choose one of the mailboxes");
  const senderName = text(out.senderName);
  if (/[\r\n]/.test(senderName) || senderName.length > 100) fail("outgoing.senderName", "one line of at most 100 characters");
  const recipients: Record<string, string> = {};
  for (const [who, where] of Object.entries(obj(out.recipients))) {
    const address = text(where).toLowerCase();
    if (!address) continue;
    const id = person(`outgoing.recipients.${who}`, who);
    recipients[id] = email(`outgoing.recipients.${who}`, address);
    // One address is one person's (Codex #37957): a mail to two people at one address would go there twice, and the
    // bridge keeps who each mail went to by its address.
    const first = Object.keys(recipients).find((other) => other !== id && recipients[other] === recipients[id]);
    if (first !== undefined) fail(`outgoing.recipients.${who}`, `@${first}'s mail goes to ${recipients[id]} already: one address is one person's`);
  }
  const sending = out.sending === true;
  if (sending && !sendingMailbox) fail("outgoing.mailbox", "sending needs a mailbox to send from");

  const inc = obj(root.incoming);
  const senders: Record<string, string> = {};
  for (const [from, who] of Object.entries(obj(inc.senders))) {
    senders[email("incoming.senders", from, true)] = person("incoming.senders", who);
  }
  const settings: MailSettings = {
    mailboxes,
    outgoing: {
      mailbox: sendingMailbox,
      from: email("outgoing.from", out.from),
      senderName,
      replyTo: email("outgoing.replyTo", out.replyTo),
      perHour: int("outgoing.perHour", out.perHour, 0, 1000, "mails"),
      sending,
      recipients,
    },
    incoming: {
      senders,
      maxAttachments: int("incoming.maxAttachments", inc.maxAttachments, 0, 50, "files"),
      maxAttachmentBytes: int("incoming.maxAttachmentBytes", inc.maxAttachmentBytes, 0, 100 * MB, "bytes"),
      everySeconds: int("incoming.everySeconds", inc.everySeconds, 10, 86_400, "seconds"),
    },
  };
  return Object.keys(errors).length > 0 ? { errors } : { settings };
}

/** Why a saved password must be typed again for another account or server (Codex #37901, antigravity #37955). */
export function retype(old: Credential): string {
  return `Enter the password again: the saved one was given for ${old.address} at ${old.imap ? serverLabel(old.imap) : "another IMAP server"} and ${old.smtp ? serverLabel(old.smtp) : "another SMTP server"}, and is never sent to another account or server.`;
}

/**
 * The passwords `next` signs in with (Codex #37901, antigravity #37902, #37955): one typed now (spaces dropped: Gmail
 * shows app passwords in groups of four) for that mailbox as it is; else the saved one while it was given for the same
 * address and the same servers (host, port and security); else, with one saved for another, why it must be typed
 * again. Sending needs the sending mailbox's password.
 */
export function bindPasswords(
  next: MailSettings,
  saved: Credentials,
  typed: Record<string, unknown>
): { credentials: Credentials } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const credentials: Credentials = {};
  next.mailboxes.forEach((m, i) => {
    const password = typeof typed[m.id] === "string" ? (typed[m.id] as string).replace(/\s+/g, "") : "";
    const old = saved[m.id];
    if (password) credentials[m.id] = { password, address: m.address, imap: { ...m.imap }, smtp: { ...m.smtp } };
    else if (old && credentialFits(m, old)) credentials[m.id] = old;
    else if (old) errors[`mailboxes.${i}.password`] = retype(old);
  });
  const sender = next.mailboxes.findIndex((m) => m.id === next.outgoing.mailbox);
  if (next.outgoing.sending && sender >= 0 && !credentials[next.outgoing.mailbox] && !errors[`mailboxes.${sender}.password`]) {
    errors["outgoing.sending"] = "Sending needs the sending mailbox's password.";
  }
  return Object.keys(errors).length > 0 ? { errors } : { credentials };
}

/** The settings as the form shows them: no password, only whether one is saved for each mailbox as it is now. */
export function publicView(settings: MailSettings, credentials: Credentials) {
  return {
    settings,
    passwords: Object.fromEntries(settings.mailboxes.map((m) => [m.id, credentials[m.id] === undefined ? "none" : credentialFits(m, credentials[m.id]) ? "saved" : "stale"])),
    status: {
      mailboxes: Object.fromEntries(settings.mailboxes.map((m) => [m.id, intakeOff(m, credentials) ?? null])),
      sending: sendingOff(settings, credentials) ?? null,
    },
  };
}
