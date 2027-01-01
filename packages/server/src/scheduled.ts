// Scheduled work (Ümit #33323 item 4: "every weekday at 2 am, @inkling runs the full test suite"). A person who is a
// member of a conversation sets up a scheduled task there: one of its agents, what to do, the weekdays and the time in a
// time zone. At each due time the Hub posts it there as a plain task for that agent, written by its owner (the person
// who set it up or last changed or resumed it) and marked "⏰ Scheduled run": the agent is woken and answers it as any
// task, the owner gets its done or rejected, and the Tasks service's history has it. At most one run a day, and none
// while the last run's task is still open (one quiet notice says so). A run missed while the Hub was down is posted
// once at its start, saying it is late, when at most 12 hours late; an older one is skipped with a notice. An agent
// may set up work for itself and delete it again (Can #50534): its runs are tasks from @system, never for another agent,
// where a person is there to see and stop them (without one they are paused), at most AGENT_MAX of them, and as many
// runs in any 22 hours, also when it deletes and sets up again. People change, pause and delete any. Kept in the database (tables
// scheduled_tasks, scheduled_runs, scheduled_own_runs). "Schedule" alone is the GPU booking (schedule-routes.ts).
import type { Database } from "bun:sqlite";
import {
  SCHEDULED_RUNS_SHOWN,
  SCHEDULED_SYSTEM_SOURCE,
  SYSTEM_AGENT_ID,
  taskOf,
  type Conversation,
  type Message,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduledTaskResponse,
  type ScheduledWorkResponse,
} from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { mayRead, type Reader } from "./conversations";
import type { ParticipantRecord } from "./db";
import type { ScheduledTaskPost } from "./extension-runtime";
import { HttpError, readJsonObject } from "./http";
import { recipientsFor } from "./messages";
import { addDays, epochAt, formatWhen, wallAt } from "./reminders";

const HOUR_MS = 3_600_000;
/** Posted later than this after its time (the Hub was down, or Tasks did not answer): it says so, as reminders do. */
const LATE_MS = 60_000;
/** Later than this, a run is skipped with a notice instead (Ümit's call on the design, #33323 item 4). */
const MAX_LATE_MS = 12 * HOUR_MS;
/** The longest a run waits for an offline agent (messages.ts MAX_HOLD_HOURS); else until the next run is due. */
const MAX_HOLD_MS = 168 * HOUR_MS;
/** Like the Hub's other notices: an offline agent still gets it when back within a day. */
const NOTICE_HOLD_MS = 24 * HOUR_MS;
const MAX_TEXT_CHARS = 4000;
/** How much scheduled work an agent can have set up for itself, in all conversations together, paused or not. */
const AGENT_MAX = 10;
/** Within this an agent gets at most AGENT_MAX runs of its own work: a day, less the hours a run may come early after a late one. */
const AGENT_DAY_MS = 22 * HOUR_MS;
/** How long a run of an agent's own work is remembered: one still open after that no longer keeps back what replaced it. */
const AGENT_RUNS_KEPT_MS = 30 * 24 * HOUR_MS;
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Monday first, as people read a week. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const EVERY_DAY = 0b1111111;
const WEEKDAYS = 0b0111110;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

interface ScheduledRow {
  id: number;
  conversation_id: string;
  owner: string;
  assignee: string;
  text: string;
  /** Bit d set: it runs on weekday d (0 = Sunday). */
  days: number;
  /** Minutes past midnight in `time_zone`. */
  minute: number;
  time_zone: string;
  next_due_at: number;
  paused_at: number | null;
  paused_by: string | null;
  created_at: number;
  updated_at: number;
  updated_by: string;
}

/** An agent's scheduled work for itself (Can #50534): a person's has the person as its owner, never its agent. */
const isOwn = (row: ScheduledRow): boolean => row.owner === row.assignee;

/** A run's task still waits for its agent: open or accepted, not done, rejected or withdrawn. */
const stillOpen = (run: Message): boolean => !run.deletedAt && !!taskOf(run)?.assignees.some((a) => a.state === "open" || a.state === "accepted");

interface RunRow {
  id: number;
  scheduled_id: number;
  due_at: number;
  at: number;
  outcome: ScheduledRun["outcome"];
  seq: number | null;
}

/**
 * The first moment after `after` that is on one of `days` (bit 0 = Sunday) at `minute` past midnight in `timeZone`.
 * A time the clock jumps over that day (spring forward) is as far past the jump (02:30 is 03:30); one that comes twice
 * (fall back) runs once, as the next run is always looked for after the last.
 */
export function nextRunAt(days: number, minute: number, timeZone: string, after: number): number {
  const today = wallAt(after, timeZone);
  for (let i = 0; i <= 7; i++) {
    const date = addDays(today, i);
    if ((days & (1 << new Date(Date.UTC(date.y, date.mo - 1, date.d)).getUTCDay())) === 0) continue;
    const at = epochAt(date.y, date.mo, date.d, Math.floor(minute / 60), minute % 60, timeZone);
    if (at > after) return at;
  }
  throw new Error("A scheduled task runs on at least one weekday");
}

/** The latest moment at or before `at` that is on one of `days` (bit 0 = Sunday) at `minute` past midnight in `timeZone`. */
export function lastRunAt(days: number, minute: number, timeZone: string, at: number): number {
  const today = wallAt(at, timeZone);
  for (let i = 0; i <= 7; i++) {
    const date = addDays(today, -i);
    if ((days & (1 << new Date(Date.UTC(date.y, date.mo - 1, date.d)).getUTCDay())) === 0) continue;
    const due = epochAt(date.y, date.mo, date.d, Math.floor(minute / 60), minute % 60, timeZone);
    if (due <= at) return due;
  }
  throw new Error("A scheduled task runs on at least one weekday");
}

/**
 * Its next due time after `after`, and never on the local day (in `timeZone`) of `postedAt`, when its last run was
 * posted: one run a day, also for a run posted late past midnight, or a time moved past the day's run (ran at 09:00,
 * changed to 10:00: next is tomorrow's; Codex #35127, #35179).
 */
function nextDueAfter(days: number, minute: number, timeZone: string, after: number, postedAt: number | undefined): number {
  if (postedAt === undefined) return nextRunAt(days, minute, timeZone, after);
  const dayAfter = addDays(wallAt(postedAt, timeZone), 1);
  return nextRunAt(days, minute, timeZone, Math.max(after, epochAt(dayAfter.y, dayAfter.mo, dayAfter.d, 0, 0, timeZone) - 1));
}

/** "Mon–Fri 02:00 (Europe/Istanbul)", "Every day 09:30 (Europe/Zurich)", "Mon, Wed, Fri 18:00 (UTC)". */
export function scheduledWhen(days: number, minute: number, timeZone: string): string {
  const set = days === EVERY_DAY ? "Every day" : days === WEEKDAYS ? "Mon–Fri" : WEEK.filter((d) => days & (1 << d)).map((d) => DAY_NAMES[d]).join(", ");
  return `${set} ${clock(minute)} (${timeZone})`;
}

/** "02:00" for 120 minutes past midnight. */
function clock(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

export interface ScheduledOptions {
  /** The clock runs fall due by (tests move it). Default Date.now. */
  now?: () => number;
  /** How often due runs are looked for. Default 30 s. */
  checkMs?: number;
}

export class ScheduledWork {
  private readonly now: () => number;
  private readonly checkMs: number;
  private readonly db: Database;
  private timer: ReturnType<typeof setInterval> | undefined;
  private checking = false;
  private stopped = false;
  /** Scheduled tasks whose due run the Tasks service did not take yet: said once in the log, tried at each check. */
  private readonly failing = new Set<number>();

  constructor(
    private readonly ctx: BusContext,
    options: ScheduledOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.checkMs = options.checkMs ?? 30_000;
    this.db = ctx.db.db;
  }

  /** Posts what fell due while the Hub was down, then looks again every `checkMs`. */
  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), this.checkMs);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** GET /api/conversations/:id/scheduled: whoever may read the conversation sees its scheduled work. */
  list(conversationId: string, reader: Reader): ScheduledWorkResponse {
    const conversation = this.ctx.db.getConversation(conversationId);
    if (!conversation || !mayRead(this.ctx, conversation, reader)) throw new HttpError(404, `Unknown conversation "${conversationId}"`);
    const rows = this.db.query<ScheduledRow, [string]>("SELECT * FROM scheduled_tasks WHERE conversation_id = ?1 ORDER BY id").all(conversation.id);
    return { scheduled: rows.map((row) => this.view(row)) };
  }

  /** POST /api/scheduled: a member sets one up, and is its owner: a person for an agent there, an agent for itself. */
  async create(req: Request): Promise<ScheduledTaskResponse> {
    const body = await readJsonObject(req);
    const writer = this.writer(req, body);
    if (typeof body.conversationId !== "string") throw new HttpError(400, "conversationId must be a conversation id");
    const conversation = this.memberOf(body.conversationId, writer);
    const fields = this.fields(writer.kind === "agent" ? { assignee: writer.id, ...body } : body, conversation);
    if (writer.kind === "agent") this.allowOwn(writer, fields.assignee, conversation);
    const now = this.now();
    const id = Number(
      this.db
        .query(
          `INSERT INTO scheduled_tasks (conversation_id, owner, assignee, text, days, minute, time_zone, next_due_at, created_at, updated_at, updated_by)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?2)`
        )
        .run(conversation.id, writer.id, fields.assignee, fields.text, fields.days, fields.minute, fields.timeZone, nextRunAt(fields.days, fields.minute, fields.timeZone, now), now)
        .lastInsertRowid
    );
    const row = this.row(id)!;
    const whose = isOwn(row) ? "A person here can change, pause or delete it." : `Each run is a task from @${writer.id}.`;
    this.notice(conversation, `@${writer.id} set up scheduled work${isOwn(row) ? " for itself" : ""}: ${this.line(row)}. ${whose}`, writer.id);
    this.ctx.hub.scheduledChanged(conversation);
    return { scheduled: this.view(row) };
  }

  /**
   * POST /api/scheduled/:id (change it: the fields again), …/pause, …/resume, …/delete: any person who is a member
   * (stopping one must be easy). Whoever changes or resumes it becomes its owner, as its runs are then posted as theirs;
   * each step is a quiet notice in the conversation. An agent deletes what it set up for itself, nothing else, and not
   * what a person paused.
   */
  async change(req: Request, id: number, action: string | undefined): Promise<ScheduledTaskResponse> {
    const body = await readJsonObject(req);
    const person = this.writer(req, body);
    const row = this.row(id);
    if (!row) throw new HttpError(404, `Unknown scheduled task ${id}`);
    if (person.kind === "agent") {
      if (row.owner !== person.id) throw new HttpError(403, `Scheduled task ${id} is @${row.owner}'s: an agent deletes only what it set up for itself`);
      if (action !== "delete") throw new HttpError(403, "An agent deletes its own scheduled work and sets it up anew; people change, pause and resume it");
      if (row.paused_at !== null) throw new HttpError(403, `@${row.paused_by} paused it: a person resumes or deletes it`);
    }
    const conversation = this.memberOf(row.conversation_id, person);
    const now = this.now();
    const owner = person.id === row.owner ? "" : ` Its runs are now tasks from @${person.id}.`;
    if (action === "delete") {
      this.remove(id);
      this.notice(conversation, `@${person.id} deleted scheduled work: ${this.line(row)}.`, person.id);
      this.ctx.hub.scheduledChanged(conversation);
      return { deleted: id };
    }
    if (action === "pause") {
      if (row.paused_at !== null) throw new HttpError(409, "It is paused already");
      this.db.query("UPDATE scheduled_tasks SET paused_at = ?2, paused_by = ?3 WHERE id = ?1").run(id, now, person.id);
      this.notice(conversation, `@${person.id} paused scheduled work: ${this.line(row)}.`, person.id);
    } else if (action === "resume") {
      if (row.paused_at === null) throw new HttpError(409, "It is not paused");
      if (!this.ctx.extensions) throw new HttpError(503, "The task extension is not configured");
      // From now on: what fell due while it was paused is not run.
      this.db
        .query("UPDATE scheduled_tasks SET paused_at = NULL, paused_by = NULL, owner = ?2, next_due_at = ?3, updated_at = ?4, updated_by = ?2 WHERE id = ?1")
        .run(id, person.id, this.nextDue(id, row.days, row.minute, row.time_zone, now), now);
      this.notice(conversation, `@${person.id} resumed scheduled work: ${this.line(row)}.${owner}`, person.id);
    } else {
      const fields = this.fields(body, conversation);
      this.db
        .query("UPDATE scheduled_tasks SET owner = ?2, assignee = ?3, text = ?4, days = ?5, minute = ?6, time_zone = ?7, next_due_at = ?8, updated_at = ?9, updated_by = ?2 WHERE id = ?1")
        .run(id, person.id, fields.assignee, fields.text, fields.days, fields.minute, fields.timeZone, this.nextDue(id, fields.days, fields.minute, fields.timeZone, now), now);
      this.notice(conversation, `@${person.id} changed scheduled work: ${this.line(this.row(id)!)}.${owner}`, person.id);
    }
    this.ctx.hub.scheduledChanged(conversation);
    return { scheduled: this.view(this.row(id)!) };
  }

  /** Posts every run that is due; one check at a time, so no run is posted twice. */
  async check(): Promise<void> {
    if (this.checking || this.stopped) return;
    this.checking = true;
    try {
      const due = this.db
        .query<{ id: number }, [number]>("SELECT id FROM scheduled_tasks WHERE paused_at IS NULL AND next_due_at <= ?1 ORDER BY next_due_at, id")
        .all(this.now());
      for (const { id } of due) {
        if (this.stopped) return;
        // Each read as it is now: while an earlier one awaited the Tasks service, a person may have changed this one,
        // and its old time must not be written back over the new one (Codex #35127).
        const row = this.row(id);
        if (!row || row.paused_at !== null || row.next_due_at > this.now()) continue;
        try {
          await this.run(row);
        } catch (error) {
          console.error(`[scheduled] #${id} failed:`, error);
        }
      }
    } finally {
      this.checking = false;
    }
  }

  /** Its run that is due now: posted, skipped (saying why, once in a row), or left to the next check (Tasks failed). */
  private async run(row: ScheduledRow): Promise<void> {
    const now = this.now();
    // Its latest due time, not the oldest one missed: a daily 02:00 back on Thursday at 05:00 after days down runs
    // Thursday's, 3 hours late, rather than skip Tuesday's as more than 12 hours late (Codex #35127).
    const due = lastRunAt(row.days, row.minute, row.time_zone, now);
    // Its next due time should this one be skipped (a posted run counts the day it is posted instead, below).
    const skipTo = nextRunAt(row.days, row.minute, row.time_zone, now);
    const when = formatWhen(due, row.time_zone, now);
    const conversation = this.ctx.db.getConversation(row.conversation_id);
    // Its conversation is gone: there is nowhere to post it again.
    if (!conversation) return this.remove(row.id);
    // Archived by a person, the conversation stays quiet (as for reminders); archived for being quiet, a run brings it back.
    if (conversation.archived && !conversation.archivedIdle) return this.skip(row, due, "archived", skipTo, conversation);
    // Runs are posted as their owner: one who left (or is no longer a person here) pauses it until a person resumes it.
    // An agent's own pauses when no person is left to see it (Codex #50581).
    if (!this.ownerIn(row, conversation)) {
      this.db.query("UPDATE scheduled_tasks SET paused_at = ?2, paused_by = ?3 WHERE id = ?1").run(row.id, now, SYSTEM_AGENT_ID);
      const why = isOwn(row) ? "No person is in this conversation any more to see it" : `Its runs are tasks from @${row.owner}, who is no longer in this conversation`;
      this.notice(conversation, `Paused scheduled work: ${this.line(row)}. ${why}; a person here can resume it and become its owner.`);
      this.ctx.hub.scheduledChanged(conversation);
      return;
    }
    if (now - due > MAX_LATE_MS) {
      return this.skip(row, due, "missed", skipTo, conversation, { text: `Skipped the ${when} run of ${this.line(row)}: Agent Hub was not running then, and it is more than 12 hours later now.` });
    }
    if (!this.agentIn(row, conversation)) {
      return this.skip(row, due, "left", skipTo, conversation, { text: `Skipped the ${when} run of ${this.line(row)}: @${row.assignee} is no longer in this conversation.` });
    }
    const last = this.db
      .query<RunRow, [number]>("SELECT * FROM scheduled_runs WHERE scheduled_id = ?1 AND outcome = 'posted' ORDER BY id DESC LIMIT 1")
      .get(row.id);
    const lastTask = last?.seq ? this.ctx.db.getMessage(last.seq) : null;
    if (lastTask && stillOpen(lastTask)) {
      return this.skip(row, due, "open", skipTo, conversation, { text: `Skipped the ${when} run: the last run #${lastTask.seq} is still open.`, replyTo: lastTask.seq });
    }
    if (isOwn(row)) {
      const kept = this.ownRunOpen(row.assignee);
      if (kept) {
        const text = `Skipped the ${when} run of ${this.line(row)}: @${row.assignee} has not finished a run of the work it deleted${kept.conversationId === conversation.id ? `, #${kept.seq}` : ""}.`;
        return this.skip(row, due, "open", skipTo, conversation, { text });
      }
      const { n } = this.db.query<{ n: number }, [string, number]>("SELECT COUNT(*) AS n FROM scheduled_own_runs WHERE agent = ?1 AND at > ?2").get(row.assignee, now - AGENT_DAY_MS)!;
      if (n >= AGENT_MAX) {
        return this.skip(row, due, "limit", skipTo, conversation, { text: `Skipped the ${when} run of ${this.line(row)}: @${row.assignee} had ${n} runs of its own scheduled work in the last 22 hours, the most an agent can have.` });
      }
    }
    const extensions = this.ctx.extensions;
    if (!extensions) return this.failed(row, "the task extension is not configured");
    let prepared: ScheduledTaskPost;
    try {
      prepared = await extensions.scheduledTask(isOwn(row) ? SYSTEM_AGENT_ID : row.owner, conversation, row.assignee);
    } catch (error) {
      return this.failed(row, error instanceof Error ? error.message : String(error));
    }
    // While the Tasks service answered, a person may have changed, paused or deleted it, taken its owner or its agent
    // out, or archived or deleted the conversation: then nothing is posted, and the next check takes it as it is then
    // (Codex #35127). Never the conversation as it was before the wait.
    const fresh = this.row(row.id);
    const here = this.ctx.db.getConversation(row.conversation_id);
    if (this.stopped || !fresh || !here || fresh.paused_at !== null || fresh.next_due_at !== row.next_due_at || fresh.updated_at !== row.updated_at) return;
    if ((here.archived && !here.archivedIdle) || !this.ownerIn(fresh, here) || !this.agentIn(fresh, here)) return;
    this.failing.delete(row.id);
    // When it is posted, after the wait: its local day is the run's (Codex #35179: a daily 23:00 posted at 01:00 the
    // day after, late, does not run again at 23:00 that day).
    const postedAt = this.now();
    const next = nextDueAfter(row.days, row.minute, row.time_zone, postedAt, postedAt);
    const late = postedAt - due > LATE_MS ? ` (late: was due ${when})` : "";
    const at = Date.now();
    // An agent gets nothing it wrote itself: its own scheduled work comes from @system, which says whose words they are.
    const own = isOwn(row);
    const from = own ? SYSTEM_AGENT_ID : row.owner;
    // The task, the next due time and the run's record together or not at all (Codex #35179: a task written alone, its
    // run not recorded, was posted again at the next start while still open); seen by anyone only once all are kept.
    const posted = this.db.transaction((): { message: Message; conversation: Conversation } | undefined => {
      if (here.archived) this.ctx.db.setArchived(here.id, false);
      const posting = this.ctx.db.getConversation(here.id);
      if (!posting) return undefined;
      const recipients = recipientsFor(this.ctx, posting, from).map((participant) => participant.id);
      const message = this.ctx.db.insertMessage({
        conversationId: posting.id,
        from,
        fromKind: own ? "agent" : "human",
        ...(own ? { systemSource: SCHEDULED_SYSTEM_SOURCE } : {}),
        text: `${own ? `${SCHEDULED_SYSTEM_SOURCE}> @${row.assignee} set this up for itself: ` : ""}${row.text}\n\n⏰ Scheduled run · ${scheduledWhen(row.days, row.minute, row.time_zone)}${late}`,
        files: [],
        createdAt: at,
        recipients,
        wake: recipients.filter((id) => prepared.wake.includes(id)),
        ext: prepared.ext,
        // An offline agent gets it when back, until the next run is due.
        expiresAt: at + Math.min(next - postedAt, MAX_HOLD_MS),
      });
      this.db.query("UPDATE scheduled_tasks SET next_due_at = ?2 WHERE id = ?1").run(row.id, next);
      this.record(row.id, due, postedAt, "posted", message.seq);
      if (own) {
        this.db.query("DELETE FROM scheduled_own_runs WHERE at < ?1").run(postedAt - AGENT_RUNS_KEPT_MS);
        this.db.query("INSERT INTO scheduled_own_runs (seq, agent, scheduled_id, at) VALUES (?1, ?2, ?3, ?4)").run(message.seq, row.assignee, row.id, postedAt);
      }
      return { message, conversation: posting };
    })();
    if (!posted) return;
    if (here.archived) this.ctx.hub.conversationsChanged();
    // Its owner's own pages do not alert on it: they did not just write it.
    this.ctx.hub.publishMessage(posted.message, posted.conversation, own ? undefined : row.owner);
    this.ctx.hub.scheduledChanged(posted.conversation);
    await extensions.posted(posted);
  }

  /** Its owner is a person, and a member: runs are posted as theirs. An agent's own needs any person there (agentIn looks for the agent). */
  private ownerIn(row: ScheduledRow, conversation: Conversation): boolean {
    return isOwn(row) ? this.personIn(conversation) : this.ctx.hub.isHuman(row.owner) && conversation.members.includes(row.owner);
  }

  private personIn(conversation: Conversation): boolean {
    return conversation.members.some((id) => this.ctx.hub.isHuman(id));
  }

  /** The task of a run of `agent`'s own work that is still open though that work is deleted: what replaced it waits for it. */
  private ownRunOpen(agent: string): Message | undefined {
    const runs = this.db
      .query<{ seq: number }, [string]>("SELECT seq FROM scheduled_own_runs WHERE agent = ?1 AND scheduled_id NOT IN (SELECT id FROM scheduled_tasks) ORDER BY seq DESC")
      .all(agent);
    for (const { seq } of runs) {
      const message = this.ctx.db.getMessage(seq);
      if (message && stillOpen(message)) return message;
    }
    return undefined;
  }

  /** Its agent is an agent, and a member: runs are its tasks. */
  private agentIn(row: ScheduledRow, conversation: Conversation): boolean {
    return this.ctx.hub.knownParticipant(row.assignee)?.kind === "agent" && conversation.members.includes(row.assignee);
  }

  /** Its next due time after `after`, never on the local day its last run was posted (one run a day). */
  private nextDue(id: number, days: number, minute: number, timeZone: string, after: number): number {
    const last = this.db
      .query<{ at: number }, [number]>("SELECT at FROM scheduled_runs WHERE scheduled_id = ?1 AND outcome = 'posted' ORDER BY id DESC LIMIT 1")
      .get(id);
    return nextDueAfter(days, minute, timeZone, after, last?.at);
  }

  /** It and what became of its runs, together. */
  private remove(id: number): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM scheduled_runs WHERE scheduled_id = ?1").run(id);
      this.db.query("DELETE FROM scheduled_tasks WHERE id = ?1").run(id);
    })();
    this.failing.delete(id);
  }

  /** Its run due at `due` is not posted; the next is due at `next`. One notice for a stretch of the same reason, not one a day. */
  private skip(row: ScheduledRow, due: number, outcome: ScheduledRun["outcome"], next: number, conversation: Conversation, notice?: { text: string; replyTo?: number }): void {
    const previous = this.db.query<RunRow, [number]>("SELECT * FROM scheduled_runs WHERE scheduled_id = ?1 ORDER BY id DESC LIMIT 1").get(row.id);
    this.db.query("UPDATE scheduled_tasks SET next_due_at = ?2 WHERE id = ?1").run(row.id, next);
    this.record(row.id, due, this.now(), outcome, notice?.replyTo ?? null);
    this.failing.delete(row.id);
    console.log(`[scheduled] #${row.id} (due ${formatWhen(due, row.time_zone)}) not posted: ${outcome}`);
    if (notice && previous?.outcome !== outcome) this.notice(conversation, notice.text, undefined, notice.replyTo);
    this.ctx.hub.scheduledChanged(conversation);
  }

  /** Tasks did not take the run (down, or starting again): the next check tries again, until it is 12 hours late. */
  private failed(row: ScheduledRow, why: string): void {
    if (this.failing.has(row.id)) return;
    this.failing.add(row.id);
    console.error(`[scheduled] #${row.id} not posted yet: ${why}; trying again at each check`);
  }

  private record(id: number, dueAt: number, at: number, outcome: ScheduledRun["outcome"], seq: number | null): void {
    this.db.query("INSERT INTO scheduled_runs (scheduled_id, due_at, at, outcome, seq) VALUES (?1, ?2, ?3, ?4, ?5)").run(id, dueAt, at, outcome, seq);
  }

  /** A `scheduled>` notice from @system in `conversation`, waking nobody; `actor`'s own pages do not alert on it. */
  private notice(conversation: Conversation, text: string, actor?: string, replyTo?: number): void {
    const recipients = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((participant) => participant.id);
    const at = Date.now();
    const message = this.ctx.db.insertMessage({
      conversationId: conversation.id,
      from: SYSTEM_AGENT_ID,
      fromKind: "agent",
      text: `${SCHEDULED_SYSTEM_SOURCE}> ${text}`,
      files: [],
      createdAt: at,
      recipients,
      ...(replyTo === undefined ? {} : { replyToSeq: replyTo }),
      wake: [],
      expiresAt: at + NOTICE_HOLD_MS,
      systemSource: SCHEDULED_SYSTEM_SOURCE,
    });
    this.ctx.hub.publishMessage(message, this.ctx.db.getConversation(conversation.id) ?? conversation, actor);
  }

  /** "Mon–Fri 02:00 (Europe/Istanbul) → @inkling: “Run the full test suite”" (its first line, shortened). */
  private line(row: ScheduledRow): string {
    const first = row.text.split("\n")[0]!.trim();
    const text = first.length > 80 ? `${first.slice(0, 79)}…` : first;
    return `${scheduledWhen(row.days, row.minute, row.time_zone)} → @${row.assignee}: “${text}”`;
  }

  private row(id: number): ScheduledRow | null {
    return this.db.query<ScheduledRow, [number]>("SELECT * FROM scheduled_tasks WHERE id = ?1").get(id);
  }

  private view(row: ScheduledRow): ScheduledTask {
    const runs = this.db
      .query<RunRow, [number, number]>("SELECT * FROM scheduled_runs WHERE scheduled_id = ?1 ORDER BY id DESC LIMIT ?2")
      .all(row.id, SCHEDULED_RUNS_SHOWN)
      .map((run): ScheduledRun => {
        const message = run.seq === null ? null : this.ctx.db.getMessage(run.seq);
        const state = message && !message.deletedAt ? taskOf(message)?.assignees[0]?.state : undefined;
        return { dueAt: run.due_at, at: run.at, outcome: run.outcome, ...(run.seq === null ? {} : { seq: run.seq }), ...(state ? { state } : {}) };
      });
    return {
      id: row.id,
      conversationId: row.conversation_id,
      owner: row.owner,
      assignee: row.assignee,
      text: row.text,
      days: [0, 1, 2, 3, 4, 5, 6].filter((d) => row.days & (1 << d)),
      time: clock(row.minute),
      timeZone: row.time_zone,
      when: scheduledWhen(row.days, row.minute, row.time_zone),
      ...(row.paused_at === null ? { nextAt: row.next_due_at } : { pausedAt: row.paused_at, ...(row.paused_by ? { pausedBy: row.paused_by } : {}) }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      runs,
    };
  }

  /** The writer of a request: a person signed in as themselves, or an agent with its token. */
  private writer(req: Request, body: Record<string, unknown>): ParticipantRecord {
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    this.ctx.checkWriter(req, writer);
    return writer;
  }

  /** An agent's own scheduled work (Can #50534): for nobody else, seen by a person, and not without end. */
  private allowOwn(agent: ParticipantRecord, assignee: string, conversation: Conversation): void {
    if (assignee !== agent.id) throw new HttpError(403, `An agent schedules work for itself only; ask a person to set it up for @${assignee}`);
    if (!this.personIn(conversation)) throw new HttpError(403, "No person is in this conversation to see it; set it up where one is");
    const { n } = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM scheduled_tasks WHERE owner = ?1").get(agent.id)!;
    if (n >= AGENT_MAX) throw new HttpError(409, `You have ${n} scheduled tasks already, the most an agent can have: delete one first`);
  }

  /** The conversation `writer` manages scheduled work of: they must be a member (everyone is in #all). */
  private memberOf(id: string, writer: ParticipantRecord): Conversation {
    const conversation = this.ctx.db.getConversation(id);
    if (!conversation) throw new HttpError(404, `Unknown conversation "${id}"`);
    if (conversation.kind !== "all" && !conversation.members.includes(writer.id)) throw new HttpError(403, `@${writer.id} is not in ${conversation.id}`);
    return conversation;
  }

  /** A request's agent, text, days, time and zone, checked. */
  private fields(body: Record<string, unknown>, conversation: Conversation): { assignee: string; text: string; days: number; minute: number; timeZone: string } {
    if (!this.ctx.extensions) throw new HttpError(503, "The task extension is not configured");
    if (conversation.kind === "all") throw new HttpError(400, "Scheduled work goes to a DM, group, room or project, not @all");
    if (typeof body.assignee !== "string") throw new HttpError(400, "assignee must be an agent's id");
    const named = body.assignee.trim().replace(/^@/, "").toLowerCase();
    const assignee = this.ctx.db.renamedTo(named) ?? named;
    const agent = this.ctx.hub.knownParticipant(assignee);
    if (!agent || agent.kind !== "agent" || agent.id === SYSTEM_AGENT_ID || !conversation.members.includes(agent.id)) {
      throw new HttpError(400, `@${assignee} is not an agent of this conversation`);
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new HttpError(400, "text must say what to do");
    if (text.length > MAX_TEXT_CHARS) throw new HttpError(400, `text is longer than ${MAX_TEXT_CHARS} characters`);
    const given = body.days;
    if (!Array.isArray(given) || given.length === 0 || !given.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      throw new HttpError(400, "days must be weekdays, 0 (Sunday) to 6 (Saturday), at least one");
    }
    const days = (given as number[]).reduce((mask, d) => mask | (1 << d), 0);
    const time = typeof body.time === "string" ? TIME.exec(body.time.trim()) : null;
    if (!time) throw new HttpError(400, 'time must be a time of day, "HH:MM" (e.g. "02:00")');
    // Left out, the Hub's own: an agent may not know where its people are.
    if (body.timeZone !== undefined && typeof body.timeZone !== "string") throw new HttpError(400, 'timeZone must be a time zone, e.g. "Europe/Istanbul"');
    let timeZone: string;
    try {
      timeZone = new Intl.DateTimeFormat("en-US", { timeZone: body.timeZone?.trim() }).resolvedOptions().timeZone;
    } catch {
      throw new HttpError(400, `Unknown time zone "${body.timeZone}"`);
    }
    return { assignee: agent.id, text, days, minute: Number(time[1]) * 60 + Number(time[2]), timeZone };
  }
}
