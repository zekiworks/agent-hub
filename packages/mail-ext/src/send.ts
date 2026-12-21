// Agents' mail out (Can #36773): the Hub's `POST /send` (its "mail" box), signed with the secret the Hub keeps at
// `<data dir>/NAME-extension.secret`; nobody else can make the bridge send. The Hub has decided the agent may mail
// these people; the bridge maps each person to the one address Email settings give their mail (Codex #37901: never an
// address from anywhere else, and an address they send from is no address their mail goes to), renders the Markdown
// (render.ts), and sends it from the Hub's address with its own Message-ID. Sending off, nothing goes (Can #37896).
//
// Each request is kept in mail.sqlite before anything is sent (antigravity #36777: who, to whom, subject, files,
// Message-ID, result), with the Message-ID → address, person and agent it went to (Codex #36783), so an answer by mail
// comes back to that agent even when the send's result is unknown. The same send id again is answered from there and
// sends nothing (Codex #36775). A mail whose acceptance is uncertain (the connection broke after it was handed over) is
// "unknown", never sent again. Gmail may take a mail for some of its people and refuse others' addresses: the Hub is
// told each person's outcome (Codex #36792). Over a whole-Hub cap an hour, nothing is sent.
import type { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { EMAIL_MAX_BYTES, EMAIL_MAX_FILES, EMAIL_MAX_SUBJECT, MAX_TEXT_LENGTH, type BoxMailBody, type BoxMailNotesBody, type BoxMailRefusal, type BoxMailResponse, type EmailOutcome } from "../../protocol/src/types";
import { mailsInHour, sendTables } from "./bridge";
import type { Mailer, SentTo } from "./mailbox";
import { renderMail } from "./render";

/** The Hub signs each body when it sends it: one older than this is not taken. */
const MAX_AGE_MS = 5 * 60_000;

export interface SenderOptions {
  db: Database;
  /** None: no mailbox to send from (Email settings not done). */
  mailer?: Mailer;
  /** From (Email settings' from address, else the sending mailbox's), and the domain of each Message-ID. */
  from: string;
  /** The name in From and in the footer (Email settings' sender name, else the from address). */
  senderName: string;
  /** Reply-To, so an answer comes back through the bridge. */
  replyTo: string;
  /** Where each person's mail goes (Codex #37901): person → their one address; a person not here gets none. */
  recipients: ReadonlyMap<string, string>;
  /** Why nothing is sent now (sending off, no mailbox; Can #37896), else undefined. */
  off?: string;
  /** The Hub's `<data dir>/NAME-extension.secret`, read at each request (the Hub may make it after the bridge started). */
  secretFile: string;
  /** Mails the whole Hub may send in an hour (antigravity #36777), the bridge's answers to senders included. */
  perHour: number;
  log?: (line: string) => void;
}

interface SendRow {
  state: "sending" | "sent" | "unknown" | "failed" | "refused";
  recipients: string;
  message_id: string | null;
  error: string | null;
  outcomes: string | null;
}

/**
 * Whether a send that threw may still have gone (Codex #36792): the server gave no answer (no `responseCode`: an
 * answer is a refusal), and the mailer says the message had been handed over, or does not say how far it got.
 */
export function uncertain(error: unknown): boolean {
  const e = (error ?? {}) as { responseCode?: unknown; handedOver?: unknown };
  if (typeof e.responseCode === "number") return false;
  return e.handedOver !== false;
}

export class MailSender {
  private readonly o: SenderOptions;
  private readonly log: (line: string) => void;
  /** Sends of this process still with Gmail: a "sending" row not here was cut short (a crash): it may have gone. */
  private readonly inFlight = new Set<string>();

  constructor(options: SenderOptions) {
    this.o = { ...options };
    this.log = options.log ?? ((line) => console.log(`${new Date().toISOString()} ${line}`));
    sendTables(options.db);
  }

  /** Email settings changed (Can #37896): the next request sends with these, no restart. */
  configure(changes: Partial<Omit<SenderOptions, "db" | "log" | "secretFile">>): void {
    // `off` and `mailer` may go away: assigned as given, undefined included.
    Object.assign(this.o, changes);
  }

  /** `POST /send` and `POST /notes` from the Hub; undefined for any other request. */
  async handle(req: Request): Promise<Response | undefined> {
    const route = new URL(req.url).pathname;
    if (req.method !== "POST" || (route !== "/send" && route !== "/notes")) return undefined;
    let secret: string;
    try {
      secret = readFileSync(this.o.secretFile, "utf8").trim();
    } catch {
      return refusal(503, `no Hub secret at ${this.o.secretFile}: start the Hub with --ext NAME=URL,box=mail`);
    }
    const text = await req.text();
    const given = Buffer.from(req.headers.get("x-bus-signature") ?? "");
    const expected = Buffer.from(createHmac("sha256", secret).update(text).digest("base64url"));
    if (secret.length < 32 || given.length !== expected.length || !timingSafeEqual(given, expected)) return refusal(401, "not signed by the Hub");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refusal(400, "the body must be JSON");
    }
    return route === "/send" ? this.send(body as BoxMailBody) : this.notes(body as BoxMailNotesBody);
  }

  /** The DM notes the Hub posted for send `id`: an answer to that mail goes in under the note (Can #36779). */
  private notes(body: BoxMailNotesBody): Response {
    if (body.kind !== "mail-notes" || typeof body.id !== "string" || typeof body.notes !== "object" || body.notes === null) return refusal(400, "not mail notes");
    const sent = this.o.db.query<{ message_id: string | null }, [string]>("SELECT message_id FROM sends WHERE id = ?1").get(body.id);
    if (!sent?.message_id) return refusal(404, `no mail ${body.id}`);
    for (const [person, seq] of Object.entries(body.notes)) {
      if (!Number.isSafeInteger(seq)) continue;
      this.o.db.query("UPDATE sent_mails SET note_seq = ?3 WHERE message_id = ?1 AND person = ?2").run(sent.message_id, person, seq);
    }
    return Response.json({ ok: true });
  }

  private async send(body: BoxMailBody): Promise<Response> {
    const { db } = this.o;
    if (body.kind !== "mail" || typeof body.id !== "string" || typeof body.agent !== "string" || !Array.isArray(body.to) || !Array.isArray(body.files)) {
      return refusal(400, "not a mail");
    }
    if (typeof body.at !== "number" || Math.abs(Date.now() - body.at) > MAX_AGE_MS) return refusal(400, "the Hub's request is too old");
    // The same send again: what came of it, and nothing sent now (Codex #36775).
    const earlier = db.query<SendRow, [string]>("SELECT state, recipients, message_id, error, outcomes FROM sends WHERE id = ?1").get(body.id);
    if (earlier) {
      // Still with Gmail in this process: not a refusal, so the Hub takes it as unknown.
      if (earlier.state === "sending" && this.inFlight.has(body.id)) return Response.json({ error: "that mail is being sent" }, { status: 409 });
      if (earlier.state === "sending") db.query("UPDATE sends SET state = 'unknown' WHERE id = ?1").run(body.id);
      if (earlier.state === "refused") return refusal(400, earlier.error ?? "not sent");
      if (earlier.state === "failed") return smtpFailure(earlier.error ?? "not sent", null);
      const people: Record<string, EmailOutcome> = earlier.outcomes
        ? JSON.parse(earlier.outcomes)
        : Object.fromEntries((JSON.parse(earlier.recipients) as string[]).map((person) => [person, "unknown"]));
      return Response.json({ state: earlier.state === "sent" ? "sent" : "unknown", messageId: earlier.message_id!, people } satisfies BoxMailResponse);
    }
    const subject = String(body.subject ?? "").replace(/\s+/g, " ").trim().slice(0, EMAIL_MAX_SUBJECT);
    const files = body.files.map((f) => ({ name: String(f.name), mimeType: String(f.mimeType), content: Buffer.from(String(f.content), "base64") }));
    const audit = { agent: body.agent, to: JSON.stringify(body.to), subject, files: JSON.stringify(files.map((f) => f.name)) };
    const refuse = (status: number, why: string): Response => {
      db.query("INSERT INTO sends (id, agent, recipients, subject, files, state, error, at) VALUES (?1, ?2, ?3, ?4, ?5, 'refused', ?6, ?7)").run(
        body.id, audit.agent, audit.to, audit.subject, audit.files, why, Date.now()
      );
      this.log(`send ${body.id} by @${body.agent} refused: ${why}`);
      return refusal(status, why);
    };
    if (!subject || typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_TEXT_LENGTH) return refuse(400, "a mail needs a subject and a text");
    const bytes = files.reduce((sum, f) => sum + f.content.length, 0);
    if (files.length > EMAIL_MAX_FILES || bytes > EMAIL_MAX_BYTES) return refuse(400, `a mail carries at most ${EMAIL_MAX_FILES} files and ${EMAIL_MAX_BYTES / 1024 / 1024} MB`);
    // An image is named by its file's name in the text (render.ts): two files of one name would be one picture.
    const twice = files.find((f, i) => files.findIndex((g) => g.name === f.name) !== i);
    if (twice) return refuse(400, `two files are named ${twice.name}`);
    const mailer = this.o.mailer;
    if (this.o.off !== undefined || !mailer) return refuse(503, `the Hub's mail is not sent now: ${this.o.off ?? "no mailbox to send from"} (Email settings)`);
    // Each person's one address in Email settings: the only addresses mail ever goes to.
    const missing = body.to.filter((person) => !this.o.recipients.has(person));
    if (missing.length > 0) {
      return refuse(400, `${missing.map((p) => `@${p}`).join(", ")} ${missing.length === 1 ? "has" : "have"} no mail address in the mail bridge's settings (or their mail is off)`);
    }
    const addresses = body.to.map((person) => this.o.recipients.get(person)!);
    const domain = this.o.from.slice(this.o.from.lastIndexOf("@") + 1);
    const mail = renderMail(body.agent, body.text, files, this.o.senderName || this.o.from, domain);
    const messageId = `<${crypto.randomUUID()}@${domain}>`;
    // Counted and kept before anything is sent: calls side by side never pass the cap, and an answer to a mail whose
    // send is cut short still finds its agent (Codex #36783).
    const now = Date.now();
    const over = db.transaction(() => {
      if (mailsInHour(db, now) >= this.o.perHour) return true;
      db.query("INSERT INTO sends (id, agent, recipients, addresses, subject, files, message_id, state, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'sending', ?8)").run(
        body.id, audit.agent, audit.to, JSON.stringify(addresses), audit.subject, audit.files, messageId, now
      );
      body.to.forEach((person, i) => {
        db.query("INSERT INTO sent_mails (message_id, address, person, agent) VALUES (?1, ?2, ?3, ?4)").run(messageId, addresses[i]!, person, body.agent);
      });
      return false;
    })();
    if (over) return refuse(429, `the Hub's mail service sends at most ${this.o.perHour} mails an hour, and has; try again later`);
    this.inFlight.add(body.id);
    let sentTo: SentTo;
    try {
      sentTo = await mailer.send({
        to: addresses.join(", "),
        subject,
        text: mail.text,
        html: mail.html,
        attachments: mail.attachments,
        ...(this.o.senderName ? { fromName: this.o.senderName } : {}),
        replyTo: this.o.replyTo,
        messageId,
        // Mail a person asked an agent to send, not an automatic answer: no Auto-Submitted, but who wrote it.
        headers: { "X-Agent-Hub-Agent": body.agent },
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const state = uncertain(error) ? "unknown" : "failed";
      const people = Object.fromEntries(body.to.map((person) => [person, "unknown" as const]));
      db.query("UPDATE sends SET state = ?2, error = ?3, outcomes = ?4 WHERE id = ?1").run(body.id, state, why, state === "unknown" ? JSON.stringify(people) : null);
      this.log(`send ${body.id} by @${body.agent} ${messageId}: ${state}: ${why}`);
      if (state === "unknown") return Response.json({ state: "unknown", messageId, people } satisfies BoxMailResponse);
      const code = (error as { responseCode?: unknown }).responseCode;
      return smtpFailure(why, typeof code === "number" ? code : null);
    } finally {
      this.inFlight.delete(body.id);
    }
    // Each person by their address: taken, refused, or (neither said) not known.
    const people: Record<string, EmailOutcome> = Object.fromEntries(
      body.to.map((person, i) => [person, sentTo.rejected.includes(addresses[i]!) ? "refused" : sentTo.accepted.includes(addresses[i]!) ? "sent" : "unknown"])
    );
    // Gmail has it: whatever goes wrong in noting that here (a full disk), the answer is that it was sent (Codex #36799).
    // Left "sending", the same send id again is answered "unknown", never sent again.
    try {
      db.transaction(() => {
        db.query("UPDATE sends SET state = 'sent', outcomes = ?2 WHERE id = ?1").run(body.id, JSON.stringify(people));
        // Nothing went to a refused address: no answer from it is one to this mail.
        body.to.forEach((person, i) => {
          if (people[person] === "refused") db.query("DELETE FROM sent_mails WHERE message_id = ?1 AND address = ?2").run(messageId, addresses[i]!);
        });
      })();
    } catch (error) {
      this.log(`send ${body.id} by @${body.agent} ${messageId}: sent, but not noted: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.log(`send ${body.id} by @${body.agent} ${messageId}: ${body.to.map((p) => `@${p} ${people[p]}`).join(", ")}`);
    return Response.json({ state: "sent", messageId, people } satisfies BoxMailResponse);
  }
}

/**
 * The bridge's refusal before anything went to Gmail (a check, the cap, the signature): `refused: true` tells the Hub
 * it was not sent (Codex #36799). Any other answer that is not a BoxMailResponse leaves it unknown there.
 */
function refusal(status: number, error: string): Response {
  return Response.json({ refused: true, error } satisfies BoxMailRefusal, { status });
}

/** The mail server refused the mail before taking it (its answer `smtp`, or a connection lost before DATA): not sent. */
function smtpFailure(why: string, smtp: number | null): Response {
  return Response.json({ state: "failed", smtp, error: `the mail server did not take it: ${why}` } satisfies BoxMailRefusal, { status: 502 });
}
