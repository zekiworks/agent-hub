// Agents' mail to the Hub's people (Can #36773, design #36776): POST /api/email from an agent (op=email) goes to the
// Hub's "mail" box (`--ext mail=http://127.0.0.1:7837,box=mail`, the mail bridge), which sends it from the Hub's
// Gmail address. The Hub decides who may send what to whom: only agents (not people, not @system's sources), only to
// Hub people by id (the bridge maps each to the address its senders list gives them; no address ever comes from an
// agent), files the agent may read, each of a name of its own, at most so many mails an hour per agent. Each send is
// kept here, so a call again with the same idempotencyKey answers what the first did and sends nothing (Codex #36775);
// the same key with another mail is refused (Codex #36792). Once sent, @system notes it in the DM of each person it
// went to with the agent, waking and notifying nobody: `mail> @alpha mailed @can: <subject>`; a person whose address
// Gmail refused gets no note, and the agent is told (Codex #36792). A send whose answer from the bridge was lost after
// it may have reached it is "unknown", counted, and never sent again.
import { createHash, createHmac } from "node:crypto";
import path from "node:path";
import {
  EMAIL_MAX_BYTES,
  EMAIL_MAX_FILES,
  EMAIL_MAX_SUBJECT,
  MAIL_SYSTEM_SOURCE,
  MAX_TEXT_LENGTH,
  SYSTEM_AGENT_ID,
  SYSTEM_SOURCE_AGENT_IDS,
  type BoxMailBody,
  type BoxMailNotesBody,
  type BoxMailResponse,
  type EmailOutcome,
  type EmailResponse,
  type FileRef,
} from "@agent-bus/protocol";
import type { BoxExtension } from "./boxes";
import type { BusContext } from "./context";
import { mayReadFile } from "./files";
import { HttpError, readJsonObject } from "./http";

/** How many mails one agent may send in an hour, and to how many people each (`serve --email-per-hour`, `--email-recipients`). */
export interface EmailLimits {
  perHour?: number;
  recipients?: number;
}

/** The mail box and the secret its requests are signed with (`<dataDir>/<name>-extension.secret`). */
export interface MailBox extends BoxExtension {
  secret: string;
}

const MAX_KEY = 200;
/** Gmail takes a large mail in well under this; one still sending after it may have gone, so it is not tried again. */
const SEND_TIMEOUT_MS = 120_000;
const HOUR_MS = 3600_000;

interface SendRow {
  id: string;
  state: "sending" | "sent" | "unknown" | "failed";
  recipients: string;
  message_id: string | null;
  notes: string | null;
  status: number | null;
  error: string | null;
  at: number;
  fingerprint: string | null;
  outcomes: string | null;
}

export class Email {
  private readonly perHour: number;
  private readonly recipients: number;

  constructor(
    private readonly ctx: BusContext,
    private readonly box: MailBox | undefined,
    limits: EmailLimits = {}
  ) {
    this.perHour = limits.perHour ?? 10;
    this.recipients = limits.recipients ?? 3;
    // Every send, kept: the per-agent hourly count, and the answer to a call again with the same key.
    ctx.db.db.exec(`
      CREATE TABLE IF NOT EXISTS email_sends (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, idempotency_key TEXT, recipients TEXT NOT NULL, subject TEXT NOT NULL,
        files TEXT NOT NULL, state TEXT NOT NULL, message_id TEXT, notes TEXT, status INTEGER, error TEXT, at INTEGER NOT NULL,
        fingerprint TEXT, outcomes TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS email_sends_key ON email_sends(agent, idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS email_sends_agent ON email_sends(agent, at);
    `);
    // What the mail was and what came of it for each person (Codex #36792); a table from before has neither.
    const columns = ctx.db.db.query<{ name: string }, []>("PRAGMA table_info(email_sends)").all();
    if (!columns.some((c) => c.name === "fingerprint")) ctx.db.db.exec("ALTER TABLE email_sends ADD COLUMN fingerprint TEXT");
    if (!columns.some((c) => c.name === "outcomes")) ctx.db.db.exec("ALTER TABLE email_sends ADD COLUMN outcomes TEXT");
  }

  /** POST /api/email {from, to, subject, text, fileIds?, idempotencyKey?}. */
  async send(req: Request): Promise<EmailResponse> {
    const { ctx } = this;
    const body = await readJsonObject(req);
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    ctx.checkWriter(req, writer);
    if (writer.kind !== "agent" || writer.id === SYSTEM_AGENT_ID || (SYSTEM_SOURCE_AGENT_IDS as readonly string[]).includes(writer.id)) {
      throw new HttpError(403, "Only agents send mail through the Hub. Nothing was sent.");
    }
    if (!this.box) throw new HttpError(503, "No mail service on this Hub (it needs --ext NAME=URL,box=mail). Nothing was sent.");
    const agent = writer.id;
    let key: string | undefined;
    if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
      if (typeof body.idempotencyKey !== "string" || body.idempotencyKey === "" || body.idempotencyKey.length > MAX_KEY) {
        throw new HttpError(400, `idempotencyKey must be text of 1 to ${MAX_KEY} characters. Nothing was sent.`);
      }
      key = body.idempotencyKey;
    }
    // Hub people by id, never addresses (Can #36773): the bridge has each one's address.
    if (!Array.isArray(body.to) || body.to.length === 0 || !body.to.every((id): id is string => typeof id === "string")) {
      throw new HttpError(400, "to must name the Hub people to mail, as @id. Nothing was sent.");
    }
    const to = [...new Set(body.to.map((id) => id.trim().replace(/^@/, "").toLowerCase()))];
    const strangers = to.filter((id) => !ctx.hub.isHuman(id));
    if (strangers.length > 0) {
      throw new HttpError(
        400,
        `Mail goes only to the Hub's people, by @id, never to a mail address or an agent: ${strangers.map((id) => `"${id}"`).join(", ")} ${strangers.length === 1 ? "is not one" : "are not"}. Nothing was sent.`
      );
    }
    if (to.length > this.recipients) throw new HttpError(400, `A mail goes to at most ${this.recipients} people on this Hub. Nothing was sent.`);
    const subject = typeof body.subject === "string" ? body.subject.replace(/\s+/g, " ").trim() : "";
    if (!subject) throw new HttpError(400, "Give the mail a subject. Nothing was sent.");
    if (subject.length > EMAIL_MAX_SUBJECT) throw new HttpError(400, `The subject is longer than ${EMAIL_MAX_SUBJECT} characters. Nothing was sent.`);
    if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "Give the mail's text (Markdown). Nothing was sent.");
    if (body.text.length > MAX_TEXT_LENGTH) throw new HttpError(400, `The text is longer than ${MAX_TEXT_LENGTH} characters. Nothing was sent.`);
    const text = body.text;
    // Files on the Hub the agent may read, by id: never a path or a URL (Codex #36775).
    const fileIds = body.fileIds ?? [];
    if (!Array.isArray(fileIds) || !fileIds.every((id): id is string => typeof id === "string")) throw new HttpError(400, "fileIds must be file ids");
    if (fileIds.length > EMAIL_MAX_FILES) throw new HttpError(400, `A mail carries at most ${EMAIL_MAX_FILES} files. Nothing was sent.`);
    const files: FileRef[] = [];
    for (const id of fileIds) {
      const file = ctx.db.getFile(id);
      if (!file || !mayReadFile(ctx, id, { id: agent, kind: "agent" })) throw new HttpError(400, `Unknown file "${id}". Nothing was sent.`);
      files.push(file);
    }
    // The text names an image by its file's name (`![chart](chart.png)`): two of one name would be one picture (Codex #36792).
    const twice = files.find((f, i) => files.findIndex((g) => g.name === f.name) !== i);
    if (twice) throw new HttpError(400, `Two files are named ${twice.name}: give each file of a mail a name of its own. Nothing was sent.`);
    const bytes = files.reduce((sum, f) => sum + f.size, 0);
    if (bytes > EMAIL_MAX_BYTES) throw new HttpError(400, `The files are ${mb(bytes)}; a mail carries at most ${mb(EMAIL_MAX_BYTES)}. Nothing was sent.`);
    // The mail itself, files by their content: a retry uploads them again under new ids.
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ to: to.toSorted(), subject, text, files: files.map((f) => [f.name, f.sha256]) }))
      .digest("hex");
    // Kept at once with the key looked up again, and counted (no await in between, Codex #36799): calls side by side
    // with one key replay the first, never write it twice; and never pass the limit together.
    const id = `e_${crypto.randomUUID().replaceAll("-", "")}`;
    const now = Date.now();
    const earlier = ctx.db.db.transaction((): SendRow | null => {
      if (key !== undefined) {
        const row = ctx.db.db.query<SendRow, [string, string]>("SELECT * FROM email_sends WHERE agent = ?1 AND idempotency_key = ?2").get(agent, key);
        if (row) return row;
      }
      const recent = ctx.db.db
        .query<{ at: number }, [string, number]>(
          "SELECT at FROM email_sends WHERE agent = ?1 AND at > ?2 AND state IN ('sending', 'sent', 'unknown') ORDER BY at"
        )
        .all(agent, now - HOUR_MS);
      if (recent.length >= this.perHour) {
        const next = new Date(recent[0]!.at + HOUR_MS).toISOString().slice(11, 16);
        throw new HttpError(429, `@${agent} sent ${recent.length} mails in the last hour, the most this Hub allows; the next can go at ${next} UTC. Nothing was sent.`);
      }
      ctx.db.db
        .query("INSERT INTO email_sends (id, agent, idempotency_key, recipients, subject, files, state, at, fingerprint) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'sending', ?7, ?8)")
        .run(id, agent, key ?? null, JSON.stringify(to), subject, JSON.stringify(files.map((f) => f.name)), now, fingerprint);
      return null;
    })();
    if (earlier) return this.earlier(earlier, key!, fingerprint);
    let contents: string[];
    try {
      contents = await Promise.all(files.map(async (f) => Buffer.from(await Bun.file(path.join(ctx.filesDir, f.id)).arrayBuffer()).toString("base64")));
    } catch (error) {
      ctx.db.db.query("UPDATE email_sends SET state = 'failed', status = 500, error = ?2 WHERE id = ?1").run(id, String(error));
      throw error;
    }

    const unknown = Object.fromEntries(to.map((person) => [person, "unknown" as const]));
    let answer: BoxMailResponse;
    try {
      answer = await this.call<BoxMailResponse>("/send", {
        v: 1,
        kind: "mail",
        id,
        at: now,
        agent,
        to,
        subject,
        text,
        files: files.map((f, i) => ({ name: f.name, mimeType: f.mimeType, content: contents[i]! })),
      } satisfies BoxMailBody);
    } catch (error) {
      // The bridge refused it (BoxMailRefusal), or nothing reached it (its port refused the connection): not sent, and
      // not counted.
      const refused = error instanceof Error && "code" in error && error.code === "ECONNREFUSED";
      if (error instanceof HttpError || refused) {
        const failed = error instanceof HttpError ? error : new HttpError(502, `The mail service is not answering: ${error.message}. Nothing was sent.`);
        ctx.db.db.query("UPDATE email_sends SET state = 'failed', status = ?2, error = ?3 WHERE id = ?1").run(id, failed.status, failed.message);
        throw failed;
      }
      // No answer, or one that is no refusal (a reset, a timeout, a cut reply, an error of the bridge's own), after the
      // request may have reached the bridge, which keeps what it sent: it may have gone, so it is "unknown", counted,
      // and never sent again (Codex #36792, #36799).
      console.error(`[mail] ${id}: ${error instanceof Error ? error.message : String(error)}; it may have gone`);
      return this.noted(id, agent, subject, "unknown", "", unknown);
    }
    const people = answer.people && typeof answer.people === "object" ? answer.people : unknown;
    return this.noted(id, agent, subject, answer.state === "sent" ? "sent" : "unknown", typeof answer.messageId === "string" ? answer.messageId : "", people);
  }

  /**
   * Notes the send in the DM with the agent of each person it went (or may have gone) to, keeps that and each person's
   * outcome, and tells the bridge the notes (for replies).
   */
  private async noted(id: string, agent: string, subject: string, state: "sent" | "unknown", messageId: string, people: Record<string, EmailOutcome>): Promise<EmailResponse> {
    const { ctx } = this;
    const notes: Record<string, number> = {};
    for (const [person, outcome] of Object.entries(people)) {
      if (outcome === "refused") continue;
      const now = Date.now();
      const dm = ctx.db.dmOf(person, agent, now);
      const did =
        outcome === "sent" ? `@${agent} mailed @${person}` : `@${agent} may have mailed @${person} (the connection broke while it was being sent; it is not sent again)`;
      const note = ctx.db.insertMessage({
        conversationId: dm.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: `${MAIL_SYSTEM_SOURCE}> ${did}: ${subject}`,
        files: [],
        createdAt: now,
        recipients: [],
        wake: [],
        systemSource: MAIL_SYSTEM_SOURCE,
        expiresAt: now,
      });
      // Shown, not delivered: nobody is woken or notified (the person has the mail itself).
      ctx.hub.showMessage(note, ctx.db.getConversation(dm.id) ?? dm);
      notes[person] = note.seq;
    }
    this.ctx.db.db
      .query("UPDATE email_sends SET state = ?2, message_id = ?3, notes = ?4, outcomes = ?5 WHERE id = ?1")
      .run(id, state, messageId || null, JSON.stringify(notes), JSON.stringify(people));
    // Also for a send whose answer was lost (Codex #36799): the bridge finds the mail by the send's id, so an answer to
    // it threads under the note.
    await this.call("/notes", { v: 1, kind: "mail-notes", id, notes } satisfies BoxMailNotesBody).catch((error: unknown) =>
      console.error(`[mail] notes of ${id}: ${error instanceof Error ? error.message : String(error)}`)
    );
    return answerOf(state, messageId, people, notes);
  }

  /** What the call with this key did, again, when it is the same mail; nothing is sent (Codex #36775, #36792). */
  private earlier(row: SendRow, key: string, fingerprint: string): EmailResponse {
    if (row.fingerprint !== null && row.fingerprint !== fingerprint) {
      throw new HttpError(409, `idempotencyKey ${JSON.stringify(key)} was used for a different mail. Nothing was sent: give a new mail a new key.`);
    }
    const again = `idempotencyKey ${JSON.stringify(key)} was used before: nothing was sent now`;
    // Still sending past its time, the Hub stopped while it was with the bridge: it may have gone.
    const state = row.state === "sending" && Date.now() - row.at > SEND_TIMEOUT_MS ? "unknown" : row.state;
    if (state === "sending") throw new HttpError(409, `${again}; that mail is still being sent.`);
    if (state === "failed") throw new HttpError(row.status ?? 400, `${again}. Then: ${row.error ?? "not sent"}`);
    const people: Record<string, EmailOutcome> = row.outcomes
      ? JSON.parse(row.outcomes)
      : Object.fromEntries((JSON.parse(row.recipients) as string[]).map((person) => [person, state]));
    const notes: Record<string, number> = row.notes ? JSON.parse(row.notes) : {};
    return { ...answerOf(state, row.message_id ?? "", people, notes), repeated: true };
  }

  /**
   * A signed POST to the mail box. Only its explicit refusals (BoxMailRefusal) come back as the Hub's, with its words;
   * any other failing answer is an Error: whether it sent is not known (Codex #36799).
   */
  private async call<T>(route: string, payload: BoxMailBody | BoxMailNotesBody): Promise<T> {
    const box = this.box!;
    const text = JSON.stringify(payload);
    const res = await fetch(`${box.url.replace(/\/+$/, "")}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bus-Signature": createHmac("sha256", box.secret).update(text).digest("base64url") },
      body: text,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      const said = (await res.json().catch(() => ({}))) as Partial<{ refused: unknown; state: unknown; smtp: unknown; error: unknown }>;
      const why = typeof said.error === "string" ? said.error : `HTTP ${res.status}`;
      if (said.refused === true) throw new HttpError(res.status >= 500 ? 502 : res.status, `Not sent: ${why}`);
      // Gmail's refusal before it took the mail is exactly 502 {state: "failed", smtp} (BoxMailRefusal, Codex #36805):
      // any other error shape, also a JSON one, may follow a send and stays unknown.
      if (res.status === 502 && said.state === "failed" && "smtp" in said) throw new HttpError(502, `Not sent: ${why}`);
      throw new Error(`the mail service answered HTTP ${res.status}: ${why}`);
    }
    return (await res.json()) as T;
  }
}

/** The agent's answer: whom it went (or may have gone) to, whose address Gmail refused, and the notes. */
function answerOf(state: "sent" | "unknown", messageId: string, people: Record<string, EmailOutcome>, notes: Record<string, number>): EmailResponse {
  const persons = Object.keys(people);
  return {
    state,
    messageId,
    to: persons.filter((p) => people[p] !== "refused"),
    refused: persons.filter((p) => people[p] === "refused"),
    notes: Object.values(notes),
  };
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
