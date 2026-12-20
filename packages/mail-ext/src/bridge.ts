// The mail bridge (Can #36529): each poll it reads the Hub's mailbox, and a mail an allowlisted person sent (Gmail
// vouching it is theirs) whose first line names @agents becomes one message from @system in that person's DM with each
// agent, waking only it, where the person sees the answer. Every other mail is left as it is, noted here with why.
//
// Nothing wakes an agent twice: the mails done are kept in <data dir>/mail/mail.sqlite by (UIDVALIDITY, UID) and
// Message-ID, each post carries a key the Hub writes once (idempotencyKey), and a mail whose posts were cut short (a
// crash, the Hub away) is finished next poll from what is stored, also once it is gone from the inbox: only the agents
// it has not reached yet. Then, where it is still in the inbox, it is marked read in Gmail and labelled hub-posted.
//
// An answer to an agent's mail (Can #36779; send.ts) needs no @name: it is known by the Message-ID it answers, and goes
// to that agent in the same DM, as a reply to @system's note of the mail there. Only the person the mail went to,
// from the address it went to, answers it (Codex #36783): anyone else's answer to it is refused, noted, never posted.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { simpleParser, type ParsedMail } from "mailparser";
import type { FileRef, PostMessageResponse, StateResponse } from "../../protocol/src/types";
import { MAIL_SYSTEM_SOURCE } from "../../protocol/src/system";
import { authenticated, mailText, noReplyReason, replyRouting, routing, size, type HeaderLine } from "./mail";
import type { Mailbox, MailboxSession, Mailer } from "./mailbox";

/** At most one answer by mail to a sender in this long (Can #36529). */
export const REPLY_EVERY_MS = 10 * 60_000;

export interface BridgeOptions {
  /** <data dir>/mail/mail.sqlite. */
  db: Database;
  mailbox: Mailbox;
  mailer: Mailer;
  busUrl: string;
  /** The agent token the bridge's socket @mail joined with. */
  token: string;
  /** The mailbox's own address: never answered, and part of each post's key. */
  address: string;
  /** Lines "address hub-person-id": who may send. Read again each poll. */
  sendersFile: string;
  /** Who gets a mail whose first line names no agent (Can #36737), else such a mail is answered with why not. */
  defaultAgent?: string;
  maxAttachments: number;
  maxAttachmentBytes: number;
  log?: (line: string) => void;
}

/** A mail being posted: what each agent gets, decided once. */
interface Posting {
  uid_validity: string;
  uid: number;
  key: string;
  person: string;
  targets: string;
  text: string;
  files: string;
  /** An answer to an agent's mail: that agent → @system's note of the mail, which the post replies to. */
  reply_to: string | null;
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

/** The senders file: address → Hub person; "#" starts a comment. */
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
  `);
  // Per-person outcomes (Codex #36792); a sends table from before has no column.
  if (!db.query<{ name: string }, []>("PRAGMA table_info(sends)").all().some((c) => c.name === "outcomes")) db.exec("ALTER TABLE sends ADD COLUMN outcomes TEXT");
}

export class MailBridge {
  private readonly o: BridgeOptions;
  private readonly log: (line: string) => void;

  constructor(options: BridgeOptions) {
    this.o = options;
    this.log = options.log ?? ((line) => console.log(`${new Date().toISOString()} ${line}`));
    options.db.exec(`
      -- Per UIDVALIDITY of the inbox: the first UID the bridge looks at (mail from before it started is left alone).
      CREATE TABLE IF NOT EXISTS boxes (uid_validity TEXT PRIMARY KEY, first_uid INTEGER NOT NULL);
      -- Each mail looked at: rejected (not from an allowlisted, authenticated sender), refused (its first line named
      -- no agent it could reach), duplicate (another UID of a mail done), posting, posted.
      CREATE TABLE IF NOT EXISTS mails (uid_validity TEXT NOT NULL, uid INTEGER NOT NULL, key TEXT, message_id TEXT,
        sender TEXT, person TEXT, state TEXT NOT NULL, reason TEXT, targets TEXT, text TEXT, files TEXT, at INTEGER NOT NULL,
        PRIMARY KEY (uid_validity, uid));
      CREATE INDEX IF NOT EXISTS mails_key ON mails(key);
      CREATE INDEX IF NOT EXISTS mails_message_id ON mails(message_id);
      -- The Hub message each agent got for a mail.
      CREATE TABLE IF NOT EXISTS posts (key TEXT NOT NULL, target TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (key, target));
      -- The last answer by mail to each sender.
      CREATE TABLE IF NOT EXISTS replies (sender TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
    sendTables(options.db);
    // An answer to an agent's mail keeps the note it replies to (Can #36779); a mails table from before has no column.
    if (!options.db.query<{ name: string }, []>("PRAGMA table_info(mails)").all().some((c) => c.name === "reply_to")) {
      options.db.exec("ALTER TABLE mails ADD COLUMN reply_to TEXT");
    }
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
   * what was stored, with or without the mailbox (#36741: one archived or moved out of the inbox since, or Gmail not
   * answering, still reaches them all); only then is it marked in Gmail, where it still is.
   */
  async poll(): Promise<void> {
    let box: MailboxSession | undefined;
    /** The inbox's UIDs from the first one looked at, once listed. */
    let present: Set<number> | undefined;
    try {
      const senders = readSenders(this.o.sendersFile);
      box = await this.o.mailbox.open();
      const { db } = this.o;
      db.query("INSERT OR IGNORE INTO boxes (uid_validity, first_uid) VALUES (?1, ?2)").run(box.uidValidity, box.uidNext);
      const first = db.query<{ first_uid: number }, [string]>("SELECT first_uid FROM boxes WHERE uid_validity = ?1").get(box.uidValidity)!.first_uid;
      present = new Set(await box.uids(first));
      for (const uid of present) {
        if (db.query("SELECT 1 FROM mails WHERE uid_validity = ?1 AND uid = ?2").get(box.uidValidity, uid)) continue;
        try {
          await this.examine(box, uid, senders);
        } catch (error) {
          this.log(`mail ${box.uidValidity}/${uid}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      await this.drain();
      if (box) {
        try {
          if (present) await this.label(box, present);
        } finally {
          await box.close();
        }
      }
    }
  }

  private note(box: MailboxSession, uid: number, state: string, reason: string, fields: { key?: string; messageId?: string; sender?: string } = {}): void {
    this.o.db
      .query("INSERT INTO mails (uid_validity, uid, key, message_id, sender, state, reason, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
      .run(box.uidValidity, uid, fields.key ?? null, fields.messageId ?? null, fields.sender ?? null, state, reason, Date.now());
    this.log(`mail ${box.uidValidity}/${uid} ${state}: ${reason}`);
  }

  private async examine(box: MailboxSession, uid: number, senders: Map<string, string>): Promise<void> {
    const raw = await box.fetch(uid);
    if (!raw) return;
    const mail = await simpleParser(raw.source);
    const headers = mail.headerLines as readonly HeaderLine[];
    const messageId = mail.messageId;
    // The mail's own id: Gmail's (it always has one); else its Message-ID, hashed, as one may be far longer than the
    // Hub's keys (200 characters with the agent's id).
    const id = raw.gmailId ?? (messageId ? new Bun.CryptoHasher("sha256").update(messageId).digest("hex") : `${box.uidValidity}/${uid}`);
    const key = `${MAIL_SYSTEM_SOURCE}:${this.o.address}:${id}`;
    const done = this.o.db
      .query<{ uid_validity: string; uid: number }, [string, string | null]>(
        "SELECT uid_validity, uid FROM mails WHERE state IN ('posting', 'labelling', 'posted') AND (key = ?1 OR (?2 IS NOT NULL AND message_id = ?2))"
      )
      .get(key, messageId ?? null);
    if (done) return this.note(box, uid, "duplicate", `the same mail as ${done.uid_validity}/${done.uid}`, { key, ...(messageId ? { messageId } : {}) });
    // Who sent it: one From header with one address, on the list, and Gmail's own verdict that it is theirs.
    const froms = headers.filter((h) => h.key === "from").length;
    const addresses = mail.from?.value ?? [];
    const sender = addresses.length === 1 && !addresses[0]!.group ? addresses[0]!.address?.toLowerCase() : undefined;
    const ids = { key, ...(messageId ? { messageId } : {}), ...(sender ? { sender } : {}) };
    if (froms !== 1 || !sender) return this.note(box, uid, "rejected", `${froms} From headers with ${addresses.length} addresses: one of each, please`, ids);
    const person = senders.get(sender);
    if (!person) return this.note(box, uid, "rejected", `${sender} is not on the senders list`, ids);
    const verdict = authenticated(headers, sender.slice(sender.lastIndexOf("@") + 1));
    if (!verdict.ok) return this.note(box, uid, "rejected", verdict.reason, ids);
    // From here the sender is who they say: what goes wrong may be told them. The text is mailparser's: a mail with only
    // HTML is read as its text rendering (tags, scripts and links' targets gone), never as raw HTML (#36742).
    const answer = this.answerTo(mail, sender, person);
    // Someone else's answer to an agent's mail (a forward of it, say) reaches nobody, and is not answered: an answer
    // would tell them of the thread (Codex #36783).
    if (answer === "stranger") return this.note(box, uid, "refused", "it answers an agent's mail that went to another address", ids);
    const route = answer ? replyRouting(mail.text ?? "", answer.agent) : routing(mail.text ?? "", this.o.defaultAgent);
    if (!route.ok) return this.refuse(box, uid, mail, headers, sender, route.reason, ids);
    // The agent whose mail it answers gets it under @system's note of that mail, once the Hub has told the note.
    const replyTo = answer && answer.note !== null && route.targets.includes(answer.agent) ? { [answer.agent]: answer.note } : null;
    const state = await this.hub<StateResponse>(`/api/state?as=${MAIL_SYSTEM_SOURCE}`);
    if (!state.participants.some((p) => p.kind === "human" && p.id === person)) {
      return this.note(box, uid, "rejected", `the senders list names @${person} for ${sender}: nobody of that id on the Hub`, ids);
    }
    const reachable = new Set(state.participants.filter((p) => p.kind === "agent" && !p.retired && p.id !== "system").map((p) => p.id));
    const targets = route.targets.filter((id) => reachable.has(id));
    const unknown = route.targets.filter((id) => !reachable.has(id));
    const missing = route.fallback
      ? `your first line names no agent, and the default agent @${route.targets[0]} is not on the Hub (or not seen for days)`
      : `no agent ${unknown.map((id) => `@${id}`).join(", ")} on the Hub (or not seen for days)`;
    if (targets.length === 0) return this.refuse(box, uid, mail, headers, sender, missing, ids);
    // The attachments that fit the caps, in order, uploaded once; the rest named.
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
    const text = mailText({
      from: sender,
      subject: mail.subject ?? "",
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
        box.uidValidity,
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
    this.log(`mail ${box.uidValidity}/${uid} from ${sender} (${verdict.by}) for ${targets.map((id) => `@${id}`).join(", ")}`);
    if (unknown.length > 0) {
      // The agents it reaches get it regardless: an answer that fails is noted, not tried again.
      const answered = await this.reply(mail, headers, sender, `${missing}. It went to ${targets.map((id) => `@${id}`).join(", ")}.`).catch((e: unknown) => `answer failed: ${e}`);
      this.log(`mail ${box.uidValidity}/${uid}: ${missing}; ${answered}`);
    }
  }

  /**
   * Posts each mail decided on (state "posting") to each of its agents that has not got it yet, from what was stored
   * (its text and its files already on the Hub), as its key tells the Hub; nothing of the mailbox is needed. Each agent
   * on its own (Codex #36751): one the Hub refuses for good does not hold up the others. Cut short, a mail stays
   * "posting" and the next poll goes on with the agents still missing; all posted, it is "labelling".
   */
  private async drain(): Promise<void> {
    const { db } = this.o;
    for (const mail of db.query<Posting, []>("SELECT * FROM mails WHERE state = 'posting' ORDER BY at").all()) {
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
              to: `@{${mail.person},${target}}`,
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
   * Marks each mail posted everywhere read and labelled in Gmail, where it is still in the inbox (`present`, of this
   * UIDVALIDITY); one archived or moved since is left alone, silently. Then it is "posted".
   */
  private async label(box: MailboxSession, present: Set<number>): Promise<void> {
    const { db } = this.o;
    for (const mail of db.query<{ uid_validity: string; uid: number }, []>("SELECT uid_validity, uid FROM mails WHERE state = 'labelling'").all()) {
      try {
        if (mail.uid_validity === box.uidValidity && present.has(mail.uid)) await box.markPosted(mail.uid);
        db.query("UPDATE mails SET state = 'posted' WHERE uid_validity = ?1 AND uid = ?2").run(mail.uid_validity, mail.uid);
      } catch (error) {
        this.log(`mail ${mail.uid_validity}/${mail.uid}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** A mail from an accepted sender that reaches no agent: noted, and the sender told why (when they may be). */
  private async refuse(
    box: MailboxSession,
    uid: number,
    mail: ParsedMail,
    headers: readonly HeaderLine[],
    sender: string,
    why: string,
    ids: { key: string; messageId?: string; sender?: string }
  ): Promise<void> {
    const answered = await this.reply(mail, headers, sender, `${why}. Nothing was posted on the Hub.`);
    this.note(box, uid, "refused", `${why}; ${answered}`, ids);
  }

  /**
   * Answers `sender` by mail with `why` (Can #36529), unless the mail is one that must not be answered (noReplyReason)
   * or they had an answer in the last REPLY_EVERY_MS. The answer is noted before it is sent (#36741): one Gmail took
   * before the connection broke, or the bridge stopped, is not sent again right away. Says what happened, for the notes.
   */
  private async reply(mail: ParsedMail, headers: readonly HeaderLine[], sender: string, why: string): Promise<string> {
    const { db } = this.o;
    const not = noReplyReason(headers, sender, this.o.address);
    if (not) return `not answered: ${not}`;
    const last = db.query<{ at: number }, [string]>("SELECT at FROM replies WHERE sender = ?1").get(sender)?.at;
    if (last !== undefined && Date.now() - last < REPLY_EVERY_MS) return "not answered: answered less than 10 minutes ago";
    db.query("INSERT OR REPLACE INTO replies (sender, at) VALUES (?1, ?2)").run(sender, Date.now());
    const subject = mail.subject ?? "";
    await this.o.mailer.send({
      to: sender,
      subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
      text: `Your mail to the Hub: ${why}\n\nWrite the agents on your first line, like "@message-bus", then forward or write what they should read.`,
      ...(mail.messageId ? { inReplyTo: mail.messageId, references: mail.messageId } : {}),
      headers: { "Auto-Submitted": "auto-replied" },
    });
    return "answered";
  }

  private async hub<T>(route: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.o.busUrl}${route}`, { ...init, headers: { ...(init.headers as Record<string, string>), "X-Agent-Token": this.o.token } });
    if (!res.ok) throw new HubError(res.status, `${route.replace(/\?.*/, "")}: HTTP ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }
}
