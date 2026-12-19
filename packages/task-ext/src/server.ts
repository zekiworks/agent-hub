// Task extension: task rules, task history, command parsing and Inbox queries. The bus remains the identity, message,
// access and delivery boundary. Run beside it:
//   TASK_EXT_PORT=7834 bun run packages/task-ext/src/server.ts
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { BugPriority, BugResolution, Conversation, ExtensionAnnotation, Message, Task, TaskAssignee, TasksResponse } from "@agent-bus/protocol";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { BUG_ETA_MAX_HOURS, BUG_PRIORITIES as PRIORITIES, etaWords } from "../../protocol/src/types";

const PORT = Number(process.env.TASK_EXT_PORT ?? 7834);
const DATA = hubEnv("DATA_DIR") ?? hubHome();
const DIR = path.join(DATA, "task-ext");
const SECRET_FILE = process.env.TASK_EXT_SECRET_FILE ?? path.join(DATA, "task-extension.secret");

mkdirSync(DIR, { recursive: true, mode: 0o700 });
if (!existsSync(path.join(DIR, "METADATA"))) {
  writeFileSync(path.join(DIR, "METADATA"), "message-bus\n2026-11-23\nPersistent state for the Agent Hub task extension. Delete only after tasks are migrated or no longer needed.\n", { mode: 0o600 });
}

function secretAt(file: string): string {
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

const secret = secretAt(SECRET_FILE);
const db = new Database(path.join(DIR, "tasks.sqlite"), { create: true, strict: true });
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS tasks (
    seq INTEGER PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    author TEXT NOT NULL,
    message_json TEXT NOT NULL,
    conversation_json TEXT NOT NULL,
    annotation_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_author ON tasks(author, seq DESC);
  CREATE TABLE IF NOT EXISTS task_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seq INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    note TEXT,
    at INTEGER NOT NULL,
    UNIQUE(seq, actor, action, at)
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS operations (
    op TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    answer_json TEXT NOT NULL,
    at INTEGER NOT NULL
  );
`);
// Bugs are listed by kind; a generated column reads it from the annotation, so older rows need no backfill.
if (!db.query<{ name: string }, []>("PRAGMA table_xinfo(tasks)").all().some((column) => column.name === "kind")) {
  db.exec("ALTER TABLE tasks ADD COLUMN kind TEXT GENERATED ALWAYS AS (json_extract(annotation_json, '$.data.type')) VIRTUAL");
}
db.exec("CREATE INDEX IF NOT EXISTS tasks_kind ON tasks(kind, updated_at DESC)");
// The steps of a time away, for the morning summary (Ümit #33323, i9: POST /queries/history).
db.exec("CREATE INDEX IF NOT EXISTS task_history_at ON task_history(at)");

const manifest = {
  v: 1,
  name: "task",
  title: "Tasks",
  version: "1.0.0",
  description: "Give conversation members tasks and track their state in the existing Inbox.",
  /**
   * What this service does beyond the extension protocol: operations made once and looked up (POST /operations/lookup),
   * and the steps taken in a time span (POST /queries/history).
   */
  features: ["operation-lookup", "history"],
  commands: [
    {
      name: "task",
      help: "Give one or more members a task",
      usage: "/task @member… what to do",
      for: ["person", "agent"],
      where: ["dm", "group", "project"],
      args: [
        { name: "to", type: "member", repeat: true, required: true },
        { name: "text", type: "rest", required: true },
      ],
    },
  ],
  actions: {
    accept: { label: "On it" },
    progress: { label: "Progress…" },
    done: { label: "✓ Done" },
    reject: { label: "✕ Reject" },
    cancel: { label: "Cancel" },
    fixed: { label: "Fixed" },
    wontfix: { label: "Won't fix…" },
    reopen: { label: "Reopen" },
    assign: { label: "Assign…" },
    priority: { label: "Priority…" },
    verify: { label: "Verified" },
    verifier: { label: "Verifier…" },
    eta: { label: "ETA…" },
  },
  tools: [
    {
      name: "task",
      description: "Create and act on Agent Hub tasks.",
      input_schema: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["create", "list", "mutate"] },
          type: { type: "string", enum: ["task", "bug"] },
          conversation: { type: "string" },
          to: { type: "array", items: { type: "string" } },
          text: { type: "string" },
          title: { type: "string" },
          priority: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
          verifier: { type: "string" },
          box: { type: "string", enum: ["mine", "assigned"] },
          state: { type: "string", enum: ["open", "all"] },
          message_id: { type: "integer" },
          action: { type: "string", enum: ["accept", "progress", "done", "reject", "cancel", "fixed", "wontfix", "reopen", "assign", "priority", "verify"] },
          reason: { type: "string" },
          duplicate_of: { type: "integer" },
          note: { type: "string" },
          eta: { type: "string" },
        },
        required: ["op"],
        additionalProperties: false,
      },
    },
  ],
  events: ["posted"],
  notices: true,
  panel: { title: "Tasks", slot: "inbox.tasks" },
  // Instructions for agents on each bug (Can #31593, #31607) until people set their own in Settings; {n}: its number.
  instructions: {
    bug:
      "Every commit for this bug carries the line BUG={n} in its message (several bugs: BUG={n},12345); the commit that fixes it carries FIXES={n} instead, which closes the bug as Fixed. Each on its own line. With the Hub's git hook in the repository (agent-hub hooks install), each such commit is posted to the bug with its changed files. Won't fix needs a reason: wai, obsolete, not-reproducible, or duplicate with the other bug's number.",
  },
};

interface TaskRow {
  seq: number;
  conversation_id: string;
  author: string;
  message_json: string;
  conversation_json: string;
  annotation_json: string;
  created_at: number;
  updated_at: number;
}

interface Caller {
  id: string;
  /** "hub": the Hub acting on a rule of its own for `id` (a FIXES= line in that agent's commit closes the bug). */
  kind: "person" | "agent" | "hub";
  verified?: boolean;
}

interface ActionBody {
  seq: number;
  caller: Caller;
  annotation: ExtensionAnnotation;
  /** The task's conversation as it is now (bugs: who may be assigned). */
  conversation?: Conversation;
  /** `hours`: a bug's ETA, how long from now (null clears it; Can #34883). */
  input?: { reason?: string; note?: string; eta?: string; to?: string; priority?: string; duplicate_of?: number; hours?: number | null };
  /**
   * The Hub's name for this one operation (a commit closing its bug: "fixed <repo> <sha>"), sent again when its answer
   * was lost (Codex #33614): the answer kept with the task's state is given again rather than an "already fixed".
   */
  op?: string;
}

/** A step's notice. `verify`: its verifier, woken by a bug's Fixed even where a bulk change wakes nobody (Can #34365). */
interface Notice {
  text: string;
  wake: string[];
  verify?: string[];
}

interface ActionAnswer {
  annotation: ExtensionAnnotation;
  notice?: Notice;
}

const live = (state: TaskAssignee["state"]): boolean => state === "open" || state === "accepted";

/** In a bug's `allowed`: actions every person who is a member of its conversation may run (the Hub checks membership). */
const PEOPLE = "*people";
const RESOLUTIONS: Record<string, BugResolution> = {
  wai: "wai",
  "working as intended": "wai",
  obsolete: "obsolete",
  "not-reproducible": "not-reproducible",
  "not reproducible": "not-reproducible",
  duplicate: "duplicate",
};
const RESOLUTION_LABEL: Record<BugResolution, string> = { wai: "working as intended", obsolete: "obsolete", "not-reproducible": "not reproducible", duplicate: "duplicate" };

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function taskData(annotation: ExtensionAnnotation): Task {
  const value = annotation.data as Partial<Task> | null;
  if (!value || !["task", "approval", "bug"].includes(value.type ?? "") || !Array.isArray(value.assignees)) throw new Error("Invalid task annotation");
  if (value.type === "bug" && !value.bug) throw new Error("Invalid bug annotation");
  return value as Task;
}

function draw(author: string, task: Task): ExtensionAnnotation {
  if (task.type === "bug") return drawBug(author, task);
  const open = task.assignees.filter((assignee) => live(assignee.state));
  const allowed: Record<string, string[]> = {};
  for (const assignee of open) {
    allowed[assignee.id] = assignee.state === "open" ? ["accept", "done", "reject", "read"] : ["progress", "done", "reject", "read"];
  }
  if (open.length > 0) allowed[author] = [...new Set([...(allowed[author] ?? []), "cancel"] )];
  const state = open.length > 0 ? "open" : task.assignees.every((assignee) => assignee.state === "done") ? "done" : "closed";
  return {
    label: `${task.type === "approval" ? "Approval" : "Task"} · ${state} · ${task.assignees.map((assignee) => `@${assignee.id}`).join(", ")}`,
    state,
    allowed,
    data: task,
  };
}

/** A bug: its reporter, its assignee and the people of its conversation may close, reopen, reassign and reprioritise it. */
function drawBug(author: string, task: Task): ExtensionAnnotation {
  const bug = task.bug!;
  const assignee = task.assignees[0];
  // "done" and "reject" are the task tool's words for Fixed and Won't fix: allowed wherever those are.
  const shared = bug.status === "open" ? ["fixed", "done", "wontfix", "reject", "assign", "priority"] : ["reopen", "assign", "priority"];
  // Its ETA (Can #34883): set while it is open by its assignee or any person of its conversation, never by another agent.
  const eta = bug.status === "open" ? ["eta"] : [];
  // Who checks the fix is changed by people of its conversation only, never by an agent (which might be the one whose
  // fix it checks), and not once it is verified (Codex #34523); set at filing, it may be anyone there.
  const people = bug.status === "verified" ? shared : [...shared, "verifier", ...eta];
  const allowed: Record<string, string[]> = { [PEOPLE]: people, [author]: shared };
  if (assignee) {
    const own = bug.status !== "open" ? ["read"] : assignee.state === "open" ? ["accept", "read", ...eta] : ["progress", "read", ...eta];
    allowed[assignee.id] = [...new Set([...shared, ...own])];
  }
  // Its verifier, and only its verifier, marks a fixed bug verified; or reopens it (Can #34365).
  if (bug.verifier && bug.status === "fixed") allowed[bug.verifier] = [...new Set([...(allowed[bug.verifier] ?? []), "verify", "reopen"])];
  const status =
    bug.status === "wontfix"
      ? `won't fix (${bug.resolution === "duplicate" && bug.duplicateOf ? `duplicate of #${bug.duplicateOf}` : RESOLUTION_LABEL[bug.resolution ?? "wai"]})`
      : bug.status === "verified" && bug.verifiedBy
        ? `verified by @${bug.verifiedBy}`
        : bug.status;
  const checks = bug.verifier ? ` · verifier @${bug.verifier}` : "";
  return { label: `Bug · ${bug.priority} · ${status} · ${assignee ? `@${assignee.id}` : "unassigned"}${checks}`, state: bug.status, allowed, data: task };
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function error(message: string, status = 400): Response {
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function bodyOf(req: Request): Promise<{ text: string; value: Record<string, unknown> }> {
  const text = await req.text();
  const expected = createHmac("sha256", secret).update(text).digest("base64url");
  const given = req.headers.get("x-bus-signature") ?? "";
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw Object.assign(new Error("Bad bus signature"), { status: 401 });
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON body must be an object");
  return { text, value: value as Record<string, unknown> };
}

function command(value: Record<string, unknown>): { post: { text: string; annotation: ExtensionAnnotation; wake: string[] } } {
  const caller = value.caller as Caller | undefined;
  const conversation = value.conversation as Conversation | undefined;
  const raw = typeof value.raw === "string" ? value.raw.trim() : "";
  if (!caller?.id || !conversation) throw new Error("Command needs caller and conversation");
  if (conversation.kind === "all") throw new Error("Tasks go to a DM, group, room or project, not @all");
  if (value.taskType === "bug") return bugCommand(caller, conversation, raw, value);
  const words = raw.split(/\s+/).filter(Boolean);
  const assignees: string[] = [];
  const taskType = value.taskType === "approval" ? "approval" : "task";
  while (words[0]?.startsWith("@")) {
    const id = words.shift()!.slice(1).toLowerCase();
    if (id && !assignees.includes(id)) assignees.push(id);
  }
  const text = words.join(" ").trim();
  if (assignees.length === 0) throw new Error("Whose task is it? Start with @member. Nothing was sent.");
  if (!text) throw new Error("What should they do? Add task text after the member. Nothing was sent.");
  const invalid = assignees.filter((id) => id === caller.id || !conversation.members.includes(id));
  if (invalid.length > 0) throw new Error(`Task assignees must be other members of this conversation: ${invalid.map((id) => `@${id}`).join(", ")}. Nothing was sent.`);
  // An approval tied to a commit (Ümit #33337): the Hub checked it; kept as given, a snapshot that never changes.
  const evidence = taskType === "approval" && value.evidence && typeof value.evidence === "object" ? (value.evidence as Task["evidence"]) : undefined;
  const task: Task = { type: taskType, assignees: assignees.map((id) => ({ id, state: "open" })), ...(evidence ? { evidence } : {}) };
  return { post: { text, annotation: draw(caller.id, task), wake: assignees } };
}

/** A new bug: the text is its description as written (no leading @mentions taken as assignees); at most one assignee. */
function bugCommand(caller: Caller, conversation: Conversation, raw: string, value: Record<string, unknown>): { post: { text: string; annotation: ExtensionAnnotation; wake: string[] } } {
  if (conversation.kind !== "project") throw new Error("A bug goes in a project or room. Nothing was sent.");
  if (!raw) throw new Error("Describe the bug. Nothing was sent.");
  const given = Array.isArray(value.assignees) ? (value.assignees as unknown[]).map((id) => String(id).replace(/^@/, "").toLowerCase()).filter(Boolean) : [];
  const assignees = [...new Set(given)];
  if (assignees.length > 1) throw new Error("A bug has one assignee. Nothing was sent.");
  const outsider = assignees.find((id) => !conversation.members.includes(id));
  if (outsider) throw new Error(`@${outsider} is not a member of this conversation. Nothing was sent.`);
  const priority = value.priority === undefined ? "P2" : value.priority;
  if (!PRIORITIES.includes(priority as BugPriority)) throw new Error(`Priority must be one of ${PRIORITIES.join(", ")}. Nothing was sent.`);
  // Who checks its fix (Can #34365): a member, as the assignee is.
  const verifier = typeof value.verifier === "string" ? value.verifier.trim().replace(/^@/, "").toLowerCase() : "";
  if (verifier && !conversation.members.includes(verifier)) throw new Error(`@${verifier} is not a member of this conversation. Nothing was sent.`);
  const task: Task = {
    type: "bug",
    assignees: assignees.map((id) => ({ id, state: "open" })),
    bug: { priority: priority as BugPriority, status: "open", ...(verifier ? { verifier } : {}) },
  };
  return { post: { text: raw, annotation: draw(caller.id, task), wake: assignees.filter((id) => id !== caller.id) } };
}

function keepEvent(value: Record<string, unknown>): void {
  const id = typeof value.id === "string" ? value.id : "";
  if (!id) throw new Error("Event needs id");
  if (db.query("SELECT 1 FROM events WHERE id = ?1").get(id)) return;
  const message = value.message as Message | undefined;
  const conversation = value.conversation as Conversation | undefined;
  const given = value.annotation as ExtensionAnnotation | undefined;
  if (!message || !conversation || !given) throw new Error("Posted event needs message, conversation and annotation");
  // A bug is kept as this version draws it: one replayed from a Hub of before an upgrade gets today's capabilities
  // (Codex #34547), on a new database too.
  const annotation = taskData(given).type === "bug" ? draw(message.from, taskData(given)) : given;
  db.transaction(() => {
    db.query(
      `INSERT INTO tasks (seq, conversation_id, author, message_json, conversation_json, annotation_json, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(seq) DO UPDATE SET message_json=excluded.message_json, conversation_json=excluded.conversation_json,
         annotation_json=excluded.annotation_json, updated_at=excluded.updated_at`
    ).run(message.seq, message.conversationId, message.from, JSON.stringify(message), JSON.stringify(conversation), JSON.stringify(annotation), message.createdAt, Date.now());
    db.query("INSERT INTO events (id, at) VALUES (?1, ?2)").run(id, Date.now());
  })();
}

/**
 * Operation `op` (the Hub's name for one decision) as made before: the task as it is now (a later step stands; it is
 * never made twice), with its notice only while what it did stands (same status, not reopened since). Undefined when
 * it was not made.
 */
function made(op: string, row: TaskRow): ActionAnswer | undefined {
  const done = db.query<{ answer_json: string; at: number }, [string]>("SELECT answer_json, at FROM operations WHERE op = ?1").get(op);
  if (!done) return undefined;
  const answer = JSON.parse(done.answer_json) as ActionAnswer;
  const annotation = JSON.parse(row.annotation_json) as ExtensionAnnotation;
  const reopened = db.query("SELECT 1 FROM task_history WHERE seq = ?1 AND action = 'reopen' AND at >= ?2").get(row.seq, done.at);
  const stands = !reopened && taskData(annotation).bug?.status === taskData(answer.annotation).bug?.status;
  return { annotation, ...(stands && answer.notice ? { notice: answer.notice } : {}) };
}

/**
 * POST /operations/lookup {seq, action, op}: whether that operation was made, and its answer if so; never makes it
 * (the Hub recovering a decision whose answers were lost; Codex #33758, #33763).
 */
function lookup(value: Record<string, unknown>): { made: boolean; answer?: ActionAnswer } {
  const seq = Number(value.seq);
  const action = typeof value.action === "string" ? value.action : "";
  if (!Number.isSafeInteger(seq) || !/^[a-z]+$/.test(action) || typeof value.op !== "string" || !value.op) throw Object.assign(new Error("lookup needs seq, action and op"), { status: 400 });
  const row = db.query<TaskRow, [number]>("SELECT * FROM tasks WHERE seq = ?1").get(seq);
  if (!row) return { made: false };
  const answer = made(`${seq} ${action} ${value.op}`, row);
  return answer ? { made: true, answer } : { made: false };
}

function act(action: string, value: ActionBody): ActionAnswer {
  const row = db.query<TaskRow, [number]>("SELECT * FROM tasks WHERE seq = ?1").get(value.seq);
  if (!row) throw Object.assign(new Error(`Unknown task #${value.seq}`), { status: 404 });
  const op = typeof value.op === "string" && value.op ? `${value.seq} ${action} ${value.op}` : undefined;
  const done = op ? made(op, row) : undefined;
  if (done) return done;
  const annotation = JSON.parse(row.annotation_json) as ExtensionAnnotation;
  const task = taskData(annotation);
  const mine = task.assignees.find((assignee) => assignee.id === value.caller.id);
  const now = Date.now();
  const reason = value.input?.reason?.trim();
  if (task.type === "approval" && ["done", "reject"].includes(action) && (value.caller.kind !== "person" || !value.caller.verified)) {
    throw Object.assign(new Error("Approvals require a signed-in person"), { status: 403 });
  }
  const note = value.input?.note?.trim();
  let notice: Notice | undefined;
  if (task.type === "bug") notice = actBug(action, row, task, value, now);
  else if (action === "cancel") {
    if (row.author !== value.caller.id) throw Object.assign(new Error(`Only @${row.author} may cancel #${value.seq}`), { status: 403 });
    const open = task.assignees.filter((assignee) => live(assignee.state));
    if (open.length === 0) throw Object.assign(new Error(`#${value.seq} is already closed`), { status: 409 });
    for (const assignee of open) Object.assign(assignee, { state: "withdrawn", at: now, ...(reason ? { reason } : {}) });
    notice = { text: `Cancelled by @${value.caller.id}.${reason ? ` ${reason}` : ""}`, wake: open.map((assignee) => assignee.id) };
  } else if (action === "read") {
    if (!mine) throw Object.assign(new Error(`#${value.seq} is not assigned to @${value.caller.id}`), { status: 403 });
    mine.readAt ??= now;
  } else if (action === "accept" || action === "progress" || action === "done" || action === "reject") {
    if (!mine) throw Object.assign(new Error(`#${value.seq} is not assigned to @${value.caller.id}`), { status: 403 });
    if (!live(mine.state)) throw Object.assign(new Error(`#${value.seq} is already ${mine.state} for @${value.caller.id}`), { status: 409 });
    if (action === "accept") {
      if (mine.state === "accepted") throw Object.assign(new Error(`#${value.seq} is already accepted`), { status: 409 });
      mine.state = "accepted";
      mine.at = now;
      mine.readAt ??= now;
    } else if (action === "progress") {
      if (!note) throw new Error("Progress needs a note");
      notice = { text: `@${value.caller.id}: ${note}${value.input?.eta ? ` (ETA ${value.input.eta})` : ""}`, wake: [] };
    } else {
      mine.state = action === "done" ? "done" : "rejected";
      mine.at = now;
      mine.readAt ??= now;
      if (reason) mine.reason = reason;
      // An approval's notice in its buttons' words (Ümit #32718: Maya taps ✓ Approve; "Done by @maya" read oddly).
      const [yes, no] = task.type === "approval" ? ["Approved", "Denied"] : ["Done", "Rejected"];
      notice = {
        text: action === "done" ? `✓ ${yes} by @${value.caller.id}.${reason ? ` ${reason}` : ""}` : `✕ ${no} by @${value.caller.id}.${reason ? ` ${reason}` : ""}`,
        wake: [row.author],
      };
    }
  } else throw Object.assign(new Error(`Unknown task action "${action}"`), { status: 404 });
  const next = draw(row.author, task);
  const message = JSON.parse(row.message_json) as Message;
  message.ext = { ...(message.ext ?? {}), task: next };
  message.task = task;
  const answer: ActionAnswer = { annotation: next, ...(notice ? { notice } : {}) };
  db.transaction(() => {
    db.query("UPDATE tasks SET message_json=?2, annotation_json=?3, updated_at=?4 WHERE seq=?1").run(value.seq, JSON.stringify(message), JSON.stringify(next), now);
    db.query("INSERT OR IGNORE INTO task_history (seq, actor, action, note, at) VALUES (?1, ?2, ?3, ?4, ?5)").run(value.seq, value.caller.id, action, reason ?? note ?? null, now);
    if (op) db.query("INSERT INTO operations (op, seq, answer_json, at) VALUES (?1, ?2, ?3, ?4)").run(op, value.seq, JSON.stringify(answer), now);
  })();
  return answer;
}

const statusWord = (status: string): string => (status === "wontfix" ? "won't fix" : status);
/** "in 6 h", "in 3 days": how far ahead an ETA was set, as its notice says it. */
function inWords(hours: number): string {
  const minutes = Math.round(hours * 60);
  if (minutes < 1) return "in under a minute";
  if (minutes < 60) return `in ${minutes} min`;
  return hours < 48 ? `in ${Number(hours.toFixed(1))} h` : `in ${Number((hours / 24).toFixed(1))} days`;
}
const member = (value: ActionBody, row: TaskRow, id: string): boolean =>
  (value.conversation?.members ?? (JSON.parse(row.conversation_json) as Conversation).members).includes(id);

/** A Won't fix reason: its resolution first ("obsolete: replaced by …", "duplicate of #12"), then any words. */
function resolutionOf(reason: string | undefined, given: number | undefined): { resolution: BugResolution; duplicateOf?: number; rest: string } {
  const text = (reason ?? "").trim();
  const key = Object.keys(RESOLUTIONS)
    .sort((a, b) => b.length - a.length)
    .find((word) => text.toLowerCase().startsWith(word) && !/[a-z0-9]/i.test(text.charAt(word.length)));
  if (!key) fail("Won't fix needs a reason: wai, obsolete, not-reproducible, or duplicate with the bug's number. Nothing changed.");
  const resolution = RESOLUTIONS[key]!;
  let rest = text.slice(key.length).replace(/^[\s:.,;-]+/, "");
  if (resolution !== "duplicate") return { resolution, rest };
  let duplicateOf = given;
  const named = /^(?:of\s+)?#?(\d+)\b[\s:.,;-]*/i.exec(rest);
  if (named) {
    duplicateOf ??= Number(named[1]);
    rest = rest.slice(named[0].length);
  }
  if (duplicateOf === undefined || !Number.isSafeInteger(duplicateOf) || duplicateOf < 1) fail("A duplicate needs the number of the bug it duplicates. Nothing changed.");
  return { resolution, duplicateOf, rest };
}

/** A bug's action; returns its notice. The Hub has checked `allowed` (people: members of its conversation). */
function actBug(action: string, row: TaskRow, task: Task, value: ActionBody, now: number): Notice | undefined {
  const bug = task.bug!;
  const by = value.caller.id;
  const seq = value.seq;
  const assignee = task.assignees[0];
  const input = value.input ?? {};
  const reason = input.reason?.trim();
  const others = (ids: Array<string | undefined>): string[] => [...new Set(ids.filter((id): id is string => !!id && id !== by))];
  // An agent changes bugs it filed or works on; its verifier, also one that is neither, verifies or reopens it.
  const verifying = by === bug.verifier && (action === "verify" || action === "reopen");
  if (value.caller.kind === "agent" && by !== row.author && by !== assignee?.id && !verifying) fail(`@${by} may not change bug #${seq}`, 403);
  const mine = (): TaskAssignee => (assignee?.id === by ? assignee : fail(`#${seq} is not assigned to @${by}`, 403));
  const stillOpen = (): void => {
    if (bug.status !== "open") fail(`Bug #${seq} is already ${statusWord(bug.status)}`, 409);
  };
  switch (action) {
    case "read":
      mine().readAt ??= now;
      return undefined;
    case "accept": {
      const own = mine();
      stillOpen();
      if (own.state === "accepted") fail(`#${seq} is already accepted`, 409);
      Object.assign(own, { state: "accepted", at: now });
      own.readAt ??= now;
      return undefined;
    }
    case "progress": {
      mine();
      stillOpen();
      const note = input.note?.trim();
      if (!note) fail("Progress needs a note");
      return { text: `@${by}: ${note}${input.eta ? ` (ETA ${input.eta})` : ""}`, wake: [] };
    }
    case "done":
    case "fixed": {
      stillOpen();
      bug.status = "fixed";
      if (assignee) Object.assign(assignee, { state: "done", at: now });
      // Its verifier is woken to check the fix (Can #34365): also when it fixed the bug itself, once with its reporter.
      const verifier = bug.verifier;
      const check = verifier
        ? `\n@${verifier}: check the fix, then mark it Verified (agents: message-bus op=verify with message_id ${seq}) or Reopen it saying what is still wrong (op=reopen with a reason).`
        : "";
      return {
        text: `✓ Fixed by @${by}.${reason ? ` ${reason}` : ""}${check}`,
        wake: [...new Set([...others([row.author]), ...(verifier ? [verifier] : [])])],
        ...(verifier ? { verify: [verifier] } : {}),
      };
    }
    case "verify": {
      // Its verifier alone, person or agent, and still a member of its conversation (Can #34365, Codex #34370).
      if (!bug.verifier || bug.verifier !== by || !member(value, row, by)) fail(bug.verifier ? `Only @${bug.verifier} verifies bug #${seq}` : `Bug #${seq} has no verifier`, 403);
      if (bug.status !== "fixed") fail(`Bug #${seq} is ${statusWord(bug.status)}: only a fixed bug is verified`, 409);
      bug.status = "verified";
      bug.verifiedBy = by;
      return { text: `✓ Verified by @${by}.${reason ? ` ${reason}` : ""}`, wake: [] };
    }
    case "eta": {
      // Its assignee or a person of its conversation (Can #34883): an agent that only filed the bug does not promise
      // when someone else fixes it.
      if (value.caller.kind !== "person" && by !== assignee?.id) fail(`Only bug #${seq}'s assignee or a person of its conversation sets its ETA`, 403);
      stillOpen();
      const hours = input.hours;
      const was = bug.eta;
      if (hours === null) {
        if (was === undefined) fail(`Bug #${seq} has no ETA`, 409);
        delete bug.eta;
        return { text: `ETA cleared by @${by} (was ${etaWords(was)}).`, wake: [] };
      }
      if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0 || hours > BUG_ETA_MAX_HOURS) {
        fail(`An ETA is how long from now until it is fixed: hours more than 0 and at most ${BUG_ETA_MAX_HOURS} (30 days). Nothing changed.`);
      }
      bug.eta = Math.round(now + hours * 3_600_000);
      return { text: `ETA: @${by} expects it fixed by ${etaWords(bug.eta)} (${inWords(hours)}).`, wake: [] };
    }
    case "verifier": {
      // People only (Codex #34523): an agent, perhaps the fixer, never names who checks its own fix.
      if (value.caller.kind !== "person") fail(`Only a person of its conversation changes bug #${seq}'s verifier`, 403);
      if (bug.status === "verified") fail(`Bug #${seq} is verified by @${bug.verifiedBy ?? bug.verifier}; reopen it to change its verifier`, 409);
      const to = (input.to ?? "").trim().replace(/^@/, "").toLowerCase();
      if (to === (bug.verifier ?? "")) fail(to ? `@${to} already verifies bug #${seq}` : `Bug #${seq} has no verifier`, 409);
      if (to && !member(value, row, to)) fail(`@${to} is not a member of this conversation. Nothing changed.`);
      const was = bug.verifier;
      if (to) bug.verifier = to;
      else delete bug.verifier;
      const text = !to ? `No verifier (was @${was}), by @${by}.` : was ? `Verifier @${to} (was @${was}), by @${by}.` : `Verifier @${to}, by @${by}.`;
      // Set on a fixed bug: there is a fix to check now.
      return { text, wake: bug.status === "fixed" && to ? others([to]) : [] };
    }
    case "reject":
    case "wontfix": {
      stillOpen();
      const { resolution, duplicateOf, rest } = resolutionOf(reason, input.duplicate_of);
      if (duplicateOf === seq) fail("A bug cannot duplicate itself. Nothing changed.");
      bug.status = "wontfix";
      bug.resolution = resolution;
      if (duplicateOf === undefined) delete bug.duplicateOf;
      else bug.duplicateOf = duplicateOf;
      if (assignee) Object.assign(assignee, { state: "rejected", at: now, ...(reason ? { reason } : {}) });
      const why = resolution === "duplicate" ? `duplicate of #${duplicateOf}` : RESOLUTION_LABEL[resolution];
      return { text: `✕ Won't fix (${why}) by @${by}.${rest ? ` ${rest}` : ""}`, wake: others([row.author]) };
    }
    case "reopen": {
      if (bug.status === "open") fail(`Bug #${seq} is already open`, 409);
      if (verifying && !member(value, row, by)) fail(`@${by} is no longer a member of bug #${seq}'s conversation`, 403);
      bug.status = "open";
      delete bug.resolution;
      delete bug.duplicateOf;
      delete bug.verifiedBy;
      // A reopened bug starts without an ETA: the one given was for the fix that did not hold.
      delete bug.eta;
      if (assignee) {
        assignee.state = "open";
        delete assignee.at;
        delete assignee.reason;
      }
      return { text: `Reopened by @${by}.${reason ? ` ${reason}` : ""}`, wake: others([assignee?.id]) };
    }
    case "assign": {
      const to = (input.to ?? "").trim().replace(/^@/, "").toLowerCase();
      if (to === (assignee?.id ?? "")) fail(to ? `Bug #${seq} is already assigned to @${to}` : `Bug #${seq} has no assignee`, 409);
      const members = value.conversation?.members ?? (JSON.parse(row.conversation_json) as Conversation).members;
      if (to && !members.includes(to)) fail(`@${to} is not a member of this conversation. Nothing changed.`);
      const state = bug.status === "open" ? "open" : bug.status === "wontfix" ? "rejected" : "done";
      task.assignees = to ? [{ id: to, state, ...(state === "open" ? {} : { at: now }) }] : [];
      // An ETA is its assignee's promise (Codex #34944): the next one does not inherit it, else a 30-day ETA of the last
      // one would keep the Hub from asking the new one for a month.
      const was = bug.eta;
      delete bug.eta;
      const text = !to
        ? `Unassigned (was @${assignee!.id}) by @${by}.`
        : assignee
          ? `Reassigned from @${assignee.id} to @${to} by @${by}.`
          : `Assigned to @${to} by @${by}.`;
      const cleared = was === undefined ? "" : `\nETA cleared: the bug has a new assignee (was ${etaWords(was)}).`;
      return { text: `${text}${cleared}`, wake: bug.status === "open" ? others([to]) : [] };
    }
    case "priority": {
      const priority = (input.priority ?? "").trim().toUpperCase() as BugPriority;
      if (!PRIORITIES.includes(priority)) fail(`Priority must be one of ${PRIORITIES.join(", ")}. Nothing changed.`);
      if (priority === bug.priority) fail(`Bug #${seq} is already ${priority}`, 409);
      const was = bug.priority;
      bug.priority = priority;
      return { text: `Priority ${priority} (was ${was}), by @${by}.`, wake: [] };
    }
    default:
      return fail(`Bugs have no "${action}" action`, 404);
  }
}

/**
 * Bug numbers for the Hub's list, highest priority first, then most recently changed. Filters: status (open, fixed,
 * wontfix, or closed for both), priority, assignee (an id, or "none"). The Hub adds the messages and checks access.
 */
function bugs(value: Record<string, unknown>): { bugs: number[] } {
  const status = typeof value.status === "string" ? value.status : "";
  const priority = typeof value.priority === "string" ? value.priority : "";
  const assignee = typeof value.assignee === "string" ? value.assignee : "";
  const rows = db.query<TaskRow, []>("SELECT * FROM tasks WHERE kind = 'bug' ORDER BY updated_at DESC").all();
  return {
    bugs: rows
      .map((row) => ({ seq: row.seq, task: taskData(JSON.parse(row.annotation_json) as ExtensionAnnotation) }))
      .filter(({ task }) => {
        const bug = task.bug!;
        if (status && (status === "closed" ? bug.status === "open" : bug.status !== status)) return false;
        if (priority && bug.priority !== priority) return false;
        if (assignee === "none") return task.assignees.length === 0;
        return !assignee || task.assignees[0]?.id === assignee;
      })
      .sort((a, b) => a.task.bug!.priority.localeCompare(b.task.bug!.priority))
      .map(({ seq }) => seq),
  };
}

/**
 * Bugs' annotations drawn again from their data (Codex #34523): a bug filed before a change of who may do what (the
 * verifier, Can #34365) gets the new capabilities at once, not at its next step. Run at start; the Hub then takes them
 * (POST /queries/annotations).
 */
function redrawBugs(): void {
  const rows = db.query<TaskRow, []>("SELECT * FROM tasks WHERE kind = 'bug'").all();
  const store = db.query("UPDATE tasks SET message_json=?2, annotation_json=?3 WHERE seq=?1");
  db.transaction(() => {
    for (const row of rows) {
      const next = draw(row.author, taskData(JSON.parse(row.annotation_json) as ExtensionAnnotation));
      const json = JSON.stringify(next);
      if (json === row.annotation_json) continue;
      const message = JSON.parse(row.message_json) as Message;
      message.ext = { ...(message.ext ?? {}), task: next };
      store.run(row.seq, JSON.stringify(message), json);
    }
  })();
}
redrawBugs();

/**
 * POST /queries/annotations {kind: "bug"}: every bug's annotation as this service has it, by number, with what makes
 * it that message (its writer, conversation and time; Codex #34587), for the Hub to check before it takes anything.
 */
function annotations(): { annotations: Record<string, { annotation: ExtensionAnnotation; author: string; conversationId: string; createdAt: number }> } {
  const rows = db.query<TaskRow, []>("SELECT * FROM tasks WHERE kind = 'bug'").all();
  return {
    annotations: Object.fromEntries(
      rows.map((row) => [
        String(row.seq),
        { annotation: JSON.parse(row.annotation_json) as ExtensionAnnotation, author: row.author, conversationId: row.conversation_id, createdAt: row.created_at },
      ])
    ),
  };
}

function tasks(value: Record<string, unknown>): TasksResponse {
  const viewer = typeof value.viewer === "string" ? value.viewer : "";
  const box = value.box === "assigned" ? "assigned" : "mine";
  const includeClosed = value.state === "all";
  const rows = db.query<TaskRow, []>("SELECT * FROM tasks ORDER BY seq DESC LIMIT 200").all();
  const selected = rows.filter((row) => {
    const task = taskData(JSON.parse(row.annotation_json) as ExtensionAnnotation);
    const relevant = box === "assigned" ? row.author === viewer : task.assignees.some((assignee) => assignee.id === viewer);
    if (!relevant) return false;
    if (includeClosed) return true;
    return box === "assigned" ? task.assignees.some((assignee) => live(assignee.state)) : task.assignees.some((assignee) => assignee.id === viewer && live(assignee.state));
  });
  const messages = selected.map((row) => {
    const message = JSON.parse(row.message_json) as Message;
    message.ext = { ...(message.ext ?? {}), task: JSON.parse(row.annotation_json) as ExtensionAnnotation };
    message.task = taskData(message.ext.task);
    return message;
  });
  const conversations = [...new Map(selected.map((row) => {
    const conversation = JSON.parse(row.conversation_json) as Conversation;
    return [conversation.id, conversation] as const;
  })).values()];
  const mine = rows.flatMap((row) => taskData(JSON.parse(row.annotation_json) as ExtensionAnnotation).assignees.filter((assignee) => assignee.id === viewer && live(assignee.state)));
  return { messages, conversations, open: mine.length, unread: mine.filter((assignee) => assignee.readAt === undefined).length };
}

/** Steps per page of POST /queries/history. */
const HISTORY_PAGE = 1000;

/**
 * The steps taken from `since` to `until` (ms, both included), in the order they were taken: the record of who did
 * what when, from which the Hub counts bugs fixed and verified while a person was away (Ümit #33323, i9). The Hub adds
 * the messages and checks access. A page at a time (Codex #34963: one capped answer lost the oldest steps): `next`, when
 * there are more, is the `after` of the next page.
 */
function history(value: Record<string, unknown>): { events: Array<{ seq: number; actor: string; action: string; at: number }>; next?: number } {
  const { since, until, after = 0 } = value;
  if (typeof since !== "number" || typeof until !== "number" || !Number.isFinite(since) || !Number.isFinite(until)) fail("since and until must be times in milliseconds");
  if (typeof after !== "number" || !Number.isSafeInteger(after)) fail("after must be the next of the page before");
  const rows = db
    .query<{ id: number; seq: number; actor: string; action: string; at: number }, [number, number, number, number]>(
      "SELECT id, seq, actor, action, at FROM task_history WHERE at BETWEEN ?1 AND ?2 AND id > ?3 ORDER BY id LIMIT ?4"
    )
    .all(since, until, after, HISTORY_PAGE);
  const events = rows.map(({ seq, actor, action, at }) => ({ seq, actor, action, at }));
  return rows.length === HISTORY_PAGE ? { events, next: rows[rows.length - 1]!.id } : { events };
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/bus-extension.json") return json(manifest);
      if (req.method === "GET" && url.pathname === "/api/health") return json({ ok: true });
      if (req.method !== "POST") return error("Not found", 404);
      const { value } = await bodyOf(req);
      if (url.pathname === "/commands/task") return json(command(value));
      if (url.pathname === "/operations/lookup") return json(lookup(value));
      if (url.pathname === "/events") {
        keepEvent(value);
        return json({ ok: true });
      }
      if (url.pathname === "/queries/tasks") return json(tasks(value));
      if (url.pathname === "/queries/bugs") return json(bugs(value));
      if (url.pathname === "/queries/history") return json(history(value));
      if (url.pathname === "/queries/annotations") return json(annotations());
      const action = /^\/actions\/([a-z]+)$/.exec(url.pathname)?.[1];
      if (action) return json(act(action, value as unknown as ActionBody));
      return error("Not found", 404);
    } catch (cause) {
      const value = cause as Error & { status?: number };
      return error(value.message || String(cause), value.status ?? 400);
    }
  },
});

console.log(`task-ext on ${server.url}`);

// Started by `agent-hub serve --tasks` (packages/cli/src/tasks.ts): it ends when that Hub is gone, even one killed
// without the chance to stop it (then this process is given another parent).
const hub = Number(process.env.AGENT_HUB_PARENT_PID);
if (hub > 0) {
  setInterval(() => {
    if (process.ppid !== hub) process.exit(0);
  }, 1000).unref();
}
