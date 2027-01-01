import { Database } from "bun:sqlite";
import {
  ALL_CONVERSATION_ID,
  foldText,
  matchText,
  searchQuery,
  type SearchMatch,
  type CommitReceipt,
  type ApprovalDecision,
  type CommitReview,
  type ReviewVerdict,
  type PermissionState,
  baseAgentId,
  canonicalAddress,
  BUG_PEOPLE_MAX,
  BUG_PRIORITIES,
  bugLinks,
  DEFAULT_AGENT_SETTINGS,
  isJsonObject,
  qualifiedAgentId,
  QUOTE_TEXT_CHARS,
  slugifyId,
  SYSTEM_AGENT_ID,
  UNANSWERED_NOTICES,
  type AgentIdentity,
  type AgentSettings,
  type Conversation,
  type ConversationKind,
  type FileRef,
  type ForwardedMessage,
  type Message,
  type MessageForward,
  type MisplacedMessage,
  type Receipt,
  type Reaction,
  type Highlight,
  type NotifyFrom,
  type NotifyFromChoices,
  type NotifyLevel,
  type ParticipantKind,
  type PinnedMessage,
  type Bookmark,
  type BugFormRoom,
  type OwnTask,
  type ReadMark,
  type ReadMarks,
  type ProjectVisibility,
  type Quote,
  type Checklist,
  type ChecklistItem,
  type Task,
  type TaskState,
  type TaskType,
  type MessageExtensions,
  type SharedFile,
  type StatsResponse,
  type ThreadSummary,
  isAgentVoice,
  REQUEST_CHECK,
  type RequestCheck,
} from "@agent-bus/protocol";
import { checklistItemId, checklistMarkdown, checklistTicks, parseChecklistMarkdown } from "./checklist-items";

const UNANSWERED_NOTICES_SQL = [...UNANSWERED_NOTICES].map((source) => `'${source}'`).join(", ");

/** A relayed "may I run this?" as stored (permissions.ts); command_json and cwd are null once it is settled. */
export interface PermissionRow {
  id: string;
  seq: number;
  agent: string;
  token_hash: string;
  session: string;
  harness: string;
  assignee: string;
  tool: string;
  command_json: string | null;
  cwd: string | null;
  digest: string;
  created_at: number;
  expires_at: number;
  state: PermissionState;
  decided_by: string | null;
  decided_at: number | null;
  cancelled: number;
  /** The decision taken ("done", "reject") while deciding. */
  claim_action: string | null;
}

/** A checklist as stored: the protocol's without its derived markdown and ticks, with the next item's number. */
export type StoredChecklist = Omit<Checklist, "text" | "ticks"> & { nextId: number };

interface ChecklistRow {
  updated_at: number;
  updated_by: string;
  owner: string | null;
  assignees_json: string | null;
  items_json: string | null;
  version: number | null;
  pinned: number | null;
  next_id: number | null;
  title: string | null;
  intro: string | null;
}

/** Stored participant; `online`/`connections` are live state added by the server. */
export interface ParticipantRecord {
  id: string;
  kind: ParticipantKind;
  harness: string | null;
  path: string | null;
  name: string | null;
  host: string | null;
  settings: AgentSettings;
  deliveredSeq: number;
  createdAt: number;
  lastSeenAt: number;
  /** Agents: when the person last closed it on purpose; null since it last connected (Participant.quitAt). */
  quitAt: number | null;
}

export interface JoinResult {
  participant: ParticipantRecord;
  /** True when this (host, path|name) had never joined before. */
  isNew: boolean;
  /** When it was last seen before this join (now for a new one): a retired agent comes back without backlog. */
  seenBefore: number;
}

/** An agent joined from a folder whose agent was renamed (and moved) by `agent-bus rename-agent`. */
/** A verdict as kept: with the reviewer's bindings when it was given (`credential`: a token hash, never sent out). */
export type StoredReview = Omit<CommitReview, "standing" | "afterDecision"> & { posterShared: boolean; credential: string | null };

export class AgentRenamedError extends Error {
  constructor(
    readonly oldId: string,
    readonly newId: string,
    readonly newPath: string | undefined
  ) {
    super(
      `@${oldId} was renamed to @${newId}${newPath ? `, which lives in ${newPath}` : ""}. Start the harness ${newPath ? `in ${newPath}` : `as @${newId}`}; this session is not joined.`
    );
  }
}

export interface NewMessage {
  conversationId: string;
  from: string;
  fromKind: ParticipantKind;
  text: string;
  files: FileRef[];
  createdAt: number;
  /** Agent ids the message is sent to (receipts start undelivered). */
  recipients: string[];
  /** Sessions the writer chose for some recipients (`@id-2`, the website's picker). */
  sessions?: ReadonlyMap<string, number>;
  /** The writing agent's session number, when it has several live sessions. */
  fromSession?: number;
  /** The message this one replies to (same conversation). */
  replyToSeq?: number;
  /** The part of that message it answers, when not all of it (a paragraph; Ümit #13981). */
  quoteText?: string;
  /** Human messages while authentication is on: written from a signed-in session (true) or not (false). */
  verified?: boolean;
  /** Agent ids whose harness should start a turn for this message. */
  wake?: string[];
  /** The wake list asked for when the wake budget held it back (Message.wouldWake; Can #36508). */
  wouldWake?: string[];
  /** State attached by extensions. */
  ext?: MessageExtensions;
  /** Logical producer displayed through the shared @system identity. */
  systemSource?: string;
  expiresAt: number;
  /** A copy of the message it forwards (Message.forwarded; Can #12470). */
  forwarded?: ForwardedMessage;
  /** Instructions for agents, from a person (Message.instructions; Can #31593). */
  instructions?: string;
  /** It may be in the wrong room or thread (Message.misplaced; Ümit #35075). */
  misplaced?: MisplacedMessage;
  /** People it is for though it names none of them (Message.notifies; Can #35929). */
  notifies?: string[];
  /**
   * The agent on `wake` only as its bug's reporter (Can #35929), not asked for otherwise: left out of the wakes a
   * self-reply to it continues, as the reporter may have changed since (Codex #35981).
   */
  reporterWake?: string;
}

interface ReceiptRow {
  seq: number;
  recipient: string;
  delivered_at: number | null;
  seen_at: number | null;
  session: number | null;
  expired_at: number | null;
}

interface ParticipantRow {
  id: string;
  kind: string;
  harness: string | null;
  path: string | null;
  name: string | null;
  host: string | null;
  settings_json: string;
  delivered_seq: number;
  created_at: number;
  last_seen_at: number;
  quit_at: number | null;
}

/** Column for queries over `conversations c`: the parent project's name. */
const PARENT_NAME = "(SELECT p.name FROM conversations p WHERE p.id = c.parent_id) AS parent_name";

/** A member of a conversation, as stored: their notification level. */
interface MemberRow {
  participant_id: string;
  notify: string | null;
  seen_at: number | null;
}

interface ConversationRow {
  id: string;
  kind: string;
  /** The members, kept for readers of the database that predate projects (Ali's hourly scan). */
  addressed_json: string;
  name: string | null;
  topic: string | null;
  visibility: string | null;
  archived: number | null;
  /** Null for root projects and unattached groups (and on databases from before the column). */
  parent_id?: string | null;
  /** The parent's name, joined in by the queries that read conversations. */
  parent_name?: string | null;
  created_at: number;
  last_message_at: number;
  room?: number | null;
  /** The name people read (#10623); null on databases from before the column, and when the address is the name. */
  title?: string | null;
  /** Its owner (Can #31609); null when none was named, and on databases from before the column. */
  owner?: string | null;
}

interface MessageRow {
  seq: number;
  id: string;
  conversation_id: string;
  from_id: string;
  from_kind: string;
  text: string;
  files_json: string;
  created_at: number;
  reply_to_seq: number | null;
  /** The message it really answered, once that one moved away alone (Ümit #40716; leaveAnswers); null: reply_to_seq is it. */
  answered_seq?: number | null;
  quote_text: string | null;
  verified: number | null;
  from_session: number | null;
  expires_at: number | null;
  wake_json?: string | null;
  /** The wake list asked for when the wake budget held it back (Can #36508); null: it woke whom it asked to. */
  would_wake_json?: string | null;
  /** Legacy task column is read once into ext_json, then ignored. */
  task_json?: string | null;
  ext_json?: string | null;
  system_source?: string | null;
  edited_at?: number | null;
  deleted_at?: number | null;
  /** Who deleted it when not its writer (Can #36411); null: its writer did, or it is not deleted. */
  deleted_by?: string | null;
  /** The person who last moved it when not its writer (Codex #36475); null: never moved by anyone else. */
  moved_by?: string | null;
  forwarded_json?: string | null;
  instructions?: string | null;
  /** The first message of its reply chain (itself for a first message); null only before the startup backfill. */
  thread_id?: number | null;
  /** JSON array of the sub-thread starts on its path, oldest first; null when none. */
  thread_knots?: string | null;
  /** Message.misplaced as JSON (Ümit #35075); null when it is not flagged. */
  misplaced_json?: string | null;
  /** Message.notifies as JSON (Can #35929); null when it notifies nobody unnamed. */
  notifies_json?: string | null;
  /** NewMessage.reporterWake (Codex #35981); null when nobody was woken only as a bug's reporter. */
  reporter_wake?: string | null;
}

interface FileRow {
  id: string;
  name: string;
  size: number;
  mime_type: string;
  sha256: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'human')),
  harness TEXT,
  path TEXT,
  name TEXT,
  host TEXT,
  settings_json TEXT NOT NULL,
  delivered_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS participants_agent_path_harness
  ON participants(host, path, COALESCE(harness, '')) WHERE kind = 'agent' AND path IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS participants_agent_name_harness
  ON participants(host, name, COALESCE(harness, '')) WHERE kind = 'agent' AND name IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('all', 'dm', 'group', 'project')),
  addressed_json TEXT NOT NULL,
  name TEXT,
  topic TEXT,
  visibility TEXT CHECK (visibility IN ('open', 'discoverable', 'private')),
  archived INTEGER,
  created_at INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  participant_id TEXT NOT NULL,
  -- null: "all"; else "mentions" or "none" (NotifyLevel)
  notify TEXT,
  -- people: the time of the newest message they have seen here (Ümit #12323); null: not yet
  seen_at INTEGER,
  PRIMARY KEY (conversation_id, participant_id)
);
CREATE INDEX IF NOT EXISTS conversation_members_participant
  ON conversation_members(participant_id);

-- Ids of group conversations merged into another (old links keep working).
CREATE TABLE IF NOT EXISTS conversation_aliases (
  old_id TEXT PRIMARY KEY,
  new_id TEXT NOT NULL
);

-- Old ids of renamed agents (agent-bus rename-agent; Can #13874): "@old" still reaches the agent.
CREATE TABLE IF NOT EXISTS participant_aliases (
  old_id TEXT PRIMARY KEY,
  new_id TEXT NOT NULL,
  renamed_at INTEGER NOT NULL
);

-- Who pinned which conversation: it sorts first in their sidebar. Anyone who can see a project may pin it, member or
-- not (Can, 15 Nov: pinned from "Other projects").
CREATE TABLE IF NOT EXISTS pins (
  participant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (participant_id, conversation_id)
);

-- A conversation's checklist (Checklist in the protocol): its items (items_json) with stable ids, done states and
-- owners; text and ticks_json are derived from them. owner is the list's creator. version grows with every change.
CREATE TABLE IF NOT EXISTS checklists (
  conversation_id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  ticks_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  owner TEXT,
  assignees_json TEXT,
  items_json TEXT,
  version INTEGER,
  pinned INTEGER,
  next_id INTEGER,
  title TEXT,
  intro TEXT
);

-- Scheduled work (scheduled.ts; Ümit #33323): a conversation's scheduled tasks (days: bit d = weekday d, 0 = Sunday;
-- minute: past midnight in time_zone), and what became of each due time (outcome posted, open, missed, left,
-- archived; seq: the task posted, or the open run that kept it back). Deleted with their conversation.
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  assignee TEXT NOT NULL,
  text TEXT NOT NULL,
  days INTEGER NOT NULL,
  minute INTEGER NOT NULL,
  time_zone TEXT NOT NULL,
  next_due_at INTEGER NOT NULL,
  paused_at INTEGER,
  paused_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduled_tasks_conversation ON scheduled_tasks(conversation_id);
CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(next_due_at) WHERE paused_at IS NULL;
CREATE TABLE IF NOT EXISTS scheduled_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scheduled_id INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  seq INTEGER
);
CREATE INDEX IF NOT EXISTS scheduled_runs_task ON scheduled_runs(scheduled_id, id);
-- The runs agents got of work they set up for themselves (Codex #50581): kept also when that work is deleted, so that
-- setting it up anew gives no second turn.
CREATE TABLE IF NOT EXISTS scheduled_own_runs (
  seq INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  scheduled_id INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduled_own_runs_agent ON scheduled_own_runs(agent, at);

-- Messages pinned in their conversation (#10757): a reference, never a copy; unpinning keeps the message.
CREATE TABLE IF NOT EXISTS pinned_messages (
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  pinned_by TEXT NOT NULL,
  pinned_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, seq)
);

-- Thread titles (Can #17615), by the thread's root message (seqs are global). While a thread has no title, a row
-- records the latest delivery that asked an agent for one (asked_to, asked_seq), so one message asks one agent.
-- parent_root: on a sub-thread (Ümit #23979), the root of the thread it branches from; null for a thread.
-- first_title: the first title it had, which later ones do not change: a bug filed with a title alone has it as its text.
-- untitled: nobody chose the title, it is the first line of a bug's text; the agent that filed it may still give it one.
CREATE TABLE IF NOT EXISTS thread_titles (
  root_seq INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  title TEXT,
  set_by TEXT,
  set_at INTEGER,
  asked_to TEXT,
  asked_seq INTEGER,
  parent_root INTEGER,
  first_title TEXT,
  untitled INTEGER NOT NULL DEFAULT 0
);

-- Emoji on a paragraph of a message (Ümit #27997): \`part\` counts its paragraphs from 0. Everyone who reads it sees them.
CREATE TABLE IF NOT EXISTS reactions (
  seq INTEGER NOT NULL,
  part INTEGER NOT NULL,
  emoji TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (seq, part, emoji, participant_id)
);

-- Words of a message someone highlighted (Ümit #27997, #28007): everyone who reads it sees them marked. \`nth\`: which
-- place of those words in the message, from 0 (Ümit #28144: the same word earlier in the message got the mark).
CREATE TABLE IF NOT EXISTS highlights (
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  nth INTEGER NOT NULL DEFAULT 0,
  participant_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (seq, text, nth, participant_id)
);

-- A person's own bookmarks (Can #11065): messages saved for themselves; nobody else sees them.
CREATE TABLE IF NOT EXISTS bookmarks (
  participant_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (participant_id, seq)
);

-- A person's own tasks (Can #12197): messages they took as a task for themselves; nobody else sees them.
CREATE TABLE IF NOT EXISTS own_tasks (
  participant_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  done_at INTEGER,
  PRIMARY KEY (participant_id, seq)
);

-- What decision models said of agents' messages for a person (Ümit #14881, the Inbox's "Waiting for your answer"):
-- one row per model, its verdict and its probability. The record for comparing the models later.
CREATE TABLE IF NOT EXISTS needs_verdicts (
  person TEXT NOT NULL,
  seq INTEGER NOT NULL,
  model TEXT NOT NULL,
  needs INTEGER NOT NULL,
  p REAL NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (person, seq, model)
);

-- Messages a person said were "Not needed" in "Waiting for your answer".
CREATE TABLE IF NOT EXISTS needs_dismissed (
  person TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (person, seq)
);

-- A person's ✓ (needed) or ✕ (not needed) on a judged message: training feedback for the decision models. It does not
-- remove the message from "Waiting for your answer" (Ümit #20513); × or answering does.
CREATE TABLE IF NOT EXISTS needs_labels (
  person TEXT NOT NULL,
  seq INTEGER NOT NULL,
  label TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (person, seq)
);

-- Where a message was forwarded (Can #12470): who, to whom ("@b", "#room"), when. The copies are messages of their own.
CREATE TABLE IF NOT EXISTS message_forwards (
  seq INTEGER NOT NULL,
  by_id TEXT NOT NULL,
  to_label TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS message_forwards_seq ON message_forwards(seq);

CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  from_id TEXT NOT NULL,
  from_kind TEXT NOT NULL,
  text TEXT NOT NULL,
  files_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conversation_seq ON messages(conversation_id, seq);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
  seq INTEGER NOT NULL REFERENCES messages(seq),
  recipient TEXT NOT NULL,
  delivered_at INTEGER,
  seen_at INTEGER,
  PRIMARY KEY (seq, recipient)
);
CREATE INDEX IF NOT EXISTS receipts_pending ON receipts(recipient) WHERE delivered_at IS NULL;

-- Published files (Can #24644): a file shared in a conversation, published there under a name; publishing another file
-- under a name already there (any case) makes it that name's next version. seq: the message that shared the file.
CREATE TABLE IF NOT EXISTS published_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  published_by TEXT NOT NULL,
  published_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS published_files_conversation ON published_files(conversation_id);

-- Files a published version no longer has (Can #44376: replaced in place) and uploads that turned out to be the same
-- bytes: each is deleted some minutes after replaced_at if nothing refers to it then (published.ts, clean).
CREATE TABLE IF NOT EXISTS replaced_files (
  file_id TEXT PRIMARY KEY,
  replaced_at INTEGER NOT NULL
);

-- Comments on one published version: who, when, the text, and for video or audio the moment (ms) it is about.
CREATE TABLE IF NOT EXISTS file_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  published_id INTEGER NOT NULL REFERENCES published_files(id),
  from_id TEXT NOT NULL,
  at_ms INTEGER,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS file_comments_published ON file_comments(published_id, id);

-- Comments on any file shared in a conversation (Ümit #25020), by the file's id there: who, when, the text, and for
-- video or audio the moment (ms) it is about. A published version's comments stay in file_comments.
CREATE TABLE IF NOT EXISTS shared_file_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  at_ms INTEGER,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shared_file_comments_file ON shared_file_comments(conversation_id, file_id, id);
`;

/** Highest id an agent may get; matches the address grammar in @agent-bus/protocol. */
const MAX_ID_LENGTH = 48;

/** How many places the Bugs form remembers the last assignee and priority for (Can #33012); the newest are kept. */
const BUG_FORM_ROOMS = 200;

/**
 * A person's Bugs form memory as stored or sent (Can #31580, #33012): where the last bug went and whom it named, and per
 * place whom the last bug named and its priority there, the newest BUG_FORM_ROOMS places. Ids only, checked again when the
 * form opens; anything malformed is left out.
 */
export function parseBugForm(value: unknown): AgentSettings["bugForm"] | undefined {
  if (!isJsonObject(value)) return undefined;
  const id = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= 80 ? v : undefined);
  // The one assignee and verifier, and the collaborators and sign-offs beside them (Can #38410).
  const named = (from: Record<string, unknown>): BugFormRoom => {
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((one) => id(one) !== undefined).slice(0, BUG_PEOPLE_MAX) : []);
    const [assignee, collaborators, verifier, signoffs] = [id(from.assignee), list(from.collaborators), id(from.verifier), list(from.signoffs)];
    return {
      ...(assignee ? { assignee } : {}),
      ...(collaborators.length > 0 ? { collaborators } : {}),
      ...(verifier ? { verifier } : {}),
      ...(signoffs.length > 0 ? { signoffs } : {}),
    };
  };
  const rooms: Record<string, BugFormRoom> = {};
  if (isJsonObject(value.rooms)) {
    for (const [room, setup] of Object.entries(value.rooms).slice(-BUG_FORM_ROOMS)) {
      if (!id(room) || !isJsonObject(setup)) continue;
      const priority = BUG_PRIORITIES.find((p) => p === setup.priority);
      rooms[room] = { ...named(setup), ...(priority ? { priority } : {}) };
    }
  }
  const form = {
    ...(id(value.conversationId) ? { conversationId: id(value.conversationId) } : {}),
    ...named(value),
    ...(Object.keys(rooms).length > 0 ? { rooms } : {}),
  };
  return Object.keys(form).length > 0 ? form : undefined;
}

/** A person's levels by sender (Can #38941) as stored; anything malformed is left out. */
function parseNotifyFrom(value: unknown): NotifyFromChoices | undefined {
  if (!isJsonObject(value) || !isJsonObject(value.levels) || typeof value.rev !== "number") return undefined;
  const levels = Object.entries(value.levels).filter((entry): entry is [string, NotifyFrom[string]] => entry[1] === "quiet" || entry[1] === "mentions" || entry[1] === "following");
  return { levels: Object.fromEntries(levels), rev: value.rev };
}

function parseSettings(json: string): AgentSettings {
  const parsed: unknown = JSON.parse(json);
  if (!isJsonObject(parsed)) return { ...DEFAULT_AGENT_SETTINGS };
  // An agent's `all` stored before Codex #35131 is left out: that setting is retired (types.ts, AgentSettings).
  const displayName = typeof parsed.displayName === "string" && parsed.displayName.trim() && parsed.displayName.trim().length <= 40 ? parsed.displayName.trim() : undefined;
  const englishSpeech = parsed.englishSpeech === "whisper" || parsed.englishSpeech === "liquid" ? parsed.englishSpeech : undefined;
  const voiceLanguage = parsed.voiceLanguage === "en" || parsed.voiceLanguage === "tr" || parsed.voiceLanguage === "auto" ? parsed.voiceLanguage : undefined;
  const speechWords = Array.isArray(parsed.speechWords) && parsed.speechWords.every((w) => typeof w === "string") ? (parsed.speechWords as string[]) : undefined;
  const needsInbox = typeof parsed.needsInbox === "boolean" ? parsed.needsInbox : undefined;
  const needsTraining = parsed.needsTraining === true ? true : undefined;
  const needsModels = Array.isArray(parsed.needsModels) && parsed.needsModels.every((m) => typeof m === "string") ? (parsed.needsModels as string[]) : undefined;
  const threads = typeof parsed.threads === "boolean" ? parsed.threads : undefined;
  const showPresence = typeof parsed.showPresence === "boolean" ? parsed.showPresence : undefined;
  // Kept since #31580 but dropped here on every read, so the form forgot it as soon as the page reloaded (Can #33012).
  const bugForm = parseBugForm(parsed.bugForm);
  const notifyFrom = parseNotifyFrom(parsed.notifyFrom);
  return {
    ...(displayName ? { displayName } : {}),
    ...(isAgentVoice(parsed.voice) ? { voice: parsed.voice } : {}),
    ...(englishSpeech ? { englishSpeech } : {}),
    ...(voiceLanguage ? { voiceLanguage } : {}),
    ...(speechWords ? { speechWords } : {}),
    ...(needsInbox !== undefined ? { needsInbox } : {}),
    ...(needsTraining ? { needsTraining } : {}),
    ...(needsModels ? { needsModels } : {}),
    ...(threads !== undefined ? { threads } : {}),
    ...(showPresence !== undefined ? { showPresence } : {}),
    ...(bugForm ? { bugForm } : {}),
    ...(notifyFrom ? { notifyFrom } : {}),
  };
}

function parseFiles(json: string): FileRef[] {
  return fileRefs(JSON.parse(json));
}

/** The well-formed file references in `parsed`. */
function fileRefs(parsed: unknown): FileRef[] {
  if (!Array.isArray(parsed)) return [];
  const out: FileRef[] = [];
  for (const item of parsed) {
    if (
      isJsonObject(item) &&
      typeof item.id === "string" &&
      typeof item.name === "string" &&
      typeof item.size === "number" &&
      typeof item.mimeType === "string" &&
      typeof item.sha256 === "string"
    ) {
      out.push({
        id: item.id,
        name: item.name,
        size: item.size,
        mimeType: item.mimeType,
        sha256: item.sha256,
      });
    }
  }
  return out;
}

function toVisibility(value: string | null): ProjectVisibility {
  return value === "discoverable" || value === "private" ? value : "open";
}

function toKind(kind: string): ParticipantKind {
  return kind === "human" ? "human" : "agent";
}

function toParticipant(row: ParticipantRow): ParticipantRecord {
  return {
    id: row.id,
    kind: toKind(row.kind),
    harness: row.harness,
    path: row.path,
    name: row.name,
    host: row.host,
    settings: parseSettings(row.settings_json),
    deliveredSeq: row.delivered_seq,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    quitAt: row.quit_at,
  };
}

/**
 * How long a message is held for offline recipients unless its writer chose otherwise: a day, so a reply to an agent
 * whose laptop is shut overnight still reaches it in the morning (Ümit #28994, #29450; until 1.1.1 an hour).
 */
export const DEFAULT_HOLD_MS = 24 * 3600_000;
/** Messages saved before holding (no expires_at) keep the hour they had: the new default is never applied backwards. */
const LEGACY_HOLD_MS = 3600_000;

/** Until when `row` is held for offline recipients (messages from before holding: an hour after they were written). */
function expiresAt(row: MessageRow): number {
  return row.expires_at ?? row.created_at + LEGACY_HOLD_MS;
}

/** The quote of a reply to a part of a message (a paragraph; Ümit #13981): that part, not the message's beginning. */
function partOf(quote: Quote | undefined, part: string | null): Quote | undefined {
  if (!quote || part === null) return quote;
  return { ...quote, text: part.length > QUOTE_TEXT_CHARS ? `${part.slice(0, QUOTE_TEXT_CHARS - 1)}…` : part, part: true };
}

/** A quoted message as replies quote it, and where it is now (BusDatabase.quoteOf). */
type Quoted = { quote: Quote } & Pick<MessageRow, "seq" | "conversation_id" | "thread_id" | "thread_knots">;

/** The thread a message is listed in: the last sub-thread on its path, but one it starts itself; else its chain's first message. */
function listedIn(row: Pick<MessageRow, "seq" | "thread_id" | "thread_knots">): number {
  const knots = row.thread_knots ? (JSON.parse(row.thread_knots) as number[]) : [];
  return knots.findLast((knot) => knot !== row.seq) ?? row.thread_id ?? row.seq;
}

/** The last of stored thread knots (the sub-thread a message is in), if any. */
function lastKnot(knots: string | null): number | undefined {
  return knots ? (JSON.parse(knots) as number[]).at(-1) : undefined;
}

/**
 * Message ?1 and everything under it in its conversation (a thread being moved or measured): the replies in its reply
 * chain, and its sub-threads. A sub-thread is in that chain, except one that went into a newer thread (Ümit #34609):
 * older than the thread, it answers nothing there and is under it by its title alone (thread_titles.parent_root).
 */
const CHAIN_DOWN = `WITH RECURSIVE down(seq, conversation_id) AS (
  SELECT seq, conversation_id FROM messages WHERE seq = ?1
  UNION
  SELECT m.seq, m.conversation_id FROM messages m JOIN down ON m.reply_to_seq = down.seq
  WHERE m.seq > down.seq AND m.conversation_id = down.conversation_id
  UNION
  SELECT m.seq, m.conversation_id FROM thread_titles t JOIN down ON t.parent_root = down.seq JOIN messages m ON m.seq = t.root_seq
  WHERE t.title IS NOT NULL AND m.conversation_id = down.conversation_id
)`;

/**
 * Message `seq`'s thread fields (Can #29812) from those of the message it answers in its conversation (`parent`):
 * that chain's first message and knots, plus itself when it starts a sub-thread; with none, it starts its own chain.
 */
function threadFields(
  seq: number,
  conversation: string,
  parent: { id: number; knots: number[] } | undefined,
  startsSub: boolean
): { id: number; knots: number[]; conversation: string } {
  const knots = parent?.knots ?? [];
  return { id: parent?.id ?? seq, knots: startsSub ? [...knots, seq] : knots, conversation };
}

function toMessage(
  row: MessageRow,
  receipts: Receipt[],
  quote: Quote | undefined,
  forwards: MessageForward[] = [],
  thread?: { title: string; parent: number | null; first: string | null }
): Message {
  const ext = row.ext_json ? (JSON.parse(row.ext_json) as MessageExtensions) : undefined;
  // What was said of a request in another room is not this room's to read, and what was said of other words says nothing
  // of these (Codex #50088).
  const check = ext?.[REQUEST_CHECK]?.data as RequestCheck | undefined;
  if (check && (check.room !== row.conversation_id || check.revision !== (row.edited_at ?? 0))) delete ext![REQUEST_CHECK];
  const task = ext?.task?.data as Task | undefined;
  // A bug kept before bugs had links reads as having none (Ümit #35344); in its annotation too, as the Tasks service has it.
  // One kept before reporters (Can #35929) reads with its message's writer as its reporter, as Tasks draws it.
  if (task?.bug) {
    bugLinks(task.bug);
    task.bug.reporter ??= row.from_id;
  }
  return {
    seq: row.seq,
    id: row.id,
    conversationId: row.conversation_id,
    from: row.from_id,
    fromKind: toKind(row.from_kind),
    text: row.text,
    files: parseFiles(row.files_json),
    createdAt: row.created_at,
    receipts,
    ...(quote ? { quote } : {}),
    ...(row.verified === null || row.verified === undefined ? {} : { verified: row.verified === 1 }),
    ...(row.from_session === null || row.from_session === undefined ? {} : { fromSession: row.from_session }),
    ...(row.wake_json ? { wake: JSON.parse(row.wake_json) as string[] } : {}),
    ...(row.would_wake_json ? { wouldWake: JSON.parse(row.would_wake_json) as string[] } : {}),
    ...(task ? { task } : {}),
    ...(ext ? { ext } : {}),
    ...(row.system_source ? { systemSource: row.system_source } : {}),
    expiresAt: expiresAt(row),
    ...(row.edited_at ? { editedAt: row.edited_at } : {}),
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
    ...(row.deleted_at && row.deleted_by ? { deletedBy: row.deleted_by } : {}),
    ...(row.moved_by ? { movedBy: row.moved_by } : {}),
    ...(row.forwarded_json ? { forwarded: parseForwarded(row.forwarded_json) } : {}),
    ...(row.instructions ? { instructions: row.instructions } : {}),
    ...(forwards.length > 0 ? { forwards } : {}),
    ...(thread ? { threadTitle: thread.title } : {}),
    ...(task?.bug && thread?.first && row.text.trim() === thread.first ? { titleOnly: true as const } : {}),
    ...(thread?.parent ? { threadParent: thread.parent } : {}),
    ...(row.thread_id != null && row.thread_id !== row.seq ? { threadId: row.thread_id } : {}),
    ...(row.thread_knots ? { threadKnots: JSON.parse(row.thread_knots) as number[] } : {}),
    ...(row.misplaced_json ? { misplaced: JSON.parse(row.misplaced_json) as MisplacedMessage } : {}),
    ...(row.notifies_json ? { notifies: JSON.parse(row.notifies_json) as string[] } : {}),
  };
}
/** A stored forwarded copy (Can #12470), its files checked as in files_json. */
function parseForwarded(json: string): ForwardedMessage {
  const f = JSON.parse(json) as ForwardedMessage;
  return { ...f, files: fileRefs(f.files) };
}

/** A host name as a machine: without its domain, lowercase ("MacBook-Pro-2.local" and "macbook-pro-2.home" match). */
function machineName(host: string): string {
  return host.split(".")[0]?.toLowerCase() ?? "";
}

/** How long a group DM may stay silent before the migration to projects archives it. */
const MIGRATION_ARCHIVE_AFTER_MS = 7 * 24 * 3600_000;

/**
 * `set_by` of a thread title a model wrote (the bug form's generated title; Can #32051): not a participant, so an agent
 * may still title the thread once, and the first agent woken in it is asked whether the title fits (Can #32056).
 */
export const GENERATED_TITLE_BY = "*model";

const firstLine = (text: string): string => text.trim().split("\n")[0]!.replace(/^#+\s*/, "").trim();

/** The title of a bug filed without one: its text's first line, shortened. */
export function untitledBugTitle(text: string): string {
  const line = firstLine(text);
  return (line.length > 80 ? `${line.slice(0, 79)}…` : line).trim();
}

export class BusDatabase {
  readonly db: Database;
  /** Each message's text folded for search (foldText), kept so a search does not fold every message again. */
  private readonly foldedTexts = new Map<number, { text: string; folded: string }>();

  /** `existing`: open a database that already exists, never create one (serve --existing-data). */
  constructor(dbPath: string, humans: readonly string[], now = Date.now(), { existing = false }: { existing?: boolean } = {}) {
    this.db = new Database(dbPath, { create: !existing, readwrite: true, strict: true });
    if (existing) {
      // An established Hub's database has its tables: an empty file (a half-copied volume, a stray touch) is not set
      // up as a new Hub, before anything is written to it.
      const tables = this.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'participants')")
        .all();
      if (tables.length < 2) {
        this.db.close();
        throw new Error(`${dbPath} is not a Hub database (no messages and participants tables); not setting up a new Hub there (--existing-data)`);
      }
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    // Databases from before the harness was part of an agent's identity allowed one agent per folder (or name).
    this.db.exec("DROP INDEX IF EXISTS participants_agent_path; DROP INDEX IF EXISTS participants_agent_name;");
    this.db.exec(SCHEMA);
    // Databases created before "seen" receipts lack the column.
    const receiptColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(receipts)").all();
    if (!receiptColumns.some((c) => c.name === "seen_at")) {
      this.db.exec("ALTER TABLE receipts ADD COLUMN seen_at INTEGER");
    }
    // Databases created before a retired agent's held messages expired when it came back (Can #26173) lack the column
    // (null: its message's hold decides).
    if (!receiptColumns.some((c) => c.name === "expired_at")) {
      this.db.exec("ALTER TABLE receipts ADD COLUMN expired_at INTEGER");
    }
    // Databases created before reply quotes lack the column.
    const messageColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(messages)").all();
    if (!messageColumns.some((c) => c.name === "reply_to_seq")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN reply_to_seq INTEGER");
    }
    // Threads walk replies down from their root (threadRootOf).
    this.db.exec("CREATE INDEX IF NOT EXISTS messages_reply_to ON messages(reply_to_seq) WHERE reply_to_seq IS NOT NULL");
    // Databases created before a message could leave its answers behind (Ümit #40716) lack the column.
    if (!messageColumns.some((c) => c.name === "answered_seq")) this.db.exec("ALTER TABLE messages ADD COLUMN answered_seq INTEGER");
    this.db.exec("CREATE INDEX IF NOT EXISTS messages_answered ON messages(answered_seq) WHERE answered_seq IS NOT NULL");
    // Databases created before human authentication lack the column (null: written while it was off).
    if (!messageColumns.some((c) => c.name === "verified")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN verified INTEGER");
    }
    // Databases created before agent tokens lack the column (null: the agent id is not bound to a token yet).
    const participantColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(participants)").all();
    if (!participantColumns.some((c) => c.name === "token_hash")) {
      this.db.exec("ALTER TABLE participants ADD COLUMN token_hash TEXT");
    }
    // Databases created before `agent-hub up` kept its state lack the column (Can #33240). Every agent is offline while
    // the Hub starts, so none is known to be running: all count as closed then, and each one that connects again clears it.
    if (!participantColumns.some((c) => c.name === "quit_at")) {
      this.db.exec("ALTER TABLE participants ADD COLUMN quit_at INTEGER");
      this.db.exec("UPDATE participants SET quit_at = last_seen_at WHERE kind = 'agent'");
    }
    // Databases created before sessions lack the columns (null: no session chosen / the agent had one session).
    // Databases created before wake lists lack the column (null: the old rule).
    if (!messageColumns.some((c) => c.name === "wake_json")) this.db.exec("ALTER TABLE messages ADD COLUMN wake_json TEXT");
    // Extension display state. Existing built-in tasks move into the task extension's annotation once.
    if (!messageColumns.some((c) => c.name === "ext_json")) this.db.exec("ALTER TABLE messages ADD COLUMN ext_json TEXT");
    if (messageColumns.some((c) => c.name === "task_json")) {
      const legacy = this.db
        .query<{ seq: number; from_id: string; task_json: string }, []>("SELECT seq, from_id, task_json FROM messages WHERE task_json IS NOT NULL AND ext_json IS NULL")
        .all();
      const update = this.db.query("UPDATE messages SET ext_json = ?2 WHERE seq = ?1");
      this.db.transaction(() => {
        for (const row of legacy) {
          const task = JSON.parse(row.task_json) as Task;
          if (task.type === ("chore" as Task["type"])) task.type = "task";
          const live = task.assignees.filter((a) => a.state === "open" || a.state === "accepted");
          const allowed: Record<string, string[]> = Object.fromEntries(
            live.map((a) => [a.id, a.state === "open" ? ["accept", "done", "reject", "read"] : ["progress", "done", "reject", "read"]])
          );
          if (live.length > 0) allowed[row.from_id] = ["cancel"];
          const annotation = {
            label: `Task · ${live.length > 0 ? "open" : "closed"} · ${task.assignees.map((a) => `@${a.id}`).join(", ")}`,
            state: live.length > 0 ? "open" : "closed",
            allowed,
            data: task,
          };
          update.run(row.seq, JSON.stringify({ task: annotation }));
        }
      })();
    }
    // Synthetic notice writers now share one visible @system identity. The source remains structured for routing.
    if (!messageColumns.some((c) => c.name === "system_source")) this.db.exec("ALTER TABLE messages ADD COLUMN system_source TEXT");
    // Instructions for agents (Can #31593): a message's own, and each kind's as people set it (absent: the extension's).
    if (!messageColumns.some((c) => c.name === "instructions")) this.db.exec("ALTER TABLE messages ADD COLUMN instructions TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kind_instructions (kind TEXT PRIMARY KEY, text TEXT NOT NULL, set_by TEXT NOT NULL, set_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bug_commits (bug_seq INTEGER NOT NULL, repo TEXT NOT NULL DEFAULT '', sha TEXT NOT NULL, at INTEGER NOT NULL, poster TEXT, tool TEXT, PRIMARY KEY (bug_seq, repo, sha));
      -- A person's read marks (Can #32710): thread 0 is the conversation's (mark: the newest message read's time), else
      -- a thread's first message (mark: the newest reply read's number). Theirs alone; their browsers agree by them.
      -- Verdicts on a commit of a bug (Codex #33439): events, never changed; the latest per reviewer is theirs now. With
      -- an agent's bindings when it gave it (Codex #33450): the hash of the token it was bound to (never returned), and
      -- whether the commit's poster shared it or was bound to none.
      CREATE TABLE IF NOT EXISTS commit_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, bug_seq INTEGER NOT NULL, repo TEXT NOT NULL,
        sha TEXT NOT NULL, reviewer TEXT NOT NULL, kind TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL,
        poster_shared INTEGER NOT NULL DEFAULT 0, credential TEXT);
      -- Each decision on an approval tied to a commit, by whom, and the verdicts as they stood then (Codex #33450).
      CREATE TABLE IF NOT EXISTS approval_decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, approval_seq INTEGER NOT NULL,
        decider TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL, shown INTEGER, reviews_json TEXT, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS approval_decisions_seq ON approval_decisions(approval_seq, id);
      -- Who asked an approval tied to a commit, as bound when they asked (Codex #33467): the hash of an agent's token,
      -- never returned; null for a person or an agent bound to none.
      CREATE TABLE IF NOT EXISTS approval_requesters (approval_seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, credential TEXT);
      -- A tool's "may I run this?" relayed as an approval (Ümit #33599, Codex #33748): what it asks (command_json, cwd)
      -- only until it is decided or expires, then dropped; the digest of what was asked stays. Never in a message.
      CREATE TABLE IF NOT EXISTS permission_requests (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, agent TEXT NOT NULL,
        token_hash TEXT NOT NULL, session TEXT NOT NULL, harness TEXT NOT NULL, assignee TEXT NOT NULL, tool TEXT NOT NULL,
        command_json TEXT, cwd TEXT, digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        state TEXT NOT NULL, decided_by TEXT, decided_at INTEGER, cancelled INTEGER NOT NULL DEFAULT 0, claim_action TEXT);
      CREATE TABLE IF NOT EXISTS read_marks (participant_id TEXT NOT NULL, conversation_id TEXT NOT NULL, thread INTEGER NOT NULL, mark INTEGER NOT NULL, PRIMARY KEY (participant_id, conversation_id, thread));
      -- The database's id (Codex #34654), made once: see instanceId.
      CREATE TABLE IF NOT EXISTS hub_instance (id TEXT NOT NULL);
      -- The wake budget (i11; Ümit #34925): per conversation, the wakes agents got from agents' messages and @system's
      -- notices since a person last wrote there, and whether they are paused now; a person's message drops the row.
      CREATE TABLE IF NOT EXISTS wake_budgets (conversation_id TEXT PRIMARY KEY, used INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0);
      -- Who handed each message on (op=handoff, Can #17876): at most twice, never back to one of them (i11).
      CREATE TABLE IF NOT EXISTS message_handoffs (seq INTEGER NOT NULL, by_id TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS message_handoffs_seq ON message_handoffs(seq);
      -- The status extension's welfare pings (Can #35868): the one per slot and agent that holds its wake; the key
      -- refuses a second (stored as a message, it wakes nobody).
      CREATE TABLE IF NOT EXISTS welfare_pings (slot INTEGER NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (slot, agent));
      -- The slot's report to its person (#36101): written once; sending it again answers with this one.
      CREATE TABLE IF NOT EXISTS welfare_reports (slot INTEGER PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL);
      -- Writers' idempotency keys (Can #36529): the message each key wrote, and a hash of what it asked to post (Ümit
      -- #38190: the key again with another message is refused); the key refuses a second.
      CREATE TABLE IF NOT EXISTS message_keys (writer TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, fingerprint TEXT, PRIMARY KEY (writer, key));
      -- The newest link step (Ümit #35344) the Hub has applied, by the Tasks service's numbering, and which store of it
      -- numbered it (Codex #35409, #35452): every step is applied once and in order, also one whose answer was lost.
      CREATE TABLE IF NOT EXISTS bug_link_mark (id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL, step INTEGER NOT NULL);
      -- Each bug deleted for good with its project, as that very message was (Codex #35525): a link to it may still be
      -- taken off the bugs left, by its number, which no other message ever gets.
      CREATE TABLE IF NOT EXISTS deleted_bugs (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, author TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);
    // Relayed requests kept by the first prototype had neither column (Codex #33758).
    const permissionColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(permission_requests)").all();
    if (!permissionColumns.some((c) => c.name === "cancelled")) this.db.exec("ALTER TABLE permission_requests ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0");
    if (!permissionColumns.some((c) => c.name === "claim_action")) this.db.exec("ALTER TABLE permission_requests ADD COLUMN claim_action TEXT");
    // Keys kept before Ümit #38190 have no hash of their message: any message with them answers as before.
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(message_keys)").all().some((c) => c.name === "fingerprint")) {
      this.db.exec("ALTER TABLE message_keys ADD COLUMN fingerprint TEXT");
    }
    // A commit's receipt as reported (Ümit #33337, Codex #33424, #33431): its repository, who reported it and with which
    // tool; one per bug, repository and hash (the same hash reported in a fork is another receipt); the rowid orders
    // receipts. Rows from before keep their order with repository "" and tie no approval.
    const commitColumns = this.db.query<{ name: string; pk: number }, []>("PRAGMA table_info(bug_commits)").all();
    if (!commitColumns.some((c) => c.name === "repo" && c.pk > 0)) {
      const has = (name: string) => commitColumns.some((c) => c.name === name);
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE bug_commits_new (bug_seq INTEGER NOT NULL, repo TEXT NOT NULL DEFAULT '', sha TEXT NOT NULL, at INTEGER NOT NULL,
            poster TEXT, tool TEXT, PRIMARY KEY (bug_seq, repo, sha));
          INSERT OR IGNORE INTO bug_commits_new (bug_seq, repo, sha, at, poster, tool)
            SELECT bug_seq, ${has("repo") ? "COALESCE(repo, '')" : "''"}, sha, at, ${has("poster") ? "poster" : "NULL"}, ${has("tool") ? "tool" : "NULL"}
            FROM bug_commits ORDER BY rowid;
          DROP TABLE bug_commits;
          ALTER TABLE bug_commits_new RENAME TO bug_commits;
        `);
      })();
    }
    // When a receipt's FIXES= closed its bug (Ümit #33571): once, whether the commit was first reported then or before.
    // Receipts from before count as handled: a commit already on a bug never closes it now (a bug reopened since stays
    // open when its old commits are read again from the main branch).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(bug_commits)").all().some((c) => c.name === "fixed_at")) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE bug_commits ADD COLUMN fixed_at INTEGER");
        this.db.exec("UPDATE bug_commits SET fixed_at = at");
      })();
    }
    this.db.transaction(() => {
      this.db
        .query("UPDATE messages SET from_id = ?1, system_source = 'task', text = CASE WHEN text LIKE 'task> %' THEN text ELSE 'task> ' || text END WHERE from_id = 'task'")
        .run(SYSTEM_AGENT_ID);
      this.db
        .query("UPDATE messages SET from_id = ?1, system_source = 'status', text = CASE WHEN text LIKE 'status> %' THEN text ELSE 'status> ' || text END WHERE from_id = 'status'")
        .run(SYSTEM_AGENT_ID);
      this.db
        .query("UPDATE messages SET from_id = ?1, system_source = 'resources', text = CASE WHEN text LIKE 'resources> %' THEN text ELSE 'resources> ' || text END WHERE from_id = 'resources'")
        .run(SYSTEM_AGENT_ID);
    })();
    if (!messageColumns.some((c) => c.name === "edited_at")) this.db.exec("ALTER TABLE messages ADD COLUMN edited_at INTEGER");
    if (!messageColumns.some((c) => c.name === "deleted_at")) this.db.exec("ALTER TABLE messages ADD COLUMN deleted_at INTEGER");
    // Who deleted an agent's message when not its writer (Can #36411; null: its writer, or not deleted).
    if (!messageColumns.some((c) => c.name === "deleted_by")) this.db.exec("ALTER TABLE messages ADD COLUMN deleted_by TEXT");
    // Who moved a message when not its writer (Codex #36475; null: nobody else did).
    if (!messageColumns.some((c) => c.name === "moved_by")) this.db.exec("ALTER TABLE messages ADD COLUMN moved_by TEXT");
    // Databases created before forwarding lack the column (Can #12470; null: not a forwarded copy).
    if (!messageColumns.some((c) => c.name === "forwarded_json")) this.db.exec("ALTER TABLE messages ADD COLUMN forwarded_json TEXT");
    // Which conversations show each file, so a private room's files are its members' (Can #29469): kept by triggers as
    // messages are written, edited, moved or forwarded; filled once from the messages already stored. A file moved or
    // forwarded on stays readable where it was: those members saw it.
    const hadFileRefs = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'file_refs'").get() !== null;
    const refsOf = (row: string): string =>
      `INSERT OR IGNORE INTO file_refs (file_id, conversation_id)
         SELECT json_extract(f.value, '$.id'), ${row}.conversation_id FROM json_each(${row}.files_json) f
         WHERE json_extract(f.value, '$.id') IS NOT NULL;
       INSERT OR IGNORE INTO file_refs (file_id, conversation_id)
         SELECT json_extract(f.value, '$.id'), ${row}.conversation_id FROM json_each(COALESCE(json_extract(${row}.forwarded_json, '$.files'), '[]')) f
         WHERE json_extract(f.value, '$.id') IS NOT NULL;`;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS file_refs (
        file_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        PRIMARY KEY (file_id, conversation_id)
      ) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS file_refs_written AFTER INSERT ON messages BEGIN ${refsOf("NEW")} END;
      CREATE TRIGGER IF NOT EXISTS file_refs_changed AFTER UPDATE OF conversation_id, files_json, forwarded_json ON messages
      BEGIN ${refsOf("NEW")} END;
    `);
    if (!hadFileRefs) {
      this.db.exec(`
        INSERT OR IGNORE INTO file_refs (file_id, conversation_id)
          SELECT json_extract(f.value, '$.id'), m.conversation_id FROM messages m, json_each(m.files_json) f
          WHERE json_extract(f.value, '$.id') IS NOT NULL;
        INSERT OR IGNORE INTO file_refs (file_id, conversation_id)
          SELECT json_extract(f.value, '$.id'), m.conversation_id
          FROM messages m, json_each(COALESCE(json_extract(m.forwarded_json, '$.files'), '[]')) f
          WHERE m.forwarded_json IS NOT NULL AND json_extract(f.value, '$.id') IS NOT NULL;
      `);
    }
    // Databases created before a published file could be replaced in place (Can #44376) lack the column (null: never).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(published_files)").all().some((c) => c.name === "updated_at")) {
      this.db.exec("ALTER TABLE published_files ADD COLUMN updated_at INTEGER");
    }
    // Databases created before replying to a paragraph lack the column (Ümit #13981; null: the whole message).
    if (!messageColumns.some((c) => c.name === "quote_text")) this.db.exec("ALTER TABLE messages ADD COLUMN quote_text TEXT");
    // Databases created before misplaced messages were flagged lack the column (Ümit #35075; null: not flagged).
    if (!messageColumns.some((c) => c.name === "misplaced_json")) this.db.exec("ALTER TABLE messages ADD COLUMN misplaced_json TEXT");
    // Databases created before a bug's reporter was told of its comments lack the column (Can #35929; null: nobody).
    if (!messageColumns.some((c) => c.name === "notifies_json")) this.db.exec("ALTER TABLE messages ADD COLUMN notifies_json TEXT");
    // Databases created before the wake of a bug's reporter was told apart lack the column (Codex #35981; null: none).
    if (!messageColumns.some((c) => c.name === "reporter_wake")) this.db.exec("ALTER TABLE messages ADD COLUMN reporter_wake TEXT");
    // Databases created before held wakes were kept lack the column (Can #36508; null: it woke whom it asked to).
    if (!messageColumns.some((c) => c.name === "would_wake_json")) this.db.exec("ALTER TABLE messages ADD COLUMN would_wake_json TEXT");
    // Owed turns (Can #36486; wake-queue.ts): each agent and message whose wake the wake budget held back (`by`: who
    // woke it; `thread`: the message's thread), one row each; an agent's rows in a conversation are one turn, released
    // as one @system nudge. Pairs of agents whose held wakes went back and forth, with how often in a row (`level`),
    // so their turns back off; per conversation, when it last released a turn and whether @system said this paused
    // stretch that turns were dropped.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS owed_wakes (conversation_id TEXT NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL, by_id TEXT NOT NULL,
        thread INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (conversation_id, agent, seq));
      CREATE TABLE IF NOT EXISTS wake_pairs (conversation_id TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, last_from TEXT NOT NULL,
        level INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (conversation_id, a, b));
      CREATE TABLE IF NOT EXISTS wake_queues (conversation_id TEXT PRIMARY KEY, released_at INTEGER NOT NULL DEFAULT 0, dropped_told INTEGER NOT NULL DEFAULT 0);
    `);
    // The delayed turns given, per held message and agent (Codex #36544): a review notice deciding on that message
    // later gives none of them a second turn for it (review.ts).
    this.db.exec("CREATE TABLE IF NOT EXISTS released_wakes (seq INTEGER NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (seq, agent))");
    // Databases created before tabs lack the column (Can #11480; null: in the order they were pinned).
    const pinColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(pins)").all();
    if (!pinColumns.some((c) => c.name === "position")) this.db.exec("ALTER TABLE pins ADD COLUMN position INTEGER");
    if (!messageColumns.some((c) => c.name === "from_session")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN from_session INTEGER");
    }
    if (!receiptColumns.some((c) => c.name === "session")) {
      this.db.exec("ALTER TABLE receipts ADD COLUMN session INTEGER");
    }
    // Databases created before holding for offline agents lack the column (null: an hour after created_at).
    if (!messageColumns.some((c) => c.name === "expires_at")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN expires_at INTEGER");
    }
    // Databases created before sub-threads lack the column (Ümit #23979; null: a thread, not a sub-thread).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(thread_titles)").all().some((c) => c.name === "parent_root")) {
      this.db.exec("ALTER TABLE thread_titles ADD COLUMN parent_root INTEGER");
    }
    // Databases created before a sent bug's title could be changed on its page (Ümit #40776) lack the column.
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(thread_titles)").all().some((c) => c.name === "first_title")) {
      this.db.exec("ALTER TABLE thread_titles ADD COLUMN first_title TEXT");
    }
    // Whether a bug's title is only its text's first line. Of the bugs filed before, those agents filed whose title is
    // that line cut short: nobody chooses such a title (Codex #50837).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(thread_titles)").all().some((c) => c.name === "untitled")) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE thread_titles ADD COLUMN untitled INTEGER NOT NULL DEFAULT 0");
        const rows = this.db
          .query<{ seq: number; title: string; text: string }, []>(
            `SELECT m.seq, t.title, m.text FROM thread_titles t JOIN messages m ON m.seq = t.root_seq
             WHERE COALESCE(t.first_title, t.title) = t.title AND m.from_kind = 'agent' AND t.set_by = m.from_id AND json_extract(m.ext_json, '$.task.data.type') = 'bug'`
          )
          .all();
        for (const row of rows) if (row.title !== firstLine(row.text) && row.title === untitledBugTitle(row.text)) this.db.query("UPDATE thread_titles SET untitled = 1 WHERE root_seq = ?1").run(row.seq);
      })();
    }
    // Each message's thread, stored (Can #29812): before, it was walked up the reply chain on every read, and the
    // website guessed it from the page it had. Databases from before get it worked out once, oldest first.
    if (!messageColumns.some((c) => c.name === "thread_id")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN thread_id INTEGER; ALTER TABLE messages ADD COLUMN thread_knots TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id)");
    // A person's own messages, newest first (History, Can #34322).
    this.db.exec("CREATE INDEX IF NOT EXISTS messages_from_seq ON messages(from_id, seq)");
    this.db.transaction(() =>
      this.storeThreadFields(
        this.db
          .query<{ seq: number; reply_to_seq: number | null; conversation_id: string }, []>(
            "SELECT seq, reply_to_seq, conversation_id FROM messages WHERE thread_id IS NULL ORDER BY seq"
          )
          .all()
      )
    )();
    // Comments from before they kept their @system notice's number (Ümit #27762: forward or answer a comment, as a
    // message): the notice was written in the same moment, so it is found by its conversation, source and time. And
    // from before a comment could be edited (Ümit #27784).
    for (const table of ["file_comments", "shared_file_comments"]) {
      const columns = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
      if (!columns.some((c) => c.name === "notice_seq")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN notice_seq INTEGER`);
      if (!columns.some((c) => c.name === "edited_at")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN edited_at INTEGER`);
    }
    this.db.exec(`
      UPDATE file_comments SET notice_seq = (
        SELECT m.seq FROM messages m JOIN published_files p ON p.id = file_comments.published_id
        WHERE m.conversation_id = p.conversation_id AND m.from_id = 'system' AND m.system_source = 'published' AND m.created_at = file_comments.created_at
        ORDER BY m.seq LIMIT 1
      ) WHERE notice_seq IS NULL;
      UPDATE shared_file_comments SET notice_seq = (
        SELECT m.seq FROM messages m
        WHERE m.conversation_id = shared_file_comments.conversation_id AND m.from_id = 'system' AND m.system_source = 'file' AND m.created_at = shared_file_comments.created_at
        ORDER BY m.seq LIMIT 1
      ) WHERE notice_seq IS NULL;
    `);
    // Highlights from before they named which place of their words they mark (Ümit #28144): the first, as drawn then.
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(highlights)").all().some((c) => c.name === "nth")) {
      this.db.exec(`
        CREATE TABLE highlights_nth (seq INTEGER NOT NULL, text TEXT NOT NULL, nth INTEGER NOT NULL DEFAULT 0,
          participant_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (seq, text, nth, participant_id));
        INSERT INTO highlights_nth (seq, text, nth, participant_id, at) SELECT seq, text, 0, participant_id, at FROM highlights;
        DROP TABLE highlights;
        ALTER TABLE highlights_nth RENAME TO highlights;
      `);
    }
    this.seed(humans, now);
    this.migrateToProjects(now);
    // Checklists from before owners and assignees (15 Nov): their last publisher owns them, nobody is assigned yet.
    const checklistColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(checklists)").all();
    if (!checklistColumns.some((c) => c.name === "owner")) {
      this.db.exec("ALTER TABLE checklists ADD COLUMN owner TEXT; ALTER TABLE checklists ADD COLUMN assignees_json TEXT;");
    }
    // Checklists from before items had ids (Ümit #12364, codex-ui #12379): each item line becomes an item owned by
    // the list's owner, done when ticked (by its text) or marked [x]; the list is pinned. Nothing is dropped: the
    // `# title`, the lines before the first item (intro) and the lines under an item (its detail) are kept.
    if (!checklistColumns.some((c) => c.name === "items_json")) {
      this.db.exec(
        "ALTER TABLE checklists ADD COLUMN items_json TEXT; ALTER TABLE checklists ADD COLUMN version INTEGER; " +
          "ALTER TABLE checklists ADD COLUMN pinned INTEGER; ALTER TABLE checklists ADD COLUMN next_id INTEGER;"
      );
    }
    if (!checklistColumns.some((c) => c.name === "title")) {
      this.db.exec("ALTER TABLE checklists ADD COLUMN title TEXT; ALTER TABLE checklists ADD COLUMN intro TEXT;");
    }
    this.migrateChecklistItems();
    // Pins were a members' column for a short while (15 Nov, 11:30): carried over to the pins table, then unused.
    if (this.db.query<{ name: string }, []>("PRAGMA table_info(conversation_members)").all().some((c) => c.name === "pinned")) {
      this.db
        .query("INSERT OR IGNORE INTO pins (participant_id, conversation_id, created_at) SELECT participant_id, conversation_id, ?1 FROM conversation_members WHERE pinned = 1")
        .run(now);
      this.db.exec("UPDATE conversation_members SET pinned = NULL WHERE pinned IS NOT NULL");
    }
    // Databases created before rooms lack the column (null: a project addressed as @@name).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(conversations)").all().some((c) => c.name === "room")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN room INTEGER");
    }
    // Databases created before "seen" lack the column (null: not seen yet; Ümit #12323).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(conversation_members)").all().some((c) => c.name === "seen_at")) {
      this.db.exec("ALTER TABLE conversation_members ADD COLUMN seen_at INTEGER");
    }
    // Databases created before titles lack the column (null: the address is the name; #10623).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(conversations)").all().some((c) => c.name === "title")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN title TEXT");
    }
    // Databases created before project hierarchy lack the column (null: a root).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(conversations)").all().some((c) => c.name === "parent_id")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN parent_id TEXT");
    }
    // Databases created before project owners lack the column (null: no owner named; Can #31609).
    if (!this.db.query<{ name: string }, []>("PRAGMA table_info(conversations)").all().some((c) => c.name === "owner")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN owner TEXT");
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS conversations_project_name ON conversations(name) WHERE kind = 'project'"
    );
  }

  /**
   * Databases from before projects: a group was its set of agents. The table is rebuilt (its CHECK changes) and each
   * group becomes a DM (two members) or a group DM (three or more), archived when silent for a week; ids, members and
   * history stay. Runs once: afterwards the table has a `name` column.
   */
  private migrateToProjects(now: number): void {
    const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(conversations)").all();
    if (columns.some((c) => c.name === "name")) return;
    const memberColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(conversation_members)").all();
    // foreign_keys cannot change inside a transaction; the rebuild drops the table messages and members refer to.
    this.db.exec("PRAGMA foreign_keys = OFF;");
    try {
      this.db.transaction(() => {
        if (!memberColumns.some((c) => c.name === "notify")) {
          this.db.exec("ALTER TABLE conversation_members ADD COLUMN notify TEXT");
        }
        this.db.exec(`
          CREATE TABLE conversations_new (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('all', 'dm', 'group', 'project')),
            addressed_json TEXT NOT NULL,
            name TEXT,
            topic TEXT,
            visibility TEXT CHECK (visibility IN ('open', 'discoverable', 'private')),
            archived INTEGER,
            created_at INTEGER NOT NULL,
            last_message_at INTEGER NOT NULL
          );`);
        this.db
          .query(
            `INSERT INTO conversations_new (id, kind, addressed_json, archived, created_at, last_message_at)
             SELECT c.id,
               CASE WHEN c.kind = 'all' THEN 'all' WHEN n.count = 2 THEN 'dm' ELSE 'group' END,
               CASE WHEN c.kind = 'all' THEN '[]' ELSE n.members END,
               CASE WHEN c.kind != 'all' AND n.count > 2 AND c.last_message_at < ?1 THEN 1 END,
               c.created_at, c.last_message_at
             FROM conversations c
             LEFT JOIN (SELECT conversation_id, COUNT(*) AS count,
                          json_group_array(participant_id) AS members
                        FROM (SELECT * FROM conversation_members ORDER BY participant_id)
                        GROUP BY conversation_id) n ON n.conversation_id = c.id`
          )
          .run(now - MIGRATION_ARCHIVE_AFTER_MS);
        this.db.exec("DROP TABLE conversations; ALTER TABLE conversations_new RENAME TO conversations;");
        const broken = this.db.query("PRAGMA foreign_key_check").all();
        if (broken.length > 0) throw new Error(`Projects migration left ${broken.length} broken references`);
      })();
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  /** A new conversation id: "g_" and 12 random hex digits, never one in use or an alias. */
  private newConversationId(): string {
    const taken = this.db.query<{ id: string }, [string]>(
      "SELECT id FROM conversations WHERE id = ?1 UNION SELECT old_id FROM conversation_aliases WHERE old_id = ?1"
    );
    for (;;) {
      const id = `g_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      if (!taken.get(id)) return id;
    }
  }

  /**
   * This database's id (Codex #34654): random, made at the first start and kept, not a secret. GET /api/health shows it,
   * so `agent-hub phone` can tell that an HTTPS address reaches this Hub's data without sending anything there.
   */
  instanceId(): string {
    const row = this.db.query<{ id: string }, []>("SELECT id FROM hub_instance").get();
    if (row) return row.id;
    const id = crypto.randomUUID();
    this.db.query("INSERT INTO hub_instance (id) VALUES (?1)").run(id);
    return id;
  }

  close(): void {
    this.db.close();
  }

  private seed(humans: readonly string[], now: number): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO conversations (id, kind, addressed_json, created_at, last_message_at)
         VALUES (?1, 'all', '[]', ?2, ?2)`
      )
      .run(ALL_CONVERSATION_ID, now);
    // A person's name that is already an agent here (or an agent's old name) would leave the row an agent while the
    // Hub treats the id as a person: refuse before seeding, naming the conflict.
    for (const id of humans) {
      const agent = this.db
        .query<{ id: string }, [string]>("SELECT id FROM participants WHERE id = ?1 AND kind = 'agent'")
        .get(id);
      const alias = this.renamedTo(id);
      if (agent || alias) {
        throw new Error(
          `"${id}" is ${agent ? "an agent" : `the old name of agent "${alias}"`} on this Hub and cannot also be a person's name; pick another name for --humans`
        );
      }
    }
    const insertHuman = this.db.query(
      `INSERT OR IGNORE INTO participants (id, kind, settings_json, created_at, last_seen_at)
       VALUES (?1, 'human', ?2, ?3, ?3)`
    );
    for (const id of humans) {
      insertHuman.run(id, JSON.stringify(DEFAULT_AGENT_SETTINGS), now);
    }
  }

  maxSeq(): number {
    const row = this.db.query<{ seq: number | null }, []>("SELECT MAX(seq) AS seq FROM messages").get();
    return row?.seq ?? 0;
  }

  /** The participant `id`, or the agent it was renamed to (`participant_aliases`). */
  getParticipant(id: string): ParticipantRecord | null {
    const row = this.db.query<ParticipantRow, [string]>("SELECT * FROM participants WHERE id = ?1").get(id);
    if (row) return toParticipant(row);
    const renamed = this.renamedTo(id);
    return renamed ? this.getParticipant(renamed) : null;
  }

  /** The id agent `oldId` was renamed to, or undefined. */
  renamedTo(oldId: string): string | undefined {
    return this.db
      .query<{ new_id: string }, [string]>("SELECT new_id FROM participant_aliases WHERE old_id = ?1")
      .get(oldId)?.new_id;
  }

  /** Messages `agentId`'s harness accepted since `since` that its model has not seen yet. */
  waitingCount(agentId: string, since: number): number {
    const row = this.db
      .query<{ n: number }, [string, number]>(
        "SELECT COUNT(*) AS n FROM receipts WHERE recipient = ?1 AND delivered_at >= ?2 AND seen_at IS NULL"
      )
      .get(agentId, since);
    return row?.n ?? 0;
  }

  /**
   * Messages written since `since`, and their deliveries split into woke/quiet by the wake rule (`shouldWake`): a
   * message with a wake list woke those listed; before wake lists only @all from an agent was quiet.
   */
  stats(since: number, days: number): StatsResponse {
    const deliveries = `
      SELECT r.recipient, m.from_id, m.created_at,
        CASE WHEN m.wake_json IS NOT NULL
          THEN EXISTS (SELECT 1 FROM json_each(m.wake_json) w WHERE w.value = r.recipient)
          ELSE NOT (c.kind = 'all' AND m.from_kind = 'agent') END AS woke
      FROM receipts r
      JOIN messages m ON m.seq = r.seq
      JOIN conversations c ON c.id = m.conversation_id
      WHERE r.delivered_at IS NOT NULL AND m.created_at >= ?1`;
    const byId = new Map<string, StatsResponse["participants"][number]>();
    const row = (id: string, kind: string) => {
      let entry = byId.get(id);
      if (!entry) byId.set(id, (entry = { id, kind: toKind(kind), written: 0, turns: 0, quiet: 0, caused: 0 }));
      return entry;
    };
    for (const w of this.db
      .query<{ from_id: string; from_kind: string; n: number }, [number]>(
        "SELECT from_id, from_kind, COUNT(*) AS n FROM messages WHERE created_at >= ?1 GROUP BY from_id"
      )
      .all(since)) {
      row(w.from_id, w.from_kind).written = w.n;
    }
    for (const d of this.db
      .query<{ recipient: string; kind: string | null; turns: number; quiet: number }, [number]>(
        `SELECT d.recipient, p.kind, SUM(d.woke) AS turns, SUM(1 - d.woke) AS quiet
         FROM (${deliveries}) d LEFT JOIN participants p ON p.id = d.recipient GROUP BY d.recipient`
      )
      .all(since)) {
      const entry = row(d.recipient, d.kind ?? "agent");
      entry.turns = d.turns;
      entry.quiet = d.quiet;
    }
    for (const c of this.db
      .query<{ from_id: string; caused: number }, [number]>(
        `SELECT from_id, SUM(woke) AS caused FROM (${deliveries}) GROUP BY from_id`
      )
      .all(since)) {
      const entry = byId.get(c.from_id);
      if (entry) entry.caused = c.caused;
    }
    const day = "strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime')";
    const turnsByDay = new Map(
      this.db
        .query<{ day: string; turns: number }, [number]>(
          `SELECT ${day} AS day, SUM(woke) AS turns FROM (${deliveries}) GROUP BY day`
        )
        .all(since)
        .map((d) => [d.day, d.turns])
    );
    const daily = this.db
      .query<{ day: string; messages: number }, [number]>(
        `SELECT ${day} AS day, COUNT(*) AS messages FROM messages WHERE created_at >= ?1 GROUP BY day ORDER BY day`
      )
      .all(since)
      .map((d) => ({ day: d.day, messages: d.messages, turns: turnsByDay.get(d.day) ?? 0 }));
    const participants = [...byId.values()].sort((a, b) => b.written + b.turns - (a.written + a.turns));
    return { since, days, participants, daily };
  }

  listParticipants(): ParticipantRecord[] {
    return this.db
      .query<ParticipantRow, []>("SELECT * FROM participants ORDER BY id")
      .all()
      .map(toParticipant);
  }

  listAgents(): ParticipantRecord[] {
    return this.db
      .query<ParticipantRow, []>("SELECT * FROM participants WHERE kind = 'agent' ORDER BY id")
      .all()
      .map(toParticipant);
  }

  /** Creates the built-in agent `id` (no folder, no connection; it writes the server's notices) if missing. */
  ensureBuiltInAgent(id: string, harness: string, now = Date.now()): ParticipantRecord {
    this.db
      .query(
        `INSERT OR IGNORE INTO participants (id, kind, harness, settings_json, created_at, last_seen_at)
         VALUES (?1, 'agent', ?2, ?3, ?4, ?4)`
      )
      .run(id, harness, JSON.stringify(DEFAULT_AGENT_SETTINGS), now);
    return this.getParticipant(id) as ParticipantRecord;
  }

  /** SHA-256 (hex) of the token agent `id` is bound to, or null when it is not bound yet. */
  agentTokenHash(id: string): string | null {
    return this.db.query<{ token_hash: string | null }, [string]>("SELECT token_hash FROM participants WHERE id = ?1").get(id)?.token_hash ?? null;
  }

  /** Binds agent `id` to a token (hash), or unbinds it (null): the next join with any token claims it again. */
  setAgentTokenHash(id: string, tokenHash: string | null): boolean {
    return this.db.query("UPDATE participants SET token_hash = ?2 WHERE id = ?1 AND kind = 'agent'").run(id, tokenHash).changes > 0;
  }

  /**
   * Deletes agent `id` if it never wrote a message and is a member of no group conversation (e.g. a scratch
   * omp session that joined and left), with its receipts. Returns whether it was deleted. Callers make sure
   * the agent has no live connection.
   */
  removeIfIdle(id: string): boolean {
    return this.db.transaction((): boolean => {
      const idle = this.db
        .query<{ id: string }, [string]>(
          `SELECT id FROM participants p WHERE id = ?1 AND kind = 'agent'
             AND NOT EXISTS (SELECT 1 FROM messages WHERE from_id = p.id)
             AND NOT EXISTS (SELECT 1 FROM conversation_members WHERE participant_id = p.id)`
        )
        .get(id);
      if (!idle) return false;
      this.db.query("DELETE FROM receipts WHERE recipient = ?1").run(id);
      this.db.query("DELETE FROM participants WHERE id = ?1").run(id);
      // A Live grant for this agent goes with it: whoever takes the id next is someone else (Codex #33810).
      if (this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'auth_live_grants'").get() !== null) {
        this.db.query("DELETE FROM auth_live_grants WHERE scope = 'agent' AND target = ?1").run(id);
      }
      return true;
    })();
  }

  /**
   * Finds or creates the agent for `identity` run by `harness`. The harness is part of the identity: Claude Code and
   * Codex in one folder are two agents. A row for the same folder (or name) without a harness (older databases) is
   * taken over by the first harness that joins. A new agent takes its folder name (or name) if free; if another
   * harness of the same folder holds it, `<that id>-<harness>`; else `base@<first differing part of its canonical
   * address>` (see `qualifiedAgentId`); else a numeric suffix. Ids held by humans or in `reservedIds` count as taken.
   * With `token`: an agent of the same folder (or name) and harness, bound to this machine's agent token but last seen
   * under another machine name and not live now, is that machine renamed, and keeps its id (a Mac that saw its own name
   * on the network became "macbook-pro-2-2"; its agent came back as a new id, Can #20656).
   */
  joinAgent(
    identity: AgentIdentity,
    harness: string | null,
    reservedIds: ReadonlySet<string>,
    now = Date.now(),
    token?: { hash: string; isLive: (id: string) => boolean }
  ): JoinResult {
    return this.db.transaction((): JoinResult => {
      // The machine is its host name without the domain, any case: a Mac reports "MacBook-Pro-2.local" on one
      // network and "macbook-pro-2.home" on another (14 Nov: its agents came back as new ids after a restart).
      const machine = `lower(CASE WHEN instr(host, '.') > 0 THEN substr(host, 1, instr(host, '.') - 1) ELSE host END)`;
      const sameFolder =
        "path" in identity
          ? this.db
              .query<ParticipantRow, [string, string]>(
                `SELECT * FROM participants WHERE kind = 'agent' AND ${machine} = ?1 AND path = ?2 ORDER BY created_at`
              )
              .all(machineName(identity.host), identity.path)
          : this.db
              .query<ParticipantRow, [string, string]>(
                `SELECT * FROM participants WHERE kind = 'agent' AND ${machine} = ?1 AND name = ?2 ORDER BY created_at`
              )
              .all(machineName(identity.host), identity.name);
      const renamedMachine =
        sameFolder.length > 0 || !token
          ? undefined
          : this.db
              .query<ParticipantRow, [string, string, string | null]>(
                `SELECT * FROM participants WHERE kind = 'agent' AND ${"path" in identity ? "path" : "name"} = ?1
                   AND token_hash = ?2 AND harness IS ?3 ORDER BY created_at`
              )
              .all("path" in identity ? identity.path : identity.name, token.hash, harness)
              .find((p) => !token.isLive(p.id));
      const existing =
        sameFolder.find((p) => p.harness === harness) ??
        sameFolder.find((p) => p.harness === null) ??
        (harness === null ? sameFolder[0] : undefined) ??
        renamedMachine;
      if (existing) {
        this.db
          .query("UPDATE participants SET last_seen_at = ?2, harness = COALESCE(?3, harness), host = ?4, quit_at = NULL WHERE id = ?1")
          .run(existing.id, now, harness, identity.host);
        return {
          participant: toParticipant({ ...existing, last_seen_at: now, harness: harness ?? existing.harness, host: identity.host, quit_at: null }),
          isNew: false,
          seenBefore: existing.last_seen_at,
        };
      }

      // A folder whose agent was renamed and moved: its old session is refused, not made a new agent under the old
      // name (the alias would make it a second @old).
      const base = baseAgentId(identity);
      const renamed = sameFolder.length === 0 && base ? this.renamedTo(base) : undefined;
      if (renamed) throw new AgentRenamedError(base, renamed, this.getParticipant(renamed)?.path ?? undefined);

      const first = sameFolder[0];
      const id = first && harness ? this.harnessId(first.id, harness, reservedIds) : this.pickId(identity, reservedIds);
      const deliveredSeq = this.maxSeq();
      this.db
        .query(
          `INSERT INTO participants
             (id, kind, harness, path, name, host, settings_json, delivered_seq, created_at, last_seen_at)
           VALUES (?1, 'agent', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`
        )
        .run(
          id,
          harness,
          "path" in identity ? identity.path : null,
          "name" in identity ? identity.name : null,
          identity.host,
          JSON.stringify(DEFAULT_AGENT_SETTINGS),
          deliveredSeq,
          now
        );
      const created = this.getParticipant(id);
      if (!created) throw new Error(`Failed to create participant ${id}`);
      return { participant: created, isNew: true, seenBefore: now };
    })();
  }

  /** Id of a second harness in a folder whose agent is `holderId`: `<holderId>-<harness>`, numbered if taken. */
  private harnessId(holderId: string, harness: string, reservedIds: ReadonlySet<string>): string {
    const suffix = `-${slugifyId(harness) || "agent"}`;
    const stem = `${holderId.slice(0, MAX_ID_LENGTH - suffix.length)}${suffix}`;
    // An agent's old address (renamed away) stays its own, as in pickId: reusing it would make @old resolve to the
    // newcomer instead of the renamed agent.
    const taken = (id: string): boolean =>
      reservedIds.has(id) ||
      this.db.query("SELECT 1 FROM participants WHERE id = ?1").get(id) !== null ||
      this.renamedTo(id) !== undefined;
    if (!taken(stem)) return stem;
    for (let n = 2; ; n++) {
      const id = `${stem.slice(0, MAX_ID_LENGTH - `-${n}`.length)}-${n}`;
      if (!taken(id)) return id;
    }
  }

  private pickId(identity: AgentIdentity, reservedIds: ReadonlySet<string>): string {
    const taken = (id: string): boolean =>
      id === ALL_CONVERSATION_ID ||
      reservedIds.has(id) ||
      this.db.query<{ id: string }, [string]>("SELECT id FROM participants WHERE id = ?1").get(id) !== null ||
      this.renamedTo(id) !== undefined;
    const base = baseAgentId(identity) || "agent";
    if (!taken(base)) return base;
    const holder = this.db
      .query<ParticipantRow, [string]>("SELECT * FROM participants WHERE id = ?1 AND kind = 'agent'")
      .get(base);
    const holderIdentity: AgentIdentity | undefined =
      holder?.host == null
        ? undefined
        : holder.path !== null
          ? { host: holder.host, path: holder.path }
          : { host: holder.host, name: holder.name ?? "" };
    const qualified = qualifiedAgentId(
      base,
      canonicalAddress(identity),
      holderIdentity && canonicalAddress(holderIdentity)
    );
    if (qualified && !taken(qualified)) return qualified;
    const stem = qualified ?? base;
    for (let n = 2; ; n++) {
      const suffix = `-${n}`;
      const id = `${stem.slice(0, MAX_ID_LENGTH - suffix.length)}${suffix}`;
      if (!taken(id)) return id;
    }
  }

  touchParticipant(id: string, now = Date.now()): void {
    this.db.query("UPDATE participants SET last_seen_at = ?2 WHERE id = ?1").run(id, now);
  }

  /** The person closed `id`'s last session on purpose: `agent-hub up` leaves it closed until it connects again. */
  markQuit(id: string, now = Date.now()): void {
    this.db.query("UPDATE participants SET quit_at = ?2 WHERE id = ?1 AND kind = 'agent'").run(id, now);
  }

  ackDelivered(id: string, seq: number): void {
    this.db
      .query("UPDATE participants SET delivered_seq = MAX(delivered_seq, ?2) WHERE id = ?1")
      .run(id, seq);
  }

  setSettings(id: string, settings: AgentSettings): void {
    this.db
      .query("UPDATE participants SET settings_json = ?2 WHERE id = ?1")
      .run(id, JSON.stringify(settings));
  }

  private membersOf(conversationId: string): MemberRow[] {
    return this.db
      .query<MemberRow, [string]>(
        "SELECT participant_id, notify, seen_at FROM conversation_members WHERE conversation_id = ?1 ORDER BY participant_id"
      )
      .all(conversationId);
  }

  private pinsOf(conversationId: string): string[] {
    return this.db
      .query<{ participant_id: string }, [string]>("SELECT participant_id FROM pins WHERE conversation_id = ?1 ORDER BY participant_id")
      .all(conversationId)
      .map((p) => p.participant_id);
  }

  /** Pins whose message is no longer there are left out: nothing to open, and they could not be taken off (Ümit #40239). */
  private pinnedOf(conversationId: string): PinnedMessage[] {
    return this.db
      .query<{ seq: number; pinned_by: string; pinned_at: number }, [string]>(
        // Pins in the same millisecond keep the order they were made in (rowid).
        `SELECT p.seq, p.pinned_by, p.pinned_at FROM pinned_messages p JOIN messages m ON m.seq = p.seq
         WHERE p.conversation_id = ?1 ORDER BY p.pinned_at, p.rowid`
      )
      .all(conversationId)
      .map((p) => ({ seq: p.seq, by: p.pinned_by, at: p.pinned_at }));
  }

  /** Pins (or unpins) message `seq` in its conversation; the message itself is never touched. */
  setMessagePinned(conversationId: string, seq: number, by: string, pinned: boolean, now = Date.now()): void {
    if (pinned) {
      this.db
        .query("INSERT OR IGNORE INTO pinned_messages (conversation_id, seq, pinned_by, pinned_at) VALUES (?1, ?2, ?3, ?4)")
        .run(conversationId, seq, by, now);
    } else {
      this.db.query("DELETE FROM pinned_messages WHERE conversation_id = ?1 AND seq = ?2").run(conversationId, seq);
    }
  }

  /** The first message of the reply chain message `seq` is in (its stored thread_id); null when there is no such message. */
  chainRootOf(seq: number): number | null {
    return this.db.query<{ thread_id: number | null }, [number]>("SELECT thread_id FROM messages WHERE seq = ?1").get(seq)?.thread_id ?? null;
  }

  /** The agent message `seq` woke only as its bug's reporter (NewMessage.reporterWake; Codex #35981); null when none. */
  reporterWakeOf(seq: number): string | null {
    return this.db.query<{ reporter_wake: string | null }, [number]>("SELECT reporter_wake FROM messages WHERE seq = ?1").get(seq)?.reporter_wake ?? null;
  }

  /**
   * `person`'s messages since `since` whose first lines may name where they are meant to go (Ümit #35075; placeHeader
   * decides): their own, not forwarded copies, not deleted. Only those with "room" or "thread" near the start are read.
   */
  placeHeaderCandidates(person: string, since: number): Array<{ seq: number; conversationId: string; text: string }> {
    return this.db
      .query<{ seq: number; conversation_id: string; text: string }, [string, number]>(
        `SELECT seq, conversation_id, text FROM messages
         WHERE from_id = ?1 AND from_kind = 'human' AND created_at >= ?2 AND deleted_at IS NULL AND forwarded_json IS NULL
           AND (substr(ltrim(text, char(32, 9, 10, 13)), 1, 200) LIKE '%room%' OR substr(ltrim(text, char(32, 9, 10, 13)), 1, 200) LIKE '%thread%')
         ORDER BY seq`
      )
      .all(person, since)
      .map((r) => ({ seq: r.seq, conversationId: r.conversation_id, text: r.text }));
  }

  /**
   * Whether a person wrote after message `origin` on the reply chain of message `replied` (Ümit #35075, Codex #35131: a
   * flagged chain is theirs again): between `origin` and `replied` (up its replies), or under `replied`. A person's
   * message elsewhere in the thread, on another branch, does not count.
   */
  personWroteOnChain(origin: number, replied: number): boolean {
    return !!this.db
      .query<{ one: number }, [number, number]>(
        `WITH RECURSIVE
           up(seq) AS (
             SELECT ?2
             UNION
             SELECT m.reply_to_seq FROM messages m JOIN up ON m.seq = up.seq WHERE m.reply_to_seq IS NOT NULL AND m.reply_to_seq > ?1
           ),
           down(seq) AS (
             SELECT ?2
             UNION
             SELECT m.seq FROM messages m JOIN down ON m.reply_to_seq = down.seq WHERE m.seq > down.seq
           )
         SELECT 1 AS one FROM messages
         WHERE seq IN (SELECT seq FROM up UNION SELECT seq FROM down) AND seq > ?1 AND from_kind = 'human' AND deleted_at IS NULL LIMIT 1`
      )
      .get(origin, replied);
  }

  /** Messages `seqs` are no longer flagged as maybe in the wrong place (Ümit #35075): a person moved them. */
  clearMisplaced(seqs: readonly number[]): void {
    this.db.query("UPDATE messages SET misplaced_json = NULL WHERE seq IN (SELECT value FROM json_each(?1)) AND misplaced_json IS NOT NULL").run(JSON.stringify(seqs));
  }

  /**
   * The thread message `seq` is in (Can #17615), by the website's rule (ui/threads.ts): the sub-thread it is in (Ümit
   * #23979: its start, the nearest message up its reply chain, itself included, that starts one), else the first message
   * of its reply chain, once a person has replied in that chain or a person titled it (Ümit #19573: "New thread…" starts
   * one with its first message); null when it is in none. From the fields stored on the message (Can #29812).
   */
  threadRootOf(seq: number): number | null {
    return this.subThreadOf(seq) ?? this.chainThreadOf(seq);
  }

  /** The sub-thread message `seq` is in (Ümit #23979): the last of its stored thread knots; else null. */
  subThreadOf(seq: number): number | null {
    const row = this.db.query<{ thread_knots: string | null }, [number]>("SELECT thread_knots FROM messages WHERE seq = ?1").get(seq);
    return lastKnot(row?.thread_knots ?? null) ?? null;
  }

  /**
   * A sub-thread that starts below message `seq` in its reply chains (Ümit #23979: one level), or one under thread `seq`
   * by its title alone (moved into it although older, Ümit #34609), else null.
   */
  subThreadBelow(seq: number): number | null {
    const below = this.db
      .query<{ seq: number }, [number]>(
        `WITH RECURSIVE down(seq, conversation_id) AS (
           SELECT seq, conversation_id FROM messages WHERE seq = ?1
           UNION ALL
           SELECT m.seq, m.conversation_id FROM down JOIN messages m ON m.reply_to_seq = down.seq
           WHERE m.reply_to_seq IS NOT NULL AND m.seq > down.seq AND +m.conversation_id = down.conversation_id
         )
         SELECT MIN(seq) AS seq FROM (
           SELECT down.seq FROM down JOIN thread_titles t ON t.root_seq = down.seq
           WHERE down.seq != ?1 AND t.parent_root IS NOT NULL AND t.title IS NOT NULL
           UNION ALL
           SELECT root_seq FROM thread_titles WHERE parent_root = ?1 AND title IS NOT NULL
         )`
      )
      .get(seq)?.seq;
    return below ?? null;
  }

  /** The thread of message `seq`'s whole reply chain, sub-threads aside (see threadRootOf); null when it is in none. */
  chainThreadOf(seq: number): number | null {
    const root = this.chainRootOf(seq);
    if (root === null) return null;
    const titled = this.db
      .query<{ one: number }, [number]>("SELECT 1 AS one FROM thread_titles WHERE root_seq = ?1 AND title IS NOT NULL")
      .get(root);
    if (titled) return root;
    const replied = this.db
      .query<{ one: number }, [number]>("SELECT 1 AS one FROM messages WHERE thread_id = ?1 AND seq != ?1 AND from_kind = 'human' LIMIT 1")
      .get(root);
    return replied ? root : null;
  }

  /**
   * The first message `person` wrote, and did not delete, in one thread (Can #38948): sub-thread `sub` of reply chain
   * `chain` (Message.threadId, the last of threadKnots), or without `sub` the chain's own messages, its sub-threads'
   * starts included, as the website lists them. Undefined when they wrote none.
   */
  firstInThread(person: string, chain: number, sub?: number): number | undefined {
    return (
      this.db
        .query<{ seq: number | null }, [number, string, number | null]>(
          `SELECT MIN(+seq) AS seq FROM messages
           WHERE thread_id = ?1 AND +from_id = ?2 AND deleted_at IS NULL
             AND CASE WHEN ?3 IS NULL THEN thread_knots IS NULL OR json_extract(thread_knots, '$[#-1]') = seq
                      ELSE json_extract(thread_knots, '$[#-1]') = ?3 END`
        )
        .get(chain, person, sub ?? null)?.seq ?? undefined
    );
  }

  /**
   * Whether delivering `message` to agent `to` asks it to title the message's thread (Can #17615, #17636): the thread's
   * root while the thread has no title, unless `message` already asked another agent (one agent per message; that
   * delivery handed over again asks again); else undefined. Each ask is recorded. The caller asks only on deliveries
   * that wake an agent connected now.
   */
  threadTitleAsk(message: Message, to: string): { root: number; draft?: string } | undefined {
    const root = this.threadRootOf(message.seq);
    if (root === null) return undefined;
    const row = this.db
      .query<{ title: string | null; set_by: string | null; asked_to: string | null; asked_seq: number | null }, [number]>(
        "SELECT title, set_by, asked_to, asked_seq FROM thread_titles WHERE root_seq = ?1"
      )
      .get(root);
    // A title a model wrote for the bug form (Can #32051, #32056) is a draft: the first agent woken in its thread (the
    // assignee, when it is online) is asked once whether it fits; any other title stands.
    const draft = row?.title && row.set_by === GENERATED_TITLE_BY ? row.title : undefined;
    if (row?.title && draft === undefined) return undefined;
    if (row?.asked_seq === message.seq) return row.asked_to === to ? { root, ...(draft ? { draft } : {}) } : undefined;
    if (draft !== undefined && row?.asked_seq != null) return undefined;
    this.db
      .query(
        `INSERT INTO thread_titles (root_seq, conversation_id, asked_to, asked_seq) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(root_seq) DO UPDATE SET asked_to = excluded.asked_to, asked_seq = excluded.asked_seq`
      )
      .run(root, message.conversationId, to, message.seq);
    return { root, ...(draft ? { draft } : {}) };
  }

  /** Thread `root`'s title and who set it, or null while it has none. */
  threadTitleOf(root: number): { title: string; setBy: string | null; untitled: boolean } | null {
    const row = this.db
      .query<{ title: string | null; set_by: string | null; untitled: number }, [number]>("SELECT title, set_by, untitled FROM thread_titles WHERE root_seq = ?1")
      .get(root);
    return row?.title ? { title: row.title, setBy: row.set_by, untitled: row.untitled === 1 } : null;
  }

  /**
   * Thread `root`'s title and, for a sub-thread, the thread it is in (Ümit #35065: a path up thread_titles.parent_root);
   * undefined while it has no title (a sub-thread always has one).
   */
  threadStep(root: number): { title: string; parent?: number } | undefined {
    const row = this.db
      .query<{ title: string; parent_root: number | null }, [number]>("SELECT title, parent_root FROM thread_titles WHERE root_seq = ?1 AND title IS NOT NULL")
      .get(root);
    return row ? { title: row.title, ...(row.parent_root !== null ? { parent: row.parent_root } : {}) } : undefined;
  }

  /**
   * Titles thread `root` of `conversationId` (a later title replaces it; titleThread lets only a person rename). With `parent`, `root` starts a sub-thread of
   * thread `parent` (Ümit #23979); a later title without one keeps it a sub-thread. Callers check who may and that it
   * is a thread. `untitled`: nobody chose it, it is the first line of a bug's text.
   */
  setThreadTitle(conversationId: string, root: number, title: string, by: string, now = Date.now(), parent?: number, untitled = false): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO thread_titles (root_seq, conversation_id, title, set_by, set_at, parent_root, first_title, untitled) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?3, ?7)
           ON CONFLICT(root_seq) DO UPDATE SET title = excluded.title, set_by = excluded.set_by, set_at = excluded.set_at, untitled = excluded.untitled,
             parent_root = COALESCE(excluded.parent_root, thread_titles.parent_root),
             first_title = COALESCE(thread_titles.first_title, thread_titles.title, excluded.title)`
        )
        .run(root, conversationId, title, by, now, parent ?? null, untitled ? 1 : 0);
      // A new sub-thread is a knot on the path of everything under its start.
      if (parent !== undefined) this.refreshThreadFields(root);
    })();
  }

  /**
   * The stored thread fields (Can #29812) of message `seq` and every message under it, worked out again from the
   * message each answers, oldest first: after a change of the structure above them (a sub-thread made or let go, a
   * message moved into a thread). Callers hold a transaction where several changes go together.
   */
  refreshThreadFields(seq: number): void {
    const rows = this.db
      .query<{ seq: number; reply_to_seq: number | null; conversation_id: string }, [number]>(
        `WITH RECURSIVE down(seq) AS (
           SELECT ?1
           UNION SELECT m.seq FROM down JOIN messages m ON m.reply_to_seq = down.seq WHERE m.seq > down.seq
         )
         SELECT m.seq, m.reply_to_seq, m.conversation_id FROM down JOIN messages m ON m.seq = down.seq ORDER BY m.seq`
      )
      .all(seq);
    this.storeThreadFields(rows);
  }

  /** Works out and stores the thread fields of `rows`, ascending by seq, each after the message it answers. */
  private storeThreadFields(rows: readonly { seq: number; reply_to_seq: number | null; conversation_id: string }[]): void {
    // Each sub-thread's start → its thread's first message and that message's conversation.
    const starts = new Map(
      this.db
        .query<{ root_seq: number; parent_root: number; conversation_id: string | null }, []>(
          `SELECT t.root_seq, t.parent_root, p.conversation_id FROM thread_titles t LEFT JOIN messages p ON p.seq = t.parent_root
           WHERE t.parent_root IS NOT NULL AND t.title IS NOT NULL`
        )
        .all()
        .map((r) => [r.root_seq, { root: r.parent_root, conversation: r.conversation_id }])
    );
    const known = new Map<number, { id: number; knots: number[]; conversation: string }>();
    const parentOf = this.db.query<{ thread_id: number | null; thread_knots: string | null; conversation_id: string }, [number]>(
      "SELECT thread_id, thread_knots, conversation_id FROM messages WHERE seq = ?1"
    );
    const store = this.db.query("UPDATE messages SET thread_id = ?2, thread_knots = ?3 WHERE seq = ?1");
    for (const row of rows) {
      let parent = row.reply_to_seq === null || row.reply_to_seq >= row.seq ? undefined : known.get(row.reply_to_seq);
      if (!parent && row.reply_to_seq !== null && row.reply_to_seq < row.seq) {
        const p = parentOf.get(row.reply_to_seq);
        if (p?.thread_id != null) parent = { id: p.thread_id, knots: p.thread_knots ? (JSON.parse(p.thread_knots) as number[]) : [], conversation: p.conversation_id };
      }
      // A chain stays within its conversation, as it always did (chainRootOf). A sub-thread that answers nothing in its
      // thread (moved into a newer one, Ümit #34609) is in that thread all the same: its chain is the thread's (a
      // thread's first message, so no knots above it), its own start a knot, as for any other sub-thread.
      const sub = starts.get(row.seq);
      const own =
        parent && parent.conversation === row.conversation_id
          ? parent
          : sub && sub.conversation === row.conversation_id
            ? { id: sub.root, knots: [] }
            : undefined;
      const fields = threadFields(row.seq, row.conversation_id, own, sub !== undefined);
      known.set(row.seq, fields);
      store.run(row.seq, fields.id, fields.knots.length > 0 ? JSON.stringify(fields.knots) : null);
    }
  }

  /** Whether any message of its conversation answers message `seq`. */
  hasReplies(seq: number): boolean {
    return (
      this.db
        .query<{ one: number }, [number]>(
          "SELECT 1 AS one FROM messages m JOIN messages p ON p.seq = m.reply_to_seq WHERE m.reply_to_seq = ?1 AND m.seq > ?1 AND m.conversation_id = p.conversation_id LIMIT 1"
        )
        .get(seq) !== null
    );
  }

  /**
   * The newest message of thread `root`'s reply chain written before message `before` (the root itself at least, when
   * it is older): where a message moved into the thread goes on, so every reply stays newer than what it answers. The
   * thread's own messages only: its sub-threads' (Ümit #23979) are theirs, so a message moved into it stays in it.
   */
  threadMessageBefore(root: number, before: number): number | null {
    const row = this.db
      .query<{ seq: number | null }, [number, number]>(
        `WITH RECURSIVE down(seq, conversation_id) AS (
           SELECT seq, conversation_id FROM messages WHERE seq = ?1
           UNION
           SELECT m.seq, m.conversation_id FROM messages m JOIN down ON m.reply_to_seq = down.seq
           WHERE m.seq > down.seq AND m.conversation_id = down.conversation_id
             AND m.seq NOT IN (SELECT root_seq FROM thread_titles WHERE parent_root IS NOT NULL AND title IS NOT NULL)
         )
         SELECT MAX(seq) AS seq FROM down WHERE seq < ?2`
      )
      .get(root, before);
    return row?.seq ?? null;
  }

  /**
   * Message `seq` now answers message `replyTo` (moved into a thread, Ümit #24785), or nothing (on its way to another
   * room, Ümit #36115): what it answered before, and its partial quote of that, goes.
   */
  setReplyTo(seq: number, replyTo: number | null): void {
    this.db.transaction(() => {
      this.db.query("UPDATE messages SET reply_to_seq = ?2, answered_seq = NULL, quote_text = NULL WHERE seq = ?1").run(seq, replyTo);
      this.refreshThreadFields(seq);
    })();
  }

  /**
   * Message `seq` is about to move away alone (Ümit #40716): what answers it stays, each now going on after the message
   * `seq` itself answered, so their thread keeps its first message, sub-threads and order; `answered_seq` keeps which
   * message they really answered, for their quotes (quoteOf). Without one above it, each begins a chain of its own.
   */
  leaveAnswers(seq: number): void {
    this.db.transaction(() => {
      const row = this.db.query<{ reply_to_seq: number | null; thread_id: number | null }, [number]>("SELECT reply_to_seq, thread_id FROM messages WHERE seq = ?1").get(seq);
      const answers = this.db.query<{ seq: number }, [number]>("SELECT seq FROM messages WHERE reply_to_seq = ?1").all(seq);
      this.db.query("UPDATE messages SET answered_seq = COALESCE(answered_seq, ?1), reply_to_seq = ?2 WHERE reply_to_seq = ?1").run(seq, row?.reply_to_seq ?? null);
      // Under a chain's first message they were in its chain; under any other, theirs is the same as before.
      if (row?.thread_id === seq) for (const answer of answers) this.refreshThreadFields(answer.seq);
    })();
  }

  /** The messages left behind by `moved` as those moved away alone (leaveAnswers), not moved with them now. */
  answersLeft(moved: readonly number[]): number[] {
    return this.db
      .query<{ seq: number }, [string]>(
        `SELECT seq FROM messages WHERE answered_seq IN (SELECT value FROM json_each(?1)) AND seq NOT IN (SELECT value FROM json_each(?1)) ORDER BY seq`
      )
      .all(JSON.stringify(moved))
      .map((r) => r.seq);
  }

  /**
   * Person `by` moved messages `seqs`: said on those they did not write (Can #36411, Codex #36475), and no longer said of
   * an earlier mover on their own (Codex #40979). Callers check who may.
   */
  setMovedBy(seqs: readonly number[], by: string): void {
    this.db.query("UPDATE messages SET moved_by = CASE WHEN from_id = ?2 THEN NULL ELSE ?2 END WHERE seq IN (SELECT value FROM json_each(?1))").run(JSON.stringify(seqs), by);
  }

  /**
   * Sub-thread `seq` leaves its thread (Ümit #27583): no longer a sub-thread (its title stays), and its start no longer
   * answers the thread's message it branched from, so its replies chain up to it alone.
   */
  detachSubThread(seq: number): void {
    this.db.transaction(() => {
      this.db.query("UPDATE thread_titles SET parent_root = NULL WHERE root_seq = ?1").run(seq);
      this.db.query("UPDATE messages SET reply_to_seq = NULL, answered_seq = NULL, quote_text = NULL WHERE seq = ?1").run(seq);
      this.refreshThreadFields(seq);
    })();
  }

  /**
   * Moves thread `root` (its first message and every reply in its chain, as threadRootOf walks it) to conversation `to`
   * (Ümit #25686), in one transaction: numbers, times, text, files, quotes and receipts stay. Its sub-threads (Ümit
   * #23979) are in that chain, so their messages go too, and its title and theirs (parent_root kept) and pinned
   * messages go with it, and so do the comments on its files that are no longer shared where it was. Returns the moved
   * numbers, oldest first. Callers check who may and that `root` is a thread's first message.
   */
  moveThread(root: number, to: string): number[] {
    return this.db.transaction((): number[] => {
      const rows = this.db
        .query<{ seq: number; conversation_id: string; files_json: string; forwarded_json: string | null; created_at: number }, [number]>(
          `${CHAIN_DOWN}
           SELECT m.seq, m.conversation_id, m.files_json, m.forwarded_json, m.created_at FROM down JOIN messages m ON m.seq = down.seq ORDER BY m.seq`
        )
        .all(root);
      const from = rows[0]?.conversation_id;
      if (from === undefined || from === to) return [];
      const seqs = JSON.stringify(rows.map((r) => r.seq));
      this.db.query("UPDATE messages SET conversation_id = ?2 WHERE seq IN (SELECT value FROM json_each(?1))").run(seqs, to);
      // What was said of a request stays behind, also when it comes back one day; Review.onMoved counts what came along.
      this.db
        .query(
          `UPDATE messages SET ext_json = json_set(ext_json, '$.check.data.reviews', json('[]'), '$.check.data.room', '')
           WHERE seq IN (SELECT value FROM json_each(?1)) AND json_type(ext_json, '$.check') = 'object'`
        )
        .run(seqs);
      this.db.query("UPDATE thread_titles SET conversation_id = ?2 WHERE root_seq IN (SELECT value FROM json_each(?1))").run(seqs, to);
      this.db.query("UPDATE pinned_messages SET conversation_id = ?2 WHERE seq IN (SELECT value FROM json_each(?1))").run(seqs, to);
      const fileIds = new Set(
        rows.flatMap((r) => [...parseFiles(r.files_json), ...(r.forwarded_json ? parseForwarded(r.forwarded_json).files : [])].map((f) => f.id))
      );
      const moveComments = this.db.query("UPDATE shared_file_comments SET conversation_id = ?3 WHERE conversation_id = ?1 AND file_id = ?2");
      for (const id of fileIds) if (!this.sharedFile(from, id)) moveComments.run(from, id, to);
      const newest = Math.max(...rows.map((r) => r.created_at));
      this.db.query("UPDATE conversations SET last_message_at = MAX(last_message_at, ?2) WHERE id = ?1").run(to, newest);
      // A sub-thread moved on its own leaves the chain it answered there: it is a chain of its own here.
      this.refreshThreadFields(root);
      return rows.map((r) => r.seq);
    })();
  }

  /** Thread `root`'s first message and every reply in its chain, sub-threads included, oldest first (as moveThread). */
  chainSeqs(root: number): number[] {
    return this.db
      .query<{ seq: number }, [number]>(
        `${CHAIN_DOWN}
         SELECT seq FROM down ORDER BY seq`
      )
      .all(root)
      .map((r) => r.seq);
  }

  /**
   * The newest activity in message `root`'s reply chain (Can #34378: how long a bug has been quiet): its first message
   * and every reply under it, sub-threads included, each by when it was written or last edited; on a tie, the later one.
   */
  chainLatest(root: number): { from: string; text: string; at: number } | null {
    const row = this.db
      .query<{ from_id: string; text: string; at: number }, [number]>(
        `${CHAIN_DOWN}
         SELECT m.from_id, m.text, MAX(m.created_at, COALESCE(m.edited_at, 0)) AS at
         FROM down JOIN messages m ON m.seq = down.seq ORDER BY at DESC, m.seq DESC LIMIT 1`
      )
      .get(root);
    return row ? { from: row.from_id, text: row.text, at: row.at } : null;
  }

  /**
   * The sub-threads that start among messages `seqs` become thread `to`'s: an untitled thread moved into `to` (Ümit
   * #34192), or a message with its answers (Ümit #40716).
   */
  reparentSubThreads(seqs: readonly number[], to: number): void {
    this.db.query("UPDATE thread_titles SET parent_root = ?2 WHERE parent_root IS NOT NULL AND root_seq IN (SELECT value FROM json_each(?1))").run(JSON.stringify(seqs), to);
  }

  /** Replaces message `seq`'s wake list (a handoff, Can #17876). */
  setMessageWake(seq: number, wake: readonly string[]): void {
    this.db.query("UPDATE messages SET wake_json = ?2 WHERE seq = ?1").run(seq, JSON.stringify(wake));
  }

  /**
   * Message `seq` goes to agents `ids` (again): their receipts wait for a delivery as a new message's do, so an agent
   * that is away gets it when it is back, while its hold lasts (an edit that newly @mentions them; Can #41243).
   */
  sendAgain(seq: number, ids: readonly string[]): void {
    const receipt = this.db.query(
      `INSERT INTO receipts (seq, recipient) VALUES (?1, ?2)
       ON CONFLICT(seq, recipient) DO UPDATE SET delivered_at = NULL, seen_at = NULL, expired_at = NULL`
    );
    for (const id of ids) receipt.run(seq, id);
  }

  /** Who handed message `seq` on so far, oldest first (op=handoff; i11). */
  handoffsOf(seq: number): string[] {
    return this.db
      .query<{ by_id: string }, [number]>("SELECT by_id FROM message_handoffs WHERE seq = ?1 ORDER BY rowid")
      .all(seq)
      .map((row) => row.by_id);
  }

  /** `by` handed message `seq` on (op=handoff). */
  addHandoff(seq: number, by: string, at: number): void {
    this.db.query("INSERT INTO message_handoffs (seq, by_id, at) VALUES (?1, ?2, ?3)").run(seq, by, at);
  }

  /**
   * Spends `count` wakes of conversation `conversationId`'s budget of `budget` (i11; wake-budget.ts): true while they
   * fit; false the first time they do not (the stretch pauses with it) and every time after, until a person writes there.
   */
  spendWakes(conversationId: string, count: number, budget: number): boolean {
    return this.db.transaction((): boolean => {
      const row = this.db
        .query<{ used: number; paused: number }, [string]>("SELECT used, paused FROM wake_budgets WHERE conversation_id = ?1")
        .get(conversationId);
      if (row?.paused) return false;
      const used = row?.used ?? 0;
      const fits = used + count <= budget;
      this.db
        .query(
          "INSERT INTO wake_budgets (conversation_id, used, paused) VALUES (?1, ?2, ?3) ON CONFLICT (conversation_id) DO UPDATE SET used = excluded.used, paused = excluded.paused"
        )
        .run(conversationId, fits ? used + count : used, fits ? 0 : 1);
      return fits;
    })();
  }

  /**
   * A person wrote in `conversationId`: its agents' wakes are counted from nothing again (i11), and a turn the queue
   * drops in the next paused stretch is told again (Can #36486). Owed turns stay: they go on being released slowly.
   */
  resetWakes(conversationId: string): void {
    this.db.query("DELETE FROM wake_budgets WHERE conversation_id = ?1").run(conversationId);
    this.db.query("UPDATE wake_queues SET dropped_told = 0 WHERE conversation_id = ?1").run(conversationId);
  }

  /** The welfare ping of slot `slot` that holds `agent`'s wake (Can #35868), when one was written. */
  welfarePing(slot: number, agent: string): number | undefined {
    return this.db.query<{ seq: number }, [number, string]>("SELECT seq FROM welfare_pings WHERE slot = ?1 AND agent = ?2").get(slot, agent)?.seq;
  }

  /** `seq` is slot `slot`'s welfare ping of `agent`, the one that wakes it; a second for the slot fails (its key). */
  addWelfarePing(slot: number, agent: string, seq: number, at: number): void {
    this.db.query("INSERT INTO welfare_pings (slot, agent, seq, at) VALUES (?1, ?2, ?3, ?4)").run(slot, agent, seq, at);
  }

  /** The welfare report of slot `slot` (#36101), when it was written. */
  welfareReport(slot: number): number | undefined {
    return this.db.query<{ seq: number }, [number]>("SELECT seq FROM welfare_reports WHERE slot = ?1").get(slot)?.seq;
  }

  addWelfareReport(slot: number, seq: number, at: number): void {
    this.db.query("INSERT INTO welfare_reports (slot, seq, at) VALUES (?1, ?2, ?3)").run(slot, seq, at);
  }

  /** The message `writer` wrote with idempotency key `key` (Can #36529), when there was one, and the hash of what it asked to post. */
  messageKey(writer: string, key: string): { seq: number; fingerprint: string | null } | null {
    return this.db.query<{ seq: number; fingerprint: string | null }, [string, string]>("SELECT seq, fingerprint FROM message_keys WHERE writer = ?1 AND key = ?2").get(writer, key);
  }

  /**
   * `seq` is the message `writer`'s key `key` wrote, with the hash of what it asked to post (none for the mail bridge's);
   * a second for the key fails (its primary key).
   */
  addMessageKey(writer: string, key: string, seq: number, at: number, fingerprint: string | null): void {
    this.db.query("INSERT INTO message_keys (writer, key, seq, at, fingerprint) VALUES (?1, ?2, ?3, ?4, ?5)").run(writer, key, seq, at, fingerprint);
  }

  /** Forgets `writer`'s keys written before `before` (a person's: the website's retries are over within seconds). */
  dropMessageKeysBefore(writer: string, before: number): void {
    this.db.query("DELETE FROM message_keys WHERE writer = ?1 AND at < ?2").run(writer, before);
  }

  /** Frees `writer`'s key `key` from message `seq`, deleted for good: only that one, never a key written since. */
  dropMessageKey(writer: string, key: string, seq: number): void {
    this.db.query("DELETE FROM message_keys WHERE writer = ?1 AND key = ?2 AND seq = ?3").run(writer, key, seq);
  }

  /** `participantId`'s own bookmarks, newest first (Can #11065). */
  bookmarksOf(participantId: string): Bookmark[] {
    return this.db
      .query<{ seq: number; at: number }, [string]>("SELECT seq, at FROM bookmarks WHERE participant_id = ?1 ORDER BY at DESC, rowid DESC")
      .all(participantId);
  }

  /** Saves (or drops) message `seq` in `participantId`'s own bookmarks; the message itself is never touched. */
  setBookmark(participantId: string, seq: number, bookmarked: boolean, now = Date.now()): void {
    if (bookmarked) this.db.query("INSERT OR IGNORE INTO bookmarks (participant_id, seq, at) VALUES (?1, ?2, ?3)").run(participantId, seq, now);
    else this.db.query("DELETE FROM bookmarks WHERE participant_id = ?1 AND seq = ?2").run(participantId, seq);
  }

  /** Puts (or takes back) `participantId`'s `emoji` on paragraph `part` of message `seq` (Ümit #27997). */
  setReaction(seq: number, part: number, emoji: string, participantId: string, on: boolean, now = Date.now()): void {
    if (on) {
      this.db
        .query("INSERT OR IGNORE INTO reactions (seq, part, emoji, participant_id, at) VALUES (?1, ?2, ?3, ?4, ?5)")
        .run(seq, part, emoji, participantId, now);
    } else this.db.query("DELETE FROM reactions WHERE seq = ?1 AND part = ?2 AND emoji = ?3 AND participant_id = ?4").run(seq, part, emoji, participantId);
  }

  /**
   * Marks (or unmarks) the `nth` place of words `text` in message `seq` as highlighted by `participantId` (Ümit #27997,
   * #28007, #28144); unmarking takes that place's mark off, whoever made it.
   */
  setHighlight(seq: number, text: string, nth: number, participantId: string, on: boolean, now = Date.now()): void {
    if (on) {
      this.db
        .query("INSERT OR IGNORE INTO highlights (seq, text, nth, participant_id, at) VALUES (?1, ?2, ?3, ?4, ?5)")
        .run(seq, text, nth, participantId, now);
    } else this.db.query("DELETE FROM highlights WHERE seq = ?1 AND text = ?2 AND nth = ?3").run(seq, text, nth);
  }

  /** `participantId`'s own tasks (Can #12197): open ones newest first, then done ones, latest done first. */
  ownTasksOf(participantId: string): OwnTask[] {
    return this.db
      .query<{ seq: number; at: number; done_at: number | null; conversation_id: string | null }, [string]>(
        `SELECT t.seq, t.at, t.done_at, m.conversation_id FROM own_tasks t LEFT JOIN messages m ON m.seq = t.seq
         WHERE t.participant_id = ?1 ORDER BY t.done_at IS NOT NULL, COALESCE(t.done_at, t.at) DESC, t.rowid DESC`
      )
      .all(participantId)
      .map((r) => ({
        seq: r.seq,
        at: r.at,
        ...(r.conversation_id === null ? {} : { conversationId: r.conversation_id }),
        ...(r.done_at === null ? {} : { doneAt: r.done_at }),
      }));
  }

  /** Takes message `seq` as one of `participantId`'s own tasks, marks it done or open again, or drops it. */
  setOwnTask(participantId: string, seq: number, taskState: "open" | "done" | "none", now = Date.now()): void {
    if (taskState === "none") {
      this.db.query("DELETE FROM own_tasks WHERE participant_id = ?1 AND seq = ?2").run(participantId, seq);
      return;
    }
    this.db.query("INSERT OR IGNORE INTO own_tasks (participant_id, seq, at) VALUES (?1, ?2, ?3)").run(participantId, seq, now);
    this.db
      .query("UPDATE own_tasks SET done_at = ?3 WHERE participant_id = ?1 AND seq = ?2")
      .run(participantId, seq, taskState === "done" ? now : null);
  }

  /** `participantId`'s read marks (Can #32710). */
  readMarksOf(participantId: string): ReadMarks {
    const out: ReadMarks = { conversations: {}, threads: {} };
    for (const r of this.db
      .query<{ conversation_id: string; thread: number; mark: number }, [string]>("SELECT conversation_id, thread, mark FROM read_marks WHERE participant_id = ?1")
      .all(participantId)) {
      if (r.thread === 0) out.conversations[r.conversation_id] = r.mark;
      else (out.threads[r.conversation_id] ??= {})[r.thread] = r.mark;
    }
    return out;
  }

  /** Moves `participantId`'s read marks forward, never back; the ones that moved. */
  raiseReadMarks(participantId: string, marks: readonly ReadMark[]): ReadMark[] {
    const raise = this.db.query(
      `INSERT INTO read_marks (participant_id, conversation_id, thread, mark) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (participant_id, conversation_id, thread) DO UPDATE SET mark = excluded.mark WHERE excluded.mark > read_marks.mark`
    );
    return this.db.transaction(() => marks.filter((m) => raise.run(participantId, m.conversationId, m.thread ?? 0, m.mark).changes > 0))();
  }

  /** Keeps `model`'s verdict on message `seq` for `person` (Ümit #14881); false when it already had one (kept as it was). */
  addNeedsVerdict(person: string, seq: number, model: string, needs: boolean, p: number, at = Date.now()): boolean {
    return (
      this.db
        .query("INSERT OR IGNORE INTO needs_verdicts (person, seq, model, needs, p, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .run(person, seq, model, needs ? 1 : 0, p, at).changes > 0
    );
  }

  /**
   * Agents' messages since `since` (not deleted, not empty) not judged for `person` by every model yet (fewer verdicts
   * than the models that ever judged for them: one was down), newest first.
   */
  unjudgedAgentMessages(person: string, since: number, limit: number): Array<{ seq: number; conversationId: string; text: string }> {
    return this.db
      .query<{ seq: number; conversation_id: string; text: string }, [string, number, number]>(
        `SELECT m.seq, m.conversation_id, m.text FROM messages m
         WHERE m.created_at >= ?2 AND m.from_kind = 'agent' AND m.deleted_at IS NULL AND m.text != ''
           AND (SELECT COUNT(*) FROM needs_verdicts v WHERE v.person = ?1 AND v.seq = m.seq)
             < MAX(1, (SELECT COUNT(DISTINCT model) FROM needs_verdicts WHERE person = ?1))
         ORDER BY m.seq DESC LIMIT ?3`
      )
      .all(person, since, limit)
      .map((r) => ({ seq: r.seq, conversationId: r.conversation_id, text: r.text }));
  }

  /**
   * Judged messages awaiting human feedback: selected=true is "Waiting for your answer"; false supplies rejected
   * candidates so usefulness labels also catch model false negatives (Ümit #16206).
   */
  private needsMessages(
    person: string,
    since: number,
    limit: number,
    selected: boolean
  ): Array<{ seq: number; verdicts: Record<string, { needs: boolean; p: number }>; label?: "needed" | "not-needed" }> {
    const seqs = this.db
      .query<{ seq: number }, [string, number, number]>(
        `SELECT DISTINCT m.seq FROM needs_verdicts v JOIN messages m ON m.seq = v.seq
         WHERE v.person = ?1 AND m.created_at >= ?2 AND m.deleted_at IS NULL
           AND ${selected ? "EXISTS" : "NOT EXISTS"}
               (SELECT 1 FROM needs_verdicts picked WHERE picked.person = ?1 AND picked.seq = m.seq AND picked.needs = 1)
           AND NOT EXISTS (SELECT 1 FROM needs_dismissed d WHERE d.person = ?1 AND d.seq = m.seq)
           AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.conversation_id = m.conversation_id AND r.seq > m.seq
                           AND r.from_id = ?1 AND r.deleted_at IS NULL)
         ORDER BY m.seq DESC LIMIT ?3`
      )
      .all(person, since, limit)
      .map((row) => row.seq);
    const verdicts = new Map(seqs.map((seq) => [seq, {} as Record<string, { needs: boolean; p: number }>]));
    const rows = this.db
      .query<{ seq: number; model: string; needs: number; p: number }, [string, number]>(
        "SELECT seq, model, needs, p FROM needs_verdicts WHERE person = ?1 AND seq >= ?2"
      )
      .all(person, seqs.at(-1) ?? Number.MAX_SAFE_INTEGER);
    for (const row of rows) {
      const values = verdicts.get(row.seq);
      if (values) values[row.model] = { needs: row.needs === 1, p: row.p };
    }
    const labels = new Map(
      this.db
        .query<{ seq: number; label: "needed" | "not-needed" }, [string, number]>("SELECT seq, label FROM needs_labels WHERE person = ?1 AND seq >= ?2")
        .all(person, seqs.at(-1) ?? Number.MAX_SAFE_INTEGER)
        .map((row) => [row.seq, row.label] as const)
    );
    return seqs.map((seq) => ({ seq, verdicts: verdicts.get(seq)!, ...(labels.has(seq) ? { label: labels.get(seq) } : {}) }));
  }

  openNeeds(person: string, since: number, limit: number): Array<{ seq: number; verdicts: Record<string, { needs: boolean; p: number }>; label?: "needed" | "not-needed" }> {
    return this.needsMessages(person, since, limit, true);
  }

  needsCandidates(person: string, since: number, limit: number): Array<{ seq: number; verdicts: Record<string, { needs: boolean; p: number }>; label?: "needed" | "not-needed" }> {
    return this.needsMessages(person, since, limit, false);
  }

  /** Messages marked as needing `person` that they have replied to since `since`, and when first (Ümit #51031). */
  answeredNeeds(person: string, since: number): Array<{ seq: number; at: number }> {
    return this.db
      .query<{ seq: number; at: number }, [string, number]>(
        `SELECT m.seq, MIN(r.created_at) AS at FROM messages m JOIN messages r ON r.reply_to_seq = m.seq AND r.from_id = ?1 AND r.deleted_at IS NULL
         WHERE r.created_at >= ?2 AND m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM needs_verdicts v WHERE v.person = ?1 AND v.seq = m.seq AND v.needs = 1)
         GROUP BY m.seq`
      )
      .all(person, since);
  }

  /** Whether a message before `beforeSeq` in `conversationId`, since `since`, was marked as needing `person`. */
  hasNeeds(person: string, conversationId: string, beforeSeq: number, since: number): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM needs_verdicts v JOIN messages m ON m.seq = v.seq
           WHERE v.person = ?1 AND v.needs = 1 AND m.conversation_id = ?2 AND m.seq < ?3 AND m.created_at >= ?4 LIMIT 1`
        )
        .get(person, conversationId, beforeSeq, since) !== null
    );
  }

  /** Marks judged messages handled in one transaction; returns only newly marked sequence numbers. */
  dismissNeedsMany(person: string, seqs: readonly number[], at = Date.now()): number[] {
    const insert = this.db.query("INSERT OR IGNORE INTO needs_dismissed (person, seq, at) VALUES (?1, ?2, ?3)");
    return this.db.transaction(() => seqs.filter((seq) => insert.run(person, seq, at).changes > 0))();
  }

  dismissNeeds(person: string, seq: number, at = Date.now()): boolean {
    return this.dismissNeedsMany(person, [seq], at).length > 0;
  }

  /** A person's ✓/✕ on a judged message (kept apart from dismissals); true when it is new or changed. */
  labelNeeds(person: string, seq: number, label: "needed" | "not-needed", at = Date.now()): boolean {
    const old = this.db.query<{ label: string }, [string, number]>("SELECT label FROM needs_labels WHERE person = ?1 AND seq = ?2").get(person, seq);
    if (old?.label === label) return false;
    this.db.query("INSERT OR REPLACE INTO needs_labels (person, seq, label, at) VALUES (?1, ?2, ?3, ?4)").run(person, seq, label, at);
    return true;
  }

  private toConversation(row: ConversationRow, members: MemberRow[], pins: string[], pinned: PinnedMessage[] = [], lastFrom?: string): Conversation {
    const kind: ConversationKind = row.kind === "dm" || row.kind === "group" || row.kind === "project" ? row.kind : "all";
    const notify: Record<string, "mentions" | "none"> = {};
    for (const m of members) if (m.notify === "mentions" || m.notify === "none") notify[m.participant_id] = m.notify;
    const seen: Record<string, number> = {};
    for (const m of members) if (m.seen_at !== null) seen[m.participant_id] = m.seen_at;
    return {
      id: row.id,
      kind,
      members: members.map((m) => m.participant_id),
      addressed: members.map((m) => m.participant_id),
      ...(row.name !== null ? { name: row.name } : {}),
      ...(row.title ? { title: row.title } : {}),
      ...(row.topic !== null ? { topic: row.topic } : {}),
      ...(kind === "project" ? { visibility: toVisibility(row.visibility) } : {}),
      ...(row.room ? { room: true as const } : {}),
      ...(row.archived ? { archived: true as const } : {}),
      ...(row.archived === 2 ? { archivedIdle: true as const } : {}),
      ...(row.parent_id ? { parentId: row.parent_id } : {}),
      ...(row.parent_id && row.parent_name ? { parentName: row.parent_name } : {}),
      ...(row.owner ? { owner: row.owner } : {}),
      ...(Object.keys(notify).length > 0 ? { notify } : {}),
      ...(pins.length > 0 ? { pinnedBy: pins } : {}),
      ...(pinned.length > 0 ? { pinnedMessages: pinned } : {}),
      ...(Object.keys(seen).length > 0 ? { seen } : {}),
      ...(lastFrom ? { lastMessageFrom: lastFrom } : {}),
      createdAt: row.created_at,
      lastMessageAt: row.last_message_at,
    };
  }

  /** The conversation `id`, or the one it was merged into (merges happened before projects; old ids still work). */
  getConversation(id: string): Conversation | null {
    const alias = this.db
      .query<{ new_id: string }, [string]>("SELECT new_id FROM conversation_aliases WHERE old_id = ?1")
      .get(id);
    const row = this.db
      .query<ConversationRow, [string]>(`SELECT c.*, ${PARENT_NAME} FROM conversations c WHERE c.id = ?1`)
      .get(alias?.new_id ?? id);
    if (!row) return null;
    const last = this.db
      .query<{ from_id: string }, [string]>("SELECT from_id FROM messages WHERE conversation_id = ?1 ORDER BY seq DESC LIMIT 1")
      .get(row.id);
    return this.toConversation(row, this.membersOf(row.id), this.pinsOf(row.id), this.pinnedOf(row.id), last?.from_id);
  }

  /** `participantId` (a member) has seen conversation `id` up to `at`; it never goes back. True when it moved on. */
  setSeen(id: string, participantId: string, at: number): boolean {
    return (
      this.db
        .query("UPDATE conversation_members SET seen_at = ?3 WHERE conversation_id = ?1 AND participant_id = ?2 AND COALESCE(seen_at, 0) < ?3")
        .run(id, participantId, at).changes > 0
    );
  }

  /** Every conversation: `all` first, then by lastMessageAt desc. Who may see which is the server's business. */
  listConversations(): Conversation[] {
    const rows = this.db
      .query<ConversationRow, []>(
        `SELECT c.*, ${PARENT_NAME} FROM conversations c
         ORDER BY (c.kind = 'all') DESC, c.last_message_at DESC, c.id`
      )
      .all();
    const members = new Map<string, MemberRow[]>();
    for (const m of this.db
      .query<MemberRow & { conversation_id: string }, []>(
        "SELECT conversation_id, participant_id, notify, seen_at FROM conversation_members ORDER BY participant_id"
      )
      .all()) {
      const list = members.get(m.conversation_id);
      if (list) list.push(m);
      else members.set(m.conversation_id, [m]);
    }
    const pins = new Map<string, string[]>();
    for (const p of this.db
      .query<{ conversation_id: string; participant_id: string }, []>("SELECT conversation_id, participant_id FROM pins ORDER BY participant_id")
      .all()) {
      pins.set(p.conversation_id, [...(pins.get(p.conversation_id) ?? []), p.participant_id]);
    }
    const pinned = new Map<string, PinnedMessage[]>();
    for (const p of this.db
      .query<{ conversation_id: string; seq: number; pinned_by: string; pinned_at: number }, []>(
        `SELECT p.conversation_id, p.seq, p.pinned_by, p.pinned_at FROM pinned_messages p JOIN messages m ON m.seq = p.seq
         ORDER BY p.pinned_at, p.rowid`
      )
      .all()) {
      pinned.set(p.conversation_id, [...(pinned.get(p.conversation_id) ?? []), { seq: p.seq, by: p.pinned_by, at: p.pinned_at }]);
    }
    // Who wrote each conversation's newest message, in one pass.
    const lastFrom = new Map<string, string>();
    for (const r of this.db
      .query<{ conversation_id: string; from_id: string }, []>(
        "SELECT conversation_id, from_id FROM messages WHERE seq IN (SELECT MAX(seq) FROM messages GROUP BY conversation_id)"
      )
      .all()) {
      lastFrom.set(r.conversation_id, r.from_id);
    }
    return rows.map((row) =>
      this.toConversation(row, members.get(row.id) ?? [], pins.get(row.id) ?? [], pinned.get(row.id) ?? [], lastFrom.get(row.id))
    );
  }

  /**
   * The conversation of `kind` whose members are exactly `ids` (a DM or a group DM), without creating one: an
   * unarchived one first, then the most recently active.
   */
  findByMembers(kind: "dm" | "group", ids: readonly string[], parentId?: string): Conversation | null {
    const wanted = Array.from(new Set(ids));
    const row = this.db
      .query<{ id: string }, [string, string, number, string | null]>(
        `SELECT c.id FROM conversations c
         WHERE c.kind = ?1
           AND (?4 IS NULL OR c.parent_id = ?4)
           AND (SELECT COUNT(*) FROM conversation_members m WHERE m.conversation_id = c.id) = ?3
           AND (SELECT COUNT(*) FROM conversation_members m
                WHERE m.conversation_id = c.id AND m.participant_id IN (SELECT value FROM json_each(?2))) = ?3
         ORDER BY COALESCE(c.archived, 0), c.last_message_at DESC LIMIT 1`
      )
      .get(kind, JSON.stringify(wanted), wanted.length, parentId ?? null);
    return row ? this.getConversation(row.id) : null;
  }

  /** The DM of `a` and `b` (two different participants), created if there is none. */
  dmOf(a: string, b: string, now = Date.now()): Conversation {
    return this.findByMembers("dm", [a, b]) ?? this.createConversation("dm", [a, b], now);
  }

  /** The group DM with exactly `ids` (three or more, the writer included), created if there is none. */
  groupDmOf(ids: readonly string[], now = Date.now()): Conversation {
    return this.findByMembers("group", ids) ?? this.createConversation("group", ids, now);
  }

  /** The group DM of exactly `ids` under project `parentId` (two members too: DMs have no parent), made if missing. */
  groupUnder(parentId: string, ids: readonly string[], now = Date.now()): Conversation {
    const found = this.findByMembers("group", ids, parentId);
    if (found) return found;
    const made = this.createConversation("group", ids, now);
    this.setParent(made.id, parentId);
    return this.getConversation(made.id) as Conversation;
  }

  /** The project named `name` (archived or not), or null. A renamed agent's old name finds its project. */
  projectByName(name: string): Conversation | null {
    const find = (n: string) =>
      this.db.query<{ id: string }, [string]>("SELECT id FROM conversations WHERE kind = 'project' AND name = ?1").get(n);
    const renamed = this.renamedTo(name);
    const row = find(name) ?? (renamed ? find(renamed) : null);
    return row ? this.getConversation(row.id) : null;
  }

  /** A new open project `name` with `creator` as its only member. */
  createProject(name: string, creator: string, now = Date.now(), room = false): Conversation {
    const created = this.createConversation("project", [creator], now, { name, visibility: "open" });
    if (!room) return created;
    this.setRoom(created.id);
    return this.getConversation(created.id) as Conversation;
  }

  /** Makes a project a room ("#name" from now on), or a room a project again ("@@name"). */
  setRoom(conversationId: string, room = true): void {
    this.db.query("UPDATE conversations SET room = ?2 WHERE id = ?1 AND kind = 'project'").run(conversationId, room ? 1 : null);
  }

  private createConversation(
    kind: "dm" | "group" | "project",
    ids: readonly string[],
    now: number,
    project?: { name: string; visibility: ProjectVisibility }
  ): Conversation {
    return this.db.transaction((): Conversation => {
      const id = this.newConversationId();
      this.db
        .query(
          `INSERT INTO conversations (id, kind, addressed_json, name, visibility, created_at, last_message_at)
           VALUES (?1, ?2, '[]', ?3, ?4, ?5, ?5)`
        )
        .run(id, kind, project?.name ?? null, project?.visibility ?? null, now);
      for (const member of ids) this.addMember(id, member);
      return this.getConversation(id) as Conversation;
    })();
  }

  /** Adds a member (a no-op if it is one) and keeps `addressed_json` in step. */
  addMember(conversationId: string, participantId: string): void {
    this.db
      .query("INSERT OR IGNORE INTO conversation_members (conversation_id, participant_id) VALUES (?1, ?2)")
      .run(conversationId, participantId);
    this.syncAddressed(conversationId);
  }

  /** Removes a member; returns whether it was one. */
  removeMember(conversationId: string, participantId: string): boolean {
    const removed =
      this.db
        .query("DELETE FROM conversation_members WHERE conversation_id = ?1 AND participant_id = ?2")
        .run(conversationId, participantId).changes > 0;
    if (removed) this.syncAddressed(conversationId);
    return removed;
  }

  private syncAddressed(conversationId: string): void {
    this.db
      .query(
        `UPDATE conversations SET addressed_json = (
           SELECT COALESCE(json_group_array(participant_id), '[]') FROM
             (SELECT participant_id FROM conversation_members WHERE conversation_id = ?1 ORDER BY participant_id))
         WHERE id = ?1 AND kind != 'all'`
      )
      .run(conversationId);
  }

  setNotify(conversationId: string, participantId: string, level: NotifyLevel): boolean {
    return (
      this.db
        .query("UPDATE conversation_members SET notify = ?3 WHERE conversation_id = ?1 AND participant_id = ?2")
        .run(conversationId, participantId, level === "all" ? null : level).changes > 0
    );
  }

  /** Turns a group DM into a project, or changes a project's name, topic or visibility (the caller checks who may). */
  updateProject(
    conversationId: string,
    changes: { name?: string; topic?: string; visibility?: ProjectVisibility }
  ): void {
    this.db
      .query(
        `UPDATE conversations SET kind = 'project', name = COALESCE(?2, name), topic = COALESCE(?3, topic),
           visibility = COALESCE(?4, visibility, 'open') WHERE id = ?1 AND kind IN ('group', 'project')`
      )
      .run(conversationId, changes.name ?? null, changes.topic ?? null, changes.visibility ?? null);
  }

  /** Sets the name people read of a project or room; null clears it (#10623). The address stays. */
  setTitle(conversationId: string, title: string | null): void {
    this.db.query("UPDATE conversations SET title = ?2 WHERE id = ?1 AND kind = 'project'").run(conversationId, title);
  }

  setParent(conversationId: string, parentId: string | null): void {
    this.db.query("UPDATE conversations SET parent_id = ?2 WHERE id = ?1").run(conversationId, parentId);
  }

  /** Names a project's or room's owner (Can #31609); null: none. */
  setOwner(conversationId: string, owner: string | null): void {
    this.db.query("UPDATE conversations SET owner = ?2 WHERE id = ?1 AND kind = 'project'").run(conversationId, owner);
  }

  /**
   * Deletes a project for good: its messages, their receipts, its members and old ids. What was under it becomes a
   * root. Quotes of its messages elsewhere stop showing (they are looked up when shown). Returns the messages deleted.
   */
  deleteProject(conversationId: string): number {
    return this.db.transaction(() => {
      const { n } = this.db.query("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?1").get(conversationId) as { n: number };
      this.db.query("UPDATE conversations SET parent_id = NULL WHERE parent_id = ?1").run(conversationId);
      this.db.query("DELETE FROM receipts WHERE seq IN (SELECT seq FROM messages WHERE conversation_id = ?1)").run(conversationId);
      this.db.query("DELETE FROM bookmarks WHERE seq IN (SELECT seq FROM messages WHERE conversation_id = ?1)").run(conversationId);
      this.db.query("DELETE FROM own_tasks WHERE seq IN (SELECT seq FROM messages WHERE conversation_id = ?1)").run(conversationId);
      this.db.query("DELETE FROM read_marks WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM needs_verdicts WHERE seq IN (SELECT seq FROM messages WHERE conversation_id = ?1)").run(conversationId);
      this.db.query("DELETE FROM needs_dismissed WHERE seq IN (SELECT seq FROM messages WHERE conversation_id = ?1)").run(conversationId);
      this.db.query("DELETE FROM needs_labels WHERE seq IN (SELECT seq FROM messages WHERE conversation_id = ?1)").run(conversationId);
      this.db.query("DELETE FROM message_forwards WHERE seq IN (SELECT seq FROM messages WHERE conversation_id = ?1)").run(conversationId);
      // Its bugs as they were (Codex #35525): links to them can still be taken off the bugs left.
      this.db
        .query(
          "INSERT OR IGNORE INTO deleted_bugs (seq, id, author, created_at) SELECT seq, id, from_id, created_at FROM messages WHERE conversation_id = ?1 AND json_extract(ext_json, '$.task.data.type') = 'bug'"
        )
        .run(conversationId);
      this.db.query("DELETE FROM messages WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM conversation_members WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM checklists WHERE conversation_id = ?1").run(conversationId);
      // Its scheduled work, paused or not, and what became of its runs (Codex #35127).
      this.db.query("DELETE FROM scheduled_runs WHERE scheduled_id IN (SELECT id FROM scheduled_tasks WHERE conversation_id = ?1)").run(conversationId);
      this.db.query("DELETE FROM scheduled_tasks WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM pins WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM pinned_messages WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM thread_titles WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM file_comments WHERE published_id IN (SELECT id FROM published_files WHERE conversation_id = ?1)").run(conversationId);
      // Files only a published version had: no message shows them (Can #44376).
      this.db
        .query("INSERT OR REPLACE INTO replaced_files (file_id, replaced_at) SELECT file_id, ?2 FROM published_files WHERE conversation_id = ?1 AND updated_at IS NOT NULL")
        .run(conversationId, Date.now());
      this.db.query("DELETE FROM published_files WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM shared_file_comments WHERE conversation_id = ?1").run(conversationId);
      this.db.query("DELETE FROM conversation_aliases WHERE new_id = ?1").run(conversationId);
      this.db.query("DELETE FROM conversations WHERE id = ?1 AND kind = 'project'").run(conversationId);
      return n;
    })();
  }

  /** Checklists stored as markdown only (items_json null): their items, with ids, owners and ticks (see the caller). */
  private migrateChecklistItems(): void {
    const rows = this.db
      .query<{ conversation_id: string; text: string; ticks_json: string; updated_at: number; updated_by: string; owner: string | null }, []>(
        "SELECT conversation_id, text, ticks_json, updated_at, updated_by, owner FROM checklists WHERE items_json IS NULL"
      )
      .all();
    for (const row of rows) {
      const ticks = JSON.parse(row.ticks_json) as Record<string, { by: string; at: number }>;
      const creator = row.owner ?? row.updated_by;
      const parsed = parseChecklistMarkdown(row.text);
      const items: ChecklistItem[] = parsed.items.map((line, i) => {
        const done = ticks[line.text] ?? (line.done ? { by: creator, at: row.updated_at } : undefined);
        return {
          id: checklistItemId(i + 1),
          ...(line.heading ? { heading: line.heading } : {}),
          text: line.text,
          owner: creator,
          ...(line.detail ? { detail: line.detail } : {}),
          ...(done ? { done } : {}),
        };
      });
      this.db
        .query("UPDATE checklists SET items_json = ?2, version = 1, pinned = 1, next_id = ?3, owner = ?4, title = ?5, intro = ?6 WHERE conversation_id = ?1")
        .run(row.conversation_id, JSON.stringify(items), items.length + 1, creator, parsed.title ?? null, parsed.intro ?? null);
    }
  }

  getChecklist(conversationId: string): StoredChecklist | null {
    const row = this.db
      .query<ChecklistRow, [string]>(
        "SELECT updated_at, updated_by, owner, assignees_json, items_json, version, pinned, next_id, title, intro FROM checklists WHERE conversation_id = ?1"
      )
      .get(conversationId);
    if (!row) return null;
    return {
      version: row.version ?? 1,
      pinned: row.pinned !== 0,
      ...(row.title ? { title: row.title } : {}),
      ...(row.intro ? { intro: row.intro } : {}),
      items: row.items_json ? (JSON.parse(row.items_json) as ChecklistItem[]) : [],
      creator: row.owner ?? row.updated_by,
      assignees: row.assignees_json ? (JSON.parse(row.assignees_json) as string[]) : [],
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      nextId: row.next_id ?? 1,
    };
  }

  /** Writes a conversation's checklist as given; its markdown and ticks columns are derived from the items. */
  saveChecklist(conversationId: string, list: StoredChecklist): void {
    this.db
      .query(
        `INSERT INTO checklists (conversation_id, text, ticks_json, updated_at, updated_by, owner, assignees_json, items_json, version, pinned, next_id, title, intro)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(conversation_id) DO UPDATE SET text = ?2, ticks_json = ?3, updated_at = ?4, updated_by = ?5, owner = ?6,
           assignees_json = ?7, items_json = ?8, version = ?9, pinned = ?10, next_id = ?11, title = ?12, intro = ?13`
      )
      .run(
        conversationId,
        checklistMarkdown(list),
        JSON.stringify(checklistTicks(list.items)),
        list.updatedAt,
        list.updatedBy,
        list.creator,
        JSON.stringify(list.assignees),
        JSON.stringify(list.items),
        list.version,
        list.pinned ? 1 : 0,
        list.nextId,
        list.title ?? null,
        list.intro ?? null
      );
  }

  /**
   * A conversation's titled threads (Ümit #18992: finding "the thread about the scripts"): the root, its title, the
   * replies in its reply chain and the newest message's time, most recently active first. With `words`, only the
   * threads where every word is in the title or in one of the thread's messages (Ümit #19056: not titles only). A
   * sub-thread (Ümit #23979) is listed on its own, with its parent; in the parent thread its first message counts as a
   * reply, the messages under it do not. With `movable` (Ümit #34192, #34609), only the threads thread `movable.seq`
   * may go into: titled, not sub-threads, not deleted, not itself. An untitled thread goes only into an older one: those
   * are chosen first, before the limit, so newer activity does not crowd them out (Codex #34328), and newer ones fill
   * the rest (listed, not to be picked); then all of them most recently active first, as ever. With `subThreads`, for
   * one message moving (Ümit #36115, Codex #36217: it goes into a sub-thread too), sub-threads are listed as well.
   */
  titledThreads(conversationId: string, limit: number, words: string[] = [], movable?: { seq: number; titled: boolean; subThreads?: boolean }): ThreadSummary[] {
    // From the stored thread fields (Can #29812): a thread's messages share its thread_id (index messages_thread); a
    // sub-thread's are those whose last knot is its start; a thread keeps those with no knot and its sub-threads' starts
    // (one moved in from before the thread began included, Ümit #34609).
    const olderFirst = movable !== undefined && !movable.titled;
    const rows = this.db
      .query<
        { seq: number; title: string; parent: number | null; replies: number; last_at: number; last_seq: number; active: number; body: string | null },
        (string | number)[]
      >(
        `WITH members(root, seq, last_at, own, text) AS (
           SELECT t.root_seq, m.seq, m.created_at,
                  m.seq = t.root_seq OR json_extract(m.thread_knots, '$[#-1]') IS NOT m.seq, m.text
           FROM thread_titles t JOIN messages r ON r.seq = t.root_seq JOIN messages m ON m.thread_id = r.thread_id
           WHERE t.conversation_id = ?1 AND t.title IS NOT NULL AND m.deleted_at IS NULL
             AND CASE WHEN t.parent_root IS NOT NULL THEN json_extract(m.thread_knots, '$[#-1]') = t.root_seq
                      ELSE m.thread_knots IS NULL OR json_extract(m.thread_knots, '$[#-1]') = m.seq END
         )
         SELECT c.root AS seq, t.title, t.parent_root AS parent, COUNT(*) - 1 AS replies, MAX(c.last_at) AS last_at,
                MAX(CASE WHEN c.own THEN c.seq END) AS last_seq, MAX(c.seq) AS active,
                ${words.length ? "group_concat(c.text, ' ')" : "NULL"} AS body
         FROM members c JOIN thread_titles t ON t.root_seq = c.root
         ${movable === undefined ? "" : `JOIN messages r ON r.seq = c.root WHERE ${movable.subThreads ? "" : "t.parent_root IS NULL AND "}r.deleted_at IS NULL AND c.root != ?3`}
         GROUP BY c.root ORDER BY ${olderFirst ? "c.root > ?3, " : ""}MAX(c.seq) DESC LIMIT ?2`
      )
      .all(...(movable === undefined ? [conversationId, words.length ? -1 : limit] : [conversationId, words.length ? -1 : limit, movable.seq]));
    const wanted = words.map((w) => w.toLowerCase());
    const chosen = rows
      .filter((r) => {
        const text = `${r.title} ${r.body ?? ""}`.toLowerCase();
        return wanted.every((w) => text.includes(w));
      })
      .slice(0, limit);
    if (olderFirst) chosen.sort((a, b) => b.active - a.active);
    return chosen.map((r) => ({
      seq: r.seq,
      title: r.title,
      replies: Math.max(0, r.replies),
      lastAt: r.last_at,
      lastSeq: r.last_seq,
      ...(r.parent !== null ? { parent: r.parent } : {}),
    }));
  }

  /**
   * Thread `root`'s replies and the newest of them, as the website counts them in a thread's bar (ui/threads.ts: a
   * deleted reply still stands there; a sub-thread inside it counts by its first message only). For one thread, titled
   * or not, or a sub-thread; from the stored thread fields (Can #29812). The newest is the first message at least: a
   * sub-thread moved in from before the thread began does not take it back (Ümit #34609, Codex #34735).
   */
  threadSize(root: number): { replies: number; lastSeq: number } {
    const row = this.db
      .query<{ replies: number; last_seq: number | null }, [number]>(
        `SELECT COUNT(*) AS replies, MAX(m.seq) AS last_seq FROM messages r JOIN messages m ON m.thread_id = r.thread_id
         WHERE r.seq = ?1 AND m.seq != ?1
           AND CASE WHEN json_extract(r.thread_knots, '$[#-1]') = ?1 THEN json_extract(m.thread_knots, '$[#-1]') = ?1
                    ELSE m.thread_knots IS NULL OR json_extract(m.thread_knots, '$[#-1]') = m.seq END`
      )
      .get(root);
    return { replies: row?.replies ?? 0, lastSeq: Math.max(root, row?.last_seq ?? root) };
  }

  /**
   * Files shared in `conversationId`, newest first, without voice messages (audio named "voice-…"); a forwarded copy's
   * files count as shared by its forwarder (Can #12470).
   */
  sharedFiles(conversationId: string, limit: number): SharedFile[] {
    const rows = this.db
      .query<{ seq: number; from_id: string; created_at: number; files_json: string; forwarded_json: string | null }, [string]>(
        `SELECT seq, from_id, created_at, files_json, forwarded_json FROM messages
         WHERE conversation_id = ?1 AND (files_json != '[]' OR forwarded_json IS NOT NULL) ORDER BY seq DESC`
      )
      .all(conversationId);
    const shared: SharedFile[] = [];
    for (const row of rows) {
      const forwarded = row.forwarded_json ? parseForwarded(row.forwarded_json).files : [];
      for (const file of [...parseFiles(row.files_json), ...forwarded]) {
        if (file.mimeType.startsWith("audio/") && file.name.startsWith("voice-")) continue;
        shared.push({ file, seq: row.seq, from: row.from_id, createdAt: row.created_at });
        if (shared.length >= limit) return shared;
      }
    }
    return shared;
  }

  /** The newest sharing of file `fileId` in `conversationId`, as the Shared list counts them (voice messages are not). */
  sharedFile(conversationId: string, fileId: string): SharedFile | undefined {
    const rows = this.db
      .query<{ seq: number; from_id: string; created_at: number; files_json: string; forwarded_json: string | null }, [string, string]>(
        `SELECT seq, from_id, created_at, files_json, forwarded_json FROM messages
         WHERE conversation_id = ?1 AND (instr(files_json, ?2) > 0 OR instr(COALESCE(forwarded_json, ''), ?2) > 0) ORDER BY seq DESC`
      )
      .all(conversationId, JSON.stringify(fileId));
    for (const row of rows) {
      const forwarded = row.forwarded_json ? parseForwarded(row.forwarded_json).files : [];
      const file = [...parseFiles(row.files_json), ...forwarded].find((f) => f.id === fileId);
      if (file && !(file.mimeType.startsWith("audio/") && file.name.startsWith("voice-"))) {
        return { file, seq: row.seq, from: row.from_id, createdAt: row.created_at };
      }
    }
    return undefined;
  }

  /** Someone pins (or unpins) a conversation for themselves, a new one last among their tabs; may they is the caller's check. */
  setPinned(conversationId: string, participantId: string, pinned: boolean): void {
    if (pinned) {
      this.db
        .query(
          `INSERT OR IGNORE INTO pins (participant_id, conversation_id, created_at, position)
           VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(position), -1) + 1 FROM pins WHERE participant_id = ?1))`
        )
        .run(participantId, conversationId, Date.now());
    } else this.db.query("DELETE FROM pins WHERE participant_id = ?1 AND conversation_id = ?2").run(participantId, conversationId);
  }

  /** `participantId`'s tabs: the conversations they pinned, in their order (Can #11480). */
  tabsOf(participantId: string): string[] {
    return this.db
      .query<{ conversation_id: string }, [string]>(
        "SELECT conversation_id FROM pins WHERE participant_id = ?1 ORDER BY position IS NULL, position, created_at, rowid"
      )
      .all(participantId)
      .map((r) => r.conversation_id);
  }

  /** Puts `participantId`'s tabs in `order` (all of them, each once; the caller checks). */
  setTabOrder(participantId: string, order: string[]): void {
    const update = this.db.query("UPDATE pins SET position = ?3 WHERE participant_id = ?1 AND conversation_id = ?2");
    this.db.transaction(() => order.forEach((id, i) => update.run(participantId, id, i)))();
  }

  /**
   * Archives the projects and group DMs whose last message is older than `before` and that nobody pinned (archived =
   * 2: automatically; 1 is a person's archive). Not where a published page was updated in place since (Can #44376):
   * its next update would bring the room back within the hour. Returns their ids.
   */
  archiveIdle(before: number): string[] {
    return this.db
      .query<{ id: string }, [number]>(
        `UPDATE conversations SET archived = 2
         WHERE kind IN ('project', 'group') AND archived IS NULL AND last_message_at < ?1
           AND NOT EXISTS (SELECT 1 FROM pins p WHERE p.conversation_id = conversations.id)
           AND NOT EXISTS (SELECT 1 FROM published_files f WHERE f.conversation_id = conversations.id AND f.updated_at >= ?1)
         RETURNING id`
      )
      .all(before)
      .map((r) => r.id);
  }

  setArchived(conversationId: string, archived: boolean): void {
    this.db
      .query("UPDATE conversations SET archived = ?2 WHERE id = ?1 AND kind IN ('group', 'project')")
      .run(conversationId, archived ? 1 : null);
  }

  /**
   * The last `limit` messages of `conversationId` (before the next one is written) that `recipient` has no receipt
   * for and did not write, ascending; each gets an undelivered receipt for it, so they reach it as context. Not `except`.
   */
  addContextReceipts(conversationId: string, recipient: string, limit: number, except?: number): Message[] {
    return this.db.transaction((): Message[] => {
      const rows = this.db
        .query<MessageRow, [string, string, number, number | null]>(
          `SELECT * FROM messages WHERE conversation_id = ?1 AND from_id != ?2 AND seq IS NOT ?4
             AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.seq = messages.seq AND r.recipient = ?2)
           ORDER BY seq DESC LIMIT ?3`
        )
        .all(conversationId, recipient, limit, except ?? null)
        .reverse();
      const addReceipt = this.db.query("INSERT INTO receipts (seq, recipient, delivered_at, session) VALUES (?1, ?2, NULL, NULL)");
      for (const row of rows) addReceipt.run(row.seq, recipient);
      return this.withReceipts(rows);
    })();
  }

  insertMessage(input: NewMessage): Message {
    const id = `m_${crypto.randomUUID().replaceAll("-", "")}`;
    return this.db.transaction((): Message => {
      // Its thread, from the message it answers (Can #29812); it starts no sub-thread yet (a title comes later).
      const answered =
        input.replyToSeq === undefined
          ? null
          : this.db
              .query<{ thread_id: number | null; thread_knots: string | null; conversation_id: string }, [number]>(
                "SELECT thread_id, thread_knots, conversation_id FROM messages WHERE seq = ?1"
              )
              .get(input.replyToSeq);
      const inChain = answered?.thread_id != null && answered.conversation_id === input.conversationId ? answered : null;
      const result = this.db
        .query(
          `INSERT INTO messages (id, conversation_id, from_id, from_kind, text, files_json, created_at, reply_to_seq, verified, from_session, expires_at, wake_json, ext_json, forwarded_json, quote_text, system_source, instructions, misplaced_json, notifies_json, reporter_wake, would_wake_json)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)`
        )
        .run(
          id,
          input.conversationId,
          input.from,
          input.fromKind,
          input.text,
          JSON.stringify(input.files),
          input.createdAt,
          input.replyToSeq ?? null,
          input.verified === undefined ? null : input.verified ? 1 : 0,
          input.fromSession ?? null,
          input.expiresAt,
          input.wake ? JSON.stringify(input.wake) : null,
          input.ext ? JSON.stringify(input.ext) : null,
          input.forwarded ? JSON.stringify(input.forwarded) : null,
          input.quoteText ?? null,
          input.systemSource ?? null,
          input.instructions ?? null,
          input.misplaced ? JSON.stringify(input.misplaced) : null,
          input.notifies ? JSON.stringify(input.notifies) : null,
          input.reporterWake ?? null,
          input.wouldWake ? JSON.stringify(input.wouldWake) : null
        );
      const seq = Number(result.lastInsertRowid);
      const threadId = inChain?.thread_id ?? seq;
      const threadKnots = inChain?.thread_knots ?? null;
      this.db.query("UPDATE messages SET thread_id = ?2, thread_knots = ?3 WHERE seq = ?1").run(seq, threadId, threadKnots);
      const addReceipt = this.db.query("INSERT INTO receipts (seq, recipient, delivered_at, session) VALUES (?1, ?2, NULL, ?3)");
      for (const recipient of input.recipients) addReceipt.run(seq, recipient, input.sessions?.get(recipient) ?? null);
      this.db
        .query("UPDATE conversations SET last_message_at = MAX(last_message_at, ?2) WHERE id = ?1")
        .run(input.conversationId, input.createdAt);
      const whole = input.replyToSeq === undefined ? undefined : this.quotesFor([input.replyToSeq]).get(input.replyToSeq);
      const quote = partOf(whole?.quote, input.quoteText ?? null);
      return {
        seq,
        id,
        conversationId: input.conversationId,
        from: input.from,
        fromKind: input.fromKind,
        text: input.text,
        files: input.files,
        createdAt: input.createdAt,
        receipts: input.recipients.map((to) => {
          const session = input.sessions?.get(to);
          return { to, ...(session === undefined ? {} : { session }), deliveredAt: null, seenAt: null };
        }),
        ...(quote ? { quote } : {}),
        ...(input.verified === undefined ? {} : { verified: input.verified }),
        ...(input.fromSession === undefined ? {} : { fromSession: input.fromSession }),
        ...(input.wake ? { wake: input.wake } : {}),
        ...(input.wouldWake ? { wouldWake: input.wouldWake } : {}),
        ...(input.ext?.task?.data ? { task: input.ext.task.data as Task } : {}),
        ...(input.ext ? { ext: input.ext } : {}),
        ...(input.systemSource ? { systemSource: input.systemSource } : {}),
        ...(input.forwarded ? { forwarded: input.forwarded } : {}),
        ...(input.instructions ? { instructions: input.instructions } : {}),
        ...(input.misplaced ? { misplaced: input.misplaced } : {}),
        ...(input.notifies ? { notifies: input.notifies } : {}),
        ...(threadId !== seq ? { threadId } : {}),
        ...(threadKnots ? { threadKnots: JSON.parse(threadKnots) as number[] } : {}),
        expiresAt: input.expiresAt,
      };
    })();
  }

  /** The instructions people set for agents on messages of `kind` (Can #31593), or null where they set none. */
  kindInstructions(kind: string): { text: string; setBy: string; setAt: number } | null {
    const row = this.db
      .query<{ text: string; set_by: string; set_at: number }, [string]>("SELECT text, set_by, set_at FROM kind_instructions WHERE kind = ?1")
      .get(kind);
    return row ? { text: row.text, setBy: row.set_by, setAt: row.set_at } : null;
  }

  /** Sets them; null goes back to the extension's own. */
  setKindInstructions(kind: string, text: string | null, by: string, at = Date.now()): void {
    if (text === null) this.db.query("DELETE FROM kind_instructions WHERE kind = ?1").run(kind);
    else this.db.query("INSERT OR REPLACE INTO kind_instructions (kind, text, set_by, set_at) VALUES (?1, ?2, ?3, ?4)").run(kind, text, by, at);
  }

  /** Records commit `sha` of `repo` as posted to bug `bugSeq` by `poster` with `tool`; false when it was already. */
  bugCommitPosted(bugSeq: number, sha: string, receipt: { repo: string; poster: string; tool: string | null }, at = Date.now()): boolean {
    return (
      this.db
        .query("INSERT OR IGNORE INTO bug_commits (bug_seq, sha, at, repo, poster, tool) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .run(bugSeq, sha, at, receipt.repo, receipt.poster, receipt.tool).changes > 0
    );
  }

  /**
   * Whether commit `sha` of `repo` closed bug `bugSeq` already (its FIXES=, Ümit #33571): it closes it once, so the
   * same commit reported again (on its way to main, or replayed) never closes it a second time, even after a person
   * reopened it.
   */
  commitFixed(bugSeq: number, repo: string, sha: string): boolean {
    return this.db.query<{ fixed_at: number | null }, [number, string, string]>("SELECT fixed_at FROM bug_commits WHERE bug_seq = ?1 AND repo = ?2 AND sha = ?3").get(bugSeq, repo, sha)?.fixed_at != null;
  }

  /** Bug `bugSeq` closed by commit `sha` of `repo`: its new annotation and the commit's mark, in one transaction. */
  closeBugByCommit(bugSeq: number, extension: string, annotation: MessageExtensions[string], repo: string, sha: string): Message | null {
    return this.db.transaction(() => {
      const changed = this.setExtension(bugSeq, extension, annotation);
      this.setCommitFixed(bugSeq, repo, sha);
      return changed;
    })();
  }

  /** Records that commit `sha` of `repo` closed bug `bugSeq` (or found it closed already). */
  setCommitFixed(bugSeq: number, repo: string, sha: string, at = Date.now()): void {
    this.db.query("UPDATE bug_commits SET fixed_at = ?4 WHERE bug_seq = ?1 AND repo = ?2 AND sha = ?3 AND fixed_at IS NULL").run(bugSeq, repo, sha, at);
  }

  /** Bug `bugSeq`'s receipt of exactly `sha` in exactly `repo`, if any. */
  bugCommitReceipt(bugSeq: number, repo: string, sha: string): CommitReceipt | undefined {
    return this.db
      .query<CommitReceipt, [number, string, string]>("SELECT sha, repo, poster AS by, tool, at FROM bug_commits WHERE bug_seq = ?1 AND repo = ?2 AND sha = ?3")
      .get(bugSeq, repo, sha) ?? undefined;
  }

  /**
   * Records a verdict on commit `sha` of `repo` of bug `bugSeq`, with the reviewer's bindings then (`credential`, the
   * hash of an agent's token; `posterShared`); undefined when it repeats the reviewer's current one (same verdict and reason), its id
   * otherwise.
   */
  addCommitReview(
    review: { bug: number; repo: string; sha: string; reviewer: string; kind: "human" | "agent"; verdict: ReviewVerdict; reason?: string; posterShared: boolean; credential: string | null },
    at = Date.now()
  ): number | undefined {
    const current = this.commitReviews(review.bug, review.repo, review.sha).find((r) => r.by === review.reviewer);
    if (current && current.verdict === review.verdict && (current.reason ?? "") === (review.reason ?? "")) return undefined;
    return Number(
      this.db
        .query("INSERT INTO commit_reviews (bug_seq, repo, sha, reviewer, kind, verdict, reason, at, poster_shared, credential) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)")
        .run(review.bug, review.repo, review.sha, review.reviewer, review.kind, review.verdict, review.reason ?? null, at, review.posterShared ? 1 : 0, review.credential)
        .lastInsertRowid
    );
  }

  /**
   * The current verdict of each reviewer of commit `sha` of `repo` of bug `bugSeq`, newest first; with `upTo`, as they
   * stood at that revision.
   */
  commitReviews(bugSeq: number, repo: string, sha: string, upTo = Number.MAX_SAFE_INTEGER): StoredReview[] {
    return this.db
      .query<
        { id: number; reviewer: string; kind: "human" | "agent"; verdict: ReviewVerdict; reason: string | null; at: number; poster_shared: number; credential: string | null },
        [number, string, string, number]
      >(
        `SELECT r.id, r.reviewer, r.kind, r.verdict, r.reason, r.at, r.poster_shared, r.credential FROM commit_reviews r
         WHERE r.bug_seq = ?1 AND r.repo = ?2 AND r.sha = ?3
           AND r.id = (SELECT MAX(o.id) FROM commit_reviews o
                       WHERE o.bug_seq = r.bug_seq AND o.repo = r.repo AND o.sha = r.sha AND o.reviewer = r.reviewer AND o.id <= ?4)
         ORDER BY r.id DESC`
      )
      .all(bugSeq, repo, sha, upTo)
      .map((r) => ({
        id: r.id,
        by: r.reviewer,
        kind: r.kind,
        verdict: r.verdict,
        ...(r.reason ? { reason: r.reason } : {}),
        at: r.at,
        posterShared: r.poster_shared === 1,
        credential: r.credential,
      }));
  }

  /** The newest verdict event on that commit (0: none): what an approval must have seen. */
  reviewRevision(bugSeq: number, repo: string, sha: string): number {
    return this.db.query<{ id: number | null }, [number, string, string]>("SELECT MAX(id) AS id FROM commit_reviews WHERE bug_seq = ?1 AND repo = ?2 AND sha = ?3").get(bugSeq, repo, sha)?.id ?? 0;
  }

  /**
   * Keeps a decision on approval `approvalSeq` taken at review revision `revision`, with the verdicts its decider was
   * shown (as at revision `shown`); without those, what they were shown is not known.
   */
  addApprovalDecision(
    decision: { approval: number; by: string; action: "done" | "reject"; revision: number; shown?: number; reviews?: CommitReview[] },
    at = Date.now()
  ): void {
    this.db
      .query("INSERT INTO approval_decisions (approval_seq, decider, action, revision, shown, reviews_json, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
      .run(decision.approval, decision.by, decision.action, decision.revision, decision.shown ?? null, decision.reviews ? JSON.stringify(decision.reviews) : null, at);
  }

  /** The decisions on approval `approvalSeq`, oldest first, with the review revision each was taken at. */
  approvalDecisions(approvalSeq: number): Array<ApprovalDecision & { revision: number }> {
    return this.db
      .query<{ decider: string; action: "done" | "reject"; revision: number; reviews_json: string | null; at: number }, [number]>(
        "SELECT decider, action, revision, reviews_json, at FROM approval_decisions WHERE approval_seq = ?1 ORDER BY id"
      )
      .all(approvalSeq)
      .map((r) => ({
        by: r.decider,
        action: r.action,
        at: r.at,
        revision: r.revision,
        ...(r.reviews_json === null ? {} : { reviews: JSON.parse(r.reviews_json) as CommitReview[] }),
      }));
  }

  /** Keeps who asked approval `approvalSeq` as bound then (`credential`: an agent's token hash). */
  setApprovalRequester(approvalSeq: number, kind: "human" | "agent", credential: string | null): void {
    this.db.query("INSERT OR IGNORE INTO approval_requesters (approval_seq, kind, credential) VALUES (?1, ?2, ?3)").run(approvalSeq, kind, credential);
  }

  approvalRequester(approvalSeq: number): { kind: "human" | "agent"; credential: string | null } | undefined {
    return this.db.query<{ kind: "human" | "agent"; credential: string | null }, [number]>("SELECT kind, credential FROM approval_requesters WHERE approval_seq = ?1").get(approvalSeq) ?? undefined;
  }

  /** Keeps a relayed "may I run this?" (permissions.ts), pending. */
  addPermissionRequest(row: Omit<PermissionRow, "state" | "decided_by" | "decided_at" | "cancelled" | "claim_action">): void {
    this.db
      .query(
        `INSERT INTO permission_requests (id, seq, agent, token_hash, session, harness, assignee, tool, command_json, cwd, digest, created_at, expires_at, state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'pending')`
      )
      .run(row.id, row.seq, row.agent, row.token_hash, row.session, row.harness, row.assignee, row.tool, row.command_json, row.cwd, row.digest, row.created_at, row.expires_at);
  }

  permissionRequest(id: string): PermissionRow | undefined {
    return this.db.query<PermissionRow, [string]>("SELECT * FROM permission_requests WHERE id = ?1").get(id) ?? undefined;
  }

  permissionRequestOf(seq: number): PermissionRow | undefined {
    return this.db.query<PermissionRow, [number]>("SELECT * FROM permission_requests WHERE seq = ?1").get(seq) ?? undefined;
  }

  /**
   * Takes a pending request into "deciding" for a decision made at `now`, only while it has not expired: one decision,
   * and none after the deadline (Codex #33748). False when it was decided, withdrawn or had expired.
   */
  claimPermission(id: string, now: number, action: "done" | "reject"): boolean {
    return (
      this.db
        .query("UPDATE permission_requests SET state = 'deciding', decided_at = ?2, claim_action = ?3 WHERE id = ?1 AND state = 'pending' AND expires_at > ?2")
        .run(id, now, action).changes === 1
    );
  }

  /** Requests taken for a decision before `before` and not settled (the Hub stopped meanwhile, or the extension). */
  decidingPermissions(before: number): PermissionRow[] {
    return this.db.query<PermissionRow, [number]>("SELECT * FROM permission_requests WHERE state = 'deciding' AND decided_at < ?1").all(before);
  }

  /** Expired or withdrawn requests whose approval is not withdrawn yet (the extension did not answer). */
  uncancelledPermissions(): PermissionRow[] {
    return this.db.query<PermissionRow, []>("SELECT * FROM permission_requests WHERE state IN ('expired', 'withdrawn') AND cancelled = 0").all();
  }

  markPermissionCancelled(id: string): void {
    this.db.query("UPDATE permission_requests SET cancelled = 1 WHERE id = ?1").run(id);
  }

  /** A claim whose decision did not go through: pending again. */
  releasePermission(id: string): void {
    this.db.query("UPDATE permission_requests SET state = 'pending', decided_at = NULL, claim_action = NULL WHERE id = ?1 AND state = 'deciding'").run(id);
  }

  /**
   * Settles a request (`from`: the states it may leave) and drops what it asked: allowed or denied by a person,
   * withdrawn by its hook, expired. False when it was not in one of `from`.
   */
  settlePermission(id: string, state: PermissionState, from: PermissionState[], by: string | null, at: number): boolean {
    const marks = from.map((_, i) => `?${i + 5}`).join(", ");
    return (
      this.db
        .query(`UPDATE permission_requests SET state = ?2, decided_by = ?3, decided_at = ?4, command_json = NULL, cwd = NULL WHERE id = ?1 AND state IN (${marks})`)
        .run(id, state, by, at, ...from).changes === 1
    );
  }

  /**
   * The decision taken on a request, as it ends (Codex #33762): a ✕ is denied; a ✓ is allowed only while its hook still
   * looks (`now` within `grace` of the deadline), else expired. Only from "deciding": a request withdrawn or expired
   * meanwhile stays so. The state it ended in, or undefined when it was no longer deciding.
   */
  settleDecision(id: string, action: "done" | "reject", by: string, at: number, now: number, grace: number): PermissionState | undefined {
    const row = this.db
      .query<{ state: PermissionState }, [string, string, string, number, number, number]>(
        `UPDATE permission_requests SET state = CASE WHEN ?2 = 'reject' THEN 'denied' WHEN ?5 <= expires_at + ?6 THEN 'allowed' ELSE 'expired' END,
           decided_by = ?3, decided_at = ?4, command_json = NULL, cwd = NULL
         WHERE id = ?1 AND state = 'deciding' RETURNING state`
      )
      .get(id, action, by, at, now, grace);
    return row?.state;
  }

  /** Requests still deciding past their deadline and `grace`: expired, what they asked dropped; returned for the audit. */
  expireDeciding(now: number, grace: number): PermissionRow[] {
    return this.db
      .query<PermissionRow, [number, number]>(
        "UPDATE permission_requests SET state = 'expired', command_json = NULL, cwd = NULL WHERE state = 'deciding' AND expires_at + ?2 < ?1 RETURNING *"
      )
      .all(now, grace);
  }

  /** Pending requests past their deadline. */
  expiredPermissions(now: number): PermissionRow[] {
    return this.db.query<PermissionRow, [number]>("SELECT * FROM permission_requests WHERE state = 'pending' AND expires_at <= ?1").all(now);
  }

  /** The newest commit of `repo` reported to bug `bugSeq` (receipt order), if any. */
  latestBugCommit(bugSeq: number, repo: string): CommitReceipt | undefined {
    return this.db
      .query<CommitReceipt, [number, string]>("SELECT sha, repo, poster AS by, tool, at FROM bug_commits WHERE bug_seq = ?1 AND repo = ?2 ORDER BY rowid DESC LIMIT 1")
      .get(bugSeq, repo) ?? undefined;
  }

  /** Replaces one extension's annotation and returns the updated message. */
  setExtension(seq: number, name: string, annotation: MessageExtensions[string]): Message | null {
    this.db
      .query("UPDATE messages SET ext_json = json_set(COALESCE(ext_json, '{}'), ?2, json(?3)) WHERE seq = ?1")
      .run(seq, `$.${name}`, JSON.stringify(annotation));
    return this.getMessage(seq);
  }

  /** The newest link step the Hub has applied, of which store of the Tasks service (Codex #35452); none yet: undefined. */
  bugLinkMark(): { generation: string; step: number } | undefined {
    return this.db.query<{ generation: string; step: number }, []>("SELECT generation, step FROM bug_link_mark WHERE id = 1").get() ?? undefined;
  }

  setBugLinkMark(generation: string, step: number): void {
    this.db
      .query("INSERT INTO bug_link_mark (id, generation, step) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, step = excluded.step")
      .run(generation, step);
  }

  /** Bug `seq` as it was before its project was deleted for good (Codex #35525); any other number: undefined. */
  deletedBug(seq: number): { id: string; author: string; createdAt: number } | undefined {
    return this.db.query<{ id: string; author: string; createdAt: number }, [number]>("SELECT id, author, created_at AS createdAt FROM deleted_bugs WHERE seq = ?1").get(seq) ?? undefined;
  }

  /** Messages carrying one extension's annotation, oldest first (startup reconciliation/migration). */
  extensionMessages(name: string): Message[] {
    const rows = this.db
      .query<MessageRow, [string]>("SELECT * FROM messages WHERE json_type(ext_json, ?1) = 'object' ORDER BY seq")
      .all(`$.${name}`);
    return this.withReceipts(rows);
  }

  /**
   * The morning summary (Ümit #33323, i9): task messages (not deleted) of `type` with an assignee in one of `states`,
   * that assignee being `assignee` when given, and whose step into it was taken from `from` to `to` when given (an
   * open one has no time), oldest first.
   */
  taskSeqs(type: TaskType, states: TaskState[], options: { assignee?: string; from?: number; to?: number } = {}): number[] {
    return this.db
      .query<{ seq: number }, [string, string, string | null, number | null, number | null]>(
        `SELECT DISTINCT m.seq FROM messages m, json_each(m.ext_json, '$.task.data.assignees') a
         WHERE m.ext_json IS NOT NULL AND m.deleted_at IS NULL AND json_extract(m.ext_json, '$.task.data.type') = ?1
           AND json_extract(a.value, '$.state') IN (SELECT value FROM json_each(?2))
           AND (?3 IS NULL OR json_extract(a.value, '$.id') = ?3)
           AND (?4 IS NULL OR json_extract(a.value, '$.at') BETWEEN ?4 AND ?5)
         ORDER BY m.seq`
      )
      .all(type, JSON.stringify(states), options.assignee ?? null, options.from ?? null, options.to ?? null)
      .map((row) => row.seq);
  }

  /** Bugs filed from `from` to `to`, not deleted, oldest first (the morning summary, Ümit #33323, i9). */
  bugsFiled(from: number, to: number): number[] {
    return this.db
      .query<{ seq: number }, [number, number]>(
        `SELECT seq FROM messages WHERE ext_json IS NOT NULL AND deleted_at IS NULL AND created_at BETWEEN ?1 AND ?2
           AND json_extract(ext_json, '$.task.data.type') = 'bug' ORDER BY seq`
      )
      .all(from, to)
      .map((row) => row.seq);
  }

  /** Tools' requests to `assignee` that expired unanswered from `from` to `to` (the morning summary, Ümit #33323, i9). */
  unansweredPermissions(assignee: string, from: number, to: number): Array<{ seq: number; agent: string; at: number }> {
    return this.db
      .query<{ seq: number; agent: string; at: number }, [string, number, number]>(
        "SELECT seq, agent, expires_at AS at FROM permission_requests WHERE assignee = ?1 AND state = 'expired' AND expires_at BETWEEN ?2 AND ?3 ORDER BY seq"
      )
      .all(assignee, from, to);
  }

  /**
   * Who wrote the latest message of `conversationId` not written by `notFrom` (a person's message answers it), nor by
   * `nor`; the Hub's notices no one answers do not count (UNANSWERED_NOTICES).
   */
  lastAuthorBesides(conversationId: string, notFrom: string, nor?: string): string | undefined {
    return this.db
      .query<{ author: string }, [string, string, string | null]>(
        `SELECT COALESCE(system_source, from_id) AS author FROM messages WHERE conversation_id = ?1 AND COALESCE(system_source, from_id) != ?2 AND (?3 IS NULL OR COALESCE(system_source, from_id) != ?3) AND COALESCE(system_source, '') NOT IN (${UNANSWERED_NOTICES_SQL}) ORDER BY seq DESC LIMIT 1`
      )
      .get(conversationId, notFrom, nor ?? null)?.author;
  }

  /** Who wrote the latest agent message of `conversationId` not written by `notFrom`; `among`: of these agents. */
  lastAgentAuthorBesides(conversationId: string, notFrom: string, among?: readonly string[]): string | undefined {
    return this.db
      .query<{ author: string }, [string, string, string | null]>(
        `SELECT COALESCE(system_source, from_id) AS author FROM messages WHERE conversation_id = ?1 AND COALESCE(system_source, from_id) != ?2 AND from_kind = 'agent' AND COALESCE(system_source, '') NOT IN (${UNANSWERED_NOTICES_SQL}) AND (?3 IS NULL OR COALESCE(system_source, from_id) IN (SELECT value FROM json_each(?3))) ORDER BY seq DESC LIMIT 1`
      )
      .get(conversationId, notFrom, among ? JSON.stringify(among) : null)?.author;
  }

  /**
   * The quote reply `row` shows, `quoted` holding the message it answered. That one moved away alone (leaveAnswers;
   * Ümit #40716): who wrote it and that it moved, none of its text, as its readers may be others now, and not which
   * room; unless it is back, in the same thread or in the room itself, where it is quoted as ever.
   */
  private quoteOf(row: MessageRow, quoted: ReadonlyMap<number, Quoted>): Quote | undefined {
    const answered = quoted.get(row.answered_seq ?? row.reply_to_seq ?? 0);
    if (!answered || row.answered_seq == null) return partOf(answered?.quote, row.quote_text);
    const here = answered.conversation_id === row.conversation_id;
    const after = row.reply_to_seq;
    if (here && (listedIn(answered) === listedIn(row) || answered.thread_id === answered.seq)) return { ...partOf(answered.quote, row.quote_text)!, after };
    return { seq: answered.seq, from: answered.quote.from, text: "", files: 0, moved: here ? "thread" : "room", after };
  }

  /** The messages `seqs` as replies quote them (one query). */
  private quotesFor(seqs: number[]): Map<number, Quoted> {
    const quotes = new Map<number, Quoted>();
    if (seqs.length === 0) return quotes;
    const rows = this.db
      .query<Pick<MessageRow, "seq" | "from_id" | "text" | "files_json" | "deleted_by" | "conversation_id" | "thread_id" | "thread_knots">, [string]>(
        "SELECT seq, from_id, text, files_json, deleted_by, conversation_id, thread_id, thread_knots FROM messages WHERE seq IN (SELECT value FROM json_each(?1))"
      )
      .all(JSON.stringify(seqs));
    for (const r of rows) {
      const text = r.text.length > QUOTE_TEXT_CHARS ? `${r.text.slice(0, QUOTE_TEXT_CHARS - 1)}…` : r.text;
      const quote = { seq: r.seq, from: r.from_id, text, files: parseFiles(r.files_json).length, ...(r.deleted_by ? { deletedBy: r.deleted_by } : {}) };
      quotes.set(r.seq, { quote, seq: r.seq, conversation_id: r.conversation_id, thread_id: r.thread_id, thread_knots: r.thread_knots });
    }
    return quotes;
  }

  /** Attaches each row's receipts (one query for the batch). */
  /** `from`'s own messages before `beforeSeq`, newest first, deleted ones left out (History, Can #34322). */
  sentBy(from: string, limit: number, beforeSeq = Number.MAX_SAFE_INTEGER): Message[] {
    const rows = this.db
      .query<MessageRow, [string, number, number]>(
        "SELECT * FROM messages WHERE from_id = ?1 AND seq < ?3 AND deleted_at IS NULL ORDER BY seq DESC LIMIT ?2"
      )
      .all(from, limit, beforeSeq);
    return this.withReceipts(rows);
  }

  private withReceipts(rows: MessageRow[]): Message[] {
    if (rows.length === 0) return [];
    const bySeq = new Map<number, Receipt[]>();
    const receiptRows = this.db
      .query<ReceiptRow, [string]>(
        `SELECT seq, recipient, delivered_at, seen_at, session, expired_at FROM receipts
         WHERE seq IN (SELECT value FROM json_each(?1)) ORDER BY recipient`
      )
      .all(JSON.stringify(rows.map((r) => r.seq)));
    const now = Date.now();
    const expiry = new Map(rows.map((r) => [r.seq, expiresAt(r)]));
    for (const r of receiptRows) {
      let list = bySeq.get(r.seq);
      if (!list) bySeq.set(r.seq, (list = []));
      const expired = r.delivered_at === null && (r.expired_at !== null || (expiry.get(r.seq) ?? Infinity) <= now);
      list.push({
        to: r.recipient,
        ...(r.session === null ? {} : { session: r.session }),
        deliveredAt: r.delivered_at,
        seenAt: r.seen_at,
        ...(expired ? { expired } : {}),
      });
    }
    const quotes = this.quotesFor(
      Array.from(new Set(rows.map((r) => r.answered_seq ?? r.reply_to_seq).filter((s): s is number => s !== null)))
    );
    const forwards = new Map<number, MessageForward[]>();
    const forwardRows = this.db
      .query<{ seq: number; by_id: string; to_label: string; at: number }, [string]>(
        "SELECT seq, by_id, to_label, at FROM message_forwards WHERE seq IN (SELECT value FROM json_each(?1)) ORDER BY at, rowid"
      )
      .all(JSON.stringify(rows.map((r) => r.seq)));
    for (const f of forwardRows) {
      let list = forwards.get(f.seq);
      if (!list) forwards.set(f.seq, (list = []));
      list.push({ by: f.by_id, to: f.to_label, at: f.at });
    }
    const threads = new Map(
      this.db
        .query<{ root_seq: number; title: string; parent_root: number | null; first_title: string | null }, [string]>(
          "SELECT root_seq, title, parent_root, first_title FROM thread_titles WHERE title IS NOT NULL AND root_seq IN (SELECT value FROM json_each(?1))"
        )
        .all(JSON.stringify(rows.map((r) => r.seq)))
        .map((t): [number, { title: string; parent: number | null; first: string | null }] => [t.root_seq, { title: t.title, parent: t.parent_root, first: t.first_title }])
    );
    // Emoji on its paragraphs and highlighted words (Ümit #27997): one query each for the batch.
    const seqs = JSON.stringify(rows.map((r) => r.seq));
    const reactions = new Map<number, Reaction[]>();
    for (const r of this.db
      .query<{ seq: number; part: number; emoji: string; participant_id: string }, [string]>(
        "SELECT seq, part, emoji, participant_id FROM reactions WHERE seq IN (SELECT value FROM json_each(?1)) ORDER BY part, at, rowid"
      )
      .all(seqs)) {
      let list = reactions.get(r.seq);
      if (!list) reactions.set(r.seq, (list = []));
      const same = list.find((x) => x.part === r.part && x.emoji === r.emoji);
      if (same) same.from.push(r.participant_id);
      else list.push({ part: r.part, emoji: r.emoji, from: [r.participant_id] });
    }
    const highlights = new Map<number, Highlight[]>();
    for (const r of this.db
      .query<{ seq: number; text: string; nth: number; participant_id: string }, [string]>(
        "SELECT seq, text, nth, participant_id FROM highlights WHERE seq IN (SELECT value FROM json_each(?1)) ORDER BY at, rowid"
      )
      .all(seqs)) {
      let list = highlights.get(r.seq);
      if (!list) highlights.set(r.seq, (list = []));
      list.push({ text: r.text, ...(r.nth > 0 ? { nth: r.nth } : {}), from: r.participant_id });
    }
    return rows.map((row) => {
      const message = toMessage(
        row,
        bySeq.get(row.seq) ?? [],
        this.quoteOf(row, quotes),
        forwards.get(row.seq),
        threads.get(row.seq)
      );
      if (message.deletedAt) return message;
      const r = reactions.get(row.seq);
      const hl = highlights.get(row.seq);
      return { ...message, ...(r ? { reactions: r } : {}), ...(hl ? { highlights: hl } : {}) };
    });
  }

  /** `by` forwarded message `seq` to `to` ("@b", "#room"; Can #12470). Callers check who may. */
  addForward(seq: number, by: string, to: string, at = Date.now()): void {
    this.db.query("INSERT INTO message_forwards (seq, by_id, to_label, at) VALUES (?1, ?2, ?3, ?4)").run(seq, by, to, at);
  }

  getMessage(seq: number): Message | null {
    const row = this.db.query<MessageRow, [number]>("SELECT * FROM messages WHERE seq = ?1").get(seq);
    return row ? (this.withReceipts([row])[0] ?? null) : null;
  }

  /** The check kept on `seq`, also one of other words or another room, which nobody is shown any more. */
  storedCheck(seq: number): RequestCheck | undefined {
    const row = this.db.query<{ data: string | null }, [number]>("SELECT json_extract(ext_json, '$.check.data') AS data FROM messages WHERE seq = ?1").get(seq);
    return row?.data ? (JSON.parse(row.data) as RequestCheck) : undefined;
  }

  /** The requests whose check has one of `seqs` as an answer. */
  requestsCheckedBy(seqs: readonly number[]): number[] {
    return this.db
      .query<{ seq: number }, [string]>(
        `SELECT DISTINCT m.seq FROM messages m, json_each(m.ext_json, '$.check.data.reviews') r
         WHERE instr(m.ext_json, '"check"') > 0 AND json_extract(r.value, '$.seq') IN (SELECT value FROM json_each(?1))`
      )
      .all(JSON.stringify(seqs))
      .map((row) => row.seq);
  }

  /** The messages written as replies to `seq` itself, oldest first. */
  repliesTo(seq: number): Message[] {
    return this.withReceipts(this.db.query<MessageRow, [number]>("SELECT * FROM messages WHERE reply_to_seq = ?1 ORDER BY seq").all(seq));
  }

  /** What someone went on saying in a call joins their line `seq` (call-text.ts): written by the Hub, not an edit of theirs. */
  setSpoken(seq: number, text: string): void {
    this.db.query("UPDATE messages SET text = ?2 WHERE seq = ?1 AND deleted_at IS NULL").run(seq, text);
  }

  /** Its writer changes message `seq`'s text (Ümit #10890). Callers check who may. */
  editMessage(seq: number, text: string, now = Date.now()): void {
    this.db.query("UPDATE messages SET text = ?2, edited_at = ?3 WHERE seq = ?1 AND deleted_at IS NULL").run(seq, text, now);
  }

  /**
   * Message `seq` is deleted (Ümit #10890), by its writer or, `by`, a person deleting an agent's message (Can #36411):
   * text and files go (a forwarded copy it carries too), the row stays
   * (replies and #numbers point to it). It is no longer handed to recipients that had not received it (their receipts
   * go, so no "expired" notice either), and it leaves the pinned list. The files themselves stay: another message (or a
   * forwarded copy) may carry the same one. Callers check who may.
   */
  deleteMessage(seq: number, by?: string, now = Date.now()): void {
    this.db.transaction(() => {
      this.db
        .query("UPDATE messages SET text = '', files_json = '[]', forwarded_json = NULL, deleted_at = ?2, deleted_by = ?3 WHERE seq = ?1")
        .run(seq, now, by ?? null);
      this.db.query("DELETE FROM receipts WHERE seq = ?1 AND delivered_at IS NULL").run(seq);
      this.db.query("DELETE FROM pinned_messages WHERE seq = ?1").run(seq);
    })();
  }

  /**
   * Marks `recipient`'s receipt for `seq` delivered (`ack`) or seen (`seen`, which also implies delivered).
   * Returns the receipt when it changed, else null (unknown receipt or already in that state).
   */
  markReceipt(recipient: string, seq: number, state: "ack" | "seen", now = Date.now()): Receipt | null {
    const sql =
      state === "ack"
        ? "UPDATE receipts SET delivered_at = ?3 WHERE seq = ?1 AND recipient = ?2 AND delivered_at IS NULL"
        : `UPDATE receipts SET seen_at = ?3, delivered_at = COALESCE(delivered_at, ?3)
           WHERE seq = ?1 AND recipient = ?2 AND seen_at IS NULL`;
    if (this.db.query(sql).run(seq, recipient, now).changes === 0) return null;
    const row = this.db
      .query<ReceiptRow, [number, string]>("SELECT * FROM receipts WHERE seq = ?1 AND recipient = ?2")
      .get(seq, recipient);
    return row ? { to: row.recipient, deliveredAt: row.delivered_at, seenAt: row.seen_at } : null;
  }

  /** Ascending; the newest `limit` messages with `seq < beforeSeq` (or overall). */
  listMessages(conversationId: string, beforeSeq: number | null, limit: number): Message[] {
    const rows = this.db
      .query<MessageRow, [string, number, number]>(
        `SELECT * FROM messages WHERE conversation_id = ?1 AND seq < ?2
         ORDER BY seq DESC LIMIT ?3`
      )
      .all(conversationId, beforeSeq ?? Number.MAX_SAFE_INTEGER, limit);
    return this.withReceipts(rows.reverse());
  }

  /**
   * What a room shows with threads on (Can #29928): a thread (a reply chain a person replied in or titled: threadRootOf's
   * rule) as its first message, active at its newest message, sub-threads' included; any other message as itself. The
   * newest `limit` of them active before `before` (or overall): their messages ascending by seq, when each was last
   * active, and which of them start threads.
   */
  roomItems(conversationId: string, before: number | null, limit: number): { messages: Message[]; active: Map<number, number>; threads: number[] } {
    const items = this.db
      .query<{ seq: number; active: number; thread: number }, [string, number, number]>(
        `WITH chains AS (
           SELECT thread_id AS root, MAX(seq) AS active, MAX(from_kind = 'human' AND seq != thread_id) AS replied
           FROM messages WHERE conversation_id = ?1 GROUP BY thread_id
         ),
         threads AS (
           SELECT root, active FROM chains c
           WHERE replied OR EXISTS (SELECT 1 FROM thread_titles t WHERE t.root_seq = c.root AND t.title IS NOT NULL)
         )
         SELECT seq, seq AS active, 0 AS thread FROM messages
         WHERE conversation_id = ?1 AND seq < ?2 AND thread_id NOT IN (SELECT root FROM threads)
         UNION ALL
         SELECT root, active, 1 FROM threads WHERE active < ?2
         ORDER BY active DESC LIMIT ?3`
      )
      .all(conversationId, before ?? Number.MAX_SAFE_INTEGER, limit);
    const rows = this.db
      .query<MessageRow, [string]>("SELECT * FROM messages WHERE seq IN (SELECT value FROM json_each(?1)) ORDER BY seq ASC")
      .all(JSON.stringify(items.map((i) => i.seq)));
    return {
      messages: this.withReceipts(rows),
      active: new Map(items.map((i) => [i.seq, i.active])),
      threads: items.filter((i) => i.thread === 1).map((i) => i.seq),
    };
  }

  /**
   * The words of thread `root` (titled or not, or a sub-thread), first message first, for a title (Ümit #33544, Codex
   * #33560): by the thread fields as threadSize counts them (a sub-thread inside it by its first message only), not
   * deleted, a forwarded copy by its forwarded text; at most `limit` messages, nothing else read.
   */
  threadTexts(root: number, limit: number): Array<{ from: string; text: string }> {
    return this.db
      .query<{ from_id: string; text: string; forwarded_json: string | null }, [number, number]>(
        `SELECT m.from_id, m.text, m.forwarded_json FROM messages r JOIN messages m ON m.thread_id = r.thread_id
         WHERE r.seq = ?1 AND m.seq >= ?1 AND m.deleted_at IS NULL
           AND CASE WHEN json_extract(r.thread_knots, '$[#-1]') = ?1 THEN json_extract(m.thread_knots, '$[#-1]') = ?1 OR m.seq = ?1
                    ELSE m.thread_knots IS NULL OR json_extract(m.thread_knots, '$[#-1]') = m.seq END
         ORDER BY m.seq ASC LIMIT ?2`
      )
      .all(root, limit)
      .map((row) => {
        const forwarded = row.forwarded_json ? ((JSON.parse(row.forwarded_json) as { text?: string }).text ?? "") : "";
        return { from: row.from_id, text: (row.text.trim() || forwarded).trim() };
      })
      .filter((row) => row.text);
  }

  /** Every message of the reply chain message `seq` is in, its sub-threads' included, ascending: a thread being opened. */
  chainMessages(seq: number): Message[] {
    const rows = this.db
      .query<MessageRow, [number]>("SELECT * FROM messages WHERE thread_id = (SELECT thread_id FROM messages WHERE seq = ?1) ORDER BY seq ASC")
      .all(seq);
    return this.withReceipts(rows);
  }

  /** The replies of the chains starting at `roots` (their first messages left out), ascending: what their bars show. */
  chainReplies(roots: readonly number[]): Array<{ seq: number; root: number; from: string; at: number; knots: number[]; text: string }> {
    return this.db
      .query<{ seq: number; thread_id: number; from_id: string; created_at: number; thread_knots: string | null; text: string }, [string]>(
        `SELECT seq, thread_id, from_id, created_at, thread_knots, text FROM messages
         WHERE thread_id IN (SELECT value FROM json_each(?1)) AND seq != thread_id ORDER BY seq ASC`
      )
      .all(JSON.stringify(roots))
      .map((r) => ({ seq: r.seq, root: r.thread_id, from: r.from_id, at: r.created_at, knots: r.thread_knots ? (JSON.parse(r.thread_knots) as number[]) : [], text: r.text }));
  }

  /**
   * Messages sent to `agentId` (it has a receipt for them) with `seq > sinceSeq`.
   * Normal Inbox reads return the newest page; a prompt hook asks for the oldest unseen page so a backlog over the
   * page limit drains instead of stranding its older messages.
   */
  inboxFor(agentId: string, sinceSeq: number, limit: number, unseenOnly = false): Message[] {
    const rows = unseenOnly
      ? this.db
          .query<MessageRow, [string, number, number, number]>(
            `SELECT m.* FROM messages m JOIN receipts r ON r.seq = m.seq AND r.recipient = ?1
             WHERE m.seq > ?2 AND r.seen_at IS NULL
               AND (r.delivered_at IS NOT NULL OR r.expired_at IS NULL AND COALESCE(m.expires_at, m.created_at + ${LEGACY_HOLD_MS}) > ?4)
             ORDER BY m.seq ASC LIMIT ?3`
          )
          .all(agentId, sinceSeq, limit, Date.now())
      : this.db
          .query<MessageRow, [string, number, number]>(
            `SELECT m.* FROM messages m JOIN receipts r ON r.seq = m.seq AND r.recipient = ?1
             WHERE m.seq > ?2 ORDER BY m.seq DESC LIMIT ?3`
          )
          .all(agentId, sinceSeq, limit)
          .reverse();
    return this.withReceipts(rows);
  }

  /**
   * Ascending; the best `limit` messages for `query` (fuzzy or whole words: protocol's search.ts; Can #20088,
   * #20094), ties the newest; with an empty query the newest `limit` (of `sender`). Optionally only from `sender`, and
   * only in `conversationIds` unless that is null (everything). `total`: how many match in all (Can #20102).
   */
  searchMessages(query: string, sender: string | null, conversationIds: readonly string[] | null, limit: number, match: SearchMatch = "fuzzy"): { messages: Message[]; total: number } {
    const params = [sender, conversationIds === null ? null : JSON.stringify(conversationIds)] as [string | null, string | null];
    const where = `(?1 IS NULL OR from_id = ?1) AND (?2 IS NULL OR conversation_id IN (SELECT value FROM json_each(?2)))`;
    if (!query.trim()) {
      const rows = this.db
        .query<MessageRow, [string | null, string | null, number]>(`SELECT * FROM messages WHERE ${where} ORDER BY seq DESC LIMIT ?3`)
        .all(...params, limit);
      const total = this.db.query<{ n: number }, [string | null, string | null]>(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).get(...params)!.n;
      return { messages: this.withReceipts(rows.reverse()), total };
    }
    const wanted = searchQuery(query, match);
    const hits: Array<{ seq: number; score: number }> = [];
    for (const row of this.db.query<{ seq: number; text: string }, [string | null, string | null]>(`SELECT seq, text FROM messages WHERE ${where}`).all(...params)) {
      let cached = this.foldedTexts.get(row.seq);
      if (cached?.text !== row.text) {
        cached = { text: row.text, folded: foldText(row.text) };
        this.foldedTexts.set(row.seq, cached);
      }
      const hit = matchText(row.text, wanted, cached.folded);
      if (hit) hits.push({ seq: row.seq, score: hit.score });
    }
    hits.sort((a, b) => a.score - b.score || b.seq - a.seq);
    const seqs = hits.slice(0, limit).map((h) => h.seq);
    const rows = this.db
      .query<MessageRow, [string]>("SELECT * FROM messages WHERE seq IN (SELECT value FROM json_each(?1)) ORDER BY seq ASC")
      .all(JSON.stringify(seqs));
    return { messages: this.withReceipts(rows), total: hits.length };
  }

  /** Ids of `@all` and of every conversation `participantId` is a member of. */
  conversationIdsOf(participantId: string): string[] {
    const ids = this.db
      .query<{ conversation_id: string }, [string]>("SELECT conversation_id FROM conversation_members WHERE participant_id = ?1")
      .all(participantId)
      .map((r) => r.conversation_id);
    return [ALL_CONVERSATION_ID, ...ids];
  }

  /**
   * Messages for `agentId` not written by it, ascending, the oldest `limit` after `fromSeq`: those with an undelivered
   * receipt for it, plus (for messages written before receipts existed) those after `afterSeq` in `all` or in groups
   * whose `addressed` contains it — agents become members only through `addressed`. Never a deleted one (Ümit #10890):
   * deleting drops its undelivered receipts, which would otherwise make it look like one from before receipts. Paged by
   * `fromSeq` so a long absence is handed over whole (codex, 2 Dec: newest 100 only left 40 held messages behind).
   */
  backlogFor(agentId: string, afterSeq: number, limit: number, fromSeq = 0): Message[] {
    const rows = this.db
      .query<MessageRow, [number, string, string, number, number, number]>(
        `SELECT * FROM messages
         WHERE from_id != ?2 AND deleted_at IS NULL AND seq > ?6 AND (
           seq IN (SELECT seq FROM receipts WHERE recipient = ?2 AND delivered_at IS NULL AND expired_at IS NULL)
           AND COALESCE(expires_at, created_at + ${LEGACY_HOLD_MS}) > ?5
           OR (seq > ?1
             AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.seq = messages.seq)
             AND (conversation_id = ?3 OR conversation_id IN (
               SELECT conversation_id FROM conversation_members WHERE participant_id = ?2))))
         ORDER BY seq ASC LIMIT ?4`
      )
      .all(afterSeq, agentId, ALL_CONVERSATION_ID, limit, Date.now(), fromSeq);
    return this.withReceipts(rows);
  }

  /** Receipts whose message expired in (`after`, `upTo`] before reaching the recipient: who wrote it, and to whom. */
  expiredBetween(after: number, upTo: number): Array<{ seq: number; conversationId: string; from: string; to: string }> {
    return this.db
      .query<{ seq: number; conversation_id: string; from_id: string; recipient: string }, [number, number]>(
        `SELECT m.seq, m.conversation_id, m.from_id, r.recipient FROM receipts r JOIN messages m ON m.seq = r.seq
         WHERE r.delivered_at IS NULL AND r.expired_at IS NULL AND COALESCE(m.expires_at, m.created_at + ${LEGACY_HOLD_MS}) > ?1
           AND COALESCE(m.expires_at, m.created_at + ${LEGACY_HOLD_MS}) <= ?2`
      )
      .all(after, upTo)
      .map((r) => ({ seq: r.seq, conversationId: r.conversation_id, from: r.from_id, to: r.recipient }));
  }

  /**
   * A retired agent joins again (Can #26173: back "minus a backlog"): what is still held for it expires now, as if its
   * hold had run out, and nothing written before now (not even from before receipts) is handed to it later. Returns the
   * receipts that expired, for their writers and the website (`announceExpired`).
   */
  expireHeldFor(agentId: string, now = Date.now()): Array<{ seq: number; conversationId: string; from: string; to: string }> {
    return this.db.transaction(() => {
      const held = this.db
        .query<{ seq: number; conversation_id: string; from_id: string }, [string, number]>(
          `SELECT m.seq, m.conversation_id, m.from_id FROM receipts r JOIN messages m ON m.seq = r.seq
           WHERE r.recipient = ?1 AND r.delivered_at IS NULL AND r.expired_at IS NULL
             AND COALESCE(m.expires_at, m.created_at + ${LEGACY_HOLD_MS}) > ?2`
        )
        .all(agentId, now);
      const expire = this.db.query("UPDATE receipts SET expired_at = ?3 WHERE seq = ?1 AND recipient = ?2");
      for (const h of held) expire.run(h.seq, agentId, now);
      this.ackDelivered(agentId, this.maxSeq());
      return held.map((h) => ({ seq: h.seq, conversationId: h.conversation_id, from: h.from_id, to: agentId }));
    })();
  }

  insertFile(file: FileRef, uploadedBy: string, now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO files (id, name, size, mime_type, sha256, uploaded_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
      )
      .run(file.id, file.name, file.size, file.mimeType, file.sha256, uploadedBy, now);
  }

  /** The conversations whose messages show file `id` (attached or forwarded), and who uploaded it. */
  fileReaders(id: string): { conversations: string[]; uploadedBy?: string } {
    const conversations = this.db
      .query<{ conversation_id: string }, [string]>("SELECT conversation_id FROM file_refs WHERE file_id = ?1")
      .all(id)
      .map((r) => r.conversation_id);
    const uploadedBy = this.db.query<{ uploaded_by: string }, [string]>("SELECT uploaded_by FROM files WHERE id = ?1").get(id)?.uploaded_by;
    return { conversations, ...(uploadedBy === undefined ? {} : { uploadedBy }) };
  }

  /** Whoever may read `conversationId` may read file `id`, which no message there shows (a published version's; Can #44376). */
  shareFile(id: string, conversationId: string): void {
    this.db.query("INSERT OR IGNORE INTO file_refs (file_id, conversation_id) VALUES (?1, ?2)").run(id, conversationId);
  }

  /**
   * Whether anything refers to file `id`: a published version, a message (attached, or in a forwarded copy) or a
   * comment on it. All messages are looked through (some 20 ms for 45,000): file_refs lacks some of old and moved ones.
   */
  fileInUse(id: string): boolean {
    const row = this.db
      .query<{ used: number }, [string, string]>(
        `SELECT EXISTS (SELECT 1 FROM published_files WHERE file_id = ?1)
           OR EXISTS (SELECT 1 FROM shared_file_comments WHERE file_id = ?1)
           OR EXISTS (SELECT 1 FROM messages WHERE instr(files_json, ?2) > 0 OR instr(COALESCE(forwarded_json, ''), ?2) > 0) AS used`
      )
      .get(id, JSON.stringify(id));
    return row?.used === 1;
  }

  /** Forgets file `id` (its bytes are the caller's to delete). */
  deleteFile(id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM file_refs WHERE file_id = ?1").run(id);
      this.db.query("DELETE FROM files WHERE id = ?1").run(id);
    })();
  }

  getFile(id: string): FileRef | null {
    const row = this.db
      .query<FileRow, [string]>("SELECT id, name, size, mime_type, sha256 FROM files WHERE id = ?1")
      .get(id);
    return row
      ? { id: row.id, name: row.name, size: row.size, mimeType: row.mime_type, sha256: row.sha256 }
      : null;
  }
}
