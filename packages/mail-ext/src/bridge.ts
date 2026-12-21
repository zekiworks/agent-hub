// The mail bridge (Can #36529): each poll it reads one of the Hub's mailboxes, and a mail an allowlisted person sent
// (their provider vouching it is theirs) whose first line names @agents becomes one message from @system in that
// person's DM with each agent, waking only it, where the person sees the answer. Every other mail is left as it is,
// noted here with why. A mail whose first line names no agent goes to the agent of the mailbox's first matching rule
// (Can #37909; the old default agent is a rule for all mail).
//
// Mail from outside (Can #37909, #37914, #37920): a public mailbox takes mail from anyone, and a forwarding mailbox takes
// mail Google forwarded from an address its rule names (googleForward). The first matching rule names the agent; the
// mail goes into the room of its route, the address it came to or was forwarded from and the address of this mailbox it
// was delivered to, and of its rule: two rules never share a room (the Hub makes it once, with the Hub's admins and the
// rule's agent, and posts there only while it stays so: Codex #37956, #37965, #37966, #37972), marked external with
// its sender's verdict, never in a person's DM, never answered by mail, never routed by @names in it, never matched to
// a thread by In-Reply-To. It wakes the agent at most so many times an hour per mailbox and per rule of that mailbox;
// past that, and for automatic or bulk mail unless the rule opts in, it arrives quietly (or the rule drops bulk mail).
//
// Nothing wakes an agent twice: the mails done are kept in <data dir>/mail/mail.sqlite by (mailbox, UIDVALIDITY, UID)
// and, for each destination (a person's DM, or a route's room: Codex #37965, #37966), by Message-ID; each post carries
// a key the Hub writes once (idempotencyKey), and a mail whose posts were cut short (a crash, the Hub away) is finished
// next poll from what is stored, also once it is gone from the inbox: only the agents it has not reached yet. Then,
// where it is still in the inbox, it is marked read (and in Gmail labelled hub-posted).
//
// An answer to an agent's mail (Can #36779; send.ts) needs no @name: it is known by the Message-ID it answers, and goes
// to that agent in the same DM, as a reply to @system's note of the mail there. Only the person the mail went to,
// from the address it went to, answers it (Codex #36783): anyone else's answer to it is refused, noted, never posted.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { simpleParser, type ParsedMail } from "mailparser";
import type { FileRef, PostMessageResponse, StateResponse } from "../../protocol/src/types";
import { MAIL_SYSTEM_SOURCE } from "../../protocol/src/system";
import {
  authenticated,
  bulkReason,
  claimsForward,
  deliveredTo,
  firstRule,
  forwardProofScope,
  GOOGLE_FORWARDING_CONFIRMATION,
  googleForward,
  mailText,
  noReplyReason,
  replyRouting,
  routing,
  size,
  type HeaderLine,
  type Rule,
} from "./mail";
import type { Mailbox, MailboxSession, Mailer } from "./mailbox";

/** At most one answer by mail to a sender in this long (Can #36529). */
export const REPLY_EVERY_MS = 10 * 60_000;
const HOUR_MS = 3600_000;
/** At most this many notes to the Hub's admin about forwards an hour (Codex #37936): forged ones may come in floods. */
const FLAGS_PER_HOUR = 10;

/** "forward": people forward to it with @agents on the first line (Can #36529); "public": anyone writes to it (Can #37909). */
export type MailboxKind = "forward" | "public";

export interface BridgeOptions {
  /** <data dir>/mail/mail.sqlite. */
  db: Database;
  mailbox: Mailbox;
  /** Answers to senders of a forwarding mailbox; none: none are sent. */
  mailer?: Mailer;
  busUrl: string;
  /** The agent token the bridge's socket @mail joined with. */
  token: string;
  /** The mailbox's own address: never answered, part of each post's key, and of its UIDs' place in mail.sqlite. */
  address: string;
  /** The provider it is read at (its IMAP host): part of what a forward proof is for (Codex #37956). */
  provider: string;
  /** Default "forward". */
  kind?: MailboxKind;
  /** Who may send to a forwarding mailbox: address (lowercased) → Hub person. */
  senders: ReadonlyMap<string, string>;
  /**
   * Where each person's mail may go (Codex #37901): person → their one address. An answer goes to a sender only when
   * that is their address here; one whose mail is off gets none (Codex #37908, #37907).
   */
  recipients: ReadonlyMap<string, string>;
  /** Whether mail may go out at all (answers too), and how many an hour from the whole Hub (send.ts counts the same). */
  sending: boolean;
  perHour: number;
  /**
   * The receiving provider's authserv-id whose verdict counts (Codex #37901): undefined, a forwarding mailbox reads
   * nothing; a public one shows its mail's verdict as not checked.
   */
  authservId: string | undefined;
  /** The mailbox's dispatch rules, in order (Can #37909). */
  rules: readonly Rule[];
  /** Mail from outside wakes agents at most this often an hour, for the whole mailbox (Can #37914). */
  wakesPerHour: number;
  maxAttachments: number;
  maxAttachmentBytes: number;
  log?: (line: string) => void;
}

/** A mail being posted: what each agent gets, decided once. */
interface Posting {
  uid_validity: string;
  uid: number;
  key: string;
  /** The person whose DM it goes in; null for mail from outside, which goes in `room`. */
  person: string | null;
  targets: string;
  text: string;
  files: string;
  /** An answer to an agent's mail: that agent → @system's note of the mail, which the post replies to. */
  reply_to: string | null;
  /**
   * Mail from outside: the address whose room it goes in (Can #37914, Codex #37956), the address of this mailbox it was
   * delivered to (the two are its route: Codex #37965, #37966), the id of the rule that took it (its room is that
   * rule's alone: Codex #37972), and whether it wakes nobody.
   */
  room: string | null;
  delivered_to: string | null;
  rule: string | null;
  quiet: number | null;
}

/** The Hub's refusal of a request, with its HTTP status. */
class HubError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** The Message-IDs in a header's value (In-Reply-To, References), in order. */
function messageIds(value: string | string[] | undefined): string[] {
  return [...(Array.isArray(value) ? value.join(" ") : (value ?? "")).matchAll(/<[^<>\s]+>/g)].map((m) => m[0]);
}

/** A senders file (lines "address hub-person"; "#" starts a comment): address → Hub person. Read once, to seed settings. */
export function readSenders(file: string): Map<string, string> {
  const senders = new Map<string, string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [address, person] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (address?.includes("@") && person) senders.set(address.toLowerCase(), person.replace(/^@/, "").toLowerCase());
  }
  return senders;
}

/** The tables of agents' mail out (send.ts), here so the bridge reads `sent_mails` with or without a sender. */
export function sendTables(db: Database): void {
  db.exec(`
    -- Each send the Hub asked for, and what came of it: sending, sent, unknown (it may have gone), failed, refused;
    -- and for each person (outcomes): sent, refused (Gmail refused their address) or unknown.
    CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, agent TEXT NOT NULL, recipients TEXT NOT NULL, addresses TEXT,
      subject TEXT NOT NULL, files TEXT NOT NULL, message_id TEXT, state TEXT NOT NULL, error TEXT, at INTEGER NOT NULL,
      outcomes TEXT);
    CREATE INDEX IF NOT EXISTS sends_at ON sends(at);
    -- Who each mail went to, by its Message-ID, and @system's note of it in that person's DM with the agent.
    CREATE TABLE IF NOT EXISTS sent_mails (message_id TEXT NOT NULL, address TEXT NOT NULL, person TEXT NOT NULL,
      agent TEXT NOT NULL, note_seq INTEGER, PRIMARY KEY (message_id, address));
    -- The bridge's answers to senders, when each went (Codex #37901): they count in the Hub's mails an hour.
    CREATE TABLE IF NOT EXISTS auto_replies (at INTEGER NOT NULL);
  `);
  // Per-person outcomes (Codex #36792); a sends table from before has no column.
  if (!db.query<{ name: string }, []>("PRAGMA table_info(sends)").all().some((c) => c.name === "outcomes")) db.exec("ALTER TABLE sends ADD COLUMN outcomes TEXT");
}

/** Mails that went out (or may have) in the hour before `now`: agents' sends and the bridge's answers (Codex #37901). */
export function mailsInHour(db: Database, now: number): number {
  const sends = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM sends WHERE at > ?1 AND state IN ('sending', 'sent', 'unknown')").get(now - HOUR_MS)!.n;
  return sends + db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM auto_replies WHERE at > ?1").get(now - HOUR_MS)!.n;
}

/**
 * The bridge's own tables (and sendTables), made or brought up to date, all or nothing (antigravity-benchmark #37955):
 * stopped halfway, the next start finds them as they were and does it again.
 */
export function bridgeTables(db: Database): void {
  db.transaction(() => {
    // A forward proof of before was by forwarding address and sender domain alone (Codex #37956): it proves nothing for
    // a mailbox, provider or authserv-id, so the rule waits for a new one.
    if (db.query<{ name: string }, []>("PRAGMA table_info(forward_proofs)").all().some((c) => c.name === "forwarder")) db.exec("DROP TABLE forward_proofs");
    db.exec(`
    -- Per UIDVALIDITY of a mailbox's inbox ("<address>|<uidvalidity>"): the first UID the bridge looks at (mail from
    -- before it started is left alone).
    CREATE TABLE IF NOT EXISTS boxes (uid_validity TEXT PRIMARY KEY, first_uid INTEGER NOT NULL);
    -- Each mail looked at: rejected (not from an allowlisted, authenticated sender), refused (its first line named
    -- no agent it could reach, or no rule took it), dropped (bulk mail a rule drops), duplicate (another UID of a mail
    -- done), posting, posted.
    CREATE TABLE IF NOT EXISTS mails (uid_validity TEXT NOT NULL, uid INTEGER NOT NULL, key TEXT, message_id TEXT,
      sender TEXT, person TEXT, state TEXT NOT NULL, reason TEXT, targets TEXT, text TEXT, files TEXT, at INTEGER NOT NULL,
      PRIMARY KEY (uid_validity, uid));
    CREATE INDEX IF NOT EXISTS mails_key ON mails(key);
    CREATE INDEX IF NOT EXISTS mails_message_id ON mails(message_id);
    -- The Hub message each agent got for a mail.
    CREATE TABLE IF NOT EXISTS posts (key TEXT NOT NULL, target TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (key, target));
    -- The last answer by mail to each sender.
    CREATE TABLE IF NOT EXISTS replies (sender TEXT PRIMARY KEY, at INTEGER NOT NULL);
    -- Each wake mail from outside cost, by mailbox and rule (Can #37914; a rule's cap counts its own mailbox's alone,
    -- Codex #37957).
    CREATE TABLE IF NOT EXISTS wakes (mailbox TEXT NOT NULL, rule TEXT NOT NULL, at INTEGER NOT NULL);
    -- Google's forwards verified (Codex #37936, #37956), by what each proves (mail.ts forwardProofScope: the mailbox,
    -- its provider and authserv-id, the rule's forwarding address, sender domain and sealers): a rule acts on such
    -- forwards only with one for all of these as they are now.
    CREATE TABLE IF NOT EXISTS forward_proofs (scope TEXT PRIMARY KEY, at INTEGER NOT NULL);
    -- Each note to the Hub's admin about a forward (Codex #37936), so a flood of forged ones is told only so often.
    CREATE TABLE IF NOT EXISTS flags (at INTEGER NOT NULL);
    -- Each mailbox's intake as last applied (Codex #37957), by address: why it is off (NULL: read), and whether its next
    -- look starts at the inbox's end, leaving what came while it was off alone.
    CREATE TABLE IF NOT EXISTS intake (mailbox TEXT PRIMARY KEY, off TEXT, skip INTEGER NOT NULL DEFAULT 0);
  `);
    sendTables(db);
    // An answer to an agent's mail keeps the note it replies to (Can #36779); mail from outside the address whose room
    // it goes in and whether it wakes (Can #37914), the address of the mailbox it was delivered to (its route, with the
    // room: Codex #37965, #37966), and its rule (Codex #37972). A mails table from before has none of these columns.
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(mails)").all().map((c) => c.name);
    if (!columns.includes("reply_to")) db.exec("ALTER TABLE mails ADD COLUMN reply_to TEXT");
    if (!columns.includes("room")) db.exec("ALTER TABLE mails ADD COLUMN room TEXT");
    if (!columns.includes("quiet")) db.exec("ALTER TABLE mails ADD COLUMN quiet INTEGER");
    if (!columns.includes("delivered_to")) db.exec("ALTER TABLE mails ADD COLUMN delivered_to TEXT");
    if (!columns.includes("rule")) db.exec("ALTER TABLE mails ADD COLUMN rule TEXT");
  })();
}

/**
 * The rows of the one mailbox the bridge read before Email settings (Can #37896), whose UIDVALIDITY stood alone, put
 * under `address`, as every mailbox's are now: its next poll goes on where the last one stopped. Rows put under an
 * address already are left as they are, so doing it again changes nothing; settings.ts runs it in the same transaction
 * as the rest of the first start's migration (antigravity-benchmark #37955).
 */
export function scopeLegacyRows(db: Database, address: string): void {
  const scope = `${address.toLowerCase()}|`;
  db.query("UPDATE boxes SET uid_validity = ?1 || uid_validity WHERE instr(uid_validity, '|') = 0").run(scope);
  db.query("UPDATE mails SET uid_validity = ?1 || uid_validity WHERE instr(uid_validity, '|') = 0").run(scope);
}

export class MailBridge {
  /**
   * What this poll reads with (Codex #37956): one generation of the settings, never changed while a poll runs, so a
   * save never joins the old mailbox's session to the new address's UIDs, kind or rules.
   */
  private o: Readonly<BridgeOptions>;
  /**
   * The rules for Google's forwards this generation acts on (Codex #37965, #37966): on, and proven when it began. A
   * proof is evidence, not consent: the forward that proves a rule is never posted, and neither is any after it until
   * the rule is given on again (MailService turns a rule on without its proof off, so only the admin does that).
   */
  private consented: ReadonlySet<Rule>;
  /** Settings saved since this generation began: the next poll's. */
  private next: Readonly<BridgeOptions> | undefined;
  /** The mailbox was removed from Email settings (Codex #37965, #37966): no poll reads it any more. */
  private stopped = false;
  private readonly log: (line: string) => void;

  constructor(options: BridgeOptions) {
    this.o = Object.freeze({ ...options });
    this.log = options.log ?? ((line) => console.log(`${new Date().toISOString()} ${line}`));
    bridgeTables(options.db);
    this.consented = this.proven();
  }

  /**
   * Email settings changed (Can #37896): the next poll reads with these, no restart. A poll running now ends its look
   * at the next mail (what it decided is still posted, with what it decided by), and the next one starts afresh.
   */
  configure(changes: Partial<Omit<BridgeOptions, "db" | "log">>): void {
    this.next = Object.freeze({ ...(this.next ?? this.o), ...changes });
  }

  /** The mailbox was removed from Email settings: a poll running now ends its look at the next mail, as at a save. */
  stop(): void {
    this.stopped = true;
  }

  /** The rules of this generation for Google's forwards that are on with their proof kept (forward_proofs). */
  private proven(): ReadonlySet<Rule> {
    const mailbox = { address: this.o.address, provider: this.o.provider, authservId: this.o.authservId ?? "" };
    const kept = this.o.db.query<{ scope: string }, [string]>("SELECT scope FROM forward_proofs WHERE scope = ?1");
    return new Set(this.o.rules.filter((rule) => rule.match === "google-forward" && rule.enabled && kept.get(forwardProofScope(mailbox, rule)) !== null));
  }

  /** Where this mailbox's UIDs are kept: "<address>|". */
  private get scope(): string {
    return `${this.o.address.toLowerCase()}|`;
  }

  /**
   * The agent's mail `mail` answers (Can #36779, antigravity #36784): its In-Reply-To when that is one the bridge sent,
   * else the last one it sent among its References (a second answer in the thread answers the person's own first).
   * "stranger" when the mail it answers did not go to `sender` as `person` (Codex #36783); undefined when it answers
   * none.
   */
  private answerTo(mail: ParsedMail, sender: string, person: string): { agent: string; note: number | null } | "stranger" | undefined {
    const known = (id: string): boolean => this.o.db.query("SELECT 1 FROM sent_mails WHERE message_id = ?1").get(id) !== null;
    const answered = messageIds(mail.inReplyTo).find(known) ?? messageIds(mail.references).reverse().find(known);
    if (answered === undefined) return undefined;
    const to = this.o.db
      .query<{ agent: string; person: string; note_seq: number | null }, [string, string]>("SELECT agent, person, note_seq FROM sent_mails WHERE message_id = ?1 AND address = ?2")
      .get(answered, sender);
    return to && to.person === person ? { agent: to.agent, note: to.note_seq } : "stranger";
  }

  /**
   * One look: the inbox's new mails examined; then every mail decided on is posted to the agents still missing it from
   * what was stored, with or without the mailbox (#36741: one archived or moved out of the inbox since, or the provider
   * not answering, still reaches them all); only then is it marked in the mailbox, where it still is. A forwarding
   * mailbox without a trusted authserv-id reads nothing (Codex #37901): no sender could be told from a forger.
   */
  async poll(): Promise<void> {
    if (this.next) {
      this.o = this.next;
      this.next = undefined;
      this.consented = this.proven();
    }
    if (this.o.authservId === undefined && this.o.kind !== "public") {
      await this.drain();
      return;
    }
    let box: MailboxSession | undefined;
    /** The inbox's UIDs from the first one looked at, once listed. */
    let present: Set<number> | undefined;
    let validity = "";
    try {
      const session = await this.o.mailbox.open();
      box = session;
      validity = this.scope + session.uidValidity;
      const { db } = this.o;
      db.transaction(() => {
        db.query("INSERT OR IGNORE INTO boxes (uid_validity, first_uid) VALUES (?1, ?2)").run(validity, session.uidNext);
        // Intake turned on again (Codex #37957; MailService decides when it applies the settings): what came while it
        // was off is left alone, unless the mailbox reads that too (readWhileOff).
        if (db.query("UPDATE intake SET skip = 0 WHERE mailbox = ?1 AND skip = 1").run(this.o.address.toLowerCase()).changes > 0) {
          db.query("UPDATE boxes SET first_uid = MAX(first_uid, ?2) WHERE uid_validity = ?1").run(validity, session.uidNext);
        }
      })();
      const first = db.query<{ first_uid: number }, [string]>("SELECT first_uid FROM boxes WHERE uid_validity = ?1").get(validity)!.first_uid;
      present = new Set(await session.uids(first));
      for (const uid of present) {
        // Settings saved meanwhile (Codex #37956), or the mailbox removed (Codex #37965, #37966): the rest waits for
        // the next poll, which reads with them.
        if (this.next || this.stopped) break;
        if (db.query("SELECT 1 FROM mails WHERE uid_validity = ?1 AND uid = ?2").get(validity, uid)) continue;
        try {
          await this.examine(session, validity, uid);
        } catch (error) {
          this.log(`mail ${validity}/${uid}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      await this.drain();
      if (box) {
        try {
          if (present) await this.label(box, validity, present);
        } finally {
          await box.close();
        }
      }
    }
  }

  /**
   * The mail ("<uidvalidity>/<uid>") of `key` or `messageId` posted, or being posted, to the same destination (Codex
   * #37965, #37966): the route `room` and `deliveredTo` of mail from outside, both null for a person's DM. Else undefined.
   */
  private done(key: string, messageId: string | undefined, room: string | null, deliveredTo: string | null): string | undefined {
    const twin = this.o.db
      .query<{ uid_validity: string; uid: number }, [string, string | null, string | null, string | null]>(
        "SELECT uid_validity, uid FROM mails WHERE state IN ('posting', 'labelling', 'posted') AND room IS ?3 AND delivered_to IS ?4 AND (key = ?1 OR (?2 IS NOT NULL AND message_id = ?2))"
      )
      .get(key, messageId ?? null, room, deliveredTo);
    return twin ? `${twin.uid_validity}/${twin.uid}` : undefined;
  }

  private note(validity: string, uid: number, state: string, reason: string, fields: { key?: string; messageId?: string; sender?: string } = {}): void {
    this.o.db
      .query("INSERT INTO mails (uid_validity, uid, key, message_id, sender, state, reason, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
      .run(validity, uid, fields.key ?? null, fields.messageId ?? null, fields.sender ?? null, state, reason, Date.now());
    this.log(`mail ${validity}/${uid} ${state}: ${reason}`);
  }

  private async examine(box: MailboxSession, validity: string, uid: number): Promise<void> {
    const raw = await box.fetch(uid);
    if (!raw) return;
    const mail = await simpleParser(raw.source);
    const headers = mail.headerLines as readonly HeaderLine[];
    const messageId = mail.messageId;
    // The mail's own id: the provider's (Gmail always has one); else its Message-ID, hashed, as one may be far longer
    // than the Hub's keys (200 characters with the agent's id).
    const id = raw.gmailId ?? (messageId ? new Bun.CryptoHasher("sha256").update(messageId).digest("hex") : `${box.uidValidity}/${uid}`);
    const key = `${MAIL_SYSTEM_SOURCE}:${this.o.address}:${id}`;
    // Who sent it: one From header with one address; then, for a forwarding mailbox, on the list, and the provider's
    // own verdict that it is theirs.
    const froms = headers.filter((h) => h.key === "from").length;
    const addresses = mail.from?.value ?? [];
    const sender = addresses.length === 1 && !addresses[0]!.group ? addresses[0]!.address?.toLowerCase() : undefined;
    const ids = { key, ...(messageId ? { messageId } : {}), ...(sender ? { sender } : {}) };
    if (froms !== 1 || !sender) return this.note(validity, uid, "rejected", `${froms} From headers with ${addresses.length} addresses: one of each, please`, ids);
    // Google's forwarding confirmation carries a code that confirms a forward to this mailbox (Codex #37936): nothing of
    // it is read on, posted, logged or kept, only that it came.
    if (sender === GOOGLE_FORWARDING_CONFIRMATION) return this.note(validity, uid, "rejected", "Google's forwarding confirmation: not read", { key });
    const domain = sender.slice(sender.lastIndexOf("@") + 1);
    const subject = mail.subject ?? "";
    // The address of this mailbox it was delivered to (Can #37958, Codex #37959): a plus address chooses the rule that
    // names it, never trust, and never an agent by its tag. One no rule names reaches nobody: the admin alone is told.
    const delivery = deliveredTo(headers, this.o.address);
    const delivered = "address" in delivery ? delivery.address : undefined;
    if (delivered !== undefined && delivered !== this.o.address && !this.o.rules.some((r) => r.deliveredTo === delivered)) {
      const told = await this.flag(key, `a mail from ${sender} was delivered to ${delivered}, which no rule of ${this.o.address} names. It was not posted.`);
      return this.note(validity, uid, "rejected", `delivered to ${delivered}, which no rule names; ${told}`, ids);
    }
    // Google listing two addresses of this mailbox it forwards to, and no Delivered-To saying which this copy came to,
    // chooses no rule (Codex #38191): the admin alone is told. A proven Google forward below is bound to its address by
    // Google's envelope instead.
    const ambiguous = "ambiguous" in delivery ? delivery.ambiguous : undefined;
    const refuseAmbiguous = async () => {
      const told = await this.flag(key, `a mail from ${sender} names ${ambiguous!.join(" and ")} as where it was delivered, not one of them. It was not posted.`);
      return this.note(validity, uid, "rejected", `delivered to one of ${ambiguous!.join(", ")}, not one address; ${told}`, ids);
    };
    if (this.o.kind === "public") {
      if (ambiguous) return refuseAmbiguous();
      const rule = firstRule(this.o.rules, sender, subject, delivered);
      if (!rule) return this.note(validity, uid, "refused", "no rule of this mailbox takes it", ids);
      const checked = this.o.authservId === undefined ? undefined : authenticated(headers, domain, this.o.authservId);
      const verdict = !checked ? "sender not checked: no trusted authserv-id" : checked.ok ? `sender verified: ${checked.by}` : `sender not verified: ${checked.reason}`;
      return this.external(validity, uid, mail, headers, sender, rule, { room: this.o.address, deliveredTo: delivered ?? this.o.address }, delivered ?? this.o.address, verdict, ids);
    }
    const authservId = this.o.authservId!;
    // Mail Google forwarded from an address a rule names, to the address the rule is for (this mailbox, or one of its
    // plus addresses), of mail from its sender domain (Can #37920, Codex #37936): its From is the original sender's, on
    // no list. A rule acts only once one real forward was verified for this mailbox, provider, authserv-id and the rule
    // as it is (Codex #37956), and the admin turned it on after that (Codex #37965, #37966: a proof is evidence, not
    // consent): the forward that proves it is kept as the proof, told the admin, and never posted.
    /** Why each rule's forward is not proven. */
    const unproven = new Map<Rule, string>();
    const forwards = this.o.rules.filter((rule) => rule.match === "google-forward");
    for (const rule of forwards) {
      const to = rule.deliveredTo || this.o.address;
      const forward = googleForward(headers, domain, { forwarder: rule.value, senderDomain: rule.senderDomain, sealers: rule.sealers }, to, authservId);
      if (!forward.ok) {
        unproven.set(rule, forward.reason);
        continue;
      }
      if (this.consented.has(rule)) {
        return this.external(validity, uid, mail, headers, sender, rule, { room: rule.value, deliveredTo: to }, `${rule.value} (forwarded to ${to})`, forward.by, ids);
      }
      this.o.db
        .query("INSERT OR REPLACE INTO forward_proofs (scope, at) VALUES (?1, ?2)")
        .run(forwardProofScope({ address: this.o.address, provider: this.o.provider, authservId }, rule), Date.now());
      const why = rule.enabled
        ? "Its rule is on, but was not proven for this mailbox, provider, authserv-id and rule when it was turned on, so this one was not posted, nor is any after it until you turn the rule on again in Email settings."
        : "Its rule is off, so it was not posted: you may turn the rule on in Email settings now.";
      const told = await this.flag(key, `a mail from ${sender} that Google forwarded from ${rule.value} to ${to} was verified (${forward.by}). ${why}`);
      return this.note(validity, uid, "rejected", `a forward by Google from ${rule.value}, verified; its rule ${rule.enabled ? "waits to be turned on again" : "is off"}; ${told}`, ids);
    }
    const person = this.o.senders.get(sender);
    if (!person) {
      // One that says it is such a forward and is not proven never reaches the room: the admin alone is told (Codex #37936).
      const claimed = forwards.find((rule) => unproven.has(rule) && claimsForward(headers, rule.value));
      if (claimed) {
        const reason = unproven.get(claimed)!;
        const told = await this.flag(key, `a mail from ${sender} says Google forwarded it from ${claimed.value}, which is not proven: ${reason}. It was not posted.`);
        return this.note(validity, uid, "rejected", `says it is a forward by Google from ${claimed.value}, not proven: ${reason}; ${told}`, ids);
      }
      const notForwarded = unproven.values().next().value;
      return this.note(validity, uid, "rejected", `${sender} is not on the senders list${notForwarded ? `, nor a forward by Google: ${notForwarded}` : ""}`, ids);
    }
    // Another UID of a mail done for a person's DM (Gmail's second copy of it): once only. A mail from outside is once
    // per route instead (external).
    const twin = this.done(key, messageId, null, null);
    if (twin) return this.note(validity, uid, "duplicate", `the same mail as ${twin}`, ids);
    const verdict = authenticated(headers, domain, authservId);
    if (!verdict.ok) return this.note(validity, uid, "rejected", verdict.reason, ids);
    if (ambiguous) return refuseAmbiguous();
    // From here the sender is who they say: what goes wrong may be told them (when their mail may go to that address).
    // The text is mailparser's: a mail with only HTML is read as its text rendering (tags, scripts and links' targets
    // gone), never as raw HTML (#36742).
    const answer = this.answerTo(mail, sender, person);
    // Someone else's answer to an agent's mail (a forward of it, say) reaches nobody, and is not answered: an answer
    // would tell them of the thread (Codex #36783).
    if (answer === "stranger") return this.note(validity, uid, "refused", "it answers an agent's mail that went to another address", ids);
    const route = answer ? replyRouting(mail.text ?? "", answer.agent) : routing(mail.text ?? "", firstRule(this.o.rules, sender, subject, delivered)?.agent);
    if (!route.ok) return this.refuse(validity, uid, mail, headers, sender, person, route.reason, ids);
    // The agent whose mail it answers gets it under @system's note of that mail, once the Hub has told the note.
    const replyTo = answer && answer.note !== null && route.targets.includes(answer.agent) ? { [answer.agent]: answer.note } : null;
    const state = await this.hub<StateResponse>(`/api/state?as=${MAIL_SYSTEM_SOURCE}`);
    if (!state.participants.some((p) => p.kind === "human" && p.id === person)) {
      return this.note(validity, uid, "rejected", `the senders list names @${person} for ${sender}: nobody of that id on the Hub`, ids);
    }
    const reachable = new Set(state.participants.filter((p) => p.kind === "agent" && !p.retired && p.id !== "system").map((p) => p.id));
    const targets = route.targets.filter((id) => reachable.has(id));
    const unknown = route.targets.filter((id) => !reachable.has(id));
    const missing = route.fallback
      ? `your first line names no agent, and the agent this mailbox's rule names, @${route.targets[0]}, is not on the Hub (or not seen for days)`
      : `no agent ${unknown.map((id) => `@${id}`).join(", ")} on the Hub (or not seen for days)`;
    if (targets.length === 0) return this.refuse(validity, uid, mail, headers, sender, person, missing, ids);
    const { files, dropped } = await this.upload(mail);
    const text = mailText({
      from: sender,
      subject,
      person,
      own: route.own,
      forwarded: route.forwarded,
      dropped,
      caps: `${this.o.maxAttachments} files, ${size(this.o.maxAttachmentBytes)} in all`,
    });
    this.o.db
      .query(
        `INSERT INTO mails (uid_validity, uid, key, message_id, sender, person, state, reason, targets, text, files, reply_to, at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'posting', ?7, ?8, ?9, ?10, ?11, ?12)`
      )
      .run(
        validity,
        uid,
        key,
        messageId ?? null,
        sender,
        person,
        `${verdict.by}${unknown.length > 0 ? `; ${missing}` : ""}`,
        JSON.stringify(targets),
        text,
        JSON.stringify(files.map((f) => f.id)),
        replyTo ? JSON.stringify(replyTo) : null,
        Date.now()
      );
    this.log(`mail ${validity}/${uid} from ${sender} (${verdict.by}) for ${targets.map((id) => `@${id}`).join(", ")}`);
    if (unknown.length > 0) {
      // The agents it reaches get it regardless: an answer that fails is noted, not tried again.
      const answered = await this.reply(mail, headers, sender, person, `${missing}. It went to ${targets.map((id) => `@${id}`).join(", ")}.`).catch(
        (e: unknown) => `answer failed: ${e}`
      );
      this.log(`mail ${validity}/${uid}: ${missing}; ${answered}`);
    }
  }

  /** The attachments that fit the caps, in order, uploaded once; the rest named. */
  private async upload(mail: ParsedMail): Promise<{ files: FileRef[]; dropped: string[] }> {
    const files: FileRef[] = [];
    const dropped: string[] = [];
    let total = 0;
    for (const a of mail.attachments) {
      const name = a.filename ?? "attachment";
      if (files.length >= this.o.maxAttachments || total + a.size > this.o.maxAttachmentBytes) {
        dropped.push(`${name} (${size(a.size)})`);
        continue;
      }
      total += a.size;
      const query = new URLSearchParams({ from: MAIL_SYSTEM_SOURCE, name });
      // A view of the attachment's bytes, not a copy; mailparser's Buffers are never on a SharedArrayBuffer.
      const body = new Uint8Array(a.content.buffer as ArrayBuffer, a.content.byteOffset, a.content.byteLength);
      const { file } = await this.hub<{ file: FileRef }>(`/api/files?${query}`, { method: "POST", body, headers: { "Content-Type": a.contentType } });
      files.push(file);
    }
    return { files, dropped };
  }

  /**
   * Mail from outside (Can #37909, #37914, #37920), which `rule` takes: into the room of its `route` (the address it
   * came to or was forwarded from, and the address of this mailbox it was delivered to) and of `rule` (Codex #37972:
   * another rule on the same route, for another agent, has a room of its own), for the rule's agent, marked external as
   * to `to` with `verdict`. No answer by mail, no @names read in it, no thread matched. Once per route
   * (Codex #37965, #37966): another delivery of it on the same route is a duplicate, one on another route (Google's
   * forward of the same notification to another agent's plus address) a mail of its own. Bulk mail the rule drops is
   * noted and dropped; bulk mail it does not opt in to, and mail past the mailbox's or the rule's wakes this hour,
   * arrives quietly.
   */
  private async external(
    validity: string,
    uid: number,
    mail: ParsedMail,
    headers: readonly HeaderLine[],
    sender: string,
    rule: Rule,
    route: { room: string; deliveredTo: string },
    to: string,
    verdict: string,
    found: { key: string; messageId?: string; sender?: string }
  ): Promise<void> {
    // Its key names its route too, so the Hub writes one post per route even where the provider knows a mail only by
    // its Message-ID (and no Gmail id tells two deliveries of it apart).
    const ids = { ...found, key: `${found.key}:${new Bun.CryptoHasher("sha256").update(`${route.room}\n${route.deliveredTo}`).digest("hex").slice(0, 12)}` };
    const twin = this.done(ids.key, ids.messageId, route.room, route.deliveredTo);
    if (twin) return this.note(validity, uid, "duplicate", `the same mail as ${twin}, on the same route`, ids);
    const bulk = bulkReason(headers);
    if (bulk && rule.bulk === "drop") return this.note(validity, uid, "dropped", `${bulk}: the rule for @${rule.agent} drops bulk mail`, ids);
    const state = await this.hub<StateResponse>(`/api/state?as=${MAIL_SYSTEM_SOURCE}`);
    if (!state.participants.some((p) => p.kind === "agent" && !p.retired && p.id === rule.agent)) {
      return this.note(validity, uid, "refused", `the rule names @${rule.agent}: no such agent on the Hub (or not seen for days)`, ids);
    }
    const { files, dropped } = await this.upload(mail);
    // The room is the Hub's, bound to the route and the rule (Codex #37956, #37965, #37966, #37972): the bridge names
    // them, never a room.
    const { room, deliveredTo } = route;
    const text = mailText({
      from: sender,
      subject: mail.subject ?? "",
      person: "",
      own: "",
      forwarded: (mail.text ?? "").trim(),
      dropped,
      caps: `${this.o.maxAttachments} files, ${size(this.o.maxAttachmentBytes)} in all`,
      external: { mailbox: to, verdict },
    });
    const { db } = this.o;
    const now = Date.now();
    const why = db.transaction((): string | undefined => {
      if (bulk && rule.bulk !== "wake") return bulk;
      const count = (ruleId?: string) =>
        db
          .query<{ n: number }, [string, string | null, number]>("SELECT COUNT(*) AS n FROM wakes WHERE mailbox = ?1 AND (?2 IS NULL OR rule = ?2) AND at > ?3")
          .get(this.o.address, ruleId ?? null, now - HOUR_MS)!.n;
      if (count() >= this.o.wakesPerHour) return `${this.o.wakesPerHour} wakes this hour for ${this.o.address}`;
      // A rule's cap counts its own mailbox's wakes (Codex #37957): another mailbox's rule of the same id is another rule.
      if (rule.wakesPerHour !== null && count(rule.id) >= rule.wakesPerHour) return `${rule.wakesPerHour} wakes this hour for the rule`;
      db.query("INSERT INTO wakes (mailbox, rule, at) VALUES (?1, ?2, ?3)").run(this.o.address, rule.id, now);
      return undefined;
    })();
    db.query(
      `INSERT INTO mails (uid_validity, uid, key, message_id, sender, state, reason, targets, text, files, room, delivered_to, rule, quiet, at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'posting', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`
    ).run(
      validity,
      uid,
      ids.key,
      ids.messageId ?? null,
      sender,
      `external: ${verdict}${why ? `; quiet: ${why}` : ""}`,
      JSON.stringify([rule.agent]),
      text,
      JSON.stringify(files.map((f) => f.id)),
      room,
      deliveredTo,
      rule.id,
      why ? 1 : 0,
      now
    );
    this.log(`mail ${validity}/${uid} external from ${sender} for @${rule.agent} in the room of ${room} delivered to ${deliveredTo}, rule ${rule.id}${why ? ` (quiet: ${why})` : ""}`);
  }

  /**
   * Posts each mail of this mailbox decided on (state "posting") to each of its agents that has not got it yet, from
   * what was stored (its text and its files already on the Hub), as its key tells the Hub; nothing of the mailbox is
   * needed. Each agent on its own (Codex #36751): one the Hub refuses for good does not hold up the others. Cut short,
   * a mail stays "posting" and the next poll goes on with the agents still missing; all posted, it is "labelling".
   */
  private async drain(): Promise<void> {
    const { db } = this.o;
    const mails = db.query<Posting, [string]>("SELECT * FROM mails WHERE state = 'posting' AND substr(uid_validity, 1, length(?1)) = ?1 ORDER BY at").all(this.scope);
    for (const mail of mails) {
      let missing = 0;
      const replyTo = mail.reply_to ? (JSON.parse(mail.reply_to) as Record<string, number>) : {};
      for (const target of JSON.parse(mail.targets) as string[]) {
        if (db.query("SELECT 1 FROM posts WHERE key = ?1 AND target = ?2").get(mail.key, target)) continue;
        const post = (replyToSeq?: number) =>
          this.hub<PostMessageResponse>("/api/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              from: MAIL_SYSTEM_SOURCE,
              // Mail from outside: into the room of its route and rule, for the agent (Can #37914, Codex #37956,
              // #37965, #37966, #37972); else the person's DM with it.
              ...(mail.room
                ? { to: `@${target}`, mailbox: mail.room, deliveredTo: mail.delivered_to, rule: mail.rule, ...(mail.quiet ? { quiet: true } : {}) }
                : { to: `@{${mail.person},${target}}` }),
              ...(replyToSeq === undefined ? {} : { replyToSeq }),
              text: mail.text,
              fileIds: JSON.parse(mail.files),
              idempotencyKey: `${mail.key}:${target}`,
            }),
          });
        try {
          const note = replyTo[target];
          // The note deleted or moved out of the DM since: the Hub refuses the reply, and the answer goes in plainly.
          const res = await post(note).catch((error: unknown) => {
            if (note === undefined || !(error instanceof HubError) || error.status !== 400) throw error;
            this.log(`mail ${mail.uid_validity}/${mail.uid} for @${target}: not under #${note} (${error.message}); posted without it`);
            return post();
          });
          db.query("INSERT INTO posts (key, target, seq, at) VALUES (?1, ?2, ?3, ?4)").run(mail.key, target, res.message.seq, Date.now());
          this.log(`mail ${mail.uid_validity}/${mail.uid} is #${res.message.seq} for @${target}`);
        } catch (error) {
          missing++;
          this.log(`mail ${mail.uid_validity}/${mail.uid} for @${target}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (missing === 0) db.query("UPDATE mails SET state = 'labelling' WHERE uid_validity = ?1 AND uid = ?2").run(mail.uid_validity, mail.uid);
    }
  }

  /**
   * Marks each mail of this mailbox posted everywhere read (and labelled, in Gmail), where it is still in the inbox
   * (`present`, of this UIDVALIDITY); one archived or moved since is left alone, silently. Then it is "posted".
   */
  private async label(box: MailboxSession, validity: string, present: Set<number>): Promise<void> {
    const { db } = this.o;
    const mails = db
      .query<{ uid_validity: string; uid: number }, [string]>("SELECT uid_validity, uid FROM mails WHERE state = 'labelling' AND substr(uid_validity, 1, length(?1)) = ?1")
      .all(this.scope);
    for (const mail of mails) {
      try {
        if (mail.uid_validity === validity && present.has(mail.uid)) await box.markPosted(mail.uid);
        db.query("UPDATE mails SET state = 'posted' WHERE uid_validity = ?1 AND uid = ?2").run(mail.uid_validity, mail.uid);
      } catch (error) {
        this.log(`mail ${mail.uid_validity}/${mail.uid}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** A mail from an accepted sender that reaches no agent: noted, and the sender told why (when they may be). */
  private async refuse(
    validity: string,
    uid: number,
    mail: ParsedMail,
    headers: readonly HeaderLine[],
    sender: string,
    person: string,
    why: string,
    ids: { key: string; messageId?: string; sender?: string }
  ): Promise<void> {
    const answered = await this.reply(mail, headers, sender, person, `${why}. Nothing was posted on the Hub.`);
    this.note(validity, uid, "refused", `${why}; ${answered}`, ids);
  }

  /**
   * Answers `sender` (`person`'s) by mail with `why` (Can #36529), unless the mail is one that must not be answered
   * (noReplyReason) or they had an answer in the last REPLY_EVERY_MS. The Hub's rules for mail out hold here too (Codex
   * #37901, #37908): only while sending is on, only to the one address `person`'s mail goes to (none when theirs is
   * off; an alias they also send from gets none, never one sent elsewhere), and within the Hub's mails an hour. The
   * answer is noted before it is sent (#36741): one the provider took before the connection broke, or the bridge
   * stopped, is not sent again right away. Says what happened, for the notes.
   */
  private async reply(mail: ParsedMail, headers: readonly HeaderLine[], sender: string, person: string, why: string): Promise<string> {
    const { db } = this.o;
    const not = noReplyReason(headers, sender, this.o.address);
    if (not) return `not answered: ${not}`;
    if (!this.o.sending || !this.o.mailer) return "not answered: the Hub's mail sending is off";
    const to = this.o.recipients.get(person);
    if (to === undefined) return `not answered: @${person}'s mail is off`;
    if (to !== sender) return `not answered: @${person}'s mail goes to another address than ${sender}`;
    const last = db.query<{ at: number }, [string]>("SELECT at FROM replies WHERE sender = ?1").get(sender)?.at;
    if (last !== undefined && Date.now() - last < REPLY_EVERY_MS) return "not answered: answered less than 10 minutes ago";
    const now = Date.now();
    const over = db.transaction(() => {
      if (mailsInHour(db, now) >= this.o.perHour) return true;
      db.query("INSERT OR REPLACE INTO replies (sender, at) VALUES (?1, ?2)").run(sender, now);
      db.query("INSERT INTO auto_replies (at) VALUES (?1)").run(now);
      return false;
    })();
    if (over) return `not answered: the Hub sends at most ${this.o.perHour} mails an hour, and has`;
    const subject = mail.subject ?? "";
    const example = this.o.rules.find((r) => r.match !== "google-forward")?.agent ?? "agent-name";
    await this.o.mailer.send({
      to: sender,
      subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
      text: `Your mail to the Hub: ${why}\n\nWrite the agents on your first line, like "@${example}", then forward or write what they should read.`,
      ...(mail.messageId ? { inReplyTo: mail.messageId, references: mail.messageId } : {}),
      headers: { "Auto-Submitted": "auto-replied" },
    });
    return "answered";
  }

  /**
   * Tells the Hub's admin `text`, privately (Codex #37936): a note from @system in their DM with it, waking nobody,
   * once for mail `key`, at most FLAGS_PER_HOUR an hour. Says what happened, for the notes.
   */
  private async flag(key: string, text: string): Promise<string> {
    const { db } = this.o;
    const now = Date.now();
    const over = db.transaction(() => {
      if (db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM flags WHERE at > ?1").get(now - HOUR_MS)!.n >= FLAGS_PER_HOUR) return true;
      db.query("INSERT INTO flags (at) VALUES (?1)").run(now);
      return false;
    })();
    if (over) return `the admin was not told: ${FLAGS_PER_HOUR} such notes this hour already`;
    try {
      await this.hub<PostMessageResponse>("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: MAIL_SYSTEM_SOURCE, flag: true, text, idempotencyKey: `${key}:flag` }),
      });
      return "the admin was told";
    } catch (error) {
      return `telling the admin failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private async hub<T>(route: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.o.busUrl}${route}`, { ...init, headers: { ...(init.headers as Record<string, string>), "X-Agent-Token": this.o.token } });
    if (!res.ok) throw new HubError(res.status, `${route.replace(/\?.*/, "")}: HTTP ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }
}
