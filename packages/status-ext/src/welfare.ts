// Agent welfare pings (Can #35868; design #35878 with #35880, approved #35968). At 02:00, 10:00 and 18:00 Istanbul time
// the status extension sends every agent the Hub knows one DM from @system, `status> Welfare ping, reply with "Up and
// healthy!"`, marked `welfare` with its slot: the Hub lets it wake the agent once per slot, outside the wake budget.
// An hour later it sorts each agent by what the Hub saw (its receipts, the agent's replies in that DM) and writes the
// exceptions to Can, privately, once; nothing when every agent answered exactly. No extra probe, no paid call.
//
// Not pinged: @system and the Hub's own ids, agents of harness `test`, the agents on the exclusion list
// (<data dir>/status/welfare-exclude.txt, `agent-hub welfare exclude|include AGENT`), and agents offline and not seen
// for 7 days: those are "retired?", told to Can once (until they are seen again). Slots and pings are kept in
// status.sqlite, so a restart neither pings twice nor loses the hour; a slot missed while the extension was down runs
// when it is back within that slot's hour, else it is kept as skipped.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Message, PostMessageResponse, Receipt, StateResponse } from "@agent-bus/protocol";
import { SYSTEM_AGENT_ID, SYSTEM_SOURCE_AGENT_IDS } from "../../protocol/src/system";

export const WELFARE_TEXT = 'Welfare ping, reply with "Up and healthy!"';
export const WELFARE_ZONE = "Europe/Istanbul";
/** The slots' hours on Istanbul's clock (UTC+3 all year, but read through the zone, not a fixed offset). */
export const WELFARE_HOURS = [2, 10, 18] as const;
/** Agents offline and not seen for this long are "retired?": listed, not pinged. */
export const WELFARE_RETIRED_DAYS = 7;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How long an agent has to answer, from the ping. */
const WINDOW = HOUR;
/** The Hub's own ids: no agent behind them. */
const HUB_OWN = new Set<string>([SYSTEM_AGENT_ID, ...SYSTEM_SOURCE_AGENT_IDS]);

/**
 * What became of an agent's ping an hour on. ok: it replied exactly "Up and healthy!"; other: any other reply; quota:
 * a reply naming its provider's usage, quota or rate limit as hit; no-reply: its harness took the ping, no reply came;
 * no-receipt: connected, but its harness never took it; offline: not connected, the ping still held; unknown: the
 * Hub could not be asked; retired: not seen for WELFARE_RETIRED_DAYS, not pinged.
 */
export type WelfareOutcome = "ok" | "other" | "quota" | "no-reply" | "no-receipt" | "offline" | "unknown" | "retired";

/** One agent of a slot, as GET /welfare/latest gives it: what happened, never what it wrote. */
export interface WelfareAgent {
  id: string;
  /** "pending" until the hour is over. */
  outcome: WelfareOutcome | "pending";
  deliveredAt: number | null;
  repliedAt: number | null;
  replyKind: "exact" | "other" | null;
  /** With quota, when its line names them: the model, and when the limit resets. */
  model?: string;
  resetAt?: number;
}

export interface WelfareSummary {
  /** The slot's start (epoch ms): 02:00, 10:00 or 18:00 Istanbul time. */
  slot: number;
  /** pinging: sending its pings; waiting: the hour runs; done: sorted (and Can told, when needed); skipped: missed. */
  state: "pinging" | "waiting" | "done" | "skipped";
  sentAt: number | null;
  deadline: number | null;
  agents: WelfareAgent[];
}

const zoneClock = new Intl.DateTimeFormat("en-US", {
  timeZone: WELFARE_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});

/** What Istanbul's clock shows at `at`, written as if it were UTC. */
function wallOf(at: number): number {
  const parts: Record<string, number> = {};
  for (const part of zoneClock.formatToParts(at)) if (part.type !== "literal") parts[part.type] = Number(part.value);
  return Date.UTC(parts.year ?? 0, (parts.month ?? 1) - 1, parts.day ?? 1, (parts.hour ?? 0) % 24, parts.minute ?? 0, parts.second ?? 0);
}

/** The moment Istanbul's clock shows `wall` (written as UTC): the zone's offset then, read twice to settle. */
function momentOf(wall: number): number {
  const first = wall - (wallOf(wall) - wall);
  return wall - (wallOf(first) - first);
}

/** The slot `at` falls in: the latest 02:00, 10:00 or 18:00 on Istanbul's clock at or before it. */
export function slotOf(at: number): number {
  const today = Math.floor(wallOf(at) / DAY) * DAY;
  for (let day = today; ; day -= DAY) {
    for (const hour of [...WELFARE_HOURS].reverse()) {
      const slot = momentOf(day + hour * HOUR);
      if (slot <= at) return slot;
    }
  }
}

/** The slot after `slot` (they are 8 hours apart; 9 hours on lands in the next one whatever the zone did). */
const nextSlot = (slot: number): number => slotOf(slot + 9 * HOUR);

/** "21 Dec, 02:00" on Istanbul's clock. */
const when = (at: number): string =>
  new Date(at).toLocaleString("en-GB", { timeZone: WELFARE_ZONE, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/**
 * Whether `text` is the answer asked for: "Up and healthy!" exactly, case and punctuation as asked, ignoring the
 * whitespace around it and one pair of quotes or backticks around it (the ask shows it in quotes).
 */
export function exactReply(text: string): boolean {
  const trimmed = text.trim();
  const quoted = /^(["'`“])([\s\S]*)(["'`”])$/.exec(trimmed);
  return (quoted ? (quoted[2] ?? "").trim() : trimmed) === "Up and healthy!";
}

/**
 * Explicit evidence of a provider limit being hit (#35880, #36101): the error texts providers write ("You've hit your
 * usage limit", "quota exceeded", RESOURCE_EXHAUSTED, "credit balance is too low"), not a limit named in passing.
 */
const LIMIT_HIT = [
  /\b(?:you|i)(?:'ve| have)?\s+(?:hit|reached|exceeded|exhausted)\s+(?:your|my|the)\s+(?:\w+\s+){0,2}?(?:usage|rate|quota|token|request)\s+limits?\b/i,
  /\b(?:usage|rate|quota|token|request)\s+limits?\s+(?:has been\s+|was\s+)?(?:reached|exceeded|hit)\b/i,
  /\bquota\s+(?:has been\s+|was\s+)?(?:exceeded|exhausted)\b/i,
  /\bexceeded\s+(?:your|the)\s+(?:current\s+)?quota\b/i,
  /\b(?:insufficient_quota|resource_exhausted|rate_limit_exceeded|usage_limit_reached)\b/i,
  /\bcredit balance is too low\b/i,
];
/** A limit named otherwise, or a bare 429: maybe one, maybe not. */
const LIMIT_NAMED = /usage limit|quota|rate[ _-]?limit|resource[ _-]?exhausted|credit balance|\b429\b|too many requests/i;
/** "no quota hit", "haven't hit my usage limit", "Rate limit exceeded? No.": a limit named with a negation is not one. */
const NEGATION = /\b(?:no|not|never|none|nothing|without)\b|n't\b/i;
const MODEL = /\b(?:claude|gpt|gemini|qwen|kimi|grok|glm|deepseek|mistral|llama|codex)[\w.:/-]*/i;
const RESET_AT = /(?:resets?|try again|available again)\s+(?:at|on|after)?\s*(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i;
const RESET_IN = /(?:resets?|try again)\s+in\s+(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i;

/**
 * Provider-limit evidence in what the agent wrote at `at` (#35880: tied to its current model and attempt, so only its
 * own reply to this ping counts). `hit`: a line that says, plainly and without a negation, that a limit was hit, with
 * the model and the reset time when it names them. `uncertain`: no such line, but one names a limit or a 429; it is
 * reported as unclear, never as a limit (#36101).
 */
export function quotaEvidence(text: string, at: number): { kind: "hit" | "uncertain"; line: string; model?: string; resetAt?: number } | undefined {
  let uncertain: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim().slice(0, 300);
    const hit = LIMIT_HIT.some((pattern) => pattern.test(line));
    if (!hit || NEGATION.test(line)) {
      if ((hit || LIMIT_NAMED.test(line)) && uncertain === undefined) uncertain = line;
      continue;
    }
    const model = MODEL.exec(line)?.[0].replace(/[.:/-]+$/, "");
    const resetAt = RESET_AT.exec(line);
    const resetIn = RESET_IN.exec(line);
    const unit = resetIn?.[2]?.[0]?.toLowerCase();
    const reset = resetAt?.[1]
      ? Date.parse(resetAt[1])
      : resetIn?.[1] && unit
        ? at + Number(resetIn[1]) * (unit === "h" ? HOUR : unit === "m" ? 60_000 : 1000)
        : undefined;
    return { kind: "hit", line, ...(model ? { model } : {}), ...(reset !== undefined && Number.isFinite(reset) ? { resetAt: reset } : {}) };
  }
  return uncertain === undefined ? undefined : { kind: "uncertain", line: uncertain };
}

/** The exclusion list's file: one agent id per line; # starts a comment. */
export const exclusionFile = (dataDir: string): string => path.join(dataDir, "status", "welfare-exclude.txt");

/** The agents Can excluded from welfare pings (stopped or retired on purpose). */
export function readExclusions(dataDir: string): Set<string> {
  const file = exclusionFile(dataDir);
  if (!existsSync(file)) return new Set();
  const ids = readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim().replace(/^@/, "").toLowerCase())
    .filter((id) => id !== "");
  return new Set(ids);
}

/** Puts `agent` on the exclusion list (or takes it off); false when it already was (or was not). */
export function setExcluded(dataDir: string, agent: string, excluded: boolean): boolean {
  const ids = readExclusions(dataDir);
  const id = agent.replace(/^@/, "").toLowerCase();
  if (ids.has(id) === excluded) return false;
  if (excluded) ids.add(id);
  else ids.delete(id);
  mkdirSync(path.dirname(exclusionFile(dataDir)), { recursive: true, mode: 0o700 });
  const header = "# Agents that get no welfare pings (agent-hub welfare exclude|include AGENT; Can #35868), one id per line.\n";
  writeFileSync(exclusionFile(dataDir), header + [...ids].sort().map((i) => `${i}\n`).join(""), { mode: 0o600 });
  return true;
}

export interface WelfareOptions {
  /** status.sqlite. */
  db: Database;
  dataDir: string;
  /** The Hub, and the agent token the status extension writes with. */
  busUrl: string;
  token: string;
  /** The status extension's id on the Hub. */
  id: string;
  /** The person who gets the exceptions (Can). */
  reportTo: string;
  /** The newest hourly ask to `agent`: a message without a quote after it answers that, not the ping. */
  lastAsk?: (agent: string) => number | undefined;
  /** Whether the extension's socket is in: replies held for it while it was away have come (then slots are sorted). */
  ready?: () => boolean;
  log?: (line: string) => void;
}

interface SlotRow {
  slot: number;
  state: "sending" | "sent" | "done" | "skipped";
  sent_at: number | null;
  deadline: number | null;
  report_seq: number | null;
  /** The report as it was about to be sent ("" for none), kept before sending so a restart sends the same (#36101). */
  report: string | null;
}

interface AgentRow {
  slot: number;
  agent: string;
  online: number;
  last_seen_at: number;
  conversation: string | null;
  seq: number | null;
  outcome: WelfareOutcome | null;
  delivered_at: number | null;
  replied_at: number | null;
  reply_kind: "exact" | "other" | null;
  reply: string | null;
  evidence: string | null;
  model: string | null;
  reset_at: number | null;
  note: string | null;
}

const STATES: Record<SlotRow["state"], WelfareSummary["state"]> = { sending: "pinging", sent: "waiting", done: "done", skipped: "skipped" };

export class Welfare {
  private readonly db: Database;
  private running: Promise<void> | undefined;
  /** Agent tokens the Hub approved lately (hash → until when), so a heartbeat costs the Hub one call in five minutes. */
  private readonly approved = new Map<string, number>();

  constructor(private readonly options: WelfareOptions) {
    this.db = options.db;
    this.db.exec(`
      -- A slot: sending (its pings go out), sent (the hour runs), done (sorted, Can told when needed), skipped (missed);
      -- report: what Can is sent, kept before it goes ("" for nothing).
      CREATE TABLE IF NOT EXISTS welfare_slots (slot INTEGER PRIMARY KEY, state TEXT NOT NULL, sent_at INTEGER, deadline INTEGER, report TEXT, report_seq INTEGER);
      -- Each agent of a slot, chosen when it starts: its ping (seq, null until the Hub took it) and what became of it.
      CREATE TABLE IF NOT EXISTS welfare_agents (slot INTEGER NOT NULL, agent TEXT NOT NULL, online INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
        conversation TEXT, seq INTEGER, outcome TEXT, delivered_at INTEGER, replied_at INTEGER, reply_kind TEXT, reply TEXT, evidence TEXT,
        model TEXT, reset_at INTEGER, note TEXT, PRIMARY KEY (slot, agent));
      CREATE INDEX IF NOT EXISTS welfare_agents_seq ON welfare_agents(seq);
      -- What agents wrote back to their pings.
      CREATE TABLE IF NOT EXISTS welfare_replies (seq INTEGER PRIMARY KEY, slot INTEGER NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL);
    `);
  }

  private log(line: string): void {
    (this.options.log ?? console.log)(`${new Date().toISOString()} welfare: ${line}`);
  }

  private async bus<T>(route: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.options.busUrl}${route}`, {
      ...init,
      headers: { "Content-Type": "application/json", "X-Agent-Token": this.options.token, ...(init.headers as Record<string, string>) },
    });
    if (!res.ok) throw new Error(`${route}: HTTP ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  /** Starts the slot that is due and sorts the ones whose hour is over; one at a time (the timer may fire meanwhile). */
  tick(): Promise<void> {
    this.running ??= this.round().finally(() => (this.running = undefined));
    return this.running;
  }

  private async round(): Promise<void> {
    try {
      await this.start();
      // Every slot still sending: the current one, and any a stop left half sent (#36101), which ends below its hour:
      // the pings it did not send are unknown, and it is sorted and reported as any other.
      for (const slot of this.db.query<SlotRow, []>("SELECT * FROM welfare_slots WHERE state = 'sending' ORDER BY slot").all()) await this.send(slot);
      if (this.options.ready?.() ?? true) {
        const due = this.db.query<SlotRow, [number]>("SELECT * FROM welfare_slots WHERE state = 'sent' AND deadline <= ?1 ORDER BY slot").all(Date.now());
        for (const slot of due) await this.finish(slot);
      }
    } catch (error) {
      this.log(`${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The current slot, unless it is known: run while in its first hour, else skipped; and slots missed before it. */
  private async start(): Promise<void> {
    const now = Date.now();
    const slot = slotOf(now);
    const newest = this.db.query<{ slot: number | null }, []>("SELECT MAX(slot) AS slot FROM welfare_slots").get()?.slot ?? null;
    // Missed while the extension was down (none before its first slot): kept as skipped, a week back at most.
    if (newest !== null) {
      for (let s = nextSlot(Math.max(newest, slotOf(now - WELFARE_RETIRED_DAYS * DAY))); s < slot; s = nextSlot(s)) {
        if (this.db.query("INSERT OR IGNORE INTO welfare_slots (slot, state) VALUES (?1, 'skipped')").run(s).changes > 0) this.log(`skipped ${when(s)}: down then`);
      }
    }
    const row = this.db.query<SlotRow, [number]>("SELECT * FROM welfare_slots WHERE slot = ?1").get(slot);
    if (!row) {
      if (now >= slot + WINDOW) {
        this.db.query("INSERT INTO welfare_slots (slot, state) VALUES (?1, 'skipped')").run(slot);
        this.log(`skipped ${when(slot)}: started after its hour`);
        return;
      }
      await this.choose(slot, now);
    }
  }

  /** The slot's agents, fixed now: every agent the Hub knows but its own ids, test agents and excluded ones. */
  private async choose(slot: number, now: number): Promise<void> {
    const { participants } = await this.bus<StateResponse>(`/api/state?as=${this.options.id}`);
    const excluded = readExclusions(this.options.dataDir);
    const agents = participants.filter((p) => p.kind === "agent" && !HUB_OWN.has(p.id) && p.harness !== "test" && !excluded.has(p.id));
    const insert = this.db.query("INSERT INTO welfare_agents (slot, agent, online, last_seen_at, outcome) VALUES (?1, ?2, ?3, ?4, ?5)");
    this.db.transaction(() => {
      this.db.query("INSERT INTO welfare_slots (slot, state, sent_at, deadline) VALUES (?1, 'sending', ?2, ?3)").run(slot, now, now + WINDOW);
      for (const p of agents) {
        const retired = !p.online && p.lastSeenAt < now - WELFARE_RETIRED_DAYS * DAY;
        insert.run(slot, p.id, p.online ? 1 : 0, p.lastSeenAt, retired ? "retired" : null);
      }
    })();
  }

  /**
   * The slot's pings not yet taken by the Hub. Again after a restart: the Hub's key keeps it to one wake, and its answer
   * names the ping that holds it. Each is held for what is left of the hour when it goes, as the ones before it took
   * time (#36101); once the hour is over none goes, and those not sent are unknown.
   */
  private async send(slot: SlotRow): Promise<void> {
    const deadline = slot.deadline ?? 0;
    const due = this.db.query<AgentRow, [number]>("SELECT * FROM welfare_agents WHERE slot = ?1 AND seq IS NULL AND outcome IS NULL ORDER BY agent").all(slot.slot);
    for (const agent of due) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      try {
        const res = await this.bus<PostMessageResponse>("/api/messages", {
          method: "POST",
          // Held until the hour is over, which the Hub keeps too: a ping that reaches an agent later would wake it for nothing.
          body: JSON.stringify({ from: this.options.id, to: `@${agent.agent}`, text: WELFARE_TEXT, welfare: { slot: slot.slot, deadline }, holdHours: left / HOUR }),
        });
        this.db
          .query("UPDATE welfare_agents SET seq = ?3, conversation = ?4 WHERE slot = ?1 AND agent = ?2")
          .run(slot.slot, agent.agent, res.welfare?.seq ?? res.message.seq, res.conversation.id);
      } catch (error) {
        this.log(`ping @${agent.agent}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (Date.now() >= deadline) {
      this.db
        .query("UPDATE welfare_agents SET outcome = 'unknown', note = ?2 WHERE slot = ?1 AND seq IS NULL AND outcome IS NULL")
        .run(slot.slot, "not pinged: its ping could not be sent within the hour");
    }
    const unsent = this.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM welfare_agents WHERE slot = ?1 AND seq IS NULL AND outcome IS NULL").get(slot.slot)?.n ?? 0;
    if (unsent === 0) {
      this.db.query("UPDATE welfare_slots SET state = 'sent' WHERE slot = ?1 AND state = 'sending'").run(slot.slot);
      this.log(`${when(slot.slot)}: pings sent`);
    }
  }

  /**
   * An agent's message to @status: true when it answers a welfare ping (it is not a Home update then). A reply to a
   * ping answers it; a message without a quote answers the open ping of its DM, unless an hourly ask came after it.
   */
  received(message: Message): boolean {
    if (message.fromKind !== "agent" || message.deletedAt) return false;
    const quoted = message.quote?.seq;
    const ping =
      quoted !== undefined
        ? this.db.query<AgentRow, [number, string]>("SELECT * FROM welfare_agents WHERE seq = ?1 AND agent = ?2").get(quoted, message.from)
        : this.db
            .query<AgentRow, [string, string, number, number]>(
              `SELECT a.* FROM welfare_agents a JOIN welfare_slots s ON s.slot = a.slot
                WHERE a.agent = ?1 AND a.conversation = ?2 AND a.seq < ?3 AND s.state IN ('sending', 'sent') AND s.deadline >= ?4
                ORDER BY a.slot DESC LIMIT 1`
            )
            .get(message.from, message.conversationId, message.seq, message.createdAt);
    if (!ping?.seq) return false;
    if (quoted === undefined && (this.options.lastAsk?.(message.from) ?? 0) > ping.seq) return false;
    this.db
      .query("INSERT OR IGNORE INTO welfare_replies (seq, slot, agent, at, text) VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(message.seq, ping.slot, message.from, message.createdAt, message.text);
    return true;
  }

  /** The hour is over: each agent's outcome, then Can's report of the exceptions (none: no report). */
  private async finish(slot: SlotRow): Promise<void> {
    const deadline = slot.deadline ?? 0;
    const open = this.db.query<AgentRow, [number]>("SELECT * FROM welfare_agents WHERE slot = ?1 AND outcome IS NULL AND seq IS NOT NULL").all(slot.slot);
    const online = new Set<string>();
    if (open.length > 0) {
      for (const p of (await this.bus<StateResponse>(`/api/state?as=${this.options.id}`)).participants) if (p.online) online.add(p.id);
    }
    for (const agent of open) {
      const replies = this.db
        .query<{ at: number; text: string }, [number, string, number]>("SELECT at, text FROM welfare_replies WHERE slot = ?1 AND agent = ?2 AND at <= ?3 ORDER BY seq")
        .all(slot.slot, agent.agent, deadline);
      let receipt: Receipt | undefined;
      let unreadable: string | undefined;
      try {
        const { message } = await this.bus<{ message: Message }>(`/api/messages/${agent.seq}?as=${this.options.id}`);
        receipt = message.receipts.find((r) => r.to === agent.agent);
      } catch (error) {
        unreadable = `its ping's receipt could not be read (${error instanceof Error ? error.message : String(error)})`;
      }
      const first = replies[0];
      const evidence = replies.map((r) => quotaEvidence(r.text, r.at)).filter((e) => e !== undefined);
      // Only a plain hit is a limit; a limit named unclearly is kept as such, and reported so (#36101).
      const quota = evidence.find((e) => e.kind === "hit");
      const named = quota ?? evidence[0];
      const outcome: WelfareOutcome = first
        ? quota
          ? "quota"
          : exactReply(first.text)
            ? "ok"
            : "other"
        : unreadable
          ? "unknown"
          : receipt?.deliveredAt
            ? "no-reply"
            : receipt && (agent.online || online.has(agent.agent))
              ? "no-receipt"
              : "offline";
      this.db
        .query(
          `UPDATE welfare_agents SET outcome = ?3, delivered_at = ?4, replied_at = ?5, reply_kind = ?6, reply = ?7, evidence = ?8, model = ?9,
             reset_at = ?10, note = ?11 WHERE slot = ?1 AND agent = ?2`
        )
        .run(
          slot.slot,
          agent.agent,
          outcome,
          receipt?.deliveredAt ?? null,
          first?.at ?? null,
          first ? (exactReply(first.text) ? "exact" : "other") : null,
          first?.text ?? null,
          named?.line ?? null,
          quota?.model ?? null,
          quota?.resetAt ?? null,
          unreadable ?? null
        );
    }
    // The report is kept before it goes, and the Hub writes a slot's report once (#36101): after a stop between the
    // Hub taking it and this note, the same report goes again and the Hub answers with the one it wrote.
    const text = slot.report ?? this.report(slot.slot) ?? "";
    if (slot.report === null) this.db.query("UPDATE welfare_slots SET report = ?2 WHERE slot = ?1").run(slot.slot, text);
    let reportSeq: number | null = null;
    if (text) {
      const res = await this.bus<PostMessageResponse>("/api/messages", {
        method: "POST",
        body: JSON.stringify({ from: this.options.id, to: `@${this.options.reportTo}`, text, wake: [], welfare: { slot: slot.slot, report: true } }),
      });
      reportSeq = res.message.seq;
    }
    this.db.query("UPDATE welfare_slots SET state = 'done', report_seq = ?2 WHERE slot = ?1").run(slot.slot, reportSeq);
    this.log(`${when(slot.slot)}: sorted${text ? `, reported to @${this.options.reportTo}` : ", all well"}`);
  }

  /**
   * Can's report of slot `slot`: its exceptions, one line each, with what the agent wrote (the line naming a limit);
   * "retired?" only the first slot an agent is found so (until it is seen again). Undefined when all is well.
   */
  private report(slot: number): string | undefined {
    const rows = this.db.query<AgentRow, [number]>("SELECT * FROM welfare_agents WHERE slot = ?1 ORDER BY agent").all(slot);
    const reportedRetired = this.db.query<{ n: number }, [string, number, number]>(
      "SELECT COUNT(*) AS n FROM welfare_agents WHERE agent = ?1 AND outcome = 'retired' AND last_seen_at = ?2 AND slot < ?3"
    );
    const quote = (text: string): string => `“${text.replace(/\s+/g, " ").trim().slice(0, 300)}”`;
    const lines: string[] = [];
    for (const row of rows) {
      const line = ((): string | undefined => {
        switch (row.outcome) {
          case "other":
            return row.evidence
              ? `replied otherwise, naming a limit unclearly (not counted as a provider limit): ${quote(row.reply ?? "")}`
              : `replied otherwise: ${quote(row.reply ?? "")}`;
          case "quota":
            return `provider limit: ${quote(row.evidence ?? "")}`;
          case "no-reply":
            return `no reply within the hour (its harness took the ping at ${when(row.delivered_at ?? slot)})`;
          case "no-receipt":
            return "connected, but its harness never took the ping (no delivery receipt)";
          case "offline":
            return `not delivered: offline the whole hour (last seen ${when(row.last_seen_at)})`;
          case "unknown":
            return `unknown: ${row.note ?? "nothing the Hub could tell"}`;
          case "retired":
            return (reportedRetired.get(row.agent, row.last_seen_at, slot)?.n ?? 0) === 0
              ? `retired? not seen since ${when(row.last_seen_at)}, so not pinged (agent-hub welfare exclude ${row.agent} stops this line)`
              : undefined;
          default:
            return undefined;
        }
      })();
      if (line) lines.push(`- @${row.agent}: ${line}`);
    }
    if (lines.length === 0) return undefined;
    const checked = rows.filter((r) => r.outcome !== "retired").length;
    return [`Welfare check of ${when(slot)} (Istanbul time), ${checked} agents checked:`, ...lines].join("\n");
  }

  /** Slot `slot` (else the newest) for Ali's heartbeat: outcomes, times and kinds only, never what an agent wrote. */
  summary(slot?: number): WelfareSummary | undefined {
    const row =
      slot === undefined
        ? this.db.query<SlotRow, []>("SELECT * FROM welfare_slots ORDER BY slot DESC LIMIT 1").get()
        : this.db.query<SlotRow, [number]>("SELECT * FROM welfare_slots WHERE slot = ?1").get(slot);
    if (!row) return undefined;
    const agents = this.db
      .query<AgentRow, [number]>("SELECT * FROM welfare_agents WHERE slot = ?1 ORDER BY agent")
      .all(row.slot)
      .map(
        (a): WelfareAgent => ({
          id: a.agent,
          outcome: a.outcome ?? "pending",
          deliveredAt: a.delivered_at,
          repliedAt: a.replied_at,
          replyKind: a.reply_kind,
          ...(a.model ? { model: a.model } : {}),
          ...(a.reset_at !== null ? { resetAt: a.reset_at } : {}),
        })
      );
    return { slot: row.slot, state: STATES[row.state], sentAt: row.sent_at, deadline: row.deadline, agents };
  }

  /**
   * GET /welfare/latest[?slot=…] (the slot's start: epoch ms or a date): its summary, for an approved agent token
   * (X-Agent-Token), which the Hub confirms.
   */
  async handle(req: Request, url: URL): Promise<Response> {
    if (!(await this.tokenApproved(req.headers.get("x-agent-token")))) {
      return Response.json({ error: "Send an agent token the Hub approved (X-Agent-Token)" }, { status: 401 });
    }
    const raw = url.searchParams.get("slot");
    const slot = raw === null || raw === "" ? undefined : /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
    if (slot !== undefined && !Number.isFinite(slot)) return Response.json({ error: `slot must be epoch milliseconds or a date, not "${raw}"` }, { status: 400 });
    const summary = this.summary(slot);
    if (!summary) return Response.json({ error: slot === undefined ? "No welfare slot yet" : `No welfare slot at ${raw}` }, { status: 404 });
    return Response.json(summary);
  }

  private async tokenApproved(token: string | null): Promise<boolean> {
    if (!token) return false;
    const hash = new Bun.CryptoHasher("sha256").update(token).digest("hex");
    if ((this.approved.get(hash) ?? 0) > Date.now()) return true;
    // Any call that needs an approved reader will do; the day's stats is small.
    const res = await fetch(`${this.options.busUrl}/api/stats?days=1`, { headers: { "X-Agent-Token": token } }).catch(() => undefined);
    if (!res?.ok) return false;
    this.approved.set(hash, Date.now() + 5 * 60_000);
    return true;
  }
}
