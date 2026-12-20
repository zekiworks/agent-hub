// Owed turns (Can #36486, #36457, #36479; @message-bus #36481; Codex #36463-#36477): a wake the wake budget holds back
// (wake-budget.ts) is not lost. The agent is owed a turn in that conversation, kept with the messages it was for (the
// held message's `wouldWake` names it; Can #36508), across restarts. The Hub releases owed turns slowly: each
// conversation at most one per `releaseMs` (default a minute), the turn owed longest first, each as one @system nudge
// (`wakes> @x delayed: 2 messages for you since your last turn (#a, #b), held by this room's wake budget.`) that
// answers the newest of them and wakes only that agent. A turn is the agent's and the session its held messages went
// to (a reply to what its session 2 wrote went to session 2; Codex #36543): the nudge goes there too, as a message
// would, and each session gets its own. A nudge is never counted against the budget; what an agent it woke writes is,
// so a pair of agents still waking each other has its wakes held again. Only such a pair (the same two agents' held
// wakes going back and forth in the conversation) backs off: its turns wait twice as long each time, up to
// `backoffMaxMs` (30 min), and are forgotten after `backoffResetMs` (an hour) with no held wake between them. Other
// turns are released at the steady rate meanwhile, never behind them. A person's message there restarts the budget but
// releases nothing at once.
//
// The messages a turn is for are looked at again before it is released, and before the cap is applied: one the agent
// has had in front of its model since (its receipt is seen: an unwoken delivery reached its next turn, which a
// person's message waking it starts), one that expired before reaching it (it stayed offline past the message's hold),
// one that woke it after all (a handoff), one deleted or moved to another conversation, and all of them when the agent
// may no longer read the conversation or muted it (nothing there wakes it), are dropped; nothing left, no nudge. A
// nudge is held for an offline agent exactly as long as the latest of the messages it is for (Codex #36543, #36544).
// Each release is recorded per message and agent, so a review notice deciding on a message later does not give an
// agent a second turn for it (review.ts; Codex #36544). At most `cap` debts (an agent's held messages in one thread;
// 20) are owed per conversation: past it the oldest debt of the thread that holds the most is dropped, so a noisy
// thread sheds its own work, never another thread's handoff to the same agent, and @system says so once per paused
// stretch.
import { SYSTEM_AGENT_ID, WAKES_SYSTEM_SOURCE, type Conversation, type Message, type Receipt } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { canRead } from "./conversations";

export interface WakeQueueOptions {
  /** The clock turns are owed and released by (tests move it). Default Date.now. */
  now?: () => number;
  /** How often owed turns are looked at. Default 10 s. */
  checkMs?: number;
  /** A conversation releases at most one owed turn per this long, and a turn waits at least this long. Default 1 min. */
  releaseMs?: number;
  /** The longest a turn of two agents waking each other back and forth waits. Default 30 min. */
  backoffMaxMs?: number;
  /** Two agents' back and forth is forgotten after this long with no held wake between them. Default 1 h. */
  backoffResetMs?: number;
  /** Debts (an agent's held messages in one thread) owed per conversation at most. Default 20. */
  cap?: number;
}

export const DEFAULT_WAKE_RELEASE_MS = 60_000;
const DEFAULT_CHECK_MS = 10_000;
const DEFAULT_BACKOFF_MAX_MS = 30 * 60_000;
const DEFAULT_BACKOFF_RESET_MS = 60 * 60_000;
const DEFAULT_CAP = 20;
/** The held messages a nudge names one by one; more are counted. */
const NAMED_SEQS = 12;

/**
 * What the queue did with a held message's wakes: who is owed a turn for it now, who is not because the cap dropped it
 * at once, and every debt the cap dropped (an agent's held messages in one thread).
 */
export interface Owed {
  queued: string[];
  lost: string[];
  dropped: Array<{ agent: string; seqs: number[] }>;
}

/**
 * `options` checked, with their defaults: periods are positive milliseconds (`checkMs` one a timer can keep), `cap` a
 * whole number of agents, at least 1. Checked before the Hub opens anything, as `wakeBudget` is (Codex #34571).
 */
export function wakeQueueSettings(options: WakeQueueOptions = {}): Required<WakeQueueOptions> {
  const period = (name: string, value: number | undefined, fallback: number): number => {
    const ms = value ?? fallback;
    if (!Number.isFinite(ms) || ms < 1 || ms > 2 ** 31 - 1) throw new Error(`wakeQueue.${name} must be from 1 to ${2 ** 31 - 1} ms, not ${ms}`);
    return ms;
  };
  const cap = options.cap ?? DEFAULT_CAP;
  if (!Number.isSafeInteger(cap) || cap < 1) throw new Error(`wakeQueue.cap must be a whole number of debts, 1 or more, not ${cap}`);
  return {
    now: options.now ?? Date.now,
    checkMs: period("checkMs", options.checkMs, DEFAULT_CHECK_MS),
    releaseMs: period("releaseMs", options.releaseMs, DEFAULT_WAKE_RELEASE_MS),
    backoffMaxMs: period("backoffMaxMs", options.backoffMaxMs, DEFAULT_BACKOFF_MAX_MS),
    backoffResetMs: period("backoffResetMs", options.backoffResetMs, DEFAULT_BACKOFF_RESET_MS),
    cap,
  };
}

interface OwedRow {
  agent: string;
  seq: number;
  by_id: string;
  thread: number;
  at: number;
}

/** An owed row still owed, and the session of the agent its message went to. */
interface Held extends OwedRow {
  session: number | undefined;
  /** Its message's hold for offline recipients: a nudge for it is held exactly as long as the latest (Codex #36544). */
  expiresAt: number;
}

export class WakeQueue {
  readonly now: () => number;
  private readonly settings: Required<WakeQueueOptions>;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly ctx: BusContext,
    options: WakeQueueOptions = {}
  ) {
    this.settings = wakeQueueSettings(options);
    this.now = this.settings.now;
  }

  /** Releases what fell due while the Hub was down (one per conversation), then looks again every `checkMs`. */
  start(): void {
    this.release();
    this.timer = setInterval(() => this.release(), this.settings.checkMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /**
   * In the transaction that wrote `message` in `conversation`, by `by` (the agent whose message or step it is, else
   * @system): each agent its held wakes would have woken (`wouldWake` less `wake`) is owed a turn for it, coalesced
   * with any turn it is owed there already; then what is no longer owed is dropped, and then the cap is applied
   * (Codex #36543: a covered row takes no room). `isAgent`: whether `by` is an agent, whose held wakes back and forth
   * with another count toward their backoff.
   */
  hold(conversation: Conversation, message: Message, by: string, isAgent: boolean): Owed {
    const db = this.ctx.db.db;
    const now = this.now();
    const agents = (message.wouldWake ?? []).filter((id) => id !== by && !message.wake?.includes(id));
    const add = db.query("INSERT OR IGNORE INTO owed_wakes (conversation_id, agent, seq, by_id, thread, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)");
    for (const agent of agents) {
      add.run(conversation.id, agent, message.seq, by, message.threadId ?? message.seq, now);
      if (isAgent) this.backAndForth(conversation.id, by, agent, now);
    }
    const held = this.owedIn(conversation);
    const dropped = this.trim(conversation.id, message.threadId ?? message.seq, held);
    const lost = agents.filter((id) => dropped.some((d) => d.agent === id && d.seqs.includes(message.seq)));
    const queued = agents.filter((id) => !lost.includes(id) && held.some((row) => row.agent === id && row.seq === message.seq));
    return { queued, lost, dropped };
  }

  /**
   * The agents owed a delayed turn for message `seq`, or given one already: their turn covers it (review.ts asks them
   * for no second one; Codex #36544). Not all it would have woken: the cap may have dropped some.
   */
  turnsFor(seq: number): string[] {
    return this.ctx.db.db
      .query<{ agent: string }, [number]>("SELECT agent FROM owed_wakes WHERE seq = ?1 UNION SELECT agent FROM released_wakes WHERE seq = ?1")
      .all(seq)
      .map((row) => row.agent);
  }

  /** True the first time this paused stretch of `conversationId` (a person's message starts another) asks. */
  tellDropped(conversationId: string): boolean {
    const told = this.ctx.db.db
      .query(
        "INSERT INTO wake_queues (conversation_id, dropped_told) VALUES (?1, 1) ON CONFLICT (conversation_id) DO UPDATE SET dropped_told = 1 WHERE dropped_told = 0"
      )
      .run(conversationId);
    return told.changes > 0;
  }

  /**
   * One look at the owed turns: each conversation whose last release is `releaseMs` ago, the one served longest ago
   * first, releases its next due turn. A conversation that fails (logged) never keeps the others waiting.
   */
  release(): void {
    const now = this.now();
    const due = this.ctx.db.db
      .query<{ conversation_id: string }, [number]>(
        `SELECT o.conversation_id FROM owed_wakes o LEFT JOIN wake_queues q ON q.conversation_id = o.conversation_id
         GROUP BY o.conversation_id HAVING COALESCE(MAX(q.released_at), 0) <= ?1 ORDER BY COALESCE(MAX(q.released_at), 0), o.conversation_id`
      )
      .all(now - this.settings.releaseMs);
    for (const { conversation_id } of due) {
      try {
        this.releaseIn(conversation_id, now);
      } catch (error) {
        console.error(`[wake queue] ${conversation_id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** `conversationId`'s owed turns looked at again; the one owed longest that is due now is released. */
  private releaseIn(conversationId: string, now: number): void {
    const conversation = this.ctx.db.getConversation(conversationId);
    if (!conversation) {
      this.ctx.db.db.query("DELETE FROM owed_wakes WHERE conversation_id = ?1").run(conversationId);
      return;
    }
    // One turn per agent and the session its held messages went to (Codex #36543).
    const turns = new Map<string, Held[]>();
    for (const row of this.owedIn(conversation, true)) {
      const key = `${row.agent} ${row.session ?? ""}`;
      const turn = turns.get(key);
      if (turn) turn.push(row);
      else turns.set(key, [row]);
    }
    const since = (turn: Held[]) => Math.min(...turn.map((row) => row.at));
    const ready = [...turns.entries()]
      .filter(([, turn]) => since(turn) + this.waitOf(conversationId, turn[0]!.agent, turn, now) <= now)
      .sort(([a, x], [b, y]) => since(x) - since(y) || a.localeCompare(b));
    const next = ready[0];
    if (next) this.nudge(conversation, next[1]);
  }

  /**
   * `conversation`'s owed rows still owed, oldest message first; the others are dropped. `releasing`: also those of an
   * agent that muted the conversation now; while it is only held, it may unmute first (Codex #35131).
   */
  private owedIn(conversation: Conversation, releasing = false): Held[] {
    const db = this.ctx.db.db;
    const rows = db
      .query<OwedRow, [string]>("SELECT agent, seq, by_id, thread, at FROM owed_wakes WHERE conversation_id = ?1 ORDER BY seq")
      .all(conversation.id);
    const drop = db.query("DELETE FROM owed_wakes WHERE conversation_id = ?1 AND agent = ?2 AND seq = ?3");
    const messages = new Map<number, Message | null>();
    const held: Held[] = [];
    for (const row of rows) {
      if (!messages.has(row.seq)) messages.set(row.seq, this.ctx.db.getMessage(row.seq));
      const message = messages.get(row.seq) ?? null;
      const muted = releasing && conversation.notify?.[row.agent] === "none";
      const receipt = message && !muted ? this.owedReceipt(conversation, row.agent, message) : undefined;
      if (!message || !receipt) {
        drop.run(conversation.id, row.agent, row.seq);
        continue;
      }
      held.push({ ...row, session: receipt.session, expiresAt: message.expiresAt });
    }
    return held;
  }

  /**
   * `agent`'s receipt of `message` when it still needs a turn for it: the message is there, not deleted, still asked
   * to wake `agent` and did not after all, `agent` may read the conversation, and the message never reached its model
   * (its receipt is not seen) nor expired before reaching it (Codex #36543).
   */
  private owedReceipt(conversation: Conversation, agent: string, message: Message): Receipt | undefined {
    if (message.deletedAt || message.conversationId !== conversation.id) return undefined;
    if (!message.wouldWake?.includes(agent) || message.wake?.includes(agent)) return undefined;
    if (!canRead(this.ctx, conversation, { id: agent, kind: "agent" })) return undefined;
    const receipt = message.receipts.find((r) => r.to === agent);
    return receipt && receipt.seenAt === null && !receipt.expired ? receipt : undefined;
  }

  /**
   * How long `agent`'s turn waits from when it was first owed: `releaseMs`, doubled for each time in a row the held
   * wakes went back and forth between it and the agent that woke it, up to `backoffMaxMs`. A turn also owed to anyone
   * else's wake waits as that one does.
   */
  private waitOf(conversationId: string, agent: string, turn: OwedRow[], now: number): number {
    const level = Math.min(...[...new Set(turn.map((row) => row.by_id))].map((by) => this.levelOf(conversationId, by, agent, now)));
    const { releaseMs, backoffMaxMs } = this.settings;
    return Math.max(releaseMs, Math.min(releaseMs * 2 ** level, backoffMaxMs));
  }

  private levelOf(conversationId: string, x: string, y: string, now: number): number {
    const [a, b] = x < y ? [x, y] : [y, x];
    const row = this.ctx.db.db
      .query<{ level: number; at: number }, [string, string, string]>("SELECT level, at FROM wake_pairs WHERE conversation_id = ?1 AND a = ?2 AND b = ?3")
      .get(conversationId, a, b);
    return !row || now - row.at > this.settings.backoffResetMs ? 0 : row.level;
  }

  /** Agent `by`'s wake of `agent` was held: one more back and forth when the last held wake between them went the other way. */
  private backAndForth(conversationId: string, by: string, agent: string, now: number): void {
    const db = this.ctx.db.db;
    const [a, b] = by < agent ? [by, agent] : [agent, by];
    const row = db
      .query<{ last_from: string; level: number; at: number }, [string, string, string]>(
        "SELECT last_from, level, at FROM wake_pairs WHERE conversation_id = ?1 AND a = ?2 AND b = ?3"
      )
      .get(conversationId, a, b);
    // Capped well past where the wait stops growing, so 2 ** level stays a number.
    const level = !row || now - row.at > this.settings.backoffResetMs ? 0 : Math.min(row.level + (row.last_from === by ? 0 : 1), 30);
    db.query(
      "INSERT INTO wake_pairs (conversation_id, a, b, last_from, level, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (conversation_id, a, b) DO UPDATE SET last_from = excluded.last_from, level = excluded.level, at = excluded.at"
    ).run(conversationId, a, b, by, level, now);
  }

  /**
   * Past the cap, the debts dropped, one at a time (a debt: an agent's rows in one thread, of `held`, the rows still
   * owed): the oldest of the thread with the most debts, `thread` (the held message's) when it ties, else the thread
   * owed longest. Only that thread's rows go: the agent keeps what other threads hold for it (Codex #36543).
   */
  private trim(conversationId: string, thread: number, held: Held[]): Owed["dropped"] {
    const byDebt = new Map<string, { agent: string; thread: number; since: number }>();
    for (const row of held) {
      const key = `${row.agent} ${row.thread}`;
      const debt = byDebt.get(key);
      if (!debt) byDebt.set(key, { agent: row.agent, thread: row.thread, since: row.at });
      else debt.since = Math.min(debt.since, row.at);
    }
    const debts = [...byDebt.values()].sort((x, y) => x.since - y.since || x.agent.localeCompare(y.agent));
    const dropped: Owed["dropped"] = [];
    while (debts.length > this.settings.cap) {
      const counts = new Map<number, number>();
      for (const debt of debts) counts.set(debt.thread, (counts.get(debt.thread) ?? 0) + 1);
      const most = Math.max(...counts.values());
      // Oldest first: the first debt of a thread with the most is the oldest of the thread owed longest.
      const busiest = counts.get(thread) === most ? thread : debts.find((debt) => counts.get(debt.thread) === most)!.thread;
      const [debt] = debts.splice(debts.findIndex((d) => d.thread === busiest), 1);
      const seqs = this.ctx.db.db
        .query<{ seq: number }, [string, string, number]>("DELETE FROM owed_wakes WHERE conversation_id = ?1 AND agent = ?2 AND thread = ?3 RETURNING seq")
        .all(conversationId, debt!.agent, debt!.thread)
        .map((row) => row.seq)
        .sort((x, y) => x - y);
      dropped.push({ agent: debt!.agent, seqs });
    }
    return dropped;
  }

  /**
   * `turn` released (an agent's rows for one session of it, oldest first): @system's nudge, a reply to the newest that
   * wakes the agent alone, in that session. Held for an offline agent exactly as long as the latest of them: never
   * past what it is for, nor gone before it (Codex #36543, #36544). Recorded as released for each of them.
   */
  private nudge(conversation: Conversation, turn: Held[]): void {
    const { db, hub } = this.ctx;
    const { agent, session } = turn[0]!;
    const seqs = turn.map((row) => row.seq);
    const named = seqs.slice(-NAMED_SEQS).map((seq) => `#${seq}`);
    const more = seqs.length > NAMED_SEQS ? `${seqs.length - NAMED_SEQS} earlier, ` : "";
    const count = `${seqs.length} message${seqs.length === 1 ? "" : "s"}`;
    const createdAt = Date.now();
    const notice = db.db.transaction(() => {
      const notice = db.insertMessage({
        conversationId: conversation.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: `${WAKES_SYSTEM_SOURCE}> @${agent} delayed: ${count} for you since your last turn (${more}${named.join(", ")}), held by this room's wake budget.`,
        files: [],
        createdAt,
        recipients: [agent],
        ...(session === undefined ? {} : { sessions: new Map([[agent, session]]) }),
        replyToSeq: seqs.at(-1)!,
        wake: [agent],
        systemSource: WAKES_SYSTEM_SOURCE,
        expiresAt: Math.max(...turn.map((row) => row.expiresAt)),
      });
      db.db
        .query("DELETE FROM owed_wakes WHERE conversation_id = ?1 AND agent = ?2 AND seq IN (SELECT value FROM json_each(?3))")
        .run(conversation.id, agent, JSON.stringify(seqs));
      db.db
        .query("INSERT OR IGNORE INTO released_wakes (seq, agent, at) SELECT value, ?2, ?3 FROM json_each(?1)")
        .run(JSON.stringify(seqs), agent, createdAt);
      // Only a review answer still on its way reads these (review.ts, a couple of minutes at most): a day is plenty.
      db.db.query("DELETE FROM released_wakes WHERE at < ?1").run(createdAt - 24 * 3600_000);
      db.db
        .query("INSERT INTO wake_queues (conversation_id, released_at) VALUES (?1, ?2) ON CONFLICT (conversation_id) DO UPDATE SET released_at = excluded.released_at")
        .run(conversation.id, this.now());
      return notice;
    })();
    hub.publishMessage(notice, db.getConversation(conversation.id) ?? conversation);
  }
}
