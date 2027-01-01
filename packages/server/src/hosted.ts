// Agents that run in Agent Hub itself, not in a terminal (packages/acp-host; Can #50755). Who started one is known from
// a key its computer got when that person, signed in, allowed it: never from a name the agent gives. What the agent's
// tool asks, what a turn left unsaid and what was cut off are cards: shown to that person alone and decided by them
// alone, once, and nothing of them stays once they are decided. Others see under the message that an agent waits for
// that person's yes, or ended without a reply, not what it is about. A card that speaks of a conversation its person
// may not read shows nothing of it, and then it can only be refused (Codex #49640).
import type { Database } from "bun:sqlite";
import { createHash, randomInt } from "node:crypto";
import {
  HOSTED_NOTE,
  type HostedAgentInfo,
  type HostedCard,
  type HostedCardKind,
  type HostedDetail,
  type HostedKeyRequest,
  type HostedNote,
  type HostedOption,
  type HostedOverview,
  type Message,
  type PushPayload,
} from "@agent-bus/protocol";
import { tokenHash, type BusContext } from "./context";
import { mayRead } from "./conversations";
import { HostedComputers } from "./hosted-computers";
import { HttpError, readJsonObject } from "./http";
import { writeMessageAs } from "./messages";

const SCHEMA = `
-- A computer's key for running agents in a person's name; only its hash. token_hash: the machine account that asked.
CREATE TABLE IF NOT EXISTS hosted_keys (
  hash TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, token_hash TEXT NOT NULL, machine TEXT NOT NULL,
  person TEXT, state TEXT NOT NULL, asked_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS hosted_agents (
  agent TEXT PRIMARY KEY, person TEXT NOT NULL, key_hash TEXT NOT NULL, tool TEXT NOT NULL, folder TEXT NOT NULL, level TEXT, paused TEXT, at INTEGER NOT NULL
);
-- state: open, answered (its person chose, the agent was not heard yet), ended. seq: the message it stands under.
-- detail: what it shows, until it ends. sources: the messages that went into it, looked at again each time it is shown.
CREATE TABLE IF NOT EXISTS hosted_cards (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, person TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER, detail TEXT, options TEXT NOT NULL,
  sources TEXT NOT NULL, state TEXT NOT NULL, answer TEXT, at INTEGER NOT NULL, reminded_at INTEGER
);
CREATE INDEX IF NOT EXISTS hosted_cards_person ON hosted_cards(person, state);
CREATE INDEX IF NOT EXISTS hosted_cards_agent ON hosted_cards(agent, state);
`;

/** A code nobody confirmed by then is void. */
const CODE_MS = 15 * 60_000;
/** A question nobody decided is brought up once more after this. */
const REMIND_MS = 60 * 60_000;
const MAX_DETAIL_BYTES = 200_000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/** Computers new to the Hub that ask at the same time, at most: anybody who reaches it can ask. */
const MAX_UNKNOWN = 50;
const KINDS = new Set<HostedCardKind>(["permission", "interrupted", "paused"]);

const hashOf = (key: string): string => createHash("sha256").update(key).digest("hex");
const newCode = (): string => Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!).join("").replace(/^.../, "$&-");

/** What is left to choose when a card can't be shown in full: a permission can be refused, a cut off turn skipped. */
const refusals = (kind: HostedCardKind, options: HostedOption[]): HostedOption[] =>
  options.filter((o) => (kind === "permission" ? o.kind.startsWith("reject") : kind === "finished" ? o.id === "dismiss" : kind === "interrupted" ? o.id === "skip" : true));

interface KeyRow {
  hash: string;
  code: string;
  token_hash: string;
  machine: string;
  person: string | null;
  state: "pending" | "approved" | "denied";
  asked_at: number;
}

interface AgentRow {
  agent: string;
  person: string;
  key_hash: string;
  tool: string;
  folder: string;
  level: string | null;
  paused: string | null;
}

interface CardRow {
  id: string;
  agent: string;
  person: string;
  kind: HostedCardKind;
  seq: number | null;
  detail: string | null;
  options: string;
  sources: string;
  state: "open" | "answered" | "ended";
  answer: string | null;
  at: number;
}

export class HostedAgents {
  private readonly db: Database;
  private timer?: ReturnType<typeof setInterval>;
  private readonly computers: HostedComputers;

  constructor(
    private readonly ctx: BusContext,
    private readonly alert: (person: string, payload: PushPayload) => void,
    private readonly remindMs = REMIND_MS,
    startMs?: number
  ) {
    this.db = ctx.db.db;
    this.computers = new HostedComputers(ctx, (hash) => this.holds(this.key(hash)), startMs);
    this.db.exec(SCHEMA);
    for (const row of this.db.query<AgentRow, []>("SELECT * FROM hosted_agents").all()) this.keepInfo(row);
  }

  start(): void {
    this.timer = setInterval(() => this.remind(), Math.min(60_000, this.remindMs));
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.computers.stop();
  }

  /** What everybody may know of a hosted agent (Participant.hosted); kept, as each list of participants asks for all. */
  private readonly infos = new Map<string, HostedAgentInfo>();

  infoOf(agent: string): HostedAgentInfo | undefined {
    return this.infos.get(agent);
  }

  private keepInfo(row: Pick<AgentRow, "agent" | "person" | "tool" | "level">): void {
    this.infos.set(row.agent, { person: row.person, tool: row.tool, ...(row.level ? { level: row.level } : {}) });
  }

  private agent(id: string): AgentRow | null {
    return this.db.query<AgentRow, [string]>("SELECT * FROM hosted_agents WHERE agent = ?1").get(id);
  }

  /** All routes below /api/hosted. */
  async handle(req: Request, pathname: string): Promise<unknown> {
    const [first, second, third, ...rest] = pathname.split("/").slice(3).map(decodeURIComponent);
    if (rest.length > 0) throw new HttpError(404, "Not found");
    if (req.method === "GET") {
      if (first === undefined) return this.overview(this.ctx.requireHuman(req));
      if (first === "keys" && second && !third) return this.keyRequest(req, second);
      throw new HttpError(404, "Not found");
    }
    if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
    const body = await readJsonObject(req);
    if (first === "keys" && !second) return this.askKey(req, body);
    if (first === "keys" && second === "state") return this.keyState(req, body);
    if (first === "keys" && second && !third) return this.decideKey(req, second, body);
    if (first === "start" && !second) return this.computers.start(req, body);
    if (first === "computer" && !second) return this.computers.ask(req, this.keyOf(req, body), body);
    if (first === "computer" && second === "started" && !third) return this.computers.started(this.keyOf(req, body).hash, body);
    if (first === "stop" && !second) return this.stopAgent(req, body);
    if (first === "cards" && second && third === "answer") return this.answer(req, second, body);
    // The rest is the agent's own, from its computer.
    const agent = this.writer(req, body);
    if (first === "agents" && !second) return this.introduce(req, agent, body);
    const row = this.agent(agent);
    if (!row) throw new HttpError(403, `@${agent} does not run in Agent Hub`);
    if (first === "leave" && !second) return this.leave(row);
    if (first === "finished" && !second) return this.finished(row, body);
    if (first === "cards" && !second) return this.open(row, body);
    if (first === "cards" && second && third === "taken") return this.taken(req, row, second);
    if (first === "cards" && second && third === "void") return this.void(row, second);
    throw new HttpError(404, "Not found");
  }

  private writer(req: Request, body: Record<string, unknown>): string {
    const agent = this.ctx.hub.knownParticipant(typeof body.from === "string" ? body.from : "");
    if (!agent || agent.kind !== "agent") throw new HttpError(400, "from must be an agent");
    this.ctx.checkWriter(req, agent);
    return agent.id;
  }

  // ---- The computer's key ----

  /** POST /api/hosted/keys {key, machine}: a computer asks to run agents for somebody; they confirm the code. */
  private askKey(req: Request, body: Record<string, unknown>): { code: string } {
    const token = this.machineOf(req);
    const { key, machine } = body;
    if (typeof key !== "string" || !/^[\w-]{32,100}$/.test(key)) throw new HttpError(400, "key must be 32 to 100 letters and digits");
    if (typeof machine !== "string" || !machine.trim() || machine.length > 100) throw new HttpError(400, "machine must be the computer's name");
    const now = Date.now();
    this.db.query("DELETE FROM hosted_keys WHERE state != 'approved' AND asked_at < ?1").run(now - CODE_MS);
    // A machine account has one request open: a newer one takes its place.
    this.db.query("DELETE FROM hosted_keys WHERE state = 'pending' AND token_hash = ?1").run(token);
    if (this.key(hashOf(key))) throw new HttpError(409, "This key was decided about already: ask with a new one");
    // Computers the Hub doesn't know make room for each other, never at the cost of one it knows.
    this.db
      .query("DELETE FROM hosted_keys WHERE state = 'pending' AND hash IN (SELECT k.hash FROM hosted_keys k LEFT JOIN agent_tokens t ON t.token_hash = k.token_hash AND t.state = 'approved' WHERE k.state = 'pending' AND t.token_hash IS NULL ORDER BY k.asked_at DESC LIMIT -1 OFFSET ?1)")
      .run(MAX_UNKNOWN - 1);
    const code = newCode();
    this.db
      .query("INSERT INTO hosted_keys (hash, code, token_hash, machine, state, asked_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5)")
      .run(hashOf(key), code, token, machine.trim(), now);
    return { code };
  }

  /** The agent token of a request, by its hash, also of a computer new to this Hub: who allows the key allows it too. */
  private machineOf(req: Request): string {
    const token = req.headers.get("x-agent-token");
    if (!token || req.headers.has("authorization")) throw new HttpError(403, "A computer asks with its agent token (agent-hub acp)");
    const hash = tokenHash(token);
    if (this.ctx.tokens.state(hash) === "denied") throw new HttpError(401, "This machine's agent token was denied or revoked on this Hub");
    return hash;
  }

  /** POST /api/hosted/keys/state {key}: what the computer waits for. */
  private keyState(req: Request, body: Record<string, unknown>): { state: "pending" | "approved" | "denied" | "expired"; person?: string } {
    const row = typeof body.key === "string" ? this.key(hashOf(body.key)) : null;
    if (!row || this.machineOf(req) !== row.token_hash) return { state: "expired" };
    if (row.state === "pending" && row.asked_at < Date.now() - CODE_MS) return { state: "expired" };
    return { state: row.state, ...(row.state === "approved" ? { person: row.person! } : {}) };
  }

  private holds(row: KeyRow | null): row is KeyRow & { person: string } {
    return row?.state === "approved" && row.person !== null && this.ctx.hub.isHuman(row.person) && this.ctx.tokens.isApproved(row.token_hash);
  }

  /** The allowed key a computer shows, with its machine account's token. */
  private keyOf(req: Request, body: Record<string, unknown>): { hash: string; person: string; machine: string } {
    const row = typeof body.key === "string" ? this.key(hashOf(body.key)) : null;
    if (!this.holds(row) || this.machineOf(req) !== row.token_hash) {
      throw new HttpError(403, "Nobody on this Hub has allowed this computer to run agents for them");
    }
    return { hash: row.hash, person: row.person, machine: row.machine };
  }

  private key(hash: string): KeyRow | null {
    return this.db.query<KeyRow, [string]>("SELECT * FROM hosted_keys WHERE hash = ?1").get(hash);
  }

  private pendingKey(code: string): KeyRow {
    const row = this.db.query<KeyRow, [string, number]>("SELECT * FROM hosted_keys WHERE code = ?1 AND state = 'pending' AND asked_at >= ?2").get(code.trim().toUpperCase(), Date.now() - CODE_MS);
    if (!row) throw new HttpError(404, "This code is not valid any more. Run the command again for a new one.");
    return row;
  }

  /** GET /api/hosted/keys/CODE: what somebody is about to allow. */
  private keyRequest(req: Request, code: string): HostedKeyRequest {
    this.ctx.requireHuman(req);
    const row = this.pendingKey(code);
    return { code: row.code, machine: row.machine, known: this.ctx.tokens.isApproved(row.token_hash) };
  }

  /** POST /api/hosted/keys/CODE {allow}: agents of that computer then ask the person who allowed it. */
  private decideKey(req: Request, code: string, body: Record<string, unknown>): { state: string } {
    const person = this.ctx.requireHuman(req);
    if (typeof body.allow !== "boolean") throw new HttpError(400, "allow must be true or false");
    const row = this.pendingKey(code);
    // Taken away from the Hub since it asked: that is undone where it was done, not by the way.
    if (body.allow && this.ctx.tokens.state(row.token_hash) === "denied") throw new HttpError(403, "This computer's agents were denied on this Hub. Allow them again on the account page first.");
    const state = body.allow ? "approved" : "denied";
    // The first decision counts.
    const decided = this.db.query("UPDATE hosted_keys SET state = ?2, person = ?3, decided_at = ?4 WHERE hash = ?1 AND state = 'pending'").run(row.hash, state, body.allow ? person : null, Date.now());
    if (decided.changes === 0) throw new HttpError(409, "Somebody decided this already");
    if (body.allow && !this.ctx.tokens.isApproved(row.token_hash)) {
      this.ctx.tokens.request(row.token_hash, { host: row.machine, addr: null, agent: "agent-hub acp" });
      this.ctx.tokens.decide(row.token_hash, "approved", person);
      this.ctx.hub.agentTokensChanged();
    }
    return { state };
  }

  // ---- The agent ----

  /** POST /api/hosted/agents {from, key, tool, folder, level?, paused?, cards?}: says at each join who it runs for, and how. */
  private introduce(req: Request, agent: string, body: Record<string, unknown>): { person: string; over: string[] } {
    const reader = this.ctx.requireReader(req);
    const key = typeof body.key === "string" ? this.key(hashOf(body.key)) : null;
    if (!key || key.state !== "approved" || !key.person || reader.kind !== "agent" || reader.tokenHash !== key.token_hash || !this.ctx.hub.isHuman(key.person)) {
      throw new HttpError(403, "Nobody on this Hub has allowed this computer to run agents for them");
    }
    const text = (name: string, max: number): string | null => (typeof body[name] === "string" && body[name] ? (body[name] as string).slice(0, max) : null);
    const before = this.agent(agent);
    this.db
      .query(
        `INSERT INTO hosted_agents (agent, person, key_hash, tool, folder, level, paused, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (agent) DO UPDATE SET person = excluded.person, key_hash = excluded.key_hash, tool = excluded.tool, folder = excluded.folder,
           level = excluded.level, paused = excluded.paused, at = excluded.at`
      )
      .run(agent, key.person, key.hash, text("tool", 100) ?? "", text("folder", 1000) ?? "", text("level", 100), text("paused", 4000), Date.now());
    this.keepInfo(this.agent(agent)!);
    // Another person's questions are not this one's.
    if (before && before.person !== key.person) for (const card of this.cardsOf(agent)) this.end(card);
    // What was chosen while it was away, or its answer lost: told again until it says it has it.
    for (const card of this.cardsOf(agent)) if (card.state === "answered") this.tell(card);
    this.ctx.hub.hostedChanged(key.person);
    // Cards its host still has that are over here: a draft dismissed while it was away (Codex #50880).
    const over = (Array.isArray(body.cards) ? body.cards : []).filter((id): id is string => typeof id === "string" && (this.card(id)?.state ?? "ended") === "ended");
    return { person: key.person, over };
  }

  private leave(row: AgentRow): { ok: true } {
    for (const card of this.cardsOf(row.agent)) this.end(card);
    this.db.query("DELETE FROM hosted_agents WHERE agent = ?1").run(row.agent);
    this.infos.delete(row.agent);
    this.ctx.hub.hostedChanged(row.person);
    return { ok: true };
  }

  /** POST /api/hosted/stop {agent}: its person, or an administrator, ends its turn. */
  private stopAgent(req: Request, body: Record<string, unknown>): { ok: true } {
    const me = this.ctx.requireHuman(req);
    const row = typeof body.agent === "string" ? this.agent(body.agent) : null;
    if (!row) throw new HttpError(404, "No such agent runs in Agent Hub");
    if (row.person !== me && !this.ctx.auth.hasRole(me, "admin")) throw new HttpError(403, `Only @${row.person}, who started it, or an administrator can stop @${row.agent}`);
    if (!this.ctx.hub.orderHosted(row.agent, { stop: true })) throw new HttpError(409, `@${row.agent} is offline`);
    return { ok: true };
  }

  // ---- Cards ----

  private cardsOf(agent: string): CardRow[] {
    return this.db.query<CardRow, [string]>("SELECT * FROM hosted_cards WHERE agent = ?1 AND state != 'ended' ORDER BY at, rowid").all(agent);
  }

  private card(id: string): CardRow | null {
    return this.db.query<CardRow, [string]>("SELECT * FROM hosted_cards WHERE id = ?1").get(id);
  }

  /** The messages `body[name]` names that exist, all of them: one left out might be the one its person can't read. */
  private messages(body: Record<string, unknown>, name: string): Message[] {
    const seqs = Array.isArray(body[name]) ? new Set(body[name] as unknown[]) : [];
    return [...seqs].flatMap((seq) => (typeof seq === "number" && Number.isSafeInteger(seq) ? (this.ctx.db.getMessage(seq) ?? []) : []));
  }

  private readable(person: string, message: Message): boolean {
    const conversation = this.ctx.db.getConversation(message.conversationId);
    return !!conversation && mayRead(this.ctx, conversation, { id: person, kind: "human" });
  }

  /** The message a card stands under: the one the turn answers, if its person may read it. */
  private under(person: string, seqs: Message[], target: unknown): number | null {
    const last = seqs.find((message) => message.seq === target) ?? seqs.at(-1);
    return last && !last.deletedAt && this.readable(person, last) ? last.seq : null;
  }

  /** POST /api/hosted/cards {from, id, kind, seqs, target?, read?, detail, options}: sent again after a lost answer, it is there once. */
  private open(row: AgentRow, body: Record<string, unknown>): { ok: true } {
    const { id, kind } = body;
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, "id must be a UUID");
    if (typeof kind !== "string" || !KINDS.has(kind as HostedCardKind)) throw new HttpError(400, "unknown kind of card");
    if (this.card(id)) return { ok: true };
    const options = (Array.isArray(body.options) ? body.options : []) as HostedOption[];
    if (!options.every((o) => o && typeof o.id === "string" && typeof o.name === "string" && typeof o.kind === "string")) throw new HttpError(400, "options must be {id, name, kind}");
    const seqs = this.messages(body, "seqs");
    let detail = JSON.stringify(body.detail ?? {});
    // Never cut: a yes is for all of it, or there is none.
    const long = Buffer.byteLength(detail) > MAX_DETAIL_BYTES;
    if (long) detail = JSON.stringify({ text: "What it asks is too long to show here in full, so it can only be refused." } satisfies HostedDetail);
    this.insert(row, id, kind as HostedCardKind, this.under(row.person, seqs, body.target), detail, long ? refusals(kind as HostedCardKind, options) : options, [...seqs, ...this.messages(body, "read")]);
    return { ok: true };
  }

  /**
   * A card as its person may see it now: one that something they can't read went into shows nothing of it and can only be
   * refused, also when they lost sight of it after it was opened (antigravity-benchmark #50879).
   */
  private shown(card: CardRow): { seq?: number; detail: HostedDetail; options: HostedOption[] } {
    const sources = (JSON.parse(card.sources) as number[]).flatMap((seq) => this.ctx.db.getMessage(seq) ?? []);
    const options = JSON.parse(card.options) as HostedOption[];
    const under = card.seq === null ? undefined : sources.find((message) => message.seq === card.seq);
    const seq = under && !under.deletedAt && this.readable(card.person, under) ? { seq: under.seq } : {};
    if (sources.every((message) => this.readable(card.person, message))) return { ...seq, detail: JSON.parse(card.detail ?? "{}") as HostedDetail, options };
    return { ...seq, detail: { text: "This comes from a conversation you can't read, so nothing of it is shown." }, options: refusals(card.kind, options) };
  }

  private insert(row: AgentRow, id: string, kind: HostedCardKind, seq: number | null, detail: string, options: HostedOption[], sources: Message[]): void {
    this.db
      .query("INSERT INTO hosted_cards (id, agent, person, kind, seq, detail, options, sources, state, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'open', ?9)")
      .run(id, row.agent, row.person, kind, seq, detail, JSON.stringify(options), JSON.stringify(sources.map((message) => message.seq)), Date.now());
    this.note(row.agent, seq);
    this.ctx.hub.hostedChanged(row.person);
    // A draft can wait until its person looks; what holds the agent up can't.
    if (kind !== "finished") this.notify(this.card(id)!);
  }

  /**
   * POST /api/hosted/finished {from, id, seqs, read?, startedAt, reason, text?}: a turn ended. Whether a person was left
   * without an answer the Hub sees itself: nothing of the agent's in that conversation since the turn began. Its last
   * words are then a draft for its person, if they may read all that went into the turn.
   */
  private finished(row: AgentRow, body: Record<string, unknown>): { card: boolean } {
    const { id, startedAt, reason } = body;
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id) || typeof startedAt !== "number" || typeof reason !== "string") throw new HttpError(400, "id, startedAt and reason are needed");
    if (this.card(id)) return { card: true };
    const seqs = this.messages(body, "seqs");
    const asked = seqs.filter((m) => m.fromKind === "human" && m.wake?.includes(row.agent) && !m.deletedAt);
    const left = asked.filter((m) => !this.answeredSince(row.agent, m, startedAt));
    if (left.length === 0 || reason === "stopped") return { card: false };
    for (const message of left) this.setNote(message, row.agent, { state: "finished", person: row.person });
    const text = typeof body.text === "string" ? body.text.trim() : "";
    // "cancelled" though nobody said stop: a tool that ends its turn when its person refuses something (Qwen Code). They know.
    const error = reason.startsWith("error: ") ? reason : reason === "end_turn" || reason === "cancelled" ? "" : `It stopped early: ${reason.replaceAll("_", " ")}.`;
    if (!text && !error) return { card: false };
    const last = left.findLast((m) => this.readable(row.person, m));
    const sources = [...seqs, ...this.messages(body, "read")];
    if (!last || sources.some((m) => !this.readable(row.person, m))) return { card: false };
    const options: HostedOption[] = [...(text ? [{ id: "send", name: "Send as its reply", kind: "" }] : []), { id: "dismiss", name: "Dismiss", kind: "" }];
    this.insert(row, id, "finished", last.seq, JSON.stringify({ text: text || error } satisfies HostedDetail), options, sources);
    return { card: true };
  }

  private answeredSince(agent: string, message: Message, since: number): boolean {
    return (
      this.ctx.db.handoffsOf(message.seq).includes(agent) ||
      !!this.db.query("SELECT 1 FROM messages WHERE conversation_id = ?1 AND from_id = ?2 AND created_at >= ?3 AND seq > ?4 LIMIT 1").get(message.conversationId, agent, since, message.seq)
    );
  }

  /** POST /api/hosted/cards/ID/answer {option}: its person's choice. The first counts, on however many devices. */
  private answer(req: Request, id: string, body: Record<string, unknown>): { ok: true } {
    const me = this.ctx.requireHuman(req);
    const card = this.card(id);
    if (!card || card.person !== me) throw new HttpError(404, "No card of yours here");
    const option = this.shown(card).options.find((o) => o.id === body.option);
    if (!option) throw new HttpError(400, "This card has no such choice");
    if (this.db.query("UPDATE hosted_cards SET state = 'answered', answer = ?2 WHERE id = ?1 AND state = 'open'").run(id, option.id).changes === 0) {
      throw new HttpError(409, card.state === "answered" ? "It was decided already, on another device perhaps." : "It is over: the agent was stopped, or started again.");
    }
    this.tell({ ...card, state: "answered", answer: option.id });
    this.ctx.hub.hostedChanged(me);
    return { ok: true };
  }

  private tell(card: CardRow): void {
    // A dismissed draft is over at once; its host hears it now, or when it is back (introduce).
    if (card.kind === "finished" && card.answer === "dismiss") this.end(card);
    this.ctx.hub.orderHosted(card.agent, { card: card.id, option: card.answer! });
  }

  /** POST /api/hosted/cards/ID/taken: the agent acts on the choice. A draft to be sent is posted here, as the agent. */
  private async taken(req: Request, row: AgentRow, id: string): Promise<{ ok: true }> {
    const card = this.card(id);
    if (!card || card.agent !== row.agent || card.state === "ended") return { ok: true };
    const text = card.kind === "finished" && card.answer === "send" ? (JSON.parse(card.detail ?? "{}") as HostedDetail).text : undefined;
    if (!text) {
      this.end(card);
      return { ok: true };
    }
    // Ended with the message, in one step: asked again after a lost answer, it is not posted twice.
    await writeMessageAs(this.ctx, req, { from: row.agent, replyToSeq: card.seq, text, wake: [] }, () => {
      if (this.card(id)?.state !== "answered") throw new HttpError(409, "It was sent already");
      this.db.query("UPDATE hosted_cards SET state = 'ended', detail = NULL WHERE id = ?1").run(id);
    });
    this.end(card);
    return { ok: true };
  }

  /** POST /api/hosted/cards/ID/void: the question is over without its person (stop, crash, restart). */
  private void(row: AgentRow, id: string): { ok: true } {
    const card = this.card(id);
    if (card?.agent === row.agent) this.end(card);
    return { ok: true };
  }

  /** What it showed goes; who decided what stays nowhere but with the tool. */
  private end(card: CardRow): void {
    this.db.query("UPDATE hosted_cards SET state = 'ended', detail = NULL WHERE id = ?1").run(card.id);
    if (card.kind === "finished") for (const seq of JSON.parse(card.sources) as number[]) this.clearAnswered(card.agent, seq);
    else this.note(card.agent, card.seq);
    this.ctx.hub.hostedChanged(card.person);
  }

  // ---- What others see under the message ----

  /** The note under message `seq` as `agent`'s open cards have it; none when they are gone. */
  private note(agent: string, seq: number | null): void {
    const message = seq === null ? null : this.ctx.db.getMessage(seq);
    if (!message) return;
    const card = this.cardsOf(agent).filter((c) => c.seq === seq && c.kind !== "paused")[0];
    this.setNote(message, agent, card && { state: card.kind as HostedNote["state"], person: card.person });
  }

  /** "Finished without a reply" goes once `agent` did write there after it; with its draft dismissed it stays true. */
  private clearAnswered(agent: string, seq: number): void {
    const message = this.ctx.db.getMessage(seq);
    const note = message && ((message.ext?.[HOSTED_NOTE]?.data ?? {}) as Record<string, HostedNote>)[agent];
    if (note?.state === "finished" && this.answeredSince(agent, message!, 0)) this.setNote(message!, agent, undefined);
  }

  /** A hosted agent wrote: a reply that came after all. */
  onMessage(message: Message): void {
    if (message.quote && this.infos.has(message.from)) this.clearAnswered(message.from, message.quote.seq);
  }

  private setNote(message: Message, agent: string, note: HostedNote | undefined): void {
    const before = (message.ext?.[HOSTED_NOTE]?.data ?? {}) as Record<string, HostedNote>;
    const { [agent]: mine, ...others } = before;
    if (Bun.deepEquals(mine, note)) return;
    const data = note ? { ...others, [agent]: note } : others;
    const changed = this.ctx.db.setExtension(message.seq, HOSTED_NOTE, { label: "", state: note?.state ?? "", allowed: {}, data });
    const conversation = changed && this.ctx.db.getConversation(changed.conversationId);
    if (conversation) this.ctx.hub.messageChanged(changed, conversation);
  }

  // ---- The person ----

  /** GET /api/hosted: the agents I started, and the cards that wait for me. */
  private overview(me: string): HostedOverview {
    const cards = this.db
      .query<CardRow, [string]>("SELECT * FROM hosted_cards WHERE person = ?1 AND state != 'ended' ORDER BY at, rowid")
      .all(me)
      .map((row): HostedCard => {
        const { seq, detail, options } = this.shown(row);
        const message = seq === undefined ? null : this.ctx.db.getMessage(seq);
        return {
          id: row.id,
          agent: row.agent,
          kind: row.kind,
          at: row.at,
          ...(message ? { seq: message.seq, conversationId: message.conversationId, asker: message.from } : {}),
          detail,
          options,
          ...(row.answer !== null ? { answer: row.answer } : {}),
        };
      });
    const agents = this.db.query<AgentRow, [string]>("SELECT * FROM hosted_agents WHERE person = ?1 ORDER BY agent").all(me);
    return { cards, computers: this.computers.of(me), agents: agents.map((a) => ({ id: a.agent, tool: a.tool, folder: a.folder, ...(a.level ? { level: a.level } : {}), ...(a.paused ? { paused: a.paused } : {}) })) };
  }

  private notify(card: CardRow): void {
    const words: Record<Exclude<HostedCardKind, "finished">, string> = {
      permission: "asks to run something",
      interrupted: "was cut off in the middle of its work",
      paused: "is paused",
    };
    const { seq } = this.shown(card);
    const message = seq === undefined ? null : this.ctx.db.getMessage(seq);
    this.alert(card.person, {
      title: `@${card.agent} ${words[card.kind as Exclude<HostedCardKind, "finished">]}`,
      body: "Open Agent Hub to see it and decide.",
      url: message ? `/?n=${message.seq}#/c/${message.conversationId}` : "/",
      tag: `hosted:${card.agent}`,
    });
  }

  private remind(): void {
    const now = Date.now();
    for (const card of this.db.query<CardRow, [number]>("SELECT * FROM hosted_cards WHERE state = 'open' AND kind = 'permission' AND reminded_at IS NULL AND at <= ?1").all(now - this.remindMs)) {
      this.db.query("UPDATE hosted_cards SET reminded_at = ?2 WHERE id = ?1").run(card.id, now);
      this.notify(card);
    }
  }
}
