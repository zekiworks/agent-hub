// A coding tool's "may I run this?" relayed to a person (Ümit #33337, #33599; Codex #33748, #33749). The tool's
// PermissionRequest hook (agent-hub permission) posts the call here with the machine's agent token and waits; the Hub
// posts an approval in the agent's DM with the person, saying only that it asks to run something, and keeps what it
// asks apart: shown only to that person, signed in, and dropped once decided or expired. ✓ needs the request's id and
// counts only before the deadline (the Hub checks it when the decision is made, whatever the hook does); a request
// nobody decided in time expires, and its approval is withdrawn.
import { createHash, randomUUID } from "node:crypto";
import type { Message, PermissionDetail, PermissionRequestBody, PermissionRequestCreated, PermissionStatus } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { PERMISSION_GRACE_MS, TOO_LATE } from "./extension-runtime";
import type { PermissionRow } from "./db";
import { HttpError } from "./http";
import { writeMessageAs } from "./messages";

/** What a person may be asked to approve, at most: longer is never cut (an approval of unseen bytes), it is refused. */
export const MAX_COMMAND_BYTES = 8192;
const MIN_WAIT_MS = 1000;
const MAX_WAIT_MS = 600_000;
const SWEEP_MS = 1000;
/** A decision taken this long ago and not settled was interrupted (its two extension calls take at most 4 s). */
const STUCK_MS = 6000;
const NO_GRANT = "No permission was granted through Agent Hub.";
const HARNESSES = new Set(["codex", "qwen"]);
/** The approval's text: the sender and the place say who asks; what it asks is never in a message. */
const ASKS = "asks to run something. Open this approval in Agent Hub to see the exact command.";

export class Permissions {
  private sweeper?: ReturnType<typeof setInterval>;
  /** Requests being reconciled: one at a time each, whatever sweeps overlap (Codex #33762). */
  private readonly busy = new Set<string>();

  constructor(private readonly ctx: BusContext) {}

  start(): void {
    // Decisions the Hub stopped in the middle of settle from the approval as it stands (Codex #33752).
    void this.sweep(0);
    this.sweeper = setInterval(() => void this.sweep(STUCK_MS), SWEEP_MS);
    this.sweeper.unref?.();
  }

  stop(): void {
    clearInterval(this.sweeper);
  }

  /** POST /api/permissions: the hook's request; the approval is posted and the request kept, bound to it. */
  async create(req: Request, body: Record<string, unknown>): Promise<PermissionRequestCreated> {
    const reader = this.ctx.requireReader(req);
    if (reader.kind !== "agent") throw new HttpError(403, "A tool's request comes with its machine's agent token (agent-hub permission)");
    // Recovering a decision needs the Tasks service to look it up without making it (Codex #33763): an older one cannot.
    if (!this.ctx.extensions?.supports("operation-lookup")) throw new HttpError(503, "This Hub's Tasks service is too old to relay a tool's request");
    const value = body as Partial<PermissionRequestBody>;
    const text = (key: keyof PermissionRequestBody, max: number): string => {
      const field = value[key];
      if (typeof field !== "string" || !field.trim() || field.length > max) throw new HttpError(400, `${key} must be text up to ${max} characters`);
      return field;
    };
    const [path, to, tool, cwd, session, harness] = [text("path", 1000), text("to", 100), text("tool", 100), text("cwd", 4096), text("session", 200), text("harness", 20)];
    if (!/^[A-Za-z0-9_.:-]+$/.test(tool)) throw new HttpError(400, "tool must be a tool's name");
    if (!HARNESSES.has(harness)) throw new HttpError(400, `harness must be one of ${[...HARNESSES].join(", ")}`);
    const command = value.command;
    const commandOk = typeof command === "string" ? command.length > 0 : Array.isArray(command) && command.length > 0 && command.every((a) => typeof a === "string");
    if (!commandOk) throw new HttpError(400, "command must be a command line or a program and its arguments");
    const commandJson = JSON.stringify(command);
    if (Buffer.byteLength(commandJson) > MAX_COMMAND_BYTES) throw new HttpError(413, `the command is longer than ${MAX_COMMAND_BYTES} bytes: not sent, deny it`);
    const waitMs = value.waitMs;
    if (typeof waitMs !== "number" || !Number.isSafeInteger(waitMs) || waitMs < MIN_WAIT_MS || waitMs > MAX_WAIT_MS) {
      throw new HttpError(400, `waitMs must be ${MIN_WAIT_MS} to ${MAX_WAIT_MS} ms`);
    }
    const person = to.replace(/^@/, "").toLowerCase();
    if (!this.ctx.humans.includes(person) || this.ctx.hub.knownParticipant(person)?.kind !== "human") throw new HttpError(400, `@${person} is not a person on this Hub`);
    // Who asks: the agent of this machine, of this tool, whose folder is exactly the session's (Codex #33752: not where
    // the command runs, which the tool chooses, and not a guess among several).
    const candidates = this.ctx.db
      .listParticipants()
      .filter((p) => p.kind === "agent" && p.path === path && p.harness === harness && this.ctx.db.agentTokenHash(p.id) === reader.tokenHash);
    if (candidates.length === 0) throw new HttpError(403, `No ${harness} agent of this machine works in ${path}`);
    if (candidates.length > 1) throw new HttpError(409, `Several ${harness} agents of this machine work in ${path}: which one asks is not known`);
    const agent = candidates[0]!;
    const id = randomUUID();
    const now = Date.now();
    const digest = createHash("sha256").update(JSON.stringify([agent.id, session, person, harness, tool, command, cwd])).digest("hex");
    let seq = 0;
    // A one-to-one DM, never a room (Codex #33748); the approval is bound to the request before anyone can see it.
    await writeMessageAs(
      this.ctx,
      req,
      { from: agent.id, to: `@${person}`, text: ASKS, task: { type: "approval", assignees: [person] }, wake: [] },
      (message: Message) => {
        if (message.task?.type !== "approval" || message.task.assignees.length !== 1 || message.task.assignees[0]?.id !== person) {
          throw new HttpError(502, "the task extension did not make the approval for that person");
        }
        seq = message.seq;
        this.ctx.db.addPermissionRequest({
          id,
          seq,
          agent: agent.id,
          token_hash: reader.tokenHash,
          session,
          harness,
          assignee: person,
          tool,
          command_json: commandJson,
          cwd,
          digest,
          created_at: now,
          expires_at: now + waitMs,
        });
      }
    );
    return { id, seq, expiresAt: now + waitMs };
  }

  /** The request `id` as its own hook (the same token) may see it: its state, never what it asked. */
  private own(req: Request, id: string): PermissionRow {
    const reader = this.ctx.requireReader(req);
    const row = this.ctx.db.permissionRequest(id);
    if (!row || reader.kind !== "agent" || reader.tokenHash !== row.token_hash) throw new HttpError(404, "Unknown request");
    return row;
  }

  /** GET /api/permissions/:id/status: what the hook waits for; past its deadline a pending request expires here. */
  async status(req: Request, id: string): Promise<PermissionStatus> {
    let row = this.own(req, id);
    if (row.state === "pending" && row.expires_at <= Date.now()) {
      await this.expire(row);
      row = this.ctx.db.permissionRequest(id) ?? row;
    }
    return { id: row.id, state: row.state, ...(row.decided_by ? { by: row.decided_by } : {}) };
  }

  /** POST /api/permissions/:id/withdraw: the hook gives up (its deadline, the tool cancelled); its approval goes too. */
  async withdraw(req: Request, id: string): Promise<PermissionStatus> {
    const row = this.own(req, id);
    // Terminal, also while a decision is being taken: that decision then ends as too late (Codex #33762).
    if (this.ctx.db.settlePermission(id, "withdrawn", ["pending", "deciding"], null, Date.now())) await this.tryClose(row, `The tool stopped waiting. ${NO_GRANT}`);
    const now = this.ctx.db.permissionRequest(id) ?? row;
    return { id: now.id, state: now.state, ...(now.decided_by ? { by: now.decided_by } : {}) };
  }

  /** GET /api/permissions?task=SEQ: what an approval asks, to the person asked, signed in; nobody else, no agent. */
  detail(req: Request, seq: number): PermissionDetail {
    const person = this.ctx.requireHuman(req);
    const row = this.ctx.db.permissionRequestOf(seq);
    if (!row || row.assignee !== person) throw new HttpError(404, "No request of yours here");
    // Only while it can still be decided: never past its deadline, whatever the extension (Codex #33762).
    const open = row.command_json !== null && (row.state === "pending" || row.state === "deciding") && Date.now() < row.expires_at;
    return {
      id: row.id,
      seq: row.seq,
      agent: row.agent,
      harness: row.harness,
      tool: row.tool,
      ...(open ? { command: JSON.parse(row.command_json!) as string | string[], cwd: row.cwd ?? "" } : {}),
      expiresAt: row.expires_at,
      state: row.state,
    };
  }

  /** The request bound to approval `seq`, if it is one. */
  forTask(seq: number): PermissionRow | undefined {
    return this.ctx.db.permissionRequestOf(seq);
  }

  private async expire(row: PermissionRow): Promise<void> {
    if (this.ctx.db.settlePermission(row.id, "expired", ["pending"], null, Date.now())) await this.tryClose(row, `Nobody decided in time. ${NO_GRANT}`);
  }

  /**
   * Each second: requests nobody decided in time, though their hook is gone (killed, disconnected), expire; decisions
   * still unsettled past the deadline expire whatever the extension (what they asked dropped; Codex #33762); decisions
   * interrupted earlier (taken more than `stuck` ms ago) are looked up; approvals of ended requests are brought in line.
   */
  private async sweep(stuck: number): Promise<void> {
    const now = Date.now();
    this.ctx.db.expireDeciding(now, PERMISSION_GRACE_MS);
    for (const row of this.ctx.db.decidingPermissions(now - stuck)) await this.once(row, () => this.reconcile(row));
    for (const row of this.ctx.db.expiredPermissions(now)) await this.expire(row);
    for (const row of this.ctx.db.uncancelledPermissions()) await this.once(row, () => this.closeApproval(row, `Nobody decided in time. ${NO_GRANT}`));
  }

  private async once(row: PermissionRow, work: () => Promise<void>): Promise<void> {
    if (this.busy.has(row.id)) return;
    this.busy.add(row.id);
    try {
      await work();
    } catch (error) {
      console.error(`[permissions] ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.busy.delete(row.id);
    }
  }

  /**
   * An interrupted decision (the Hub stopped, or both of the extension's answers were lost): looked up in the
   * extension, never made again (Codex #33758, #33762). Made: it ends now, allowed only while the hook still looks (the
   * time checked after the lookup, in the same step that ends it), and the approval shows it once. Not made: pending
   * again before the deadline. The extension unable to say: asked again next time (the deadline still ends it).
   */
  private async reconcile(row: PermissionRow): Promise<void> {
    const action = row.claim_action === "done" || row.claim_action === "reject" ? row.claim_action : undefined;
    const extensions = this.ctx.extensions;
    if (!action || !extensions) {
      this.ctx.db.releasePermission(row.id);
      return;
    }
    const answer = await extensions.lookupDecision(row.seq, action, `permission ${row.id}`);
    if (answer === null) {
      if (Date.now() < row.expires_at) this.ctx.db.releasePermission(row.id);
      return;
    }
    const ended = this.ctx.db.settleDecision(row.id, action, row.assignee, row.decided_at ?? Date.now(), Date.now(), PERMISSION_GRACE_MS);
    if (ended === undefined) return;
    extensions.applyAnswer(row.seq, answer, row.assignee, ended === "allowed" || ended === "denied" ? undefined : TOO_LATE);
    this.ctx.db.markPermissionCancelled(row.id);
  }

  /**
   * The approval of a request that ended without a decision it published (expired, withdrawn): a decision the
   * extension made meanwhile is shown, as too late; else the approval is withdrawn (its own op). Tried again each
   * sweep until the extension answers.
   */
  private async closeApproval(row: PermissionRow, reason: string): Promise<void> {
    const assignee = this.ctx.db.getMessage(row.seq)?.task?.assignees.find((a) => a.id === row.assignee);
    if (assignee && assignee.state !== "open" && assignee.state !== "accepted") {
      this.ctx.db.markPermissionCancelled(row.id);
      return;
    }
    const action = row.claim_action === "done" || row.claim_action === "reject" ? row.claim_action : undefined;
    if (action && this.ctx.extensions) {
      const answer = await this.ctx.extensions.lookupDecision(row.seq, action, `permission ${row.id}`);
      if (answer) {
        this.ctx.extensions.applyAnswer(row.seq, answer, row.assignee, action === "done" ? TOO_LATE : undefined);
        this.ctx.db.markPermissionCancelled(row.id);
        return;
      }
    }
    await this.cancelApproval(row, reason);
  }

  /** closeApproval now if it can; else the next sweep's (an answer to the hook never waits on the extension). */
  private async tryClose(row: PermissionRow, reason: string): Promise<void> {
    await this.once(row, () => this.closeApproval(row, reason));
  }

  /** Withdraws the approval as its agent (its own op: a lost answer is given back, not refused). */
  private async cancelApproval(row: PermissionRow, reason: string): Promise<void> {
    await this.ctx.extensions?.cancelAs(row.seq, row.agent, reason, `permission-cancel ${row.id}`);
    this.ctx.db.markPermissionCancelled(row.id);
  }
}
