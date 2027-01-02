// Task extension: task rules, task history, command parsing and Inbox queries. The bus remains the identity, message,
// access and delivery boundary. Run beside it:
//   TASK_EXT_PORT=7834 bun run packages/task-ext/src/server.ts
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { BugFields, BugLinkKind, BugPriority, BugResolution, Conversation, ExtensionAnnotation, Message, Task, TaskAssignee, TasksResponse } from "@agent-bus/protocol";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { endWithHub } from "../../protocol/src/parent";
import { BUG_BLOCKING_MAX, BUG_ETA_MAX_HOURS, BUG_LINK_KINDS, BUG_PARTS_MAX, BUG_PEOPLE_MAX, BUG_PRIORITIES as PRIORITIES, BUG_RELATED_MAX, bugLinks, etaWords } from "../../protocol/src/types";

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
  -- Each bug's step line of a link change (Ümit #35344), numbered in the order they were made (Codex #35409, #35452):
  -- the Hub applies every one newer than the newest it applied, also one whose answer it lost, oldest first. bugs:
  -- every bug that change touched (JSON numbers), each of which the Hub checks is that same message (Codex #35488).
  CREATE TABLE IF NOT EXISTS link_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seq INTEGER NOT NULL,
    actor TEXT NOT NULL,
    text TEXT NOT NULL,
    bugs TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
// Bugs are listed by kind; a generated column reads it from the annotation, so older rows need no backfill.
if (!db.query<{ name: string }, []>("PRAGMA table_xinfo(tasks)").all().some((column) => column.name === "kind")) {
  db.exec("ALTER TABLE tasks ADD COLUMN kind TEXT GENERATED ALWAYS AS (json_extract(annotation_json, '$.data.type')) VIRTUAL");
}
db.exec("CREATE INDEX IF NOT EXISTS tasks_kind ON tasks(kind, updated_at DESC)");
// A store of an earlier build kept link steps without the bugs of their changes (Codex #35507): those read as null,
// which the Hub cannot check are the same messages there, so it posts none of them.
if (!db.query<{ name: string }, []>("PRAGMA table_info(link_steps)").all().some((column) => column.name === "bugs")) {
  db.exec("ALTER TABLE link_steps ADD COLUMN bugs TEXT");
}
// The steps of a time away, for the morning summary (Ümit #33323, i9: POST /queries/history).
db.exec("CREATE INDEX IF NOT EXISTS task_history_at ON task_history(at)");
// This store's own id, made with it (Codex #35452): link steps are numbered within it, so a Hub that applied those of
// another store (this one made again from nothing) starts again from this one's.
db.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('generation', ?1)").run(randomBytes(16).toString("base64url"));
const GENERATION = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'generation'").get()!.value;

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
    collaborators: { label: "Collaborators…" },
    signoffs: { label: "Sign-offs…" },
    signoff: { label: "Sign off" },
    reporter: { label: "Reporter…" },
    eta: { label: "ETA…" },
    related: { label: "Related bugs…" },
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
          collaborators: { type: "array", items: { type: "string" } },
          verifier: { type: "string" },
          signoffs: { type: "array", items: { type: "string" } },
          reporter: { type: "string" },
          box: { type: "string", enum: ["mine", "assigned"] },
          state: { type: "string", enum: ["open", "all"] },
          message_id: { type: "integer" },
          action: { type: "string", enum: ["accept", "progress", "done", "reject", "cancel", "fixed", "wontfix", "reopen", "assign", "priority", "verify", "signoff"] },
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
  /**
   * `hours`: a bug's ETA, how long from now (null clears it; Can #34883). `add`, `remove`, `kind`: another bug linked or
   * unlinked (Ümit #35344, #35348); of a bug's collaborators and sign-offs, lists of members (listAfter; Can #38410).
   * `fixed_at`: the `fixedAt` of the fix a Verified or a sign-off is about (0: none kept; Codex #38403).
   */
  input?: { reason?: string; note?: string; eta?: string; to?: string; priority?: string; duplicate_of?: number; hours?: number | null; add?: number; remove?: number; kind?: BugLinkKind; fixed_at?: number };
  /**
   * The Hub's name for this one operation (a commit closing its bug: "fixed <repo> <sha>"), sent again when its answer
   * was lost (Codex #33614): the answer kept with the task's state is given again rather than an "already fixed".
   */
  op?: string;
  /**
   * POST /actions/related and /queries/link-steps (Codex #35452): the newest link step the Hub has applied, and of which
   * store (its `generation`).
   */
  after?: number;
  generation?: string;
  /**
   * POST /actions/related (Codex #35488, #35507): the Hub's own message of every bug it locked for this change (one it
   * deleted for good with its project: as it was; Codex #35525), of which this changes none but those that are that very
   * message here too.
   */
  messages?: Record<string, BugMessage>;
}

/**
 * A step's notice. `verify`: whom a bug's Fixed asks to check it (its verifier, Can #34365, and its sign-offs, Can
 * #38410), woken even where a bulk change wakes nobody.
 */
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
  // A bug kept before bugs had links has none (Ümit #35344).
  if (value.type === "bug") bugLinks(value.bug!);
  return value as Task;
}

function draw(author: string, task: Task): ExtensionAnnotation {
  if (task.type === "bug") return drawBug(author, task);
  const open = task.assignees.filter((assignee) => live(assignee.state));
  const allowed: Record<string, string[]> = {};
  for (const assignee of open) {
    allowed[assignee.id] = assignee.state === "open" ? ["accept", "done", "reject", "read"] : ["progress", "done", "reject", "read"];
  }
  // An approval given by mistake can be taken back by who gave it (Ümit #51373).
  if (task.type === "approval") for (const { id, state } of task.assignees) if (state === "done") allowed[id] = ["reject"];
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
  // "related": its links to other bugs (Ümit #35344, #35348), changed whatever its status, by whoever changes the rest.
  const shared = bug.status === "open" ? ["fixed", "done", "wontfix", "reject", "assign", "collaborators", "priority", "related"] : ["reopen", "assign", "collaborators", "priority", "related"];
  // Its ETA (Can #34883): set while it is open by its assignee or any person of its conversation, never by another agent.
  const eta = bug.status === "open" ? ["eta"] : [];
  // Who checks the fix is changed by people of its conversation only, never by an agent (which might be the one whose
  // fix it checks), and not once it is verified (Codex #34523); set at filing, it may be anyone there. Who is told of
  // its comments (Can #35929), as who checks it: people only, but whatever its status, as comments go on after a fix.
  // Whose sign-off is wanted (Can #38410) is changed as who checks it.
  const people = [...(bug.status === "verified" ? shared : [...shared, "verifier", "signoffs", ...eta]), "reporter"];
  const allowed: Record<string, string[]> = { [PEOPLE]: people, [author]: shared };
  // A bug kept before reporters (Can #35929) has its writer as its reporter, as the Hub reads it.
  bug.reporter ??= author;
  if (assignee) {
    const own = bug.status !== "open" ? ["read"] : assignee.state === "open" ? ["accept", "read", ...eta] : ["progress", "read", ...eta];
    allowed[assignee.id] = [...new Set([...shared, ...own])];
  }
  // Its verifier, and only its verifier, marks a fixed bug verified; or reopens it (Can #34365).
  if (bug.verifier && bug.status === "fixed") allowed[bug.verifier] = [...new Set([...(allowed[bug.verifier] ?? []), "verify", "reopen"])];
  // Those asked for a sign-off give it, also once it is verified, or reopen the bug, and so do its collaborators: its
  // verifier may verify it before they have looked (Can #38424, Codex #38432).
  if (bug.status === "fixed" || bug.status === "verified") {
    for (const id of bug.collaborators) allowed[id] = [...new Set([...(allowed[id] ?? []), "reopen"])];
    for (const { id, at } of bug.signoffs) allowed[id] = [...new Set([...(allowed[id] ?? []), ...(at === undefined ? ["signoff"] : []), "reopen"])];
  }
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

/** Participant ids as given in a list: without @, lowercase, each once. */
function idsOf(given: unknown): string[] {
  return Array.isArray(given) ? [...new Set(given.map((id) => String(id).trim().replace(/^@/, "").toLowerCase()).filter(Boolean))] : [];
}

/** Ids in a sentence: "@a", "@a and @b", "@a, @b and @c". */
function idList(ids: readonly string[]): string {
  const names = ids.map((id) => `@${id}`);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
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
  // Who is told of its assignee's comments (Can #35929): the one filing it, or a member named for whom it is filed.
  const named = typeof value.reporter === "string" ? value.reporter.trim().replace(/^@/, "").toLowerCase() : "";
  if (named && !conversation.members.includes(named)) throw new Error(`@${named} is not a member of this conversation. Nothing was sent.`);
  const reporter = named || caller.id;
  // Who helps its assignee and whose OK on the fix is wanted (Can #38410): other members than its assignee and verifier.
  const [collaborators, signoffs] = [idsOf(value.collaborators), idsOf(value.signoffs)];
  if (Math.max(collaborators.length, signoffs.length) > BUG_PEOPLE_MAX) throw new Error(`A bug has at most ${BUG_PEOPLE_MAX} collaborators and ${BUG_PEOPLE_MAX} sign-offs. Nothing was sent.`);
  const stranger = [...collaborators, ...signoffs].find((id) => !conversation.members.includes(id));
  if (stranger) throw new Error(`@${stranger} is not a member of this conversation. Nothing was sent.`);
  const twice = collaborators.find((id) => assignees.includes(id));
  if (twice) throw new Error(`@${twice} is the bug's assignee, so not also a collaborator. Nothing was sent.`);
  if (verifier && signoffs.includes(verifier)) throw new Error(`@${verifier} is the bug's verifier, so not also a sign-off. Nothing was sent.`);
  const task: Task = {
    type: "bug",
    assignees: assignees.map((id) => ({ id, state: "open" })),
    bug: {
      priority: priority as BugPriority,
      status: "open",
      ...(verifier ? { verifier } : {}),
      reporter,
      related: [],
      parts: [],
      blocks: [],
      blockedBy: [],
      collaborators,
      signoffs: signoffs.map((id) => ({ id })),
    },
  };
  return { post: { text: raw, annotation: draw(caller.id, task), wake: [...assignees, ...collaborators].filter((id) => id !== caller.id) } };
}

function keepEvent(value: Record<string, unknown>): void {
  const id = typeof value.id === "string" ? value.id : "";
  if (!id) throw new Error("Event needs id");
  if (db.query("SELECT 1 FROM events WHERE id = ?1").get(id)) return;
  const message = value.message as Message | undefined;
  const conversation = value.conversation as Conversation | undefined;
  const given = value.annotation as ExtensionAnnotation | undefined;
  if (!message || !conversation || !given) throw new Error("Posted event needs message, conversation and annotation");
  const task = taskData(given);
  // A bug's links to other bugs are this service's, changed by POST /actions/related alone (Ümit #35344): the Hub's copy
  // sent again with its message (edited, replayed, retried) may be behind them, a link change whose answer it lost
  // (Codex #35409), so it never rolls them back. A bug not kept here yet (a store made again from nothing) takes its.
  const kept = db.query<{ annotation_json: string }, [number]>("SELECT annotation_json FROM tasks WHERE seq = ?1").get(message.seq);
  const links = task.type === "bug" && kept ? taskData(JSON.parse(kept.annotation_json) as ExtensionAnnotation).bug : undefined;
  if (links) {
    const bug = task.bug!;
    bug.related = links.related;
    bug.parts = links.parts;
    bug.blocks = links.blocks;
    bug.blockedBy = links.blockedBy;
    if (links.partOf === undefined) delete bug.partOf;
    else bug.partOf = links.partOf;
  }
  // A bug is kept as this version draws it: one replayed from a Hub of before an upgrade gets today's capabilities
  // (Codex #34547), on a new database too.
  const annotation = task.type === "bug" ? draw(message.from, task) : given;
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
    const takenBack = action === "reject" && task.type === "approval" && mine.state === "done";
    if (!live(mine.state) && !takenBack) throw Object.assign(new Error(`#${value.seq} is already ${mine.state} for @${value.caller.id}`), { status: 409 });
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
      // Taken back without one, what was said with the yes is no reason for the no (Codex #51414).
      if (reason) mine.reason = reason;
      else delete mine.reason;
      // An approval's notice in its buttons' words (Ümit #32718: Maya taps ✓ Approve; "Done by @maya" read oddly).
      const [yes, no] = task.type === "approval" ? ["Approved", takenBack ? "Approval taken back" : "Denied"] : ["Done", "Rejected"];
      notice = {
        text: action === "done" ? `✓ ${yes} by @${value.caller.id}.${reason ? ` ${reason}` : ""}` : `✕ ${no} by @${value.caller.id}.${reason ? ` ${reason}` : ""}`,
        wake: [row.author],
      };
    }
  } else throw Object.assign(new Error(`Unknown task action "${action}"`), { status: 404 });
  const next = draw(row.author, task);
  // A yes can be taken back from when it is given, but not a tool's "may I run this?" (the Hub names its decision, `op`),
  // which has run; and one that could not stays so whatever comes after, a late "read", say. Here, where every answer,
  // also one looked up later, and the Inbox's copy come from (Codex #51414, #51425).
  if (task.type === "approval") {
    for (const { id, state } of task.assignees) {
      if (state !== "done") continue;
      const given = id === value.caller.id && action === "done";
      if (given ? op : !annotation.allowed[id]?.includes("reject")) next.allowed[id] = next.allowed[id]!.filter((step) => step !== "reject");
    }
  }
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

/** How the notices of a bug's collaborators and sign-offs (Can #38410) say them, and a change of them. */
interface ListWords {
  many: string;
  none: string;
  added(ids: string[]): string;
  removed(ids: string[]): string;
}
const COLLABORATORS: ListWords = {
  many: "collaborators",
  none: "No collaborators",
  added: (ids) => `Collaborator${ids.length > 1 ? "s" : ""} ${idList(ids)}`,
  removed: (ids) => `Collaborator${ids.length > 1 ? "s" : ""} ${idList(ids)} removed`,
};
const SIGNOFFS: ListWords = {
  many: "sign-offs",
  none: "No sign-offs wanted",
  added: (ids) => `Sign-off wanted from ${idList(ids)}`,
  removed: (ids) => `Sign-off no longer wanted from ${idList(ids)}`,
};

/**
 * One of those lists after a step's `add` and `remove`, which change it as it is now, so two people at it at once never
 * undo each other, and what its notice says. Only those added must be members: one who left the conversation can still
 * be taken off. Those who stay are named without @: a notice notifies each person it @mentions, and it is no news to them.
 */
function listAfter(was: string[], value: ActionBody, row: TaskRow, words: ListWords): { now: string[]; added: string[]; text: string } {
  const { add, remove } = (value.input ?? {}) as { add?: string[]; remove?: string[] };
  const [adding, removing] = [idsOf(add), idsOf(remove)];
  const added = adding.filter((id) => !was.includes(id));
  const removed = was.filter((id) => removing.includes(id) && !adding.includes(id));
  if (added.length + removed.length === 0) {
    const named = adding.length > 0 ? adding : removing;
    if (named.length === 0) fail(`Give add or remove: whom to add to bug #${value.seq}'s ${words.many} or take off. Nothing changed.`);
    fail(`${idList(named)} ${named.length > 1 ? "are" : "is"} ${adding.length > 0 ? "already" : "not"} on bug #${value.seq}'s ${words.many}`, 409);
  }
  const outsider = added.find((id) => !member(value, row, id));
  if (outsider) fail(`@${outsider} is not a member of this conversation. Nothing changed.`);
  const now = [...was.filter((id) => !removed.includes(id)), ...added];
  if (now.length > BUG_PEOPLE_MAX) fail(`A bug has at most ${BUG_PEOPLE_MAX} ${words.many}. Nothing changed.`);
  const by = `by @${value.caller.id}.`;
  if (now.length === 0) return { now, added, text: `${words.none} (was ${idList(was)}), ${by}` };
  if (was.length === 0) return { now, added, text: `${words.added(now)}, ${by}` };
  const said = [...(added.length > 0 ? [`${words.added(added)} too`] : []), ...(removed.length > 0 ? [words.removed(removed)] : [])];
  return { now, added, text: `${said.join(". ")} (now ${idList(now).replaceAll("@", "")}), ${by}` };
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
  // An agent changes bugs it filed or works on; its verifier, also one that is neither, verifies or reopens it, one asked
  // for a sign-off gives it or reopens it, and a collaborator reopens it (Can #38424); not a Won't fix (Codex #38432).
  const verifying = by === bug.verifier && (action === "verify" || action === "reopen");
  const reopening = action === "reopen" && bug.status !== "wontfix";
  const signing = bug.signoffs.some(({ id }) => id === by) && (action === "signoff" || reopening);
  const helping = bug.collaborators.includes(by) && reopening;
  if (value.caller.kind === "agent" && by !== row.author && by !== assignee?.id && !verifying && !signing && !helping) fail(`@${by} may not change bug #${seq}`, 403);
  const mine = (): TaskAssignee => (assignee?.id === by ? assignee : fail(`#${seq} is not assigned to @${by}`, 403));
  const stillOpen = (): void => {
    if (bug.status !== "open") fail(`Bug #${seq} is already ${statusWord(bug.status)}`, 409);
  };
  // Verified or a sign-off on the fix its page showed (Codex #38403): the bug may have been reopened and fixed again
  // since. One that names no fix (agents' tools) is about the current one.
  const sameFix = (): void => {
    if (input.fixed_at !== undefined && input.fixed_at !== (bug.fixedAt ?? 0)) fail(`Bug #${seq} was fixed again since: check the new fix.`, 409);
  };
  /** Asks `ids`, in a notice, to check the fix and then `act`. */
  const askCheck = (ids: string[], act: string, op: string): string =>
    `\n${ids.map((id) => `@${id}`).join(" ")}: check the fix, then ${act} (agents: message-bus op=${op} with message_id ${seq}) or Reopen it saying what is still wrong (op=reopen with a reason).`;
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
      // Later than its last fix, whatever the clock says (Codex #38558).
      bug.fixedAt = Math.max(now, (bug.fixedAt ?? 0) + 1);
      bug.fixedBy = by;
      if (assignee) Object.assign(assignee, { state: "done", at: now });
      // Its verifier is woken to check the fix (Can #34365): also when it fixed the bug itself, once with its reporter.
      // So is each member whose sign-off is wanted (Can #38424), but not the agent that fixed it.
      const verifier = bug.verifier;
      const signers = bug.signoffs.flatMap(({ id }) => (id === by && value.caller.kind !== "person" ? [] : [id]));
      const verify = [...(verifier ? [verifier] : []), ...signers];
      const check = `${verifier ? askCheck([verifier], "mark it Verified", "verify") : ""}${signers.length > 0 ? askCheck(signers, "sign off", "signoff") : ""}`;
      return {
        text: `✓ Fixed by @${by}.${reason ? ` ${reason}` : ""}${check}`,
        wake: [...new Set([...others([row.author]), ...verify])],
        ...(verify.length > 0 ? { verify } : {}),
      };
    }
    case "verify": {
      // Its verifier alone, person or agent, and still a member of its conversation (Can #34365, Codex #34370).
      if (!bug.verifier || bug.verifier !== by || !member(value, row, by)) fail(bug.verifier ? `Only @${bug.verifier} verifies bug #${seq}` : `Bug #${seq} has no verifier`, 403);
      if (bug.status !== "fixed") fail(`Bug #${seq} is ${statusWord(bug.status)}: only a fixed bug is verified`, 409);
      sameFix();
      bug.status = "verified";
      bug.verifiedBy = by;
      return { text: `✓ Verified by @${by}.${reason ? ` ${reason}` : ""}`, wake: [] };
    }
    case "signoff": {
      const own = bug.signoffs.find(({ id }) => id === by);
      if (!own || !member(value, row, by)) fail(`@${by} is not asked to sign off bug #${seq}`, 403);
      if (bug.status !== "fixed" && bug.status !== "verified") fail(`Bug #${seq} is ${statusWord(bug.status)}: only a fixed bug is signed off`, 409);
      if (value.caller.kind !== "person" && by === bug.fixedBy) fail(`You fixed bug #${seq} yourself: an agent does not sign off its own fix.`, 403);
      sameFix();
      if (own.at !== undefined) fail(`@${by} already signed off bug #${seq}`, 409);
      own.at = now;
      const given = bug.signoffs.filter(({ at }) => at !== undefined).length;
      return { text: `✓ Signed off by @${by} (${given} of ${bug.signoffs.length}).${reason ? ` ${reason}` : ""}`, wake: [] };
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
      // Its verifier's word on the fix is more than a sign-off (Can #38410).
      bug.signoffs = bug.signoffs.filter(({ id }) => id !== to);
      const text = !to ? `No verifier (was @${was}), by @${by}.` : was ? `Verifier @${to} (was @${was}), by @${by}.` : `Verifier @${to}, by @${by}.`;
      // Set on a fixed bug: there is a fix to check now.
      return { text, wake: bug.status === "fixed" && to ? others([to]) : [] };
    }
    case "collaborators": {
      const { now: ids, added, text } = listAfter(bug.collaborators, value, row, COLLABORATORS);
      if (assignee && added.includes(assignee.id)) fail(`@${assignee.id} is bug #${seq}'s assignee, so not also a collaborator. Nothing changed.`);
      bug.collaborators = ids;
      return { text, wake: bug.status === "open" ? others(added) : [] };
    }
    case "signoffs": {
      // People only, as the verifier: an agent, perhaps the fixer, never chooses whose OK its fix needs.
      if (value.caller.kind !== "person") fail(`Only a person of its conversation changes bug #${seq}'s sign-offs`, 403);
      if (bug.status === "verified") fail(`Bug #${seq} is verified by @${bug.verifiedBy ?? bug.verifier}; reopen it to change its sign-offs`, 409);
      const { now: ids, added, text } = listAfter(bug.signoffs.map(({ id }) => id), value, row, SIGNOFFS);
      if (bug.verifier && added.includes(bug.verifier)) fail(`@${bug.verifier} is bug #${seq}'s verifier, so not also a sign-off. Nothing changed.`);
      bug.signoffs = ids.map((id) => bug.signoffs.find((signoff) => signoff.id === id) ?? { id });
      // Added on a fixed bug: there is a fix to check now, for them alone.
      const asked = bug.status === "fixed" ? others(added).filter((id) => id !== bug.fixedBy) : [];
      return { text: `${text}${asked.length > 0 ? askCheck(asked, "sign off", "signoff") : ""}`, wake: asked };
    }
    case "reporter": {
      // People only, as the verifier (Can #35929): an agent, perhaps the assignee, never chooses who is told of what it
      // says. Never nobody: the bug's comments are for someone.
      if (value.caller.kind !== "person") fail(`Only a person of its conversation changes bug #${seq}'s reporter`, 403);
      const to = (input.to ?? "").trim().replace(/^@/, "").toLowerCase();
      if (!to) fail(`A bug always has a reporter: name a member of its conversation. Nothing changed.`);
      const was = bug.reporter ?? row.author;
      if (to === was) fail(`@${to} already reports bug #${seq}`, 409);
      if (!member(value, row, to)) fail(`@${to} is not a member of this conversation. Nothing changed.`);
      bug.reporter = to;
      return { text: `Reporter: @${to} (was @${was}), by @${by}.`, wake: [] };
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
      if ((verifying || signing || helping) && !member(value, row, by)) fail(`@${by} is no longer a member of bug #${seq}'s conversation`, 403);
      bug.status = "open";
      delete bug.resolution;
      delete bug.duplicateOf;
      delete bug.verifiedBy;
      // `fixedAt` stays, so the next fix is later than this one.
      delete bug.fixedBy;
      // The next fix is another one to sign off.
      bug.signoffs = bug.signoffs.map(({ id }) => ({ id }));
      // A reopened bug starts without an ETA: the one given was for the fix that did not hold.
      delete bug.eta;
      if (assignee) {
        assignee.state = "open";
        delete assignee.at;
        delete assignee.reason;
      }
      return { text: `Reopened by @${by}.${reason ? ` ${reason}` : ""}`, wake: others([assignee?.id, ...bug.collaborators]) };
    }
    case "assign": {
      const to = (input.to ?? "").trim().replace(/^@/, "").toLowerCase();
      if (to === (assignee?.id ?? "")) fail(to ? `Bug #${seq} is already assigned to @${to}` : `Bug #${seq} has no assignee`, 409);
      const members = value.conversation?.members ?? (JSON.parse(row.conversation_json) as Conversation).members;
      if (to && !members.includes(to)) fail(`@${to} is not a member of this conversation. Nothing changed.`);
      const state = bug.status === "open" ? "open" : bug.status === "wontfix" ? "rejected" : "done";
      task.assignees = to ? [{ id: to, state, ...(state === "open" ? {} : { at: now }) }] : [];
      // Whoever is accountable for it is not a helper too (Can #38410).
      bug.collaborators = bug.collaborators.filter((id) => id !== to);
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

/** A bug's links as stored: sorted, each number once. */
const sorted = (seqs: Iterable<number>): number[] => [...new Set(seqs)].sort((a, b) => a - b);

/** Each kind of link as the other bug has it (Can #35720): a part's parent has it as its part, a blocker's bug is blocked. */
const INVERSE: Record<BugLinkKind, BugLinkKind> = { related: "related", "part-of": "has-part", "has-part": "part-of", blocks: "blocked-by", "blocked-by": "blocks" };

/** The links bug `x` has to bug `y`, by kind as said of `x`: one at most, but a store from before Can #35720 may have more. */
function linksTo(x: BugFields, y: number): BugLinkKind[] {
  const has: Record<BugLinkKind, boolean> = {
    related: x.related.includes(y),
    "part-of": x.partOf === y,
    "has-part": x.parts.includes(y),
    blocks: x.blocks.includes(y),
    "blocked-by": x.blockedBy.includes(y),
  };
  return BUG_LINK_KINDS.filter((kind) => has[kind]);
}

/** Bug `x` without any link to bug `y`. */
function unlinkFrom(x: BugFields, y: number): void {
  x.related = x.related.filter((n) => n !== y);
  x.parts = x.parts.filter((n) => n !== y);
  x.blocks = x.blocks.filter((n) => n !== y);
  x.blockedBy = x.blockedBy.filter((n) => n !== y);
  if (x.partOf === y) delete x.partOf;
}

/** How the step line of a bug says the link it had to bug `y` that a link of another kind replaced (Can #35720). */
function wasLinked(kind: BugLinkKind, y: number): string {
  if (kind === "related") return `was related to #${y}`;
  if (kind === "part-of") return `was part of #${y}`;
  if (kind === "has-part") return `#${y} was a part of this bug`;
  return kind === "blocks" ? `was blocking #${y}` : `was blocked by #${y}`;
}

/**
 * POST /actions/related (Ümit #35344, #35348, Can #35720): bug `seq` linked with another bug (`input.add`) or unlinked
 * from it (`input.remove`), every bug it touches changed in one transaction. Kind "related": two different bugs that
 * belong together, each listing the other. Kind "part-of": `seq` becomes a part of the other (its one `partOf`,
 * replacing any it had; the other lists it in `parts`); "has-part": the other becomes a part of `seq` likewise; never a
 * part of itself nor of one of its own parts, however deep; removed, the part-of link between the two goes, whichever
 * is the part. Kind "blocks": `seq` blocks the other (in its `blocks`, the other's `blockedBy`); "blocked-by": the
 * other blocks `seq`; never in a circle; removed, the blocking link between the two goes, whichever blocks. Two bugs
 * have one link at most (Can #35720): a link of another kind between them replaces theirs, and each line says what it
 * was. Already so: nothing changes. The Hub has checked `allowed` on `seq` and that the caller reads the bug added, on
 * its copies brought in line with `linkSteps` first. It answers with `linkSteps`: this change's steps (none when
 * nothing changed), and any the Hub has not applied.
 */
function relate(value: ActionBody): LinkSteps {
  const { seq, caller } = value;
  const by = caller.id;
  const input = value.input ?? {};
  const kind = input.kind ?? "related";
  if (!BUG_LINK_KINDS.includes(kind)) fail(`kind must be one of ${BUG_LINK_KINDS.join(", ")}. Nothing changed.`);
  const adding = input.add !== undefined;
  const other = adding ? input.add : input.remove;
  if (adding === (input.remove !== undefined) || typeof other !== "number" || !Number.isSafeInteger(other) || other < 1) {
    fail("Give add or remove: the other bug's number. Nothing changed.");
  }
  if (other === seq) {
    const what = kind === "related" ? "be related to" : kind === "blocks" || kind === "blocked-by" ? "block" : "be a part of";
    fail(`Bug #${seq} cannot ${what} itself. Nothing changed.`);
  }
  const found = new Map<number, { row: TaskRow; task: Task }>();
  const find = (n: number): { row: TaskRow; task: Task } | undefined => {
    if (!found.has(n)) {
      const row = db.query<TaskRow, [number]>("SELECT * FROM tasks WHERE seq = ?1").get(n);
      if (row) found.set(n, { row, task: taskData(JSON.parse(row.annotation_json) as ExtensionAnnotation) });
    }
    return found.get(n);
  };
  const bugOf = (n: number) => {
    const entry = find(n) ?? fail(`There is no bug #${n}. Nothing changed.`, 404);
    return entry.task.bug ?? fail(`#${n} is not a bug. Nothing changed.`);
  };
  const mine = bugOf(seq);
  // As for its other changes: an agent changes bugs it filed or works on.
  const { row, task } = find(seq)!;
  if (caller.kind === "agent" && by !== row.author && by !== task.assignees[0]?.id) fail(`@${by} may not change bug #${seq}`, 403);
  // Unlinked from a bug Tasks does not have (its store made again after the Hub deleted that bug for good with its
  // project; Codex #35525): only this one changes.
  const theirs = adding || find(other) ? bugOf(other) : undefined;
  // That very bug of the Hub's, each bug the change touches (Codex #35488): a store of another Hub has other bugs at these
  // numbers. Only bugs the Hub sent, those it locked (Codex #35507): the bug this one is a part of in Tasks may be one the
  // Hub has as another message, or not as this one's at all; a change on it would show nowhere on the Hub.
  const same = (n: number): void => {
    const [given, kept] = [value.messages?.[n], messageOf(find(n)!.row)];
    if (!given || given.id !== kept.id || given.author !== kept.author || given.createdAt !== kept.createdAt) {
      fail(`#${n} is another message in Tasks than on the Hub (its store is another Hub's?). Nothing changed.`, 409);
    }
  };
  same(seq);
  if (theirs) same(other);
  const said = new Map<number, string>();
  const say = (n: number, text: string, was: string[] = []): void => void said.set(n, `${text}${was.length > 0 ? ` (${was.join("; ")})` : ""}, by @${by}.`);
  if (adding) {
    const added = bugOf(other);
    const [had, hadThere] = [linksTo(mine, other), linksTo(added, seq)];
    if (had.length === 1 && had[0] === kind && hadThere.length === 1 && hadThere[0] === INVERSE[kind]) return linkSteps(value);
    // One link between two bugs (Can #35720): whatever they had goes in this same change, each line saying what it was.
    const was = new Map([
      [seq, had.map((k) => wasLinked(k, other))],
      [other, hadThere.map((k) => wasLinked(k, seq))],
    ]);
    unlinkFrom(mine, other);
    unlinkFrom(added, seq);
    if (kind === "related") {
      for (const [n, bug] of [[seq, mine], [other, added]] as const) {
        if (bug.related.length >= BUG_RELATED_MAX) fail(`Bug #${n} is already related to ${BUG_RELATED_MAX} bugs, the most it may be. Nothing changed.`, 409);
      }
      mine.related = sorted([...mine.related, other]);
      added.related = sorted([...added.related, seq]);
      say(seq, `Related to #${other}`, was.get(seq));
      say(other, `Related to #${seq}`, was.get(other));
    } else if (kind === "part-of" || kind === "has-part") {
      const [part, whole] = kind === "part-of" ? [seq, other] : [other, seq];
      const [ofPart, ofWhole] = [bugOf(part), bugOf(whole)];
      // No circle (Ümit #35348): the bigger bug is not the part's part, nor a part of one of its parts; the link between
      // the two, gone above, aside (Can #35720): made the other way round, it is replaced, no circle.
      const below = new Set<number>();
      const next = [...ofPart.parts];
      while (next.length > 0) {
        const n = next.pop()!;
        if (below.has(n)) continue;
        below.add(n);
        next.push(...(find(n)?.task.bug?.parts ?? []));
      }
      if (below.has(whole)) fail(`#${whole} is a part of bug #${part} (through its parts): a bug cannot be a part of its own part. Nothing changed.`, 409);
      if (ofWhole.parts.length >= BUG_PARTS_MAX) fail(`Bug #${whole} already has ${BUG_PARTS_MAX} parts, the most it may have. Nothing changed.`, 409);
      // The part's bigger bug till now, another than `whole`: it is a part of one bug at most.
      const before = ofPart.partOf;
      const old = before === undefined ? undefined : find(before)?.task.bug;
      if (before !== undefined && old) {
        old.parts = old.parts.filter((n) => n !== part);
        say(before, `#${part} is no longer a part of this bug`);
      }
      ofPart.partOf = whole;
      ofWhole.parts = sorted([...ofWhole.parts, part]);
      say(part, `Part of #${whole}`, [...(before === undefined ? [] : [`was part of #${before}`]), ...was.get(part)!]);
      say(whole, `#${part} is now a part of this bug`, was.get(whole));
    } else {
      const [blocker, blocked] = kind === "blocks" ? [seq, other] : [other, seq];
      const [ofBlocker, ofBlocked] = [bugOf(blocker), bugOf(blocked)];
      // No circle (Can #35720): the bug to be blocked does not block, through the bugs it blocks, the one blocking it.
      const ahead = new Set<number>();
      const next = [...ofBlocked.blocks];
      while (next.length > 0) {
        const n = next.pop()!;
        if (ahead.has(n)) continue;
        ahead.add(n);
        next.push(...(find(n)?.task.bug?.blocks ?? []));
      }
      if (ahead.has(blocker)) fail(`#${blocked} blocks bug #${blocker} through the bugs it blocks: bugs cannot block each other in a circle. Nothing changed.`, 409);
      if (ofBlocker.blocks.length >= BUG_BLOCKING_MAX) fail(`Bug #${blocker} already blocks ${BUG_BLOCKING_MAX} bugs, the most it may. Nothing changed.`, 409);
      if (ofBlocked.blockedBy.length >= BUG_BLOCKING_MAX) fail(`Bug #${blocked} is already blocked by ${BUG_BLOCKING_MAX} bugs, the most it may be. Nothing changed.`, 409);
      ofBlocker.blocks = sorted([...ofBlocker.blocks, blocked]);
      ofBlocked.blockedBy = sorted([...ofBlocked.blockedBy, blocker]);
      say(blocker, `Blocks #${blocked}`, was.get(blocker));
      say(blocked, `Blocked by #${blocker}`, was.get(blocked));
    }
  } else if (kind === "related") {
    if (!mine.related.includes(other) && !theirs?.related.includes(seq)) return linkSteps(value);
    mine.related = mine.related.filter((n) => n !== other);
    say(seq, `No longer related to #${other}`);
    if (theirs) {
      theirs.related = theirs.related.filter((n) => n !== seq);
      say(other, `No longer related to #${seq}`);
    }
  } else if (kind === "part-of" || kind === "has-part") {
    const [part, whole] = mine.partOf === other ? [seq, other] : (theirs ? theirs.partOf === seq : mine.parts.includes(other)) ? [other, seq] : [];
    if (part === undefined || whole === undefined) return linkSteps(value);
    const [ofPart, ofWhole] = [find(part)?.task.bug, find(whole)?.task.bug];
    if (ofPart) {
      delete ofPart.partOf;
      say(part, `No longer part of #${whole}`);
    }
    if (ofWhole) {
      ofWhole.parts = ofWhole.parts.filter((n) => n !== part);
      say(whole, `#${part} is no longer a part of this bug`);
    }
  } else {
    const [blocker, blocked] = mine.blocks.includes(other) || theirs?.blockedBy.includes(seq) ? [seq, other] : mine.blockedBy.includes(other) || theirs?.blocks.includes(seq) ? [other, seq] : [];
    if (blocker === undefined || blocked === undefined) return linkSteps(value);
    const [ofBlocker, ofBlocked] = [find(blocker)?.task.bug, find(blocked)?.task.bug];
    if (ofBlocker) {
      ofBlocker.blocks = ofBlocker.blocks.filter((n) => n !== blocked);
      say(blocker, `No longer blocks #${blocked}`);
    }
    if (ofBlocked) {
      ofBlocked.blockedBy = ofBlocked.blockedBy.filter((n) => n !== blocker);
      say(blocked, `No longer blocked by #${blocker}`);
    }
  }
  for (const n of said.keys()) same(n);
  const now = Date.now();
  const changes = [...said].map(([n, text]) => {
    const { row, task } = find(n)!;
    const annotation = draw(row.author, task);
    const message = JSON.parse(row.message_json) as Message;
    message.ext = { ...(message.ext ?? {}), task: annotation };
    message.task = task;
    return { seq: n, message, annotation, text };
  });
  db.transaction(() => {
    for (const { seq: n, message, annotation, text } of changes) {
      db.query("UPDATE tasks SET message_json=?2, annotation_json=?3, updated_at=?4 WHERE seq=?1").run(n, JSON.stringify(message), JSON.stringify(annotation), now);
      db.query("INSERT OR IGNORE INTO task_history (seq, actor, action, note, at) VALUES (?1, ?2, ?3, ?4, ?5)").run(n, by, "related", text, now);
      db.query("INSERT INTO link_steps (seq, actor, text, bugs, at) VALUES (?1, ?2, ?3, ?4, ?5)").run(n, by, text, JSON.stringify(sorted(said.keys())), now);
    }
  })();
  return linkSteps(value);
}

/**
 * A bug's step line of a link change, numbered in the order they were made (Codex #35409). `bugs`: every bug that change
 * touched, this one too (Codex #35488); null of a step an earlier build kept (Codex #35507).
 */
interface LinkStep {
  id: number;
  seq: number;
  by: string;
  text: string;
  bugs: number[] | null;
}

/**
 * What makes a bug kept here that very message of the Hub's (Codex #34587, #35488): its id, writer and time, none of which
 * a move to another room changes.
 */
interface BugMessage {
  id: string;
  author: string;
  createdAt: number;
}

const messageOf = (row: TaskRow): BugMessage => ({ id: (JSON.parse(row.message_json) as Message).id, author: row.author, createdAt: row.created_at });

interface LinkSteps {
  generation: string;
  /** The newest step of this store (0: none). */
  latest: number;
  steps: LinkStep[];
  bugs: Array<{ seq: number; annotation: ExtensionAnnotation }>;
  /** The message of each bug named here (`bugs`, those they link, those of `steps`), by number (Codex #35488). */
  messages: Record<string, BugMessage>;
}

/**
 * The link steps the Hub has not applied (Codex #35452): POST /queries/link-steps, and POST /actions/related's answer,
 * the same whether it changed anything or not. Every step newer than the Hub's mark (`after`), oldest first, and every
 * bug they touched as it is now. A mark of another store (`generation`: this one was made again from nothing) or ahead
 * of this one's newest (a copy of it from before) gets no steps, which belong to another history, but every bug as it
 * is now: the Hub takes their links as they are and applies the steps from this store's newest on. Numbers alone may
 * name other bugs on the Hub (a store of another Hub; Codex #35488): with each bug named, its message, which the Hub
 * checks before it takes any of it.
 */
function linkSteps(value: ActionBody | Record<string, unknown>): LinkSteps {
  const after = typeof value.after === "number" && Number.isSafeInteger(value.after) ? value.after : 0;
  const latest = db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM link_steps").get()?.id ?? 0;
  const bugRow = (n: number) => db.query<TaskRow, [number]>("SELECT * FROM tasks WHERE seq = ?1 AND kind = 'bug'").get(n);
  let steps: LinkStep[] = [];
  let rows: TaskRow[];
  if (value.generation !== GENERATION || after > latest) {
    rows = db.query<TaskRow, []>("SELECT * FROM tasks WHERE kind = 'bug' ORDER BY seq").all();
  } else {
    steps = db
      .query<Omit<LinkStep, "bugs"> & { bugs: string | null }, [number]>("SELECT id, seq, actor AS by, text, bugs FROM link_steps WHERE id > ?1 ORDER BY id")
      .all(after)
      .map((step) => ({ ...step, bugs: step.bugs === null ? null : (JSON.parse(step.bugs) as number[]) }));
    rows = sorted(steps.flatMap((step) => step.bugs ?? [step.seq])).flatMap((n) => bugRow(n) ?? []);
  }
  const messages: Record<string, BugMessage> = {};
  for (const row of rows) {
    messages[row.seq] = messageOf(row);
    const bug = taskData(JSON.parse(row.annotation_json) as ExtensionAnnotation).bug!;
    for (const n of [...bug.related, ...bug.parts, ...(bug.partOf === undefined ? [] : [bug.partOf]), ...bug.blocks, ...bug.blockedBy]) {
      const linked = messages[n] ? undefined : bugRow(n);
      if (linked) messages[n] = messageOf(linked);
    }
  }
  return { generation: GENERATION, latest, steps, bugs: rows.map((row) => ({ seq: row.seq, annotation: JSON.parse(row.annotation_json) as ExtensionAnnotation })), messages };
}

/**
 * Bug numbers for the Hub's list, highest priority first (not with `recent`), then most recently changed. Filters: status
 * (open, fixed, wontfix, or closed for both), priority, assignee (an id, or "none"). The Hub adds the messages and checks access.
 */
function bugs(value: Record<string, unknown>): { bugs: number[] } {
  const status = typeof value.status === "string" ? value.status : "";
  const priority = typeof value.priority === "string" ? value.priority : "";
  const assignee = typeof value.assignee === "string" ? value.assignee : "";
  const rows = db.query<TaskRow, []>("SELECT * FROM tasks WHERE kind = 'bug' ORDER BY updated_at DESC").all();
  const byPriority = value.recent !== true;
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
      .sort((a, b) => (byPriority ? a.task.bug!.priority.localeCompare(b.task.bug!.priority) : 0))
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
      if (url.pathname === "/queries/link-steps") return json(linkSteps(value));
      const action = /^\/actions\/([a-z]+)$/.exec(url.pathname)?.[1];
      // Before the other actions: it changes more than one bug (Ümit #35344).
      if (url.pathname === "/actions/related") return json(relate(value as unknown as ActionBody));
      if (action) return json(act(action, value as unknown as ActionBody));
      return error("Not found", 404);
    } catch (cause) {
      const value = cause as Error & { status?: number };
      return error(value.message || String(cause), value.status ?? 400);
    }
  },
});

console.log(`task-ext on ${server.url}`);
endWithHub();
