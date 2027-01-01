// Generic command/action bridge for HTTP extensions. The bus owns identity, access, messages and live delivery;
// extensions own their rules and return small annotations the bus stores on messages.
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type {
  ApprovalEvidence,
  ApprovalEvidenceStatus,
  BugLinkKind,
  BugReviewResponse,
  CommitReview,
  ReviewStanding,
  BugCommitResponse,
  BugsResponse,
  Conversation,
  ExtensionAnnotation,
  ExtensionCommand,
  ExtensionCommandResponse,
  Message,
  PostMessageResponse,
  Task,
  TasksResponse,
} from "@agent-bus/protocol";
import { BUG_LINK_KINDS, SYSTEM_AGENT_ID, bugLinks, etaWords, taskOf } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import type { ParticipantRecord, PermissionRow, StoredReview } from "./db";
import { mayRead, type Reader } from "./conversations";
import { HttpError } from "./http";
import { peopleOnBug, recipientsFor } from "./messages";
import { noticeHeld, owe, spendWakes, type Spent } from "./wake-budget";

const PROPOSAL_MS = 10 * 60_000;
const REQUEST_MS = 30_000;
/** The extension's answer to a relayed request's decision, at most: well inside the hook's margin after the deadline. */
const PERMISSION_CALL_MS = 2000;
/**
 * How long after a relayed request's deadline its hook surely still looks for a ✓: its drain (4 s) less the longest
 * request time it accepts (1.5 s) and a margin. A ✓ that ends later is never recorded as allowed (#33761, #33762).
 */
export const PERMISSION_GRACE_MS = 2000;
export const TOO_LATE = "This came too late: the tool had been told no. No permission was granted through Agent Hub.";
/** @system's question on an open bug quiet for a while (Can #34378) or past its ETA (Can #34883). */
const BUG_ASK = "Can we mark this as fixed?";
const BUG_NUDGE = `task> ${BUG_ASK} If it needs longer, set an ETA (up to 30 days).`;
const bugOverdue = (eta: number): string => `task> Its ETA (${etaWords(eta)}) has passed. ${BUG_ASK} If it needs longer, set a new ETA.`;
/**
 * No bug's number: the lock every link change and every catching up with them takes (Codex #35452), first, as bugs' locks
 * are taken in order of their numbers. So link steps are applied one answer at a time, never an older answer after a newer.
 */
const LINKS = 0;
/** How many times a link change is tried, each under the locks of more bugs (Codex #35452), before it is given up. */
const LINK_ROUNDS = 5;

interface ManifestCommand {
  name: string;
  help: string;
  usage: string;
}

interface ExtensionManifest {
  v: number;
  name: string;
  commands: ManifestCommand[];
  /** Its kinds of message's first instructions for agents ({n}: the message's number), until people set their own. */
  instructions?: Record<string, string>;
  /** What it does beyond the protocol ("operation-lookup": POST /operations/lookup). */
  features?: string[];
}

interface CommandPost {
  text: string;
  annotation: ExtensionAnnotation;
  wake?: string[];
}

interface CommandAnswer {
  post: CommandPost;
}

/** A scheduled run's task as the extension made it (scheduled.ts): its annotation, and whom it wakes. */
export interface ScheduledTaskPost {
  ext: Record<string, ExtensionAnnotation>;
  wake: string[];
}

export interface ActionAnswer {
  annotation: ExtensionAnnotation;
  /** `verify`: whom a bug's Fixed asks to check it, woken even in a bulk change (Can #34365, #38410). */
  notice?: { text: string; wake?: string[]; verify?: string[] };
}

/**
 * Link steps the Hub has not applied (task-ext `linkSteps`; Codex #35452): every step newer than its mark, oldest first,
 * and every bug they touched as it is now; from another store than the one it applied steps of, no steps and every bug.
 * `bugs` of a step: every bug its change touched; null of a step an earlier build of Tasks kept, which cannot be checked
 * (Codex #35507). `messages`: which message each bug named is there (Codex #35488).
 */
interface LinkSteps {
  generation: string;
  latest: number;
  steps: Array<{ id: number; seq: number; by: string; text: string; bugs: number[] | null }>;
  bugs: Array<{ seq: number; annotation: ExtensionAnnotation }>;
  messages: Record<string, BugMessage>;
}

/** What makes a bug that very message (Codex #34587, #35488): its id, writer and time, none of which a move changes. */
interface BugMessage {
  id: string;
  author: string;
  createdAt: number;
}

interface Proposal extends CommandPost {
  id: string;
  extension: string;
  caller: string;
  conversationId: string;
  expiresAt: number;
}

export function secretAt(file: string): string {
  if (!existsSync(file)) {
    try {
      writeFileSync(file, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
    } catch (error) {
      if (!existsSync(file)) throw error;
    }
  }
  chmodSync(file, 0o600);
  const secret = readFileSync(file, "utf8").trim();
  if (secret.length < 32) throw new Error(`${file} must contain at least 32 characters`);
  return secret;
}

/** One configured HTTP extension. The first implementation configures `task`; the transport is extension-neutral. */
const STANDING_NOTE: Record<ReviewStanding, string> = {
  person: "a person",
  "other-machine": "another machine",
  "shared-credential": "same machine credential, not independent",
  requester: "the requester, not counted",
};

/** A list of participant ids in a request's field `key`, if given (a bug's collaborators and sign-offs, Can #38410). */
function idsGiven(key: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100 || !value.every((id) => typeof id === "string" && id.length <= 80)) {
    throw new HttpError(400, `${key} must be a list of participant ids`);
  }
  return value as string[];
}

/** A verdict in a decision notice: "✕ @owl (another machine)". */
function reviewSummary(review: CommitReview): string {
  return `${review.verdict === "approved" ? "✓" : "✕"} @${review.by} (${STANDING_NOTE[review.standing]})`;
}

/**
 * `held` with the links to other bugs of `drawn` (Codex #35452): the only part of a bug a link step changes, so the only
 * part taken from the Tasks service; set as it sets them, so both keep the same data. Only links to bugs that are the
 * same messages here as there (`same`; Codex #35488): of a number Tasks has as another message (`foreign`), the Hub
 * keeps its own.
 */
function withLinks(held: ExtensionAnnotation, drawn: ExtensionAnnotation, same: (n: number) => boolean, foreign: (n: number) => boolean): ExtensionAnnotation {
  const task = structuredClone(held.data) as Task;
  const bug = bugLinks(task.bug!);
  const links = bugLinks({ ...(drawn.data as Task).bug! });
  bug.related = [...links.related.filter(same), ...bug.related.filter(foreign)].sort((a, b) => a - b);
  bug.parts = [...links.parts.filter(same), ...bug.parts.filter(foreign)].sort((a, b) => a - b);
  bug.blocks = [...links.blocks.filter(same), ...bug.blocks.filter(foreign)].sort((a, b) => a - b);
  bug.blockedBy = [...links.blockedBy.filter(same), ...bug.blockedBy.filter(foreign)].sort((a, b) => a - b);
  const partOf = links.partOf !== undefined && same(links.partOf) ? links.partOf : bug.partOf !== undefined && foreign(bug.partOf) ? bug.partOf : undefined;
  if (partOf === undefined) delete bug.partOf;
  else bug.partOf = partOf;
  return { ...held, data: task };
}

export class ExtensionRuntime {
  private manifest: ExtensionManifest | undefined;
  private readonly proposals = new Map<string, Proposal>();
  private readonly secret: string;
  private readonly pendingEvents = new Map<number, { message: Message; conversation: Conversation; annotation: ExtensionAnnotation }>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly ctx: BusContext,
    private readonly name: string,
    private readonly url: string,
    secretFile: string,
    /** Started by the Hub (`serve --tasks`): false while it is being started again. */
    private readonly ready?: () => boolean
  ) {
    this.secret = secretAt(secretFile);
  }

  async start(): Promise<void> {
    await this.loadManifest();
    // Replaying is idempotent. It seeds a new extension database and completes the built-in-task migration.
    for (const message of this.ctx.db.extensionMessages(this.name)) {
      const conversation = this.ctx.db.getConversation(message.conversationId);
      const annotation = message.ext?.[this.name];
      if (conversation && annotation) await this.event("posted", message, conversation, annotation);
    }
    // Link changes whose answers were lost before the Hub stopped (Codex #35452), applied now. A Tasks service without
    // link steps (an older one) has none.
    try {
      await this.inLine([], async () => true);
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    }
    await this.takeAnnotations();
  }

  /**
   * Who may do what on each bug, as the extension draws it now (Codex #34523, #34547): a bug filed before an upgrade
   * (its verifier, Can #34365) gets the new capabilities at once. Only that: for a message that is a bug on the Hub, the
   * same message in both (writer, conversation, time), whose task data is the same in both (nothing happened to it
   * meanwhile), under the bug's lock, the Hub's `allowed`
   * and label become the extension's; its state is never taken from there. An extension without the query (an older
   * one) leaves them as they are.
   */
  private async takeAnnotations(): Promise<void> {
    let fresh: Record<string, { annotation: ExtensionAnnotation; author: string; conversationId: string; createdAt: number }>;
    try {
      fresh = (await this.call<{ annotations: typeof fresh }>("/queries/annotations", { v: 1, kind: "bug" })).annotations;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return;
      throw error;
    }
    for (const [key, { annotation: drawn, author, conversationId, createdAt }] of Object.entries(fresh)) {
      const seq = Number(key);
      await this.withBugLock(seq, async () => {
        const message = this.ctx.db.getMessage(seq);
        const held = message?.ext?.[this.name];
        if (!message || message.deletedAt || !held || taskOf(message)?.type !== "bug") return;
        // That very message: its writer (who the capabilities name), conversation and time (Codex #34587).
        if (message.from !== author || message.conversationId !== conversationId || message.createdAt !== createdAt) return;
        // As data, not as text: what an upgrade filled in (`collaborators`, Can #38410) may stand in another order in each.
        if (!Bun.deepEquals(held.data, drawn.data)) return;
        if (JSON.stringify(held.allowed) === JSON.stringify(drawn.allowed) && held.label === drawn.label) return;
        const changed = this.ctx.db.setExtension(seq, this.name, { ...held, allowed: drawn.allowed, label: drawn.label });
        const conversation = this.ctx.db.getConversation(message.conversationId);
        if (changed && conversation) this.ctx.hub.messageChanged(changed, conversation);
      });
    }
  }

  async commands(): Promise<ExtensionCommand[]> {
    const manifest = this.manifest ?? (await this.loadManifest());
    return manifest.commands.map((command) => ({ extension: manifest.name, ...command }));
  }

  /** Runs a person's slash command. It returns a proposal; it does not post. */
  async command(req: Request, person: string, body: Record<string, unknown>): Promise<ExtensionCommandResponse> {
    if (body.from !== person) throw new HttpError(403, `Signed in as @${person}, not @${String(body.from ?? "")}`);
    const conversationId = typeof body.conversationId === "string" ? body.conversationId : "";
    const conversation = this.ctx.db.getConversation(conversationId);
    if (!conversation || !mayRead(this.ctx, conversation, { id: person, kind: "human" })) {
      throw new HttpError(404, `Unknown conversation "${conversationId}"`);
    }
    const command = typeof body.command === "string" ? body.command : "";
    const manifest = this.manifest ?? (await this.loadManifest());
    if (!manifest.commands.some((entry) => entry.name === command)) throw new HttpError(404, `Unknown /${command} command`);
    const raw = typeof body.raw === "string" ? body.raw.trim() : "";
    const answer = await this.call<CommandAnswer>(`/commands/${encodeURIComponent(command)}`, {
      v: 1,
      caller: { id: person, kind: "person", verified: true },
      conversation,
      raw,
    });
    return this.keepProposal(manifest.name, person, conversation, answer.post);
  }

  /**
   * Creates a task from the message-bus API's `task` field and posts it at once: agents' tasks, and bugs from the
   * website's bug form or an agent (`{type: "bug", assignees?, collaborators?, verifier?, signoffs?, reporter?, priority?,
   * title?}`; Can #31580). A bug's title is returned for its thread: the given one, else the description's first line;
   * `notifies`: the people it names as collaborators, told of it as of a mention.
   */
  async agentTask(
    writer: ParticipantRecord,
    conversation: Conversation,
    text: string,
    given: unknown
  ): Promise<{ text: string; ext: Record<string, ExtensionAnnotation>; wake: string[]; title?: string; generated?: boolean; titleOnly?: true; notifies?: string[] }> {
    if (!given || typeof given !== "object" || Array.isArray(given)) throw new HttpError(400, "task must be {type?, assignees?}");
    const value = given as { type?: unknown; assignees?: unknown; collaborators?: unknown; priority?: unknown; verifier?: unknown; signoffs?: unknown; reporter?: unknown; title?: unknown; titleBy?: unknown; titleOnly?: unknown; evidence?: unknown };
    const taskType = value.type === undefined ? "task" : value.type;
    if (taskType !== "task" && taskType !== "approval" && taskType !== "bug") throw new HttpError(400, "task type must be task, approval or bug");
    const assignees = value.assignees;
    if (assignees !== undefined && (!Array.isArray(assignees) || !assignees.every((id) => typeof id === "string"))) {
      throw new HttpError(400, "task assignees must be participant ids");
    }
    if (value.evidence !== undefined && taskType !== "approval") throw new HttpError(400, "evidence goes with an approval");
    if (taskType === "bug") {
      if (value.title !== undefined && (typeof value.title !== "string" || value.title.length > 200)) throw new HttpError(400, "title must be text up to 200 characters");
      // "model": the bug form's generated title, kept as a draft its assignee may replace (Can #32051, #32056).
      if (value.titleBy !== undefined && (value.titleBy !== "model" || value.title === undefined)) throw new HttpError(400, 'titleBy is "model", with a title');
      // The bug form's, filed without a description: its text is the title, which asks nobody anything (Codex #46866).
      if (value.titleOnly !== undefined && (value.titleOnly !== true || value.title === undefined)) throw new HttpError(400, "titleOnly is true, with a title");
      if (value.verifier !== undefined && (typeof value.verifier !== "string" || value.verifier.length > 80)) throw new HttpError(400, "verifier must be a participant id");
      // Who is told of its assignee's comments (Can #35929): its writer unless it names a member it is filed for.
      if (value.reporter !== undefined && (typeof value.reporter !== "string" || value.reporter.length > 80)) throw new HttpError(400, "reporter must be a participant id");
      // Who helps, and whose OK on the fix is wanted (Can #38410).
      const [collaborators, signoffs] = [idsGiven("collaborators", value.collaborators), idsGiven("signoffs", value.signoffs)];
      const answer = await this.call<CommandAnswer>("/commands/task", {
        v: 1,
        caller: { id: writer.id, kind: writer.kind === "human" ? "person" : "agent" },
        conversation,
        raw: text,
        taskType,
        assignees: assignees ?? [],
        ...(value.priority === undefined ? {} : { priority: value.priority }),
        ...(value.verifier ? { verifier: value.verifier } : {}),
        ...(value.reporter ? { reporter: value.reporter } : {}),
        ...(collaborators ? { collaborators } : {}),
        ...(signoffs ? { signoffs } : {}),
      });
      const kept = (answer.post.annotation.data as Task).bug;
      if ((collaborators?.length && !kept?.collaborators) || (signoffs?.length && !kept?.signoffs)) {
        throw new HttpError(502, `${this.name} did not keep the bug's collaborators or sign-offs (not restarted since the upgrade?); nothing was sent`);
      }
      const notifies = (kept?.collaborators ?? []).filter((id) => id !== writer.id && this.ctx.hub.isHuman(id));
      const firstLine = text.trim().split("\n")[0]!.replace(/^#+\s*/, "").trim();
      const title = ((value.title as string | undefined)?.trim() || (firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine)).trim();
      return {
        text: answer.post.text,
        ext: { [this.name]: answer.post.annotation },
        wake: answer.post.wake ?? [],
        title,
        ...(value.titleBy === "model" ? { generated: true } : {}),
        ...(value.titleOnly ? { titleOnly: true as const } : {}),
        ...(notifies.length > 0 ? { notifies } : {}),
      };
    }
    // Neither given nor @mentioned first: in a DM, its other member (the message-bus tool's documented default).
    const named =
      (assignees as string[] | undefined) ??
      (conversation.kind === "dm" && !text.trimStart().startsWith("@") ? conversation.members.filter((id) => id !== writer.id) : undefined);
    const raw = `${named?.map((id) => `@${id.replace(/^@/, "")}`).join(" ") ?? ""} ${text}`.trim();
    const evidence = value.evidence === undefined ? undefined : this.evidenceFor(value.evidence, writer, conversation);
    const answer = await this.call<CommandAnswer>("/commands/task", {
      v: 1,
      caller: { id: writer.id, kind: "agent" },
      conversation,
      raw,
      taskType,
      ...(evidence ? { evidence } : {}),
    });
    // An approval tied to a commit only as the extension keeps it: an older one that drops the evidence would make it a
    // plain approval, decided without its binding (Codex #33431). Nothing is sent then.
    const kept = answer.post.annotation.data as Partial<Task> | undefined;
    if (evidence && (kept?.type !== "approval" || JSON.stringify(kept.evidence) !== JSON.stringify(evidence))) {
      throw new HttpError(502, `${this.name} did not keep the approval's evidence (an older version?); nothing was sent`);
    }
    // Checked on the extension's answer: its assignees come from `assignees` and from the text's leading @mentions.
    const assigned = kept?.assignees ?? [];
    if (taskType === "approval" && assigned.some((assignee) => !this.ctx.humans.includes(assignee.id))) {
      throw new HttpError(400, "approvals may be assigned only to people");
    }
    return { text: answer.post.text, ext: { [this.name]: answer.post.annotation }, wake: answer.post.wake ?? [] };
  }

  /**
   * A scheduled run's task (scheduled.ts; Ümit #33323): a plain task for `assignee` by `owner`, the person who set it
   * up (@system for what an agent set up for itself, Can #50534), made as their /task makes one (not from a signed-in session: the Hub posts it at its time). Only the assignee
   * is given to the extension, never the person's text, whose own leading @mentions would add assignees; the Hub posts
   * the text as written.
   */
  async scheduledTask(owner: string, conversation: Conversation, assignee: string): Promise<ScheduledTaskPost> {
    const answer = await this.call<CommandAnswer>("/commands/task", {
      v: 1,
      caller: owner === SYSTEM_AGENT_ID ? { id: owner, kind: "agent" } : { id: owner, kind: "person", verified: false },
      conversation,
      raw: `@${assignee} Scheduled run`,
      taskType: "task",
    });
    return { ext: { [this.name]: answer.post.annotation }, wake: answer.post.wake ?? [] };
  }

  /**
   * The evidence of an approval tied to a commit (Ümit #33337, Codex #33424), checked: its bug is a bug of this
   * conversation, and its commit, by its full hash in exactly that repository, was reported to the bug and is the
   * newest reported there. Malformed: 400, never an approval without it. Not reported yet, or since superseded: 409.
   */
  private evidenceFor(given: unknown, writer: ParticipantRecord, conversation: Conversation): ApprovalEvidence {
    const bad = (why: string): never => {
      throw new HttpError(400, `evidence: ${why}`);
    };
    if (!given || typeof given !== "object" || Array.isArray(given)) bad("give {bug, repo, commit, tests?}");
    const value = given as Record<string, unknown>;
    const extra = Object.keys(value).filter((key) => !["bug", "repo", "commit", "tests"].includes(key));
    if (extra.length > 0) bad(`unknown ${extra.join(", ")}`);
    const bug = value.bug;
    if (typeof bug !== "number" || !Number.isSafeInteger(bug) || bug < 1) bad("bug must be a bug's number");
    const repo = value.repo;
    if (typeof repo !== "string" || !repo.trim() || repo.length > 200) bad("repo must be the repository, as the commit hook names it");
    const commit = value.commit;
    if (typeof commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) bad("commit must be the full hash (40 or 64 hex digits)");
    let tests: ApprovalEvidence["tests"];
    if (value.tests !== undefined) {
      const t = value.tests as Record<string, unknown> | null;
      const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
      if (!t || typeof t !== "object" || typeof t.command !== "string" || !t.command.trim() || t.command.length > 500 || !count(t.passed) || !count(t.failed)) {
        bad("tests must be {command, passed, failed}");
      }
      tests = { command: (t!.command as string).trim(), passed: t!.passed as number, failed: t!.failed as number };
    }
    const bugMessage = this.ctx.db.getMessage(bug as number);
    if (!bugMessage || bugMessage.deletedAt || bugMessage.task?.type !== "bug" || bugMessage.conversationId !== conversation.id) {
      throw new HttpError(400, `evidence: #${bug} is no bug of this conversation`);
    }
    const receipt = this.ctx.db.bugCommitReceipt(bug as number, (repo as string).trim(), commit as string);
    if (!receipt) {
      throw new HttpError(409, `${commit} of ${repo} is not reported to bug #${bug} yet: commit with BUG=${bug} (or FIXES=${bug}) and the agent-hub hook, then ask`);
    }
    const latest = this.ctx.db.latestBugCommit(bug as number, receipt.repo);
    if (latest && latest.sha !== receipt.sha) {
      throw new HttpError(409, `A newer commit of ${receipt.repo} was reported to bug #${bug} since ${receipt.sha.slice(0, 12)}: ${latest.sha}. Ask for that one.`);
    }
    return { bug: bug as number, repo: receipt.repo, commit: receipt.sha, receipt, ...(tests ? { tests } : {}), reportedBy: writer.id };
  }

  /** Runs `work` alone among the receipts and decisions of bug `bug` (a commit's receipt cannot land mid-decision). */
  private async withBugLock<T>(bug: number, work: () => Promise<T>): Promise<T> {
    const before = this.bugLocks.get(bug) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chain = before.then(() => mine);
    this.bugLocks.set(bug, chain);
    await before;
    try {
      return await work();
    } finally {
      release();
      if (this.bugLocks.get(bug) === chain) this.bugLocks.delete(bug);
    }
  }

  private readonly bugLocks = new Map<number, Promise<void>>();
  /** Numbers a store of the Tasks service (by its generation) has as other messages than here, logged once (Codex #35488). */
  private readonly foreignBugs = new Set<string>();

  /** `withBugLock` over several bugs at once, taken in order of their numbers so two such never wait on each other. */
  private async withBugLocks<T>(bugs: number[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = [...new Set(bugs)].sort((a, b) => a - b);
    if (first === undefined) return work();
    return this.withBugLock(first, () => this.withBugLocks(rest, work));
  }

  /**
   * Runs `work` once the Hub's copies of bugs' links are the Tasks service's (Codex #35452): under the locks of `bugs`
   * and of every bug touched by the link steps it has not applied (an answer lost, a Hub stopped meanwhile), those are
   * applied first, so `work` decides on bugs as they are. `work` may need more bugs locked, or find a step made on one
   * not locked: it adds them to `locked` and gives undefined, and all of it is done again under every lock.
   */
  private async inLine<T>(bugs: number[], work: (locked: Set<number>) => Promise<T | undefined>): Promise<T> {
    const locked = new Set([LINKS, ...bugs]);
    for (let round = 0; round < LINK_ROUNDS; round++) {
      const done = await this.withBugLocks([...locked], async () => {
        const pending = await this.call<LinkSteps>("/queries/link-steps", { v: 1, ...this.linkMark() });
        return this.applyLinks(pending, locked) ? work(locked) : undefined;
      });
      if (done !== undefined) return done;
    }
    throw new HttpError(503, "Links between bugs kept changing meanwhile; try again in a moment");
  }

  /** The newest link step the Hub has applied, as the Tasks service is told it (Codex #35452). */
  private linkMark(): { after?: number; generation?: string } {
    const mark = this.ctx.db.bugLinkMark();
    return mark ? { after: mark.step, generation: mark.generation } : {};
  }

  /**
   * Applies the link steps of `answer` the Hub has not applied (Codex #35452) when every bug they change is in `locked`
   * (true); else adds those to `locked` and applies nothing (false). Each bug's links become the Tasks service's (only
   * those: its other fields stay the Hub's); then each step's line is posted in its bug's thread, oldest first, waking
   * nobody (none on a deleted bug), in one transaction with the mark, so it is posted once. An answer from another store
   * than the one the Hub applied steps of (made again from nothing, or a copy from before) has no steps: every bug's
   * links are taken as they are there, none of its lines posted, and its steps are applied from its newest on. Only of
   * bugs that are the same messages here as there (Codex #35488): a store of another Hub numbers other bugs alike. A
   * bug's links whose bug or any bug they name is another message here are not taken, nor a step any of whose change's
   * bugs is (none of its lines posted); each such number is logged once. A step kept by an earlier build of Tasks, which
   * named no bugs of its change, cannot be checked so: it is not posted either, and logged (Codex #35507). A bug deleted
   * for good with its project, that very message (`deletedBug`; Codex #35525), is no other message: links to it are taken
   * as Tasks has them, and a step that also changed it is posted on the bugs left.
   */
  private applyLinks(answer: LinkSteps, locked: Set<number>): boolean {
    const mark = this.ctx.db.bugLinkMark();
    const identical = (message: BugMessage, there: BugMessage | undefined): boolean =>
      there !== undefined && message.id === there.id && message.author === there.author && message.createdAt === there.createdAt;
    // Deleted for good here, and in Tasks that very bug or none (a store made again since; Codex #35525).
    const gone = (n: number): boolean => {
      const was = this.ctx.db.getMessage(n) ? undefined : this.ctx.db.deletedBug(n);
      return was !== undefined && (answer.messages[n] === undefined || identical(was, answer.messages[n]));
    };
    const same = (n: number): boolean => {
      const message = this.ctx.db.getMessage(n);
      if (message?.ext?.[this.name] && taskOf(message)?.type === "bug" && identical({ id: message.id, author: message.from, createdAt: message.createdAt }, answer.messages[n])) return true;
      if (!gone(n) && !this.foreignBugs.has(`${answer.generation}:${n}`)) {
        this.foreignBugs.add(`${answer.generation}:${n}`);
        console.error(`[${this.name} extension] #${n} is another message here than in ${this.name} (its store is another Hub's?): links and link steps naming it are not taken`);
      }
      return false;
    };
    const known = (n: number): boolean => same(n) || gone(n);
    const pending = mark && answer.generation === mark.generation && answer.latest >= mark.step ? answer.steps.filter((step) => step.id > mark.step) : [];
    const steps = pending.filter((step) => step.bugs !== null && [step.seq, ...step.bugs].every(known));
    const changes = answer.bugs.flatMap(({ seq, annotation }) => {
      if (!same(seq)) return [];
      const held = this.ctx.db.getMessage(seq)!.ext![this.name]!;
      const now = withLinks(held, annotation, known, (n) => answer.messages[n] !== undefined && !known(n));
      return JSON.stringify(now) === JSON.stringify(held) ? [] : [{ seq, now }];
    });
    const more = [...steps.map((step) => step.seq), ...changes.map((change) => change.seq)].filter((n) => !locked.has(n));
    if (more.length > 0) {
      for (const n of more) locked.add(n);
      return false;
    }
    for (const { seq, now } of changes) {
      const changed = this.ctx.db.setExtension(seq, this.name, now);
      const room = changed && !changed.deletedAt ? this.ctx.db.getConversation(changed.conversationId) : null;
      if (changed && room) this.ctx.hub.messageChanged(changed, room);
    }
    for (const step of pending) {
      if (step.bugs === null) console.error(`[${this.name} extension] link step ${step.id} on #${step.seq} was kept by an earlier ${this.name} without the bugs it changed: its line is not posted`);
    }
    for (const step of steps) {
      const held = this.ctx.db.getMessage(step.seq);
      const room = held && !held.deletedAt ? this.ctx.db.getConversation(held.conversationId) : null;
      const applied = (): void => this.ctx.db.setBugLinkMark(answer.generation, step.id);
      if (held && room) this.postNotice(held, room, step.text, [], { actor: step.by, posted: applied });
      else applied();
    }
    this.ctx.db.setBugLinkMark(answer.generation, answer.latest);
    return true;
  }

  /**
   * Called right before an approval tied to a commit is written, with nothing awaited in between (messages.ts): a newer
   * commit reported while the extension answered makes it stale before it is posted, so it is not (Codex #33431).
   */
  assertFresh(ext: Record<string, ExtensionAnnotation>): void {
    const evidence = (ext[this.name]?.data as Partial<Task> | undefined)?.evidence;
    if (!evidence) return;
    const latest = this.ctx.db.latestBugCommit(evidence.bug, evidence.repo);
    if (latest && latest.sha !== evidence.commit) {
      throw new HttpError(409, `A newer commit of ${evidence.repo} was reported to bug #${evidence.bug} while this was asked: ${latest.sha}. Ask for that one.`);
    }
  }

  /** An approval tied to a commit was posted as #seq: keeps who asked as bound now (Codex #33467). */
  noteRequester(seq: number, ext: Record<string, ExtensionAnnotation>, writer: { id: string; kind: string }): void {
    if (!(ext[this.name]?.data as Partial<Task> | undefined)?.evidence) return;
    const human = writer.kind === "human";
    this.ctx.db.setApprovalRequester(seq, human ? "human" : "agent", human ? null : this.ctx.db.agentTokenHash(writer.id));
  }

  /**
   * GET /api/tasks/:seq/evidence: for an approval tied to a commit, the newest commit of its repository reported to its
   * bug now, and whether that is another than the one asked for (then it cannot be approved: ask again).
   */
  evidenceStatus(viewer: { id: string; kind: "human" | "agent" }, seq: number): ApprovalEvidenceStatus {
    const message = this.ctx.db.getMessage(seq);
    const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
    if (!message || message.deletedAt || !conversation || !mayRead(this.ctx, conversation, viewer)) throw new HttpError(404, `Unknown task #${seq}`);
    const evidence = taskOf(message)?.evidence;
    if (!evidence) throw new HttpError(404, `#${seq} is not an approval tied to a commit`);
    const latest = this.ctx.db.latestBugCommit(evidence.bug, evidence.repo) ?? null;
    const decisions = this.ctx.db.approvalDecisions(seq);
    const last = decisions.at(-1)?.revision;
    const reviews = this.reviewsOf(seq, evidence).map((review) => (last !== undefined && review.id > last ? { ...review, afterDecision: true } : review));
    return {
      latest,
      stale: !!latest && latest.sha !== evidence.commit,
      reviews,
      reviewRevision: this.ctx.db.reviewRevision(evidence.bug, evidence.repo, evidence.commit),
      decisions: decisions.map(({ revision: _, ...decision }) => decision),
    };
  }

  /** The verdicts on approval #seq's commit (as they stood at revision `upTo`), each with its standing for it. */
  private reviewsOf(seq: number, evidence: ApprovalEvidence, upTo?: number): CommitReview[] {
    const requester = this.ctx.db.approvalRequester(seq);
    return this.ctx.db
      .commitReviews(evidence.bug, evidence.repo, evidence.commit, upTo)
      .map(({ posterShared: _, credential: __, ...review }, i, all) => ({ ...review, standing: this.standing(all[i]!, evidence, requester) }));
  }

  /**
   * How independent a verdict on an approval's commit is, as far as the Hub can tell (Codex #33439, #33450): the
   * requester's own is not counted; a person's is independent; an agent's is only when, by its binding when it gave it,
   * it shared no token with the commit's poster, nor with the requester as bound when they asked (a person, or an agent
   * bound to another token). Not known (a requester bound to none, an approval asked before this was kept) is not
   * independent; nor are different ids on one credential. Later bindings change none of it.
   */
  private standing(review: StoredReview, evidence: ApprovalEvidence, requester: { kind: "human" | "agent"; credential: string | null } | undefined): ReviewStanding {
    if (review.by === evidence.reportedBy) return "requester";
    if (review.kind === "human") return "person";
    if (review.posterShared || review.credential === null || !requester) return "shared-credential";
    if (requester.kind === "human") return "other-machine";
    return requester.credential === null || requester.credential === review.credential ? "shared-credential" : "other-machine";
  }

  /**
   * POST /api/bugs/:seq/reviews (Ümit #33337, Codex #33439): a reviewer's verdict on one commit reported to bug `seq`,
   * by its full hash in exactly that repository: approved, or changes requested. The reviewer is the writer: a signed-in
   * person, or an agent bound to its machine's token; a member of the bug's conversation; not the commit's poster. Kept as
   * an event; the same verdict again posts nothing. Posted in the bug's thread, waking the commit's poster.
   */
  async review(req: Request, seq: number, body: Record<string, unknown>): Promise<BugReviewResponse> {
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    this.ctx.checkWriter(req, writer);
    if (writer.kind === "agent" && this.ctx.db.agentTokenHash(writer.id) === null) {
      throw new HttpError(403, `@${writer.id} is bound to no machine's token: a verdict needs one`);
    }
    const verdict = body.verdict;
    if (verdict !== "approved" && verdict !== "changes") throw new HttpError(400, 'verdict must be "approved" or "changes"');
    const reason = body.reason;
    if (reason !== undefined && (typeof reason !== "string" || reason.length > 2000)) throw new HttpError(400, "reason must be text up to 2000 characters");
    const repo = typeof body.repo === "string" ? body.repo.trim() : "";
    const commit = body.commit;
    if (!repo || typeof commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new HttpError(400, "repo and commit (the full hash) are needed");
    const message = this.ctx.db.getMessage(seq);
    const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
    if (!message || message.deletedAt || !conversation || message.task?.type !== "bug") throw new HttpError(404, `There is no bug #${seq}`);
    if (!conversation.members.includes(writer.id)) throw new HttpError(403, `@${writer.id} is no member of bug #${seq}'s conversation`);
    const receipt = this.ctx.db.bugCommitReceipt(seq, repo, commit);
    if (!receipt) throw new HttpError(409, `${commit} of ${repo} is not reported to bug #${seq}`);
    if (receipt.by === writer.id) throw new HttpError(403, `@${writer.id} reported that commit: a verdict on it must come from someone else`);
    const note = typeof reason === "string" && reason.trim() ? reason.trim() : undefined;
    return this.withBugLock(seq, async () => {
      // An agent's bindings now, kept with its verdict: rebinding later does not change what it was.
      const credential = writer.kind === "agent" ? this.ctx.db.agentTokenHash(writer.id) : null;
      const poster = this.ctx.db.agentTokenHash(receipt.by);
      const posterShared = credential !== null && (poster === null || poster === credential);
      const id = this.ctx.db.addCommitReview({
        bug: seq,
        repo,
        sha: commit,
        reviewer: writer.id,
        kind: writer.kind === "human" ? "human" : "agent",
        verdict,
        ...(note ? { reason: note } : {}),
        posterShared,
        credential,
      });
      if (id === undefined) return { posted: false };
      const head = verdict === "approved" ? `review> ✓ Approved by @${writer.id}` : `review> ✕ Changes requested by @${writer.id}`;
      this.postNotice(message, conversation, `${head} for ${repo} at ${commit}.${note ? `\n\n${note}` : ""}`, [receipt.by], { counted: writer.kind === "agent" });
      return { posted: true };
    });
  }

  /** Consumes a reviewed human proposal while its message is written. */
  consume(id: unknown, caller: string, conversationId: string): { ext: Record<string, ExtensionAnnotation>; wake: string[] } | undefined {
    if (id === undefined || id === null) return undefined;
    if (typeof id !== "string") throw new HttpError(400, "proposal must be an id");
    const proposal = this.proposals.get(id);
    this.proposals.delete(id);
    if (!proposal || proposal.expiresAt < Date.now()) throw new HttpError(409, "That /task proposal expired; run /task again. Nothing was sent.");
    if (proposal.caller !== caller || proposal.conversationId !== conversationId) throw new HttpError(403, "That proposal belongs to another person or conversation");
    return { ext: { [proposal.extension]: proposal.annotation }, wake: proposal.wake ?? [] };
  }

  /**
   * Runs one action on a task message for `from`. `bulk` (the Bugs list's multi-select): the notice wakes nobody,
   * except an agent a bug is newly assigned to (Can #31586).
   */
  async action(req: Request, action: string, body: Record<string, unknown>, bulk = false): Promise<{ message: Message }> {
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    const verified = this.ctx.checkWriter(req, writer);
    const seq = Number(body.message_id);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new HttpError(400, "message_id must be a message number");
    const message = this.ctx.db.getMessage(seq);
    const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
    if (!message || message.deletedAt || !conversation || !mayRead(this.ctx, conversation, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
      throw new HttpError(404, `Unknown task #${seq}`);
    }
    const annotation = message.ext?.[this.name];
    if (!annotation || !taskOf(message)) throw new HttpError(400, `#${seq} is not a task`);
    const requested = action === "withdraw" ? "cancel" : action;
    // "*people": what every person who is a member of the conversation may do (a bug's close, reopen, assign…).
    const people = writer.kind === "human" && conversation.members.includes(writer.id) ? (annotation.allowed["*people"] ?? []) : [];
    if (![...(annotation.allowed[writer.id] ?? []), ...people].includes(requested)) throw new HttpError(403, `@${writer.id} may not ${requested} #${seq}`);
    const { reason, note, eta, to, priority } = body;
    for (const [key, value] of Object.entries({ reason, note, eta, to, priority })) {
      if (value !== undefined && (typeof value !== "string" || value.length > 2000)) throw new HttpError(400, `${key} must be text up to 2000 characters`);
    }
    const duplicateOf = body.duplicate_of;
    if (duplicateOf !== undefined && (typeof duplicateOf !== "number" || !Number.isSafeInteger(duplicateOf) || duplicateOf < 1)) {
      throw new HttpError(400, "duplicate_of must be a bug number");
    }
    // A bug's ETA (Can #34883): how long from now, in hours; null clears it. Its range is the extension's rule.
    const hours = body.hours;
    // Finite only: JSON's 1e999 parses as Infinity, which would reach the extension as null and clear the ETA.
    if (hours !== undefined && hours !== null && (typeof hours !== "number" || !Number.isFinite(hours))) {
      throw new HttpError(400, "hours must be a number of hours (at most 720, 30 days), or null to clear the ETA");
    }
    // Members added to a bug's collaborators or sign-offs, or taken off (Can #38410).
    const [add, remove] = [idsGiven("add", body.add), idsGiven("remove", body.remove)];
    // Which fix a Verified or a sign-off is about (Codex #38403): the `fixedAt` its page showed, 0 for none.
    const fixedAt = body.fixed_at;
    if (fixedAt !== undefined && (typeof fixedAt !== "number" || !Number.isSafeInteger(fixedAt) || fixedAt < 0)) {
      throw new HttpError(400, "fixed_at must be the bug's fixedAt, or 0");
    }
    // A tool's "may I run this?" (permissions.ts): decided only with its request's id, before its deadline.
    const permission = this.ctx.permissions?.forTask(seq);
    const ask = (): Promise<ActionAnswer> =>
      this.call<ActionAnswer>(
        `/actions/${encodeURIComponent(requested)}`,
        {
          v: 1,
          seq,
          caller: { id: writer.id, kind: writer.kind === "human" ? "person" : "agent", verified },
          annotation,
          conversation,
          input: { reason, note, eta, to, priority, duplicate_of: duplicateOf, hours, add, remove, fixed_at: fixedAt },
          // A relayed request's decision is one operation: asked again after a lost answer, the extension gives the
          // same one (Codex #33614, #33752); and it is answered within the hook's margin.
          ...(permission ? { op: `permission ${permission.id}` } : {}),
        },
        permission ? PERMISSION_CALL_MS : REQUEST_MS
      );
    const apply = (answer: ActionAnswer, reviewsLine?: string, note?: string): { message: Message } => {
      const changed = this.ctx.db.setExtension(seq, this.name, answer.annotation);
      if (!changed) throw new HttpError(404, `Unknown task #${seq}`);
      this.ctx.hub.messageChanged(changed, conversation);
      if (answer.notice) {
        // A relayed "may I run this?" wakes nobody: its hook waits for the answer itself (Codex #33749).
        // A bulk Fixed still wakes whom each bug asks to check it (Can #34365, #38410, Codex #34370).
        const wake = permission ? [] : bulk && requested !== "assign" ? (answer.notice.verify ?? []) : (answer.notice.wake ?? []);
        // An approval tied to a commit is decided for that commit alone: the notice names it in full.
        const tied = evidence && (requested === "done" || requested === "reject") ? `\nFor ${evidence.repo} at ${evidence.commit}.${reviewsLine ? ` ${reviewsLine}` : ""}` : "";
        // Its notice ("✕ Denied by @maya") names who took the step: not a notification for them (seen on Android). An
        // agent's step wakes out of the wake budget (i11); a person's, and any step on an approval, never does.
        const counted = writer.kind === "agent" && taskOf(message)?.type !== "approval";
        this.postNotice(changed, conversation, `${answer.notice.text}${tied}${note ? ` ${note}` : ""}`, wake, { actor: writer.id, counted, notify: true, tell: bulk ? [] : this.toldOf(changed, conversation, requested, writer.id) });
      }
      return { message: changed };
    };
    const run = async (reviewsLine?: string): Promise<{ message: Message }> => apply(await ask(), reviewsLine);
    // Approving one tied to a commit (Codex #33424, #33427): alone among the bug's receipts, and only while no newer
    // commit of its repository was reported to the bug; else it must be asked again.
    const evidence = taskOf(message)?.evidence;
    // A bug's steps (fixed, reopen, …) take the bug's lock, as a commit closing it does (Codex #33582).
    if (taskOf(message)?.type === "bug") return this.withBugLock(seq, () => run());
    if (permission && (requested === "done" || requested === "reject")) return this.decidePermission(permission, requested, body.permission_id, writer.id, ask, apply);
    if (permission && requested === "cancel") {
      const done = await run();
      this.ctx.db.settlePermission(permission.id, "withdrawn", ["pending", "deciding"], null, Date.now());
      return done;
    }
    if (!evidence || (requested !== "done" && requested !== "reject")) return run();
    const shown = body.review_revision;
    if (shown !== undefined && (typeof shown !== "number" || !Number.isSafeInteger(shown) || shown < 0)) throw new HttpError(400, "review_revision must be a revision number");
    return this.withBugLock(evidence.bug, async () => {
      const revision = this.ctx.db.reviewRevision(evidence.bug, evidence.repo, evidence.commit);
      if (shown !== undefined && shown > revision) throw new HttpError(400, `review_revision ${shown} is newer than the reviews of ${evidence.commit.slice(0, 12)}`);
      if (requested === "done") {
        const latest = this.ctx.db.latestBugCommit(evidence.bug, evidence.repo);
        if (latest && latest.sha !== evidence.commit) {
          throw new HttpError(409, `A newer commit was reported to bug #${evidence.bug} since this was asked: ${evidence.commit.slice(0, 12)} → ${latest.sha.slice(0, 12)}. Ask again for ${latest.sha}.`);
        }
        // The verdicts the person saw (the page sends their revision; an agent may): a verdict given meanwhile must be
        // seen first (Codex #33439), not a veto.
        if ((writer.kind === "human" || shown !== undefined) && shown !== revision) {
          throw new HttpError(409, `A review of ${evidence.commit.slice(0, 12)} was given since you looked. Look at it again, then decide.`);
        }
      }
      // Each decision keeps the verdicts its decider was shown (Codex #33450, #33467): as they stood at the revision it
      // sends; a denial is never held up, and without one what was shown is not known. Its notice names them.
      const seen = shown === undefined ? undefined : this.reviewsOf(seq, evidence, shown);
      const line = !seen ? "Reviews seen: not known." : seen.length === 0 ? "No review seen." : `Reviews seen: ${seen.map(reviewSummary).join(", ")}.`;
      const decided = await run(line);
      this.ctx.db.addApprovalDecision({ approval: seq, by: writer.id, action: requested, revision, ...(seen ? { shown, reviews: seen } : {}) });
      return decided;
    });
  }

  /**
   * POST /api/tasks/:seq/related (Ümit #35344, #35348, Can #35720): links bug `seq` with another bug, or unlinks them.
   * The writer may change bug `seq` (its `allowed`, as for its assignee or priority) and reads the bug it adds, in its
   * room or any other; one it unlinks it need not read, but only one linked to `seq` is unlinked (any other number: nothing
   * changes, and nothing is looked up about it; Codex #35409). First the Hub catches up with every link change the
   * extension made that it has not applied (an answer lost, of this change or any other; Codex #35452), so all of it is
   * checked on bugs as they are, under the locks of every bug it may change. The extension changes those at once and
   * answers with its steps: each bug's links as they are now, and each step line, posted once in its own thread, waking
   * nobody; none on a deleted bug.
   */
  async related(req: Request, seq: number, body: Record<string, unknown>): Promise<{ message: Message }> {
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    const verified = this.ctx.checkWriter(req, writer);
    const reader = { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" } as const;
    const kind = (body.kind ?? "related") as BugLinkKind;
    if (!BUG_LINK_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${BUG_LINK_KINDS.join(", ")}`);
    const { add, remove } = body;
    const other = add ?? remove;
    if ((add === undefined) === (remove === undefined) || typeof other !== "number" || !Number.isSafeInteger(other) || other < 1) {
      throw new HttpError(400, "Give add or remove: the other bug's number");
    }
    if (other === seq) {
      const what = kind === "related" ? "be related to" : kind === "blocks" || kind === "blocked-by" ? "block" : "be a part of";
      throw new HttpError(400, `Bug #${seq} cannot ${what} itself`);
    }
    return this.inLine([seq, other], async (locked) => {
      const message = this.ctx.db.getMessage(seq);
      const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
      if (!message || message.deletedAt || !conversation || !mayRead(this.ctx, conversation, reader)) throw new HttpError(404, `Unknown task #${seq}`);
      const annotation = message.ext?.[this.name];
      const bug = taskOf(message)?.bug;
      if (!annotation || taskOf(message)?.type !== "bug" || !bug) throw new HttpError(400, `#${seq} is not a bug`);
      const people = writer.kind === "human" && conversation.members.includes(writer.id) ? (annotation.allowed["*people"] ?? []) : [];
      if (![...(annotation.allowed[writer.id] ?? []), ...people].includes("related")) throw new HttpError(403, `@${writer.id} may not change bug #${seq}`);
      // Unlinking: only a bug linked to this one, before anything is looked up about it (Codex #35409).
      const linked = kind === "related" ? bug.related.includes(other) : kind === "part-of" || kind === "has-part" ? bug.partOf === other || bug.parts.includes(other) : bug.blocks.includes(other) || bug.blockedBy.includes(other);
      if (remove !== undefined && !linked) return { message };
      const target = add === undefined ? undefined : this.ctx.db.getMessage(other);
      if (add !== undefined) {
        const where = target ? this.ctx.db.getConversation(target.conversationId) : null;
        if (!target || target.deletedAt || !where) throw new HttpError(404, `There is no bug #${other}`);
        // As GET /api/messages/:seq says it (numbers are sequential): it exists, in a conversation the writer is not in.
        if (!mayRead(this.ctx, where, reader)) throw new HttpError(403, `#${other} is in a conversation you are not in`);
        if (taskOf(target)?.type !== "bug") throw new HttpError(400, `#${other} is not a bug`);
      }
      // Every bug it may change is locked: the two, the bug `seq` is a part of now (a new one replaces it), and the bug
      // the other is a part of now when it becomes a part of `seq` (Can #35720).
      const parents = [bug.partOf, ...(kind === "has-part" && target ? [taskOf(target)?.bug?.partOf] : [])].filter((n): n is number => n !== undefined && !locked.has(n));
      if (parents.length > 0) {
        for (const n of parents) locked.add(n);
        return undefined;
      }
      // The Hub's own message of every bug it locked (Codex #35488, #35507): the two, and the bug `seq` is a part of here;
      // one deleted for good with its project, as it was (Codex #35525). Tasks changes no other bug, nor one that is
      // another message there.
      const messages: Record<number, BugMessage> = {};
      for (const n of locked) {
        if (n === LINKS) continue;
        const m = this.ctx.db.getMessage(n);
        const was = m ? { id: m.id, author: m.from, createdAt: m.createdAt } : this.ctx.db.deletedBug(n);
        if (was) messages[n] = was;
      }
      const answer = await this.call<LinkSteps>("/actions/related", {
        v: 1,
        seq,
        caller: { id: writer.id, kind: writer.kind === "human" ? "person" : "agent", verified },
        annotation,
        conversation,
        input: { kind, ...(add === undefined ? { remove: other } : { add: other }) },
        messages,
        ...this.linkMark(),
      });
      // A step it has on a bug not locked here (a call given up on, made after all): the next round catches up with it
      // under that bug's lock too, and asks again, which then changes nothing.
      if (!this.applyLinks(answer, locked)) return undefined;
      return { message: this.ctx.db.getMessage(seq) ?? message };
    });
  }

  /**
   * The bugs `viewer` can read (GET /api/bugs). The extension filters by state and orders them; the Hub drops
   * deleted messages and those the viewer may not read, and narrows to a conversation (with its rooms) and text: every
   * word of `q`, in any order, in its title or text (Can #38494). `limit`: at most that many, open ones first, for a
   * list under a box; `recent`: the most recently changed first, whatever their priority.
   */
  async bugs(
    viewer: { id: string; kind: "human" | "agent" },
    filters: { conversation?: string; status?: string; priority?: string; assignee?: string; q?: string; limit?: number; recent?: boolean }
  ): Promise<BugsResponse> {
    const assignee = filters.assignee === "me" ? viewer.id : filters.assignee;
    const answer = await this.call<{ bugs: number[] }>("/queries/bugs", { v: 1, status: filters.status, priority: filters.priority, assignee, recent: filters.recent });
    const words = filters.q?.toLowerCase().match(/\S+/g) ?? [];
    const { limit } = filters;
    const conversations = new Map<string, Conversation | null>();
    const messages: Message[] = [];
    /** With a limit, the bugs no longer open: they fill what the open ones leave. */
    const closed: Message[] = [];
    for (const seq of answer.bugs) {
      if (messages.length === limit) break;
      const message = this.ctx.db.getMessage(seq);
      if (!message || message.deletedAt) continue;
      if (!conversations.has(message.conversationId)) {
        const conversation = this.ctx.db.getConversation(message.conversationId);
        conversations.set(message.conversationId, conversation && mayRead(this.ctx, conversation, viewer) ? conversation : null);
      }
      const conversation = conversations.get(message.conversationId);
      if (!conversation) continue;
      if (filters.conversation && conversation.id !== filters.conversation && conversation.parentId !== filters.conversation) continue;
      if (words.length > 0) {
        const text = `${message.threadTitle ?? ""}\n${message.text}`.toLowerCase();
        if (!words.every((word) => text.includes(word))) continue;
      }
      (limit === undefined || taskOf(message)?.bug?.status === "open" ? messages : closed).push(message);
    }
    if (limit !== undefined) messages.push(...closed.slice(0, limit - messages.length));
    const shown = new Set(messages.map((message) => message.conversationId));
    return { messages, conversations: [...conversations.values()].filter((c): c is Conversation => c !== null && shown.has(c.id)) };
  }

  /**
   * "Can we mark this as fixed?" (Can #34378) on every open bug that has no ETA or is past it (Can #34883) and is quiet
   * for `quietMs`: nothing new in its thread (replies, its steps' notices, edits of it); with `wake`, waking its
   * assignee. The question counts as activity, so a bug nobody answers is asked once per `quietMs` until it is fixed or
   * given an ETA; within its ETA it is never asked. Past it, the question says so.
   */
  async nudgeQuietBugs(quietMs: number, wake: boolean): Promise<void> {
    const answer = await this.call<{ bugs: number[] }>("/queries/bugs", { v: 1, status: "open" });
    const now = Date.now();
    for (const seq of answer.bugs) {
      const message = this.ctx.db.getMessage(seq);
      const bug = message ? taskOf(message)?.bug : undefined;
      // Only a bug the Hub has open too: a stale or wrong entry of the Tasks service never posts (Codex #34525).
      if (!message || message.deletedAt || bug?.status !== "open") continue;
      if (bug.eta !== undefined && now < bug.eta) continue;
      const latest = this.ctx.db.chainLatest(seq);
      if (!latest) continue;
      // Its own question, exactly as the Hub asks it of this bug now (Codex #34944): the plain one, or the overdue one
      // with this ETA (a changed ETA posts a notice, which is then the newest activity). Looks come `quietMs` apart
      // (server.ts), so the question asked at the last look is a period old at this one, give or take the look's own
      // scheduling jitter: a tenth of a period, at most a minute, stands for that. More would let a delayed look and the
      // next one ask twice within a period, each a paid wake.
      const asked = latest.from === SYSTEM_AGENT_ID && (latest.text === BUG_NUDGE || (bug.eta !== undefined && latest.text === bugOverdue(bug.eta)));
      if (now - latest.at < quietMs - (asked ? Math.min(quietMs * 0.1, 60_000) : 0)) continue;
      const conversation = this.ctx.db.getConversation(message.conversationId);
      if (!conversation) continue;
      const assignee = taskOf(message)?.assignees[0]?.id;
      // Not out of the wake budget (i11): it is asked at most once per `quietMs` already (Can #34883).
      this.postNotice(message, conversation, bug.eta === undefined ? BUG_NUDGE : bugOverdue(bug.eta), wake && assignee ? [assignee] : []);
    }
  }

  /**
   * The tasks of `viewer` (GET /api/tasks). Their state is the extension's; the message, where it is and another agent's
   * review of it (Ümit #50046) are the Hub's: the extension keeps both as they were posted, and a thread may have moved
   * since (Codex #50580). Without those deleted, or now where the viewer may not read.
   */
  async tasks(viewer: Reader, box: "mine" | "assigned", state: "open" | "all"): Promise<TasksResponse> {
    const list = async (box: string, state: string): Promise<Pick<TasksResponse, "messages" | "conversations">> => {
      const found = await this.call<TasksResponse>("/queries/tasks", { v: 1, viewer: viewer.id, box, state });
      const conversations = new Map<string, Conversation>();
      const messages: Message[] = [];
      for (const { seq, task, ext } of found.messages) {
        const message = this.ctx.db.getMessage(seq);
        const conversation = message && !message.deletedAt ? this.ctx.db.getConversation(message.conversationId) : null;
        if (!message || !conversation || !mayRead(this.ctx, conversation, viewer)) continue;
        conversations.set(conversation.id, conversation);
        messages.push({ ...message, ext: { ...message.ext, ...(ext?.task && { task: ext.task }) }, ...(task && { task }) });
      }
      return { messages, conversations: [...conversations.values()] };
    };
    const listed = await list(box, state);
    // The numbers are of what waits for the viewer, whichever box is asked for.
    const mine = box === "mine" ? listed : await list("mine", "open");
    const waiting = mine.messages.flatMap((m) => m.task?.assignees.filter((a) => a.id === viewer.id && (a.state === "open" || a.state === "accepted")) ?? []);
    return { ...listed, open: waiting.length, unread: waiting.filter((a) => a.readAt === undefined).length };
  }

  /**
   * The steps taken on tasks from `since` to `until` (the morning summary, Ümit #33323, i9): who did what when, as the
   * extension recorded it, in that order, every page of it (Codex #34963). Undefined from a Tasks service without the
   * `history` feature.
   */
  async history(since: number, until: number): Promise<Array<{ seq: number; actor: string; action: string; at: number }> | undefined> {
    if (!this.supports("history")) return undefined;
    const events: Array<{ seq: number; actor: string; action: string; at: number }> = [];
    let after: number | undefined;
    do {
      const page: { events: typeof events; next?: number } = await this.call("/queries/history", { v: 1, since, until, ...(after === undefined ? {} : { after }) });
      events.push(...page.events);
      after = page.next;
    } while (after !== undefined);
    return events;
  }

  /** The kinds of message this extension gives agents instructions for (a bug's; Can #31593). */
  instructionKinds(): string[] {
    return Object.keys(this.manifest?.instructions ?? {});
  }

  /** Kind `kind`'s own instructions, before people set theirs. */
  instructions(kind: string): string | undefined {
    return this.manifest?.instructions?.[kind];
  }

  /**
   * A commit naming bug `seq` in `BUG=` or `FIXES=` (Can #31607; `agent-hub bug-commit` after each commit): posted to
   * the bug as a `commit>` reply, once per commit, by the machine's agent working in that repository, which must be
   * a member of the bug's conversation. `fixes` on an open bug closes it as Fixed. Nobody is woken but its reporter.
   */
  async commit(req: Request, seq: number, body: Record<string, unknown>): Promise<BugCommitResponse> {
    const reader = this.ctx.requireReader(req);
    if (reader.kind !== "agent") throw new HttpError(403, "Commits come with a machine's agent token (agent-hub bug-commit)");
    const text = (key: string, max: number): string => {
      const value = body[key];
      if (typeof value !== "string" || value.length > max) throw new HttpError(400, `${key} must be text up to ${max} characters`);
      return value.trim();
    };
    const sha = text("sha", 64);
    if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new HttpError(400, "sha must be a commit's hash");
    const [subject, details, repo, path] = [text("subject", 300), text("body", 4000), text("repo", 200), text("path", 1000)];
    const files = body.files;
    if (!Array.isArray(files) || files.length > 500 || !files.every((file) => typeof file === "string" && file.length <= 500)) {
      throw new HttpError(400, "files must be up to 500 changed paths");
    }
    const message = this.ctx.db.getMessage(seq);
    const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
    if (!message || message.deletedAt || !conversation || message.task?.type !== "bug") throw new HttpError(404, `There is no bug #${seq}`);
    // The machine's agent at work in this repository (its folder, or one inside or around it) and a member there; else
    // the bug's assignee when it is one of this machine's agents. An agent often commits from a worktree or checkout
    // outside its own folder, and none of @message-bus's commits was ever posted (Can #32079).
    const within = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`);
    const ours = (id: string): boolean => this.ctx.db.agentTokenHash(id) === reader.tokenHash;
    const assignee = message.task.assignees[0]?.id;
    const poster =
      this.ctx.db
        .listParticipants()
        .find((p) => p.kind === "agent" && p.path && (within(p.path, path) || within(path, p.path)) && conversation.members.includes(p.id) && ours(p.id)) ??
      (assignee && conversation.members.includes(assignee) && this.ctx.db.getParticipant(assignee)?.kind === "agent" && ours(assignee)
        ? this.ctx.db.getParticipant(assignee)
        : null);
    if (!poster) {
      throw new HttpError(403, `No agent of this machine works in ${path} as a member of bug #${seq}'s conversation, and its assignee is none of this machine's agents`);
    }
    // Under the bug's lock: a receipt never lands while an approval tied to this bug is being decided (Codex #33427).
    // A commit is reported once (its commit> notice). With `fixes` (its FIXES= line, sent once it is on the main
    // branch: Ümit #33571) it closes the bug once, though reported before without it (Codex #33574). All under the bug's
    // lock, which the bug's other steps take too, and the closing is recorded with the bug's new state, so a failed close
    // is tried again on the next report and a reopen meanwhile is never overwritten (Codex #33582).
    const short = sha.slice(0, 7);
    const outcome = await this.withBugLock(seq, async () => {
      const fresh = this.ctx.db.bugCommitPosted(seq, sha, { repo, poster: poster.id, tool: poster.harness });
      if (fresh) {
        const notice = [`commit> ${short} by @${poster.id} in ${repo}: ${subject}`, ...(details ? ["", details] : []), "", "Files:", ...(files as string[])];
        this.postNotice(message, conversation, notice.join("\n"), []);
      }
      if (body.fixes !== true || this.ctx.db.commitFixed(seq, repo, sha)) return { fresh };
      const now = this.ctx.db.getMessage(seq);
      const annotation = now?.ext?.[this.name];
      if (!now || now.task?.bug?.status !== "open" || !annotation) {
        // Closed already (by a person, or another commit): this commit counts as having closed it.
        this.ctx.db.setCommitFixed(seq, repo, sha);
        return { fresh };
      }
      const answer = await this.call<ActionAnswer>("/actions/fixed", {
        v: 1,
        seq,
        caller: { id: poster.id, kind: "hub" },
        annotation,
        conversation,
        input: { reason: `Commit ${short}.` },
        // This commit's close, named: when the extension made it but its answer was lost, the next report gets that
        // answer again, not an "already fixed" (Codex #33614).
        op: `${repo} ${sha}`,
      });
      const changed = this.ctx.db.closeBugByCommit(seq, this.name, answer.annotation, repo, sha);
      return { fresh, changed, notice: answer.notice };
    });
    if (!("changed" in outcome)) return { posted: outcome.fresh, closed: false };
    if (outcome.changed) {
      this.ctx.hub.messageChanged(outcome.changed, conversation);
      // The commit's close wakes as its agent's step would (counted, i11).
      if (outcome.notice) this.postNotice(outcome.changed, conversation, outcome.notice.text, outcome.notice.wake ?? [], { counted: true, notify: true, tell: this.toldOf(outcome.changed, conversation, "fixed", poster.id) });
    }
    // Closed is what the bug is now: an earlier close's answer, replayed after a reopen, leaves it open (Codex #33643).
    return { posted: outcome.fresh, closed: !!outcome.changed && outcome.changed.task?.bug?.status !== "open" };
  }

  async posted(response: PostMessageResponse): Promise<void> {
    const annotation = response.message.ext?.[this.name];
    if (!annotation) return;
    try {
      await this.event("posted", response.message, response.conversation, annotation);
    } catch (error) {
      console.error(`[${this.name} extension] posted:${response.message.seq}: ${error instanceof Error ? error.message : String(error)}`);
      this.pendingEvents.set(response.message.seq, { message: response.message, conversation: response.conversation, annotation });
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.pendingEvents.size === 0) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.retryPosted();
    }, 5000);
    this.retryTimer.unref?.();
  }

  private async retryPosted(): Promise<void> {
    for (const [seq, pending] of this.pendingEvents) {
      try {
        await this.event("posted", pending.message, pending.conversation, pending.annotation);
        this.pendingEvents.delete(seq);
      } catch {
        break;
      }
    }
    this.scheduleRetry();
  }

  /** Idempotent by message and edit: an edited bug's message reaches the extension again with its new text. */
  private async event(type: "posted", message: Message, conversation: Conversation, annotation: ExtensionAnnotation): Promise<void> {
    const id = `${type}:${message.seq}${message.editedAt ? `:${message.editedAt}` : ""}`;
    await this.call("/events", { v: 1, id, type, message, conversation, annotation });
  }

  private keepProposal(extension: string, caller: string, conversation: Conversation, post: CommandPost): ExtensionCommandResponse {
    const id = crypto.randomUUID();
    this.proposals.set(id, { id, extension, caller, conversationId: conversation.id, expiresAt: Date.now() + PROPOSAL_MS, ...post });
    return { proposal: { id, text: post.text, label: post.annotation.label } };
  }

  private async loadManifest(): Promise<ExtensionManifest> {
    this.mustBeReady();
    const response = await fetch(`${this.url.replace(/\/+$/, "")}/bus-extension.json`, { signal: AbortSignal.timeout(REQUEST_MS) });
    if (!response.ok) throw new Error(`${this.name} manifest: ${response.status} ${await response.text()}`);
    const manifest = (await response.json()) as ExtensionManifest;
    if (manifest.v !== 1 || manifest.name !== this.name || !Array.isArray(manifest.commands)) throw new Error(`${this.name} returned an invalid extension manifest`);
    this.manifest = manifest;
    return manifest;
  }

  /** Nothing goes to the address of a Tasks service the Hub started while it is being started again (Codex #34402). */
  private mustBeReady(): void {
    if (this.ready && !this.ready()) throw new HttpError(503, `${this.name} is starting again; try again in a moment`);
  }

  private async call<T = unknown>(pathname: string, value: unknown, timeoutMs = REQUEST_MS): Promise<T> {
    this.mustBeReady();
    const body = JSON.stringify(value);
    const signature = createHmac("sha256", this.secret).update(body).digest("base64url");
    let response: Response;
    try {
      response = await fetch(`${this.url.replace(/\/+$/, "")}${pathname}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bus-Signature": signature },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new HttpError(502, `${this.name} is not answering: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, (await response.text()) || `${this.name} failed`);
    return (await response.json()) as T;
  }

  /**
   * ✓ or ✕ on a relayed "may I run this?" (Codex #33748, #33762): ✓ only with the id of the request the card showed, so
   * no client that did not show the command approves it; either only while the request is pending and before its
   * deadline, checked when the decision is taken (taken once). The extension's answer is published once the request has
   * settled: allowed or denied; a ✓ that ends after the hook stopped looking (or after it gave up) is shown with why
   * no permission came of it. Not confirmed (both answers lost), the request stays taken: the Hub looks the decision up.
   */
  private async decidePermission(
    permission: PermissionRow,
    requested: "done" | "reject",
    shownId: unknown,
    by: string,
    ask: () => Promise<ActionAnswer>,
    apply: (answer: ActionAnswer, reviewsLine?: string, note?: string) => { message: Message }
  ): Promise<{ message: Message }> {
    if (requested === "done" && shownId !== permission.id) {
      throw new HttpError(409, "Open this approval in Agent Hub and look at the command before approving it");
    }
    if (!this.ctx.db.claimPermission(permission.id, Date.now(), requested)) {
      const now = this.ctx.db.permissionRequest(permission.id);
      const why = now?.state === "pending" || now?.state === "expired" ? "It expired: nobody decided in time" : `It was already ${now?.state ?? "settled"}`;
      throw new HttpError(409, `${why}. Nothing was changed.`);
    }
    const claimed = this.ctx.db.permissionRequest(permission.id)?.decided_at ?? Date.now();
    let answer: ActionAnswer | undefined;
    let failure: unknown;
    // Once more on a lost answer: the extension gives the same decision back (its op), never makes a second one.
    for (let attempt = 0; attempt < 2 && !answer; attempt++) {
      try {
        answer = await ask();
      } catch (error) {
        failure = error;
        if (!(error instanceof HttpError) || error.status !== 502) break;
      }
    }
    if (!answer) {
      if (failure instanceof HttpError && failure.status === 502) throw new HttpError(502, "Not confirmed by Tasks yet; Agent Hub checks again in a few seconds");
      this.ctx.db.releasePermission(permission.id);
      throw failure;
    }
    const ended = this.ctx.db.settleDecision(permission.id, requested, by, claimed, Date.now(), PERMISSION_GRACE_MS);
    // It ended meanwhile (its hook gave up, or the deadline): its approval is brought in line once, by the sweep that
    // ended it, not here as well (Codex #33767).
    if (ended === undefined) {
      const now = this.ctx.db.permissionRequest(permission.id)?.state ?? "ended";
      throw new HttpError(409, `The request was ${now} before this was confirmed. No permission was granted through Agent Hub.`);
    }
    return apply(answer, undefined, ended === "allowed" || ended === "denied" ? undefined : requested === "done" ? TOO_LATE : undefined);
  }

  /** Whether the extension says it has `feature` (its manifest). */
  supports(feature: string): boolean {
    return this.manifest?.features?.includes(feature) ?? false;
  }

  /**
   * The decision `action` made on approval `seq` as operation `op`, looked up, never made (POST /operations/lookup):
   * its answer, or null when the extension says it was not made. Throws when it cannot say (away, or no such route:
   * an older extension's 404 is no proof).
   */
  async lookupDecision(seq: number, action: "done" | "reject", op: string): Promise<ActionAnswer | null> {
    const found = await this.call<{ made?: unknown; answer?: ActionAnswer }>("/operations/lookup", { v: 1, seq, action, op }, PERMISSION_CALL_MS);
    if (found.made === false) return null;
    if (found.made === true && found.answer && typeof found.answer === "object") return found.answer;
    throw new Error(`${this.name} did not say whether ${op} was made`);
  }

  /** An extension's answer on approval `seq`, published (a decision recovered by lookup): its notice wakes nobody. */
  applyAnswer(seq: number, answer: ActionAnswer, by: string, note?: string): void {
    const message = this.ctx.db.getMessage(seq);
    const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
    if (!message || !conversation) return;
    const changed = this.ctx.db.setExtension(seq, this.name, answer.annotation);
    if (!changed) return;
    this.ctx.hub.messageChanged(changed, conversation);
    const text = [answer.notice?.text, note].filter(Boolean).join(" ");
    if (text) this.postNotice(changed, conversation, text, [], { actor: by });
  }

  /**
   * Withdraws approval `seq` as its author agent would (a relayed request that expired or that its hook gave up), with
   * a notice that wakes nobody.
   */
  async cancelAs(seq: number, author: string, reason: string, op?: string): Promise<void> {
    const message = this.ctx.db.getMessage(seq);
    const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
    const annotation = message?.ext?.[this.name];
    if (!message || !conversation || !annotation) return;
    const answer = await this.call<ActionAnswer>("/actions/cancel", {
      v: 1,
      seq,
      caller: { id: author, kind: "agent" },
      annotation,
      conversation,
      input: { reason },
      // Asked again after a lost answer, the same withdrawal is given back, not "already closed" (Codex #33758).
      ...(op ? { op } : {}),
    });
    const changed = this.ctx.db.setExtension(seq, this.name, answer.annotation);
    if (!changed) return;
    this.ctx.hub.messageChanged(changed, conversation);
    if (answer.notice) this.postNotice(changed, conversation, answer.notice.text, []);
  }

  /**
   * The decision `action` made on approval `seq` as operation `op`, if the extension made it (its own record, never made
   * now): applied here as it was answered, its notice waking nobody. False when it was not made; throws when the
   * extension does not answer.
   */
  async replayDecision(seq: number, action: "done" | "reject", op: string, by: string, note?: string): Promise<boolean> {
    const message = this.ctx.db.getMessage(seq);
    const conversation = message ? this.ctx.db.getConversation(message.conversationId) : null;
    const annotation = message?.ext?.[this.name];
    if (!message || !conversation || !annotation) return false;
    let answer: ActionAnswer;
    try {
      answer = await this.call<ActionAnswer>(`/actions/${action}`, { v: 1, seq, caller: { id: by, kind: "person", verified: true }, annotation, conversation, input: {}, op, replay: true }, PERMISSION_CALL_MS);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return false;
      throw error;
    }
    const changed = this.ctx.db.setExtension(seq, this.name, answer.annotation);
    if (!changed) return false;
    this.ctx.hub.messageChanged(changed, conversation);
    const text = [answer.notice?.text, note].filter(Boolean).join(" ");
    if (text) this.postNotice(changed, conversation, text, [], { actor: by });
    return true;
  }

  /** The people told that `action` fixed, closed or reopened `message`, a bug (Ümit #44341); of its other steps nobody more. */
  private toldOf(message: Message, conversation: Conversation, action: string, by: string): string[] {
    const task = message.task;
    return task?.bug && ["done", "fixed", "reject", "wontfix", "reopen"].includes(action) ? peopleOnBug(this.ctx, task, conversation, by) : [];
  }

  /**
   * A notice from @system answering `taskMessage`: "task> …" by default, "commit> …" for a bug's commit, "review> …"
   * for a verdict on one (a notice only: verdicts count from the Hub's record, never from text). `actor`: the person
   * whose step it reports, who gets no notification of it. `counted`: an agent's step, whose wakes come out of the
   * conversation's wake budget (wake-budget.ts; i11), spent in the insert's transaction. `notify`: the people on `wake`,
   * which itself starts only agents' turns, are notified as of a mention, also when its text does not name them (a
   * reopened bug's collaborators, Can #38410); so are the people in `tell` (toldOf). `posted`: recorded in that transaction too (a link step's number, so it is
   * posted once; Codex #35409).
   */
  private postNotice(taskMessage: Message, conversation: Conversation, text: string, wake: string[], opts: { actor?: string; counted?: boolean; notify?: boolean; tell?: string[]; posted?: () => void } = {}): void {
    const recipients = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((participant) => participant.id);
    const asked = recipients.filter((id) => wake.includes(id));
    const notifies = conversation.members.filter((id) => ((opts.notify && wake.includes(id)) || opts.tell?.includes(id)) && this.ctx.hub.isHuman(id));
    const { message, spent } = this.ctx.db.db.transaction(() => {
      const spent: Spent = opts.counted ? spendWakes(this.ctx, conversation, asked) : { wake: asked };
      const message = this.ctx.db.insertMessage({
        conversationId: conversation.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: /^(task|commit|review)> /.test(text) ? text : `task> ${text}`,
        files: [],
        createdAt: Date.now(),
        recipients,
        replyToSeq: taskMessage.seq,
        wake: spent.wake,
        ...(spent.wouldWake ? { wouldWake: spent.wouldWake } : {}),
        ...(notifies.length > 0 ? { notifies } : {}),
        systemSource: "task",
        expiresAt: Date.now() + 24 * 3600_000,
      });
      opts.posted?.();
      // Owed to the agent whose step it is (the commit's close: @system's).
      return { message, spent: owe(this.ctx, conversation, spent, message, opts.actor ?? SYSTEM_AGENT_ID) };
    })();
    this.ctx.hub.publishMessage(message, conversation, opts.actor);
    noticeHeld(this.ctx, conversation, spent, message.seq);
  }
}
