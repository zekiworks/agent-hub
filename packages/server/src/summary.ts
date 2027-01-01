// The morning summary (Ümit #33323, i9: "While you were away…"): what happened while a person was away from Agent
// Hub, counted from what the Hub and the Tasks service recorded (no model), each thing a link to its message. Away: 6 h
// or more without a page of theirs in front on any device. Only the page knows when it is in front (its `visible`
// frames, ui/socket.ts); the last such time is kept here, so a restart of the Hub overnight loses nothing.
import { taskOf, type Conversation, type Message, type SummaryItem, type SummaryKind, type SummaryResponse, type SummarySection } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { mayRead, type Reader } from "./conversations";
import { HttpError, readJsonObject } from "./http";
import type { NeedsJudge } from "./needs";

/** How long without Agent Hub in front is a time away. */
export const AWAY_MS = 6 * 3600_000;
/** Each section's items at most (the newest), beside those the person has attended to; its count is of all. */
const ITEMS = 20;
const TITLE_CHARS = 100;

interface PresenceRow {
  present_at: number;
  away_from: number | null;
  back_at: number | null;
  dismissed: number;
}

/**
 * `rank`: waiting messages only, most needing first (Ümit #36842): how many models said the person is needed, then how
 * sure the surest of them was. Everything else goes newest first.
 */
type Draft = Omit<SummaryItem, "seq" | "conversationId" | "title"> & { message: Message; rank?: number };

export class Summary {
  constructor(
    private readonly ctx: BusContext,
    private readonly needs: NeedsJudge | undefined,
    private readonly awayMs = AWAY_MS
  ) {
    ctx.db.db.exec(`
      -- When each person last had Agent Hub in front, their last time away, and whether they dismissed its card
      -- (the morning summary, Ümit #33323, i9).
      CREATE TABLE IF NOT EXISTS presence (person TEXT PRIMARY KEY, present_at INTEGER NOT NULL, away_from INTEGER, back_at INTEGER,
        dismissed INTEGER NOT NULL DEFAULT 0);
    `);
  }

  private row(person: string): PresenceRow | null {
    return this.ctx.db.db.query<PresenceRow, [string]>("SELECT present_at, away_from, back_at, dismissed FROM presence WHERE person = ?1").get(person);
  }

  /** When `person` last had Agent Hub in front, on any device. */
  lastPresent(person: string): number | undefined {
    return this.row(person)?.present_at;
  }

  /**
   * `person` has Agent Hub in front now, or had until now (a page went to the background or closed). `back`: it came
   * to the front while no page of theirs was there; after `awayMs` or more that is their new time away, and their
   * open pages are told.
   */
  present(person: string, back: boolean, now = Date.now()): void {
    const row = this.row(person);
    if (back && row && now - row.present_at >= this.awayMs) {
      this.ctx.db.db
        .query("UPDATE presence SET away_from = present_at, back_at = ?2, present_at = ?2, dismissed = 0 WHERE person = ?1")
        .run(person, now);
      this.ctx.hub.summaryChanged(person);
      return;
    }
    this.ctx.db.db
      .query("INSERT INTO presence (person, present_at) VALUES (?1, ?2) ON CONFLICT (person) DO UPDATE SET present_at = MAX(present_at, excluded.present_at)")
      .run(person, now);
  }

  /**
   * GET /api/summary: `reader`'s last time away and what happened meanwhile. Each thing is in a conversation they may
   * read and either take part in (it or its project) or that names them (its writer, an assignee, its verifier, its
   * collaborators and sign-offs).
   */
  async get(reader: Reader): Promise<SummaryResponse> {
    const person = reader.id;
    const asked = this.row(person);
    if (asked?.away_from == null || asked.back_at == null) return { sections: [] };
    // The only wait: the Tasks service's record of steps. Everything read from the Hub (messages, titles, who may read
    // them) is read after it, with no wait between reading and checking (Codex #34963: a message deleted or moved to
    // a private room meanwhile kept its old title and reader).
    const events = await this.ctx.extensions?.history(asked.away_from, asked.back_at).catch((error: unknown) => {
      console.error(`[summary] the Tasks service's history: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });
    const row = this.row(person);
    // A new time away recorded meanwhile: its own steps.
    if (row?.away_from !== asked.away_from || row.back_at !== asked.back_at) return this.get(reader);
    const [from, to] = [asked.away_from, asked.back_at];
    const { db } = this.ctx;
    const places = new Map<string, Conversation | null>();
    const placeOf = (message: Message): Conversation | null => {
      if (!places.has(message.conversationId)) {
        const conversation = db.getConversation(message.conversationId);
        places.set(message.conversationId, conversation && mayRead(this.ctx, conversation, reader) ? conversation : null);
      }
      return places.get(message.conversationId) ?? null;
    };
    const message = (seq: number): Message | undefined => {
      const found = db.getMessage(seq);
      return found && !found.deletedAt ? found : undefined;
    };
    const section = (kind: SummaryKind, drafts: Draft[]): SummarySection | undefined => {
      const items: SummaryItem[] = [];
      const ranks = new Map<number, number>();
      for (const { message: m, rank, ...rest } of drafts) {
        const conversation = placeOf(m);
        if (!conversation) continue;
        const task = taskOf(m);
        const bug = task?.bug;
        const beside = bug ? [...(bug.verifier ? [bug.verifier] : []), ...bug.collaborators, ...bug.signoffs.map(({ id }) => id)] : [];
        const named = [m.from, ...(task?.assignees.map((a) => a.id) ?? []), ...beside];
        const parent = conversation.parentId ? db.getConversation(conversation.parentId) : null;
        if (!conversation.members.includes(person) && !named.includes(person) && !parent?.members.includes(person)) continue;
        items.push({ ...rest, seq: m.seq, conversationId: conversation.id, title: titleOf(m) });
        if (rank !== undefined) ranks.set(m.seq, rank);
      }
      if (items.length === 0) return undefined;
      items.sort((a, b) => (ranks.get(b.seq) ?? 0) - (ranks.get(a.seq) ?? 0) || b.at - a.at || b.seq - a.seq);
      const attended = items.filter((item) => item.attended);
      return {
        kind,
        count: items.length - attended.length,
        // What was attended to is there whole: pushed out by 20 that wait, a tap on the wrong one would go unseen (Codex #51057).
        items: [...items.filter((item) => !item.attended).slice(0, ITEMS), ...attended],
        ...(kind === "blocked" ? { agents: new Set(items.map((item) => item.by)).size } : {}),
        ...(attended.length > 0 ? { attended: attended.length } : {}),
      };
    };
    /** Each assignee (one `who` takes) who took `state` on a task while away, and when. */
    const steps = (state: "done" | "rejected", who: (id: string) => boolean) =>
      db.taskSeqs("task", [state], { from, to }).flatMap((seq) => {
        const m = message(seq);
        if (!m) return [];
        return (taskOf(m)?.assignees ?? []).flatMap((a) =>
          a.state === state && a.at !== undefined && a.at >= from && a.at <= to && who(a.id) ? [{ message: m, id: a.id, at: a.at, ...(a.reason ? { reason: a.reason } : {}) }] : []
        );
      });

    // A task done counts once, by whoever finished it last.
    const done = new Map<number, Draft>();
    for (const { message: m, id, at } of steps("done", () => true)) if (at >= (done.get(m.seq)?.at ?? 0)) done.set(m.seq, { message: m, by: id, at });
    const filed: Draft[] = db.bugsFiled(from, to).flatMap((seq) => {
      const m = message(seq);
      return m ? [{ message: m, by: m.from, at: m.createdAt }] : [];
    });
    // Fixed and verified count from the Tasks service's record of steps, and only bugs still so now: one fixed and
    // reopened overnight is open. A Tasks service without that record (or not answering) leaves both out.
    const fixed: Draft[] = [];
    const verified: Draft[] = [];
    const latest = new Map<string, { seq: number; actor: string; at: number }>();
    for (const event of events ?? []) {
      const kind = event.action === "verify" ? "verified" : event.action === "fixed" || event.action === "done" ? "fixed" : undefined;
      if (kind) latest.set(`${kind} ${event.seq}`, event);
    }
    for (const [key, event] of latest) {
      const m = message(event.seq);
      const status = m ? taskOf(m)?.bug?.status : undefined;
      if (!m || !status) continue;
      if (key.startsWith("verified ") && status === "verified") verified.push({ message: m, by: event.actor, at: event.at });
      if (key.startsWith("fixed ") && (status === "fixed" || status === "verified")) fixed.push({ message: m, by: event.actor, at: event.at });
    }
    const approvals: Draft[] = db.taskSeqs("approval", ["open", "accepted"], { assignee: person }).flatMap((seq) => {
      const m = message(seq);
      return m ? [{ message: m, by: m.from, at: m.createdAt }] : [];
    });
    // Those they decided since stay, saying so: gone without a word, a tap on the wrong one would go unseen (Ümit #51031).
    for (const seq of db.taskSeqs("approval", ["done", "rejected"], { assignee: person, from, to: Date.now() })) {
      const m = message(seq);
      const mine = m && taskOf(m)?.assignees.find((a) => a.id === person);
      if (mine?.at !== undefined && mine.at >= from) approvals.push({ message: m!, by: m!.from, at: mine.at, attended: mine.state === "done" ? "approved" : "denied" });
    }
    // Agents blocked while away (i9: only what was recorded with its time): each agent that turned a task down (two
    // declining one task are two; Codex #34963), and a tool's request to this person that nobody answered in time.
    const blocked: Draft[] = [
      ...steps("rejected", (id) => !this.ctx.hub.isHuman(id)).map(({ message: m, id, at, reason }): Draft => ({ message: m, by: id, at, why: "rejected", ...(reason ? { reason } : {}) })),
      ...db.unansweredPermissions(person, from, to).flatMap(({ seq, agent, at }): Draft[] => {
        const m = message(seq);
        return m ? [{ message: m, by: agent, at, why: "expired" }] : [];
      }),
    ];
    // Only those that came while away (Ümit #36888: the Inbox's 7 days overstated it under this title); the Inbox has all.
    const needs: Draft[] = (this.needs?.list(person).items ?? []).flatMap(({ message: m, verdicts }) => {
      if (m.createdAt < from) return [];
      const yes = Object.values(verdicts).filter((v) => v.needs);
      return [{ message: m, by: m.from, at: m.createdAt, rank: yes.length + Math.max(0, ...yes.map((v) => v.p)) }];
    });
    const listed = new Set([...approvals, ...needs].map((draft) => draft.message.seq));
    for (const { seq, at } of db.answeredNeeds(person, from)) {
      const m = listed.has(seq) ? undefined : message(seq);
      if (m) needs.push({ message: m, by: m.from, at, attended: "answered" });
    }

    // What needs the person first (Ümit #36842), then what agents could not do, then what happened.
    const sections = [
      section("approvals", approvals),
      section("needs", needs),
      section("blocked", blocked),
      section("done", [...done.values()]),
      section("bugs", filed),
      section("fixed", fixed),
      section("verified", verified),
    ].filter((s): s is SummarySection => s !== undefined);
    return { away: { from, to, dismissed: row.dismissed === 1 }, sections };
  }

  /** POST /api/summary/dismiss {to}: the card of the time away that ended at `to` is not shown again, on any device. */
  async dismiss(person: string, req: Request): Promise<{ ok: true }> {
    const to = (await readJsonObject(req)).to;
    if (typeof to !== "number" || !Number.isSafeInteger(to)) throw new HttpError(400, "to must be the end of the time away, in milliseconds");
    const changed = this.ctx.db.db.query("UPDATE presence SET dismissed = 1 WHERE person = ?1 AND back_at = ?2 AND dismissed = 0").run(person, to).changes > 0;
    if (changed) this.ctx.hub.summaryChanged(person);
    return { ok: true };
  }
}

/** A thread's title, else the message's first line without a heading's #, shortened. */
function titleOf(message: Message): string {
  const line = message.threadTitle?.trim() || message.text.trim().split("\n")[0]!.replace(/^#+\s*/, "").trim();
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
}
