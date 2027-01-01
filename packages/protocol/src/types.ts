import type { AgentVoice } from "./voices";
import type { CallState } from "./calls";

export const PROTOCOL_VERSION = "2.0.0";
export const DEFAULT_BUS_PORT = 7800;
/** The single conversation every agent receives. */
export const ALL_CONVERSATION_ID = "all";
/** The longest a message's text may be, in characters: longer is refused (the mail bridge cuts a mail to it; Can #36529). */
export const MAX_TEXT_LENGTH = 100_000;

export type ParticipantKind = "agent" | "human";

/**
 * Per-participant settings: people change theirs on the website, and name agents there (`displayName`). Agents have
 * none of their own: their `all` setting (whether another agent's @all starts a turn) is retired, as an agent's message
 * always carries a wake list that decides (i11; Ümit #34925, Codex #35131).
 */
export interface AgentSettings {
  /**
   * Optional human-chosen label shown in Agent Hub. The stable participant id remains the address used by mentions,
   * deliveries and integrations.
   */
  displayName?: string;
  /** Agents: the voice their messages are read aloud in, chosen by people (Ümit #42770). Absent: `agentVoice`'s own. */
  voice?: AgentVoice;
  /**
   * People: who writes their English voice messages as text. "liquid" (the default, also when absent): LFM3-Audio-2B
   * for what Whisper judges English, on a Hub whose speech-to-text has it (nearly as accurate, about four times faster
   * on a CPU; Ümit #37743); "whisper": Whisper for every language. Other languages always stay with Whisper.
   */
  englishSpeech?: "whisper" | "liquid";
  /**
   * People: the language of their voice messages (codex-ui #10803, Ümit testing in English). Absent: the bus's rule
   * (Turkish unless Whisper is near-certain it is English); "en" or "tr": always that language; "auto": Whisper's own
   * guess. Only this person's voice messages change.
   */
  voiceLanguage?: "en" | "tr" | "auto";
  /**
   * People: names and terms they often say, which Whisper is told before it writes their voice messages, their dictation
   * and what they say in calls (Ümit #49791: "Qwen" came out as "kuven"). Theirs alone: GET /api/speech-words, never a
   * Participant's `settings` sent to others.
   */
  speechWords?: string[];
  /** People: whether decision models judge their Inbox messages. Absent means on. */
  needsInbox?: boolean;
  /**
   * People: whether their ✓ / ✕ on Inbox cards are saved as training examples for fine-tuning the decision models, a
   * choice apart from using them (Ümit #20950). Absent means off.
   */
  needsTraining?: boolean;
  /**
   * People: the decision models that judge their Inbox, by the needs extension's names ("d1", "glide", "omni"; Ümit
   * #20878). Absent: the extension's default (d1 and omni, those of them it offers).
   */
  needsModels?: string[];
  /**
   * People: whether reply chains show as threads (Can #14203), the same in every browser they sign in from. It was a
   * setting of each browser, so a new one (Chrome on the iPhone, away from home) showed no threads (Ümit #28999,
   * #29001). Absent: what this browser had, else off.
   */
  threads?: boolean;
  /**
   * People: whether other people see when they are here (PersonPresence; Ümit #47189). Absent means on. Theirs alone, like
   * `notifyFrom`: only their own pages are told (frame "presence").
   */
  showPresence?: boolean;
  /**
   * People: what the Bugs form last filed a bug in (a project or room) and assigned it to (Can #31580), offered again
   * by the next one, on every device they sign in from; and per place, the assignee and priority of the last bug filed
   * there (Can #33012), offered again when the form is set to that place.
   */
  bugForm?: { conversationId?: string; assignee?: string; collaborators?: string[]; verifier?: string; signoffs?: string[]; rooms?: Record<string, BugFormRoom> };
  /**
   * People: whose messages may alert them (Can #38941; mayAlert), by sender id. Theirs alone: only their own pages get it
   * (StateResponse.notifyFrom, frame "notifyFrom"), never a Participant's `settings` sent to others.
   */
  notifyFrom?: NotifyFromChoices;
}

/**
 * Which of a sender's messages alert a person (Can #38941, #38948), from least to most: `quiet`, none but an approval
 * that waits for them and a reminder they set themselves; `mentions`, also those that @mention them or give them a task;
 * `for-me` (the default), what is for them (a DM, a mention, a reply to them, a task); `following`, also every message in a
 * thread they wrote in and in its sub-threads; writing in a sub-thread is following that one alone.
 */
export type SenderLevel = "quiet" | "mentions" | "for-me" | "following";
/** A person's senders whose level is not `for-me`, by id; every hidden source of @system's is "system". */
export type NotifyFrom = Record<string, Exclude<SenderLevel, "for-me">>;
/**
 * A person's levels as the Hub keeps and sends them: always all of them, with the revision they are of. Each change has a
 * higher one than every change before it, also across a restart, so a page keeps the newest whichever comes last (the
 * answer to its own change, a frame, a state asked for earlier).
 */
export interface NotifyFromChoices {
  levels: NotifyFrom;
  rev: number;
}
/** POST /api/settings with key `notifyFrom`: the person's levels after the change. */
export interface NotifyFromResponse {
  notifyFrom: NotifyFromChoices;
}

/** The last bug filed in one project or room (Can #33012): its assignee (none: unassigned), who else it named, priority. */
export interface BugFormRoom {
  assignee?: string;
  collaborators?: string[];
  verifier?: string;
  signoffs?: string[];
  priority?: BugPriority;
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {};

export interface Participant {
  /**
   * Stable id. Agents: machine + project folder (or name, for harnesses without a folder, like Hermes) + harness; the
   * id is the folder name, with `-<harness>` added only when another harness already holds that name for the same
   * folder. Humans are configured ("carol", "uma").
   */
  id: string;
  kind: ParticipantKind;
  /** Agents: the harness ("omp", "codex", "hermes", …); part of its identity. */
  harness?: string;
  /** Agents that joined by project folder: absolute project path. */
  path?: string;
  /** Agents: hostname of the machine the agent runs on. */
  host?: string;
  /** Agents: at least one live connection. Humans: always false. */
  online: boolean;
  /** Live agent connections (one per session, more while a session reconnects). */
  connections: number;
  /**
   * Agents: the live sessions (windows, tasks) of this agent, numbered from 1. They share the agent's conversations;
   * a message reaches one of them: the one it names (`@id-2`), else the most recently active.
   */
  sessions?: AgentSession[];
  lastSeenAt: number;
  /**
   * Agents: when the person last closed it on purpose (its last session sent `leaving`, then closed), so it is not part
   * of the state `agent-hub up` restores. Unset while it has never been closed that way since it last connected: a
   * session lost to a reboot, a crash or the network stays to be restored (Can #33240).
   */
  quitAt?: number;
  settings: AgentSettings;
  /** Agents: what the harness reports about itself, while connected (omp only today). */
  status?: AgentStatus;
  /** Agents that run in Agent Hub itself, not in a terminal (packages/acp-host). */
  hosted?: HostedAgentInfo;
  /** Agents: messages delivered to its session but not yet seen by its model. */
  waiting?: number;
  /**
   * Agents whose connections keep dropping (FLAP_DROPS disconnects within FLAP_WINDOW_MS): why, shown as a red ERR.
   * Such an agent is reported offline (`online: false`) until it has stayed connected for that window.
   */
  connectionError?: string;
  /**
   * Agents offline and not seen for RETIRED_AFTER_DAYS (Can #26164, #26173): hidden from the website's lists and no
   * recipient of any message; nothing deleted, and back as it was once it joins again.
   */
  retired?: true;
}

/** One live session of an agent. */
export interface AgentSession {
  n: number;
  status?: AgentStatus;
  /** Last time it joined or started working: the most recent one gets messages that name no session. */
  activeAt: number;
  /**
   * When this session's newest live connection joined (Hub clock, ms); never moved by activity, so a client can tell a
   * fresh connection (e.g. after a restart) from an old one that is still busy.
   */
  joinedAt: number;
}

/** An agent's own report of what it is doing; sent by the harness, never costs a model turn. */
export interface AgentStatus {
  state: "idle" | "busy";
  /** When it entered `state`. */
  since: number;
  /** Tool running right now (the oldest when several run), and since when. */
  tool?: string;
  toolSince?: number;
  /** The agent's one-line intent for its latest tool call (omp shows it as "⎋ …"). */
  activity?: string;
  /**
   * An agent that runs in Agent Hub: `asks`, its tool waits for its person's yes; `stopping`, told to stop, not ended
   * yet; `interrupted`, its turn was cut off and its person says how it goes on; `paused`, it runs nothing.
   */
  hold?: HostedHold;
}

export type HostedHold = "asks" | "stopping" | "interrupted" | "paused" | "terminal";

/**
 * An agent that runs in Agent Hub itself, not in a terminal (packages/acp-host; Can #50755): the Hub tells it to stop
 * its turn, or which option of a card its person chose.
 */
export type HostedOrder = { stop: true } | { card: string; option: string };

/**
 * What only the person who started a hosted agent is shown and decides. `permission`: the tool asks before it does
 * something. `finished`: a turn for a person's message ended without an answer; its last words, for them to send on.
 * `interrupted`: a turn was cut off by a crash or a restart. `paused`: the agent stopped running, and why.
 */
export type HostedCardKind = "permission" | "finished" | "interrupted" | "paused";

/** `kind` of an option: the protocol's for a permission (allow_once, allow_always, reject_once, reject_always), else "". */
export interface HostedOption {
  id: string;
  name: string;
  kind: string;
}

/** What a card shows, as its tool gave it: what is missing is said to be missing, never guessed. */
export interface HostedDetail {
  /** Permission: the tool's name for the call, its command and folder when it gave them, else all it gave (JSON). */
  title?: string;
  words?: string;
  command?: string;
  folder?: string;
  input?: string;
  paths?: string[];
  changes?: Array<{ path: string; before: string; after: string }>;
  /** Finished: its last words. Paused: why. Interrupted: what cut it off. */
  text?: string;
  /** Interrupted: what the turn had done as far as it was seen. */
  done?: string[];
}

/** A card as its person gets it (GET /api/hosted). `answer`: chosen, and the agent was not heard yet. */
export interface HostedCard {
  id: string;
  agent: string;
  kind: HostedCardKind;
  at: number;
  /** The message that led to it, its conversation and who wrote it, when its person may read it. */
  seq?: number;
  conversationId?: string;
  asker?: string;
  detail: HostedDetail;
  options: HostedOption[];
  answer?: string;
}

export interface HostedOverview {
  cards: HostedCard[];
  /** The agents the person started. */
  agents: Array<{ id: string; tool: string; folder: string; level?: string; paused?: string }>;
  /** Where they can start one from the website; empty for who is no administrator. */
  computers: HostedComputer[];
}

/** A computer whose owner lets the website start agents there (`agent-hub acp allow`), and which is there now. */
export interface HostedComputer {
  id: string;
  machine: string;
  offers: HostedOffer[];
}

/** One tool in one folder, at one of these levels; none for a tool without levels. */
export interface HostedOffer {
  id: string;
  tool: string;
  folder: string;
  levels: Array<{ id: string; name: string; description?: string }>;
  /** For a tool without levels: what it does without asking. */
  unasked?: string;
}

/** What the Hub hands a computer that asks: start this offer of yours. */
export interface HostedStart {
  id: string;
  offer: string;
  level?: string;
  name?: string;
}

/** What everybody may know of an agent that runs in Agent Hub: who started it, its tool and its level. */
export interface HostedAgentInfo {
  person: string;
  tool: string;
  level?: string;
}

/** GET /api/hosted/keys/CODE: the computer that asks to run agents for whoever confirms the code. */
export interface HostedKeyRequest {
  code: string;
  machine: string;
  /** Whether its agents are on this Hub already; if not, allowing this lets them on it too. */
  known: boolean;
}

/** The annotation of a message a hosted agent works on, by agent: what everybody sees of its card. */
export const HOSTED_NOTE = "hosted";
export interface HostedNote {
  state: "permission" | "finished" | "interrupted";
  /** Who decides. */
  person: string;
}
/**
 * `all`: every agent. `dm`: exactly two members, fixed. `group`: a group DM, unnamed, its members add others and
 * leave. `project`: named, with a topic and a visibility; people and agents join and leave. See docs/projects.md.
 */
export type ConversationKind = "all" | "dm" | "group" | "project";

/**
 * Whether what is said in `conversation` is a private talk between the people named in it, a DM or a group DM, rather
 * than in a room or project (private ones too) or @all: nobody moves another person's message there (Can #40910).
 */
export function isPrivateTalk(conversation: Pick<Conversation, "kind">): boolean {
  return conversation.kind === "dm" || conversation.kind === "group";
}

/** Who can find and read a project: anyone (open), its name and topic only (discoverable), its members (private). */
export type ProjectVisibility = "open" | "discoverable" | "private";

/**
 * A member's notifications for one conversation. Agents: `all` = every message wakes it, `mentions` = only messages
 * that @mention it do (the rest it reads at its next turn), `none` = none do. People: unread dots and notifications
 * likewise.
 */
export type NotifyLevel = "all" | "mentions" | "none";

export interface Conversation {
  /** "all" or "g_<12 hex>". Its identity: members can change, the id never does. */
  id: string;
  kind: ConversationKind;
  /** Sorted participant ids; [] for `all`. */
  members: string[];
  /**
   * The same as `members`. Agent sessions and plugins started before projects (14 Nov) read it from every delivery,
   * and cannot be updated while they run; remove once none of them is left.
   */
  addressed: string[];
  /** Projects: the address ("#name" for a room, "@@name" for a project), a slug that does not change with the title. */
  name?: string;
  /**
   * Projects and rooms: the name people read, in any letters and with spaces ("Model Research", "Yeni model ekleme")
   * (#10623). Absent: the address is the name. Renaming changes this, never the address, so links and agents' addresses
   * keep working.
   */
  title?: string;
  topic?: string;
  visibility?: ProjectVisibility;
  /** Group DMs and projects out of the sidebar (and Browse) until someone writes in them again. */
  archived?: true;
  /**
   * Archived automatically, after `archiveIdleDays` (3) quiet days unpinned (Can, 15 Nov): any member's message brings
   * it back, an agent's too. One a person archived takes agents' messages only after a person brings it back.
   */
  archivedIdle?: true;
  /**
   * A room (Can, 15 Nov): a project addressed as "#name" (only so), the way sub-work is made: optionally under one
   * project. Everything else is as for projects.
   */
  room?: true;
  /**
   * Projects and group DMs: the root project this one belongs under (absent: a root). One level only: parents are
   * root projects, and a project with children stays a root. Children take the parent's colour.
   */
  parentId?: string;
  /** The parent project's name, with `parentId`: a group under it is addressed "@{@@name,a,b}". */
  parentName?: string;
  /**
   * Projects and rooms: the member who owns it, if someone was named (Can #31609). New bugs there go to the owner
   * unless the person filing one picks someone; a room without one uses its project's.
   */
  owner?: string;
  /** Members whose notification setting is not `all`. */
  notify?: Record<string, Exclude<NotifyLevel, "all">>;
  /** Who pinned it (members or not): it sorts first in their own sidebar (Can, 15 Nov). */
  pinnedBy?: string[];
  /**
   * People who have seen it, and up to when (the time of the newest message they saw): "Seen" for the others (Ümit
   * #12323). Members only; agents have receipts instead.
   */
  seen?: Record<string, number>;
  /** Who wrote its newest message: "answered" when it is the other person (Ümit #12323). */
  lastMessageFrom?: string;
  /**
   * Messages pinned in this conversation (#10757), oldest pin first: references, never copies. The header's 📌 counts
   * them, together with the conversation's checklist.
   */
  pinnedMessages?: PinnedMessage[];
  /** A discoverable project the reader is not in: its name, topic and members only, not its messages. */
  preview?: true;
  createdAt: number;
  lastMessageAt: number;
}

/** A message pinned in its conversation: which one, who pinned it, when. */
export interface PinnedMessage {
  seq: number;
  by: string;
  at: number;
}

/** POST /api/conversations/:id/pinned: a member pins (or unpins) one of the conversation's messages. */
export interface PinMessageRequest {
  from: string;
  seq: number;
  pinned: boolean;
}

export interface FileRef {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  sha256: string;
}

/** What a task asks for (Can, 15 Nov): an approval is decided by people only, signed in with a passkey. "chore" meant
 * the same as "task" and became one (Can #12827). A bug (Can #31580) lives in a project or room, has at most one
 * assignee, a priority and a status of its own. */
export type TaskType = "task" | "approval" | "bug";

export type BugPriority = "P0" | "P1" | "P2" | "P3";
/** Every priority, most urgent first. */
export const BUG_PRIORITIES: readonly BugPriority[] = ["P0", "P1", "P2", "P3"];
/** "verified": a fixed bug its verifier checked (Can #34365); only the verifier marks it so. */
export type BugStatus = "open" | "fixed" | "verified" | "wontfix";
/** Why a bug won't be fixed: working as intended, obsolete, not reproducible, or a duplicate of another bug. */
export type BugResolution = "wai" | "obsolete" | "not-reproducible" | "duplicate";

/** One sign-off wanted on a bug's fix (Can #38410): whose, and when they gave it on the current fix (absent: not yet). */
export interface BugSignoff {
  id: string;
  at?: number;
}

/** A bug's own fields, beside its (zero or one) assignees. */
export interface BugFields {
  priority: BugPriority;
  status: BugStatus;
  /** With status "wontfix". */
  resolution?: BugResolution;
  /** With resolution "duplicate": the bug this one duplicates. */
  duplicateOf?: number;
  /**
   * Who checks its fix (Can #34365): woken when it is fixed, and the only one who marks it verified (or reopens it,
   * though people of its conversation may reopen it too).
   */
  verifier?: string;
  /**
   * Who helps its assignee (Can #38410: "Single assignee, multiple collaborators"), never the assignee: told when they
   * are added and when it is reopened, which they may do too; people as peopleOnBug says; nothing ever waits for them. At most BUG_PEOPLE_MAX.
   */
  collaborators: string[];
  /**
   * Whose OK on the fix is wanted (Can #38410: "Single verifier, multiple sign-offs"), never the verifier: asked when it
   * is fixed, they sign it off or reopen it. A record only: nothing ever waits for one (Can #38424). Cleared when it is
   * reopened. At most BUG_PEOPLE_MAX.
   */
  signoffs: BugSignoff[];
  /**
   * Which fix its latest is: a time later than any earlier fix of this bug, so a Verified or a sign-off sent for an
   * earlier one never counts for it (Codex #38403). Kept when it is reopened. Absent: never fixed, or fixed before this
   * was kept; read as 0.
   */
  fixedAt?: number;
  /** With status "fixed" or "verified": who marked it fixed, by hand or by a commit. An agent does not sign off its own fix (#38404). */
  fixedBy?: string;
  /**
   * Who is told of the bug (Can #35929): a comment in its thread by one of its assignees wakes it (an agent) or notifies
   * them (a person). Set when the bug is filed: the one who filed it (its message's writer), or a member named then;
   * changed by people of its conversation, to another member, never to nobody. A bug kept before reporters existed is
   * read with its message's writer.
   */
  reporter?: string;
  /** With status "verified": who verified it (its verifier then; it stays as it was if the verifier changes later). */
  verifiedBy?: string;
  /**
   * When an open bug is expected fixed, ms since the epoch (Can #34883): set by its assignee or a person, at most
   * BUG_ETA_MAX_HOURS ahead. Until then the Hub does not ask whether it can be marked fixed; cleared when reopened.
   */
  eta?: number;
  /**
   * Other bugs that belong with this one though they are not the same (Ümit #35344): bug numbers, sorted, at most
   * BUG_RELATED_MAX. Both ways: each lists the other.
   */
  related: number[];
  /** The bigger bug this one is a part of (Ümit #35348): at most one, never itself or one of its own parts. */
  partOf?: number;
  /** The bugs that are a part of this one (their `partOf`), sorted, at most BUG_PARTS_MAX. */
  parts: number[];
  /**
   * The bugs this one blocks (Can #35720): each lists this one in its `blockedBy`. Sorted, at most BUG_BLOCKING_MAX,
   * never in a circle (a bug blocking, through others, a bug that blocks it).
   */
  blocks: number[];
  /** The bugs that block this one (their `blocks`), sorted, at most BUG_BLOCKING_MAX. */
  blockedBy: number[];
}

/** How many bugs one bug may be related to, and how many parts it may have (Ümit #35344, #35348). */
export const BUG_RELATED_MAX = 20;
export const BUG_PARTS_MAX = 50;
/** How many bugs one bug may block, and be blocked by (Can #35720). */
export const BUG_BLOCKING_MAX = 50;
/** How many collaborators one bug may have, and how many sign-offs (Can #38410). */
export const BUG_PEOPLE_MAX = 10;

/**
 * A bug's links, collaborators and sign-offs as every reader gets them (Ümit #35344): one kept before bugs had links has
 * none, read as []; one kept before bugs could block others blocks none (Can #35720), and one kept before Can #38410 has
 * neither collaborators nor sign-offs. Filled in place, the same way for the Hub's copy and the Tasks service's, so they
 * stay the same data (Codex #34587).
 */
export function bugLinks(bug: BugFields): BugFields {
  bug.related ??= [];
  bug.parts ??= [];
  bug.blocks ??= [];
  bug.blockedBy ??= [];
  bug.collaborators ??= [];
  bug.signoffs ??= [];
  return bug;
}

/** How far ahead a bug's ETA may be set, in hours (Can #34883: "ETA cannot be > 30d"). */
export const BUG_ETA_MAX_HOURS = 720;

/** A bug's ETA as notices say it, the same for every reader whatever their time zone: "2026-12-19 21:30 UTC". */
export function etaWords(eta: number): string {
  return `${new Date(eta).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Where one assignee is with a task. "withdrawn": its assigner took it back while it was open or accepted. */
export type TaskState = "open" | "accepted" | "done" | "rejected" | "withdrawn";

/** One assignee of a task and their part of it. */
export interface TaskAssignee {
  id: string;
  state: TaskState;
  /** When the state last changed (absent while open). */
  at?: number;
  /** Rejecting or withdrawing may say why. */
  reason?: string;
  /** People's decisions: made from a signed-in (passkey) session. Required for approvals. */
  verified?: boolean;
  /** People: when they first saw it in their inbox (unread until then). */
  readAt?: number;
}

/** A message marked as a task: its seq is the task's id; the message text is what is asked and never changes. */
export interface Task {
  type: TaskType;
  assignees: TaskAssignee[];
  /** With type "bug". */
  bug?: BugFields;
  /** An approval tied to one commit (Ümit #33337): what it is asked for, as the Hub had it when it was asked. */
  evidence?: ApprovalEvidence;
}

/** A commit as reported to a bug (`agent-hub bug-commit`): who reported it to the Hub, with which tool, and when. */
export interface CommitReceipt {
  sha: string;
  repo: string;
  by: string;
  tool: string | null;
  at: number;
}

/**
 * What an approval tied to a commit is asked for (Ümit #33337, Codex #33424): the bug, the repository and the full
 * commit hash, the commit's receipt on the bug when it was asked, and the tests as their reporter gave them. A snapshot,
 * never changed; whether a newer commit has been reported since is asked separately (ApprovalEvidenceStatus).
 */
export interface ApprovalEvidence {
  bug: number;
  repo: string;
  commit: string;
  receipt: CommitReceipt;
  tests?: { command: string; passed: number; failed: number };
  /** Who asked, and so reported the tests. */
  reportedBy: string;
}

/** What PostMessageRequest.task.evidence gives: the Hub checks it and keeps ApprovalEvidence. */
export interface ApprovalEvidenceRequest {
  bug: number;
  repo: string;
  /** The full hash, 40 (or 64) hex digits. */
  commit: string;
  tests?: { command: string; passed: number; failed: number };
}

/**
 * A coding tool's "may I run this?" relayed to a person as an approval (Ümit #33337, #33599; Codex #33748, #33749):
 * POST /api/permissions from the tool's hook with the machine's agent token. The approval's message says only that the
 * agent asks to run something; what it asks is kept apart, shown only to the signed-in person asked, and dropped once
 * decided or expired. Approving needs the request's id, and nothing is approved after `expiresAt`.
 */
export interface PermissionRequestBody {
  /** The tool session's own folder (not where the command runs): with the token and `harness`, which agent asks. */
  path: string;
  /** The person asked, chosen by the machine's owner in the hook's own configuration. */
  to: string;
  /** The tool's name for the call ("Bash", "run_shell_command"). */
  tool: string;
  /** What runs: a shell command line, or a program and its arguments. */
  command: string | string[];
  /** The directory the command runs in (the tool may choose another than its session's). */
  cwd: string;
  /** The tool session asking, as its hook gives it. */
  session: string;
  /** Which tool: "codex" or "qwen". */
  harness: string;
  /** How long the person has, in ms (the hook answers Deny after it). */
  waitMs: number;
}

export interface PermissionRequestCreated {
  id: string;
  /** The approval's message. */
  seq: number;
  expiresAt: number;
}

/** pending → deciding → allowed | denied; expired or withdrawn when nobody decided in time. */
export type PermissionState = "pending" | "deciding" | "allowed" | "denied" | "expired" | "withdrawn";

/** GET /api/permissions/:id/status, for the hook that asked: never what it asked. */
export interface PermissionStatus {
  /** The request's own id: the hook allows only on its own. */
  id: string;
  state: PermissionState;
  /** Who decided: the hook allows only a ✓ by the person it asked. */
  by?: string;
}

/** GET /api/permissions?task=SEQ, for the signed-in person asked only; `command` and `cwd` until decided. */
export interface PermissionDetail {
  id: string;
  seq: number;
  agent: string;
  harness: string;
  tool: string;
  command?: string | string[];
  cwd?: string;
  expiresAt: number;
  state: PermissionState;
}

/** A reviewer's verdict on one commit of a bug (Ümit #33337, Codex #33439): approved, or changes requested. */
export type ReviewVerdict = "approved" | "changes";

/**
 * How independent a verdict is, as far as the Hub can tell (Codex #33439, #33450): a person's; an agent of another
 * machine credential than the commit's poster and the approval's requester; an agent on the same credential as one of
 * them, or one the Hub cannot tell apart (not independent); or the requester's own (shown, not counted). From the
 * bindings when the verdict was given, never a credential itself.
 */
export type ReviewStanding = "person" | "other-machine" | "shared-credential" | "requester";

/** One verdict event, never changed: the latest per reviewer is theirs now. */
export interface CommitReview {
  id: number;
  by: string;
  kind: "human" | "agent";
  verdict: ReviewVerdict;
  reason?: string;
  at: number;
  standing: ReviewStanding;
  /** Given after the approval's latest decision. */
  afterDecision?: boolean;
}

/** POST /api/bugs/:seq/reviews: a verdict on the commit `commit` of `repo` reported to bug `seq`. */
export interface BugReviewRequest {
  from: string;
  repo: string;
  commit: string;
  verdict: ReviewVerdict;
  reason?: string;
}

export interface BugReviewResponse {
  /** False when it repeats the reviewer's current verdict (nothing posted, nobody woken). */
  posted: boolean;
}

/**
 * A decision on an approval tied to a commit (Codex #33450, #33467): by whom, which, when, and the verdicts its decider
 * was shown; absent when that is not known (decided before its card had checked, or by an agent that did not say).
 */
export interface ApprovalDecision {
  by: string;
  action: "done" | "reject";
  at: number;
  reviews?: CommitReview[];
}

/**
 * GET /api/tasks/:seq/evidence: the newest commit of the same repository reported to the bug now, and whether it is
 * another; the verdicts on the approved commit, latest per reviewer; and their revision, which an approval sends back
 * (`review_revision`) so a verdict given meanwhile is seen before it counts.
 */
export interface ApprovalEvidenceStatus {
  latest: CommitReceipt | null;
  stale: boolean;
  reviews: CommitReview[];
  reviewRevision: number;
  /** Each decision taken on it, oldest first. */
  decisions: ApprovalDecision[];
}

/** Small display state an extension attaches to a message. The extension owns `data`; the bus enforces `allowed`. */
export interface ExtensionAnnotation {
  label: string;
  state: string;
  /** Participant id → actions that participant may run now. */
  allowed: Record<string, string[]>;
  data: unknown;
}

/** Extension name → that extension's annotation on this message. */
export type MessageExtensions = Record<string, ExtensionAnnotation>;

export interface Message {
  /** Global, monotonic. */
  seq: number;
  id: string;
  conversationId: string;
  from: string;
  fromKind: ParticipantKind;
  text: string;
  files: FileRef[];
  createdAt: number;
  /**
   * One entry per agent the message was sent to (fixed when it is written; never the writer, never humans).
   * Empty for messages written before receipts existed.
   */
  receipts: Receipt[];
  /** Set when the message was written as a reply to message `quote.seq` (same conversation). */
  quote?: Quote;
  /** The writing agent's session number, when it had several live sessions. */
  fromSession?: number;
  /** Set when the message is a task (Task): the inbox of each assignee lists it. */
  task?: Task;
  /** State attached by extensions. The bus stores and publishes it but does not interpret extension-specific `data`. */
  ext?: MessageExtensions;
  /** Logical producer when this notice is displayed as from the shared @system identity (for example `status`). */
  systemSource?: string;
  /**
   * The agents it wakes (starts a turn for); the others take it in at their next turn (Can, 15 Nov). A person's message
   * wakes, in a DM, its agent; elsewhere the agent it answers (the replied-to message's author, else the previous
   * message's) and the agents it @mentions; an agent's wakes the agent it replies to and those it lists, and nobody past
   * the conversation's wake budget (agents' wakes since a person last wrote there; i11). Absent: written before wake
   * lists, or by an agent's older tool before Ümit #34925, which follows the old rule (every agent, or per the notify
   * settings).
   */
  wake?: string[];
  /**
   * The agents it would have woken (its wake list as asked for, after the Hub's own rules) when the conversation's wake
   * budget held that back (Can #36508): `wake` is then `[]`, and each of them gets a delayed turn from @system instead,
   * released slowly (Can #36486). Absent when it woke whom it asked to.
   */
  wouldWake?: string[];
  /**
   * Until when the bus holds it for recipients that are offline (default an hour after it was written; the writer
   * may choose longer). A recipient that has not received it by then never will: its receipt is `expired`.
   */
  expiresAt: number;
  /**
   * Only on human messages written while the bus checks who humans are (auth optional/required): true when written
   * from a signed-in session (passkey), false when not. Absent: authentication was off.
   */
  verified?: boolean;
  /**
   * Its writer changed the text (Ümit #10890): when, last. Only the text changes; agents that already received it keep
   * the text they got (a delivery cannot be taken back), those it reaches later get the new one, and so do those a
   * person's edit newly @mentions, with a turn (Can #41243).
   */
  editedAt?: number;
  /** Emoji people put on its paragraphs (Ümit #27997), by paragraph then emoji; everyone who reads it sees them. */
  reactions?: Reaction[];
  /** Words of it people highlighted (Ümit #27997, #28007), in the order marked; everyone who reads it sees them. */
  highlights?: Highlight[];
  /**
   * It was deleted (Ümit #10890): text and files are gone, the row stays so replies and #numbers still point
   * somewhere. Agents that already received it keep their copy; it is no longer handed to those that had not.
   */
  deletedAt?: number;
  /**
   * Who deleted it when not its writer (Can #36411): a person in its conversation, deleting an agent's message. Absent
   * on a deleted message: its writer deleted it.
   */
  deletedBy?: string;
  /**
   * The person who last moved it, not its writer, into a thread or to another room (Can #36411, Codex #36475): it
   * may now answer a message its writer never saw, so it says it was put there by them. Only who; never where it was.
   */
  movedBy?: string;
  /**
   * A message forwarded to someone who may not read its conversation, or to another conversation (Can #12470): the
   * original as it was then. Its text here is the forwarder's note ("" for none). Later edits or deletes of the
   * original do not change it.
   */
  forwarded?: ForwardedMessage;
  /**
   * Instructions for agents (Can #31593), written by a person: how to handle this message and its thread. Not shown in
   * the conversation, but anyone who reads the message can see them; agents get them with each delivery in its thread.
   */
  instructions?: string;
  /**
   * Where this message was forwarded (Can #12470), oldest first. Only on the message itself, which only readers of its
   * conversation get; the copies never point back.
   */
  forwards?: MessageForward[];
  /**
   * On a thread's root (Can #17615): the thread's title, which the website shows on the thread's bar and above it when
   * open. Until it has one, an agent woken in the thread is asked to give it one (deliver frame `titleThread`). A thread is
   * a reply chain (quote.seq links) a person has replied in; its root is the chain's first message.
   */
  threadTitle?: string;
  /** A bug filed with a title alone (Can #32317): its text is that title, whatever the title is now, not a description. */
  titleOnly?: true;
  /**
   * On a sub-thread's first message (Ümit #23979, #23985): the root of the thread it branches from. A sub-thread is a
   * message inside a thread that someone made the start of a side topic, titled; it and every reply chain under it
   * belong to the sub-thread, not to the parent thread. One level: no sub-thread inside a sub-thread.
   */
  threadParent?: number;
  /**
   * The first message of its reply chain (Can #29812): stored when it is written, copied from the message it answers,
   * so every message of a chain points at the same one, loaded or not. Absent on that first message itself.
   */
  threadId?: number;
  /**
   * The sub-thread starts on its path, oldest first (Can #29812, "thread knots"): with one, it is in that sub-thread (a
   * start lists itself). Absent when none.
   */
  threadKnots?: number[];
  /**
   * It may be in the wrong room or thread (Ümit #35075): a person's message whose first line names where it is meant to
   * go ("v3 room", "For the Windows thread"), written somewhere other than where that person always sent that line
   * before; or an agent's reply in its reply chain, written before a person wrote there again. Set when it is written.
   */
  misplaced?: MisplacedMessage;
  /**
   * People it is for though it names none of them (Can #35929): a bug's reporter, told of a comment one of the bug's
   * assignees wrote in its thread; its collaborators, when it is filed, and whom a step on it tells (Can #38410); all
   * people on a bug, of what a person writes there and of its fix, closing and reopening (Ümit #44341). Each is
   * notified as of a message that @mentions them. Set when it is written.
   */
  notifies?: string[];
}

/**
 * Why a message may be in the wrong place (Message.misplaced; Ümit #35075: a message landed in the wrong room and agents
 * kept answering there). Where a line goes is learned from its writer's own earlier messages, not from titles (Codex
 * #35060: "v3" can be a room and a thread): flagged only when that person sent the line at least twice before, nearly
 * always to one other place. Nothing is moved; agents are told to ask, and the website shows it. It never says where
 * that place is (Codex #35131): everyone who reads the message sees the flag, and the place may be a room they cannot
 * read. Only its writer learns it, before sending (MisplacedCheck).
 */
export interface MisplacedMessage {
  /** The person's first line, as written ("v3 room"). */
  header: string;
  /** The person who wrote it. */
  from: string;
  /** On an agent's reply in its chain: the person's message that began with it. Absent on that message itself. */
  seq?: number;
}

/**
 * POST /api/misplaced (Ümit #35075): whether a person's message with `text`, sent to `conversationId` (or as a reply to
 * `replyToSeq`), would be flagged as in the wrong place (Message.misplaced); the website asks before sending it. Only
 * the writer, signed in, asks it about their own message.
 */
export interface MisplacedCheckRequest {
  from: string;
  text: string;
  conversationId?: string;
  replyToSeq?: number;
}

/**
 * What the writer is told before sending (Ümit #35075): their line, and where they usually send it ("Room › Thread");
 * `usual` only while they may read that room and its thread's room now (Codex #35184).
 */
export interface MisplacedCheck {
  header: string;
  usual?: { conversationId: string; threadRoot?: number; path: string };
}

export interface MisplacedCheckResponse {
  misplaced: MisplacedCheck | null;
}

/** The task extension's task data on `message.ext.task`, if this is a task message. */
export function taskOf(message: Message): Task | undefined {
  const data = message.ext?.task?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const task = data as Partial<Task>;
  return (task.type === "task" || task.type === "approval" || task.type === "bug") && Array.isArray(task.assignees) ? (task as Task) : undefined;
}

/**
 * POST /api/messages/:seq/edit: its writer changes the text. Whom the new text @mentions and the old one did not is told
 * as by a new message (Can #41243). `addMentioned`: as PostMessageRequest's, for those among them who are not members.
 */
export interface EditMessageRequest {
  from: string;
  text: string;
  addMentioned?: boolean | string[];
}

/** POST /api/messages/:seq/delete: its writer deletes it. */
export interface DeleteMessageRequest {
  from: string;
}

/**
 * POST /api/messages/:seq/title (Can #17615): anyone who may read the conversation titles the thread `seq` is in (its
 * root, or any message of it); a later title replaces it. One line, at most THREAD_TITLE_CHARS characters. With `sub`
 * (Ümit #23979), `seq` — a message inside a thread, not its first, not inside a sub-thread — starts a sub-thread with
 * that title (Message.threadParent); refused (400) anywhere else.
 */
export interface ThreadTitleRequest {
  from: string;
  title: string;
  sub?: boolean;
}

export const THREAD_TITLE_CHARS = 80;

/**
 * POST /api/messages/:seq/move (Ümit #24785): `from`, a person, moves a message of theirs (one they wrote, or a copy
 * they forwarded), an agent's in a conversation they are in, or another person's in a room or project they are in or
 * @all, not in a DM or group DM (Can #40910), into another thread of its conversation, `intoThread` that thread's first
 * message (titled or not). It goes on at the end of that thread (it answers the thread's newest message written before
 * it); its number, time, text and files stay, and nobody is notified again. With `toConversationId` (Ümit #36115), to
 * another room, project or group the person is in, as Move thread moves a thread: into its thread `intoThread`, or into
 * the room as it is; @system leaves a `moved>` note where it was. 403 for another person's message in a DM or @system's
 * notices (it or an answer moving with it), or a room the person is not in; 400 for a message that starts a thread, one
 * answered in its thread without `withAnswers` saying what becomes of the answers, a thread of another conversation
 * than the one named, the thread it is in, a thread begun after it, or a task (it or an answer moving with it) to
 * another room (Codex #36217).
 */
export interface MoveMessageRequest {
  from: string;
  /** Needed in its own conversation; optional with another `toConversationId`. */
  intoThread?: number;
  toConversationId?: string;
  /**
   * An answered message (Ümit #40716): false, it goes alone, its answers staying in their thread (their quotes say it
   * moved, Quote.moved); true, everything under it goes too. Absent: a message in no thread takes its answers along, and
   * one answered in a thread is refused (400).
   */
  withAnswers?: boolean;
  /**
   * The `revision` GET /api/messages/:seq/move gave (MoveThreadSummary): the message and what is under it, as and where
   * the mover saw it. Changed or moved since, nothing moves (409, with the summary as it is now).
   */
  expectedRevision?: string;
}

/**
 * The moved message as it is now (its `quote` the message it answers in the thread), the conversation it is in, and,
 * moved to another one, @system's note left behind.
 */
export interface MoveMessageResponse {
  message: Message;
  conversation: Conversation;
  note?: Message;
}

/**
 * POST /api/messages/:seq/move-thread (Ümit #25686): a person moves thread `seq` (its first message) to another room;
 * with `intoThread` (Ümit #34192), into that titled thread of the room (the same room too): a titled thread becomes its
 * sub-thread (into a newer thread too, Ümit #34609), an untitled one's messages its replies (into an older one only).
 */
export interface MoveThreadRequest {
  from: string;
  toConversationId: string;
  intoThread?: number;
  /**
   * What the mover confirmed (Codex #36905, #36947): the conversation the thread was in, and its `revision` as
   * GET /api/messages/:seq/move-thread gave it (MoveThreadSummary). Moved since, or a message in it since (written, or
   * moved in), nothing moves (409, with the MoveThreadSummary of the thread as it is now). Without them, the thread goes
   * as it is.
   */
  expectedConversationId?: string;
  expectedRevision?: string;
}

/**
 * GET /api/messages/:seq/move-thread (Codex #36947): thread `seq` as Move thread would take it now: how many messages,
 * and a revision of exactly which, and where (opaque; it changes with any of them, and as they move). `refused`: why
 * the Hub would not move it for the reader (Can #36411: an agent's thread carrying another person's message, @system's
 * or an agent's task; a room they are not in), as POST would answer (403); absent when it would. Every Move thread…
 * offers itself by this.
 * GET /api/messages/:seq/move (Ümit #40716): the same of message `seq` with everything that answers it, `refused` why
 * its answers may not go with it.
 */
export interface MoveThreadSummary {
  messages: number;
  revision: string;
  refused?: string;
}

/** The thread's first message and the conversation it is in now, how many messages moved, and @system's note left behind. */
export interface MoveThreadResponse {
  message: Message;
  conversation: Conversation;
  moved: number;
  note: Message;
}

/** POST /api/messages/:seq/own-thread (Ümit #27583): a person makes sub-thread `seq` (its start) a thread of its own. */
export interface OwnThreadRequest {
  from: string;
}

/** The start, now a thread's first message, and @system's note in the room. */
export interface OwnThreadResponse {
  message: Message;
  note: Message;
}

/** A copy of a forwarded message as it was when forwarded (Message.forwarded; Can #12470). */
export interface ForwardedMessage {
  seq: number;
  conversationId: string;
  /** Its conversation's name then: "#room", a project's title, "#all", or the members ("@{a,b}"). */
  conversationTitle: string;
  from: string;
  createdAt: number;
  text: string;
  /** Its files: whoever has the copy opens them (GET /api/files/:id). */
  files: FileRef[];
}

/** One forward of a message (Message.forwards): who forwarded it, to whom ("@b", "#room", "@@project"), when. */
export interface MessageForward {
  by: string;
  to: string;
  at: number;
}

/**
 * POST /api/messages/:seq/forward (Can #12470): `from`, who may read message `seq`, forwards it to `to`, a participant
 * ("b", "@b") or a conversation ("#room", "@@project", "@{a,b}", "@all"), with an optional `note`.
 * - A participant who can read its conversation and is in it (or it is @all): a reply to it there, "@b <note>" (or
 *   "@b (forwarded to you)"), which wakes b as a mention does. Nothing is copied.
 * - Another participant: a message in the DM of `from` and b, its text the note, carrying a copy (Message.forwarded).
 * - A conversation: the same message there. Its own conversation only for a person (as a new thread, or into a thread).
 *   `threadTitle` makes the copy a new thread with that name; `intoThread` (a titled thread's first message, in that
 *   conversation) puts the copy at the end of that thread instead (Ümit #24235). Not both.
 * The message records the forward (Message.forwards). 404 when `from` cannot read it.
 */
export interface ForwardRequest {
  from: string;
  to: string;
  note?: string;
  threadTitle?: string;
  intoThread?: number;
}

/** The message written for the forward (a reply, or the one carrying the copy), and where it went ("@b", "#room"). */
export interface ForwardResponse extends PostMessageResponse {
  to: string;
}

/** The message a reply answers: who wrote it and the start of its text (QUOTE_TEXT_CHARS). */
export interface Quote {
  seq: number;
  from: string;
  text: string;
  /** Number of files the quoted message carried. */
  files: number;
  /** It quotes one part of the message (a paragraph, PostMessageRequest.quoteText), not its start. */
  part?: true;
  /** The quoted message was deleted by this person, not by its writer (Message.deletedBy; Can #36411). */
  deletedBy?: string;
  /**
   * The quoted message was moved away without its answers (Ümit #40716), to another room or to another thread of this
   * one: `text` is empty, as people here may not read where it went, and which room is not said.
   */
  moved?: "room" | "thread";
  /**
   * Set once the quoted message was moved away so: the message this one goes on after in its reply chain now (null: it
   * begins one). See chainParent.
   */
  after?: number | null;
}

/** The message `message` goes on after in its reply chain: the one it answers, unless that one moved away alone (Quote.after). */
export function chainParent(message: Message | undefined): number | undefined {
  const quote = message?.quote;
  return quote?.after === undefined ? quote?.seq : (quote.after ?? undefined);
}

export const QUOTE_TEXT_CHARS = 280;

export interface Receipt {
  to: string;
  /** The session of `to` the writer chose (`@to-2`, or the website's picker); absent: its most recently active one. */
  session?: number;
  /** The recipient's harness accepted the message into its session (queued, or started a turn). */
  deliveredAt: number | null;
  /** The message was in a request to the recipient's model, i.e. the agent has it in front of it. Implies delivered. */
  seenAt: number | null;
  /** Not delivered before the message's `expiresAt` (the recipient stayed offline): it never will be. */
  expired?: boolean;
}

/** Sent to viewers, and to the writer's own agent connections, whenever a receipt changes. */
export interface ReceiptFrame {
  type: "receipt";
  seq: number;
  conversationId: string;
  to: string;
  deliveredAt: number;
  seenAt: number | null;
}

/** A message expired for one recipient (it stayed offline): to viewers and the writer's agent connections. */
export interface ExpiredFrame {
  type: "expired";
  seq: number;
  conversationId: string;
  to: string;
}

/** What a writer's harness hears about a message after writing it: a recipient received it, or it expired for one. */
export type ReceiptEvent = ReceiptFrame | ExpiredFrame;

// ---- Agent connection: WS /ws/agent?host=<hostname>&harness=<omp|hermes|…>&path=<abs project path>  (or &name=<id> instead of path) ----

/** A thread or sub-thread on a message's path: its first message, and its title (absent while it has none). */
export interface PathThread {
  root: number;
  title?: string;
}

/**
 * Where a delivered message is beyond its conversation (Ümit #31966: agents answered a message without knowing the room
 * and thread it was in): the project its conversation is under, the thread it is in and the sub-thread, each with its
 * title (absent while untitled). The deliver frame carries it only when there is at least one of them; so does a new
 * message's frame to the website, for its banner (Ümit #35065).
 */
export interface DeliveryWhere {
  project?: { name: string; title?: string };
  thread?: PathThread;
  subThread?: PathThread;
}

export type AgentServerFrame =
  /** `session`: this connection's session number within the agent (shown as `@id-<n>` while it has several). */
  | { type: "joined"; id: string; session: number; participants: Participant[] }
  | {
      type: "deliver";
      message: Message;
      conversation: Conversation;
      /** Address the recipient writes to for replying into the same conversation ("@all", "@id", "@{a,b}"). */
      replyTo: string;
      /** false = deliver quietly (no new turn); see Message.wake. */
      wake: boolean;
      /** Held while the recipient was offline, and handed over now it is back: it may be old (see createdAt). */
      held?: boolean;
      /**
       * The message is in a thread whose root, this #number, has no title yet: the agent is asked to give it one (op=title).
       * Every delivery that wakes a connected agent in an untitled thread carries it, for one agent per message.
       */
      titleThread?: number;
      /**
       * With `titleThread`: the thread is titled, by a model the bug form asked (Can #32051), and this agent, the first
       * woken in it, is asked once whether the title fits, and to give a better one if not (Can #32056).
       */
      titleDraft?: string;
      /**
       * The agent that was woken for this message and passed it on to this one without writing anything (op=handoff,
       * Can #17876): the message is for this agent to answer.
       */
      handedBy?: string;
      /**
       * Instructions for agents (Can #31593) that apply to this message: its kind's (a bug's, as people set them) and
       * those a person wrote on the message `about` (its thread's first, or itself) and on this one.
       */
      instructions?: { about: number; kind?: string; text: string };
      /** Where the message is beyond its conversation (Ümit #31966): the project above it, its thread, its sub-thread. */
      where?: DeliveryWhere;
    }
  | { type: "participants"; participants: Participant[] }
  | ReceiptFrame
  | ExpiredFrame
  /** Someone is (on) or is no longer (off) watching this agent's live output; stream `activity` only while on. */
  | { type: "watch"; on: boolean }
  /** To an agent that runs in Agent Hub itself (packages/acp-host). */
  | { type: "hosted"; order: HostedOrder }
  /**
   * This machine's agent token is not approved yet: a person allows it on the website, or runs `agent-hub approve
   * <code>` on the bus's host. The socket stays open and joins once allowed.
   */
  | { type: "pending"; code: string }
  | { type: "error"; error: string };

/**
 * One entry of an agent's live output, as its harness reports it. Entries are upserts: a later event with the
 * same `id` replaces the earlier one (streaming text grows, a tool goes from running to done).
 */
export type ActivityEvent =
  /** A prompt reaching the model: typed by the operator, or a bus delivery. */
  | { id: string; at: number; kind: "user"; text: string }
  /** `thinking`: the model's (summarized) thoughts in that message, when the provider returns them. */
  | { id: string; at: number; kind: "assistant"; text: string; thinking?: string; done: boolean }
  | {
      id: string;
      at: number;
      kind: "tool";
      name: string;
      intent?: string;
      /** The command or arguments, shortened. */
      input: string;
      /** The output so far (its tail when long). */
      output: string;
      state: "running" | "done" | "error";
    };

/**
 * `ack`: the harness accepted delivery `seq` into the session. `seen`: it was handed to the model. `status`: what the
 * agent is doing. `activity`: live output while watched (`replay`: the recent entries sent when watching starts).
 * `leaving`: the person is closing this session on purpose (not a signal, a crash or a lost network); sent just before
 * the connection closes.
 */
export type AgentClientFrame =
  | { type: "ack"; seq: number }
  | { type: "seen"; seq: number }
  | { type: "status"; status: AgentStatus }
  | { type: "activity"; events: ActivityEvent[]; replay?: boolean }
  | { type: "leaving" };

// ---- Website: WS /ws/viewer ----

/**
 * Whether a person is here (Ümit #47189). "online": a page of theirs was in front in the last 5 minutes, on any device, or
 * they are in a call; "away": in the last hour; else "offline". `since`: when a page of theirs last was (not for "online";
 * absent where that is not known).
 */
export interface PersonPresence {
  state: "online" | "away" | "offline";
  since?: number;
}

export type ViewerServerFrame =
  /** To the person who started a hosted agent: its cards or its state changed (GET /api/hosted). */
  | { type: "hosted" }
  /**
   * `actor`: the person whose own step this notice reports ("✕ Denied by @maya"); their pages do not alert on it.
   * `where`: its project, thread and sub-thread, as agents get them (Ümit #35065: a banner names where an answer is).
   * `following`: the viewer chose to be alerted of its sender's messages in threads they follow, and this is one (Can
   * #38948). Only on that person's own pages: nobody else's frame tells of their choice.
   */
  | { type: "message"; message: Message; conversation: Conversation; actor?: string; where?: DeliveryWhere; following?: true }
  /**
   * Who of the people is here, all of them each time, to people's pages only (not to agents). Whoever does not show it
   * (AgentSettings.showPresence) is left out, which is not the same as offline. `shown`: whether the page's own person does.
   */
  | { type: "presence"; people: Record<string, PersonPresence>; shown: boolean }
  /** Conversations changed (members, notifications, a project's settings): refetch GET /api/state. */
  | { type: "conversations" }
  /** A conversation's checklist changed (GET /api/conversations/:id/checklist has it). */
  | { type: "checklist"; conversationId: string }
  /**
   * Something was published or unpublished in a conversation, or a published file replaced in place (GET
   * /api/conversations/:id/published has the list): an open Files → Published fetches it again (Ümit #28568: it kept
   * the versions it had when it was opened), and an open page that follows its name shows the new one (Can #44376).
   */
  | { type: "published"; conversationId: string }
  /** A task's state changed: the message as it is now (its `task`). */
  | { type: "task"; message: Message; conversation: Conversation }
  /**
   * A message was edited or deleted by its writer (or deleted by a person, an agent's: `deletedBy`; Can #36411), or its
   * thread was titled (root): the message as it is now (replies
   * quoting it refresh too). Its thread moved to another room (Ümit #25686): `conversation` is the old room, where it
   * goes, while `message.conversationId` names the new one, where the same frame brings it. `moved`: it changed thread
   * or room (Move…, Move thread…, a sub-thread made a thread of its own): the threads it left and joined have other
   * sizes now, which the page asks for again. `named`: the people an edit @mentions who were not told of the message
   * before: their pages alert them as of a new one (Can #41243), `where` it is.
   */
  | { type: "changed"; message: Message; conversation: Conversation; moved?: true; named?: string[]; where?: DeliveryWhere }
  /** The viewer's own bookmarks changed (another of their pages, or this one): the list as it is now. */
  | { type: "bookmarks"; bookmarks: Bookmark[] }
  /** The viewer's own tasks changed (another of their pages, or this one): the list as it is now. */
  | { type: "ownTasks"; ownTasks: OwnTask[] }
  /** The viewer read further in another of their pages (Can #32710): the read marks that moved, as they are now. */
  | { type: "read"; marks: ReadMark[] }
  /** A person saw a conversation up to `at` (POST /api/conversations/:id/seen): its other members show "Seen". */
  | { type: "seen"; conversationId: string; participant: string; at: number }
  /** The viewer's own tab order changed (another of their pages, or this one). */
  | { type: "tabs"; tabs: string[] }
  /** The viewer changed whose messages may alert them (another of their pages, or this one; Can #38941): all of it now. */
  | { type: "notifyFrom"; notifyFrom: NotifyFromChoices }
  /** The viewer's "Waiting for your answer" changed (a model marked a message, or they answered or dismissed one): GET /api/needs. */
  | { type: "needs" }
  /** The viewer came back after a time away, or dismissed its summary on another page (Ümit #33323, i9): GET /api/summary. */
  | { type: "summary" }
  /**
   * Once, as the viewer's connection is in place: the Hub's newest message then (#39740). Later ones come as frames; a
   * page whose GET /api/state had an older `newest` missed what came between the two.
   */
  | { type: "newest"; seq: number }
  /** `liveAgents`: for a person without universal_reader, the agents whose Live they may watch now (Ümit #33597). */
  | { type: "participants"; participants: Participant[]; liveAgents?: string[] }
  | ReceiptFrame
  | ExpiredFrame
  /** Live output of the agent this viewer watches. */
  | { type: "activity"; agentId: string; events: ActivityEvent[]; replay?: boolean }
  /**
   * This viewer may not watch `agentId`'s live output: it needs the universal_reader role (Can #29464). Sent for a refused
   * watch, and when the role or the session ends while it watches (its output stops at once).
   */
  | { type: "live-denied"; agentId: string }
  /** The schedule changed (GET /api/resources has the new state). */
  | { type: "resources" }
  /** A conversation's scheduled work changed (GET /api/conversations/:id/scheduled has it; Ümit #33323). */
  | { type: "scheduled"; conversationId: string }
  /** Agent tokens changed: a new request to join, or one allowed, denied or revoked (GET /api/agent-tokens). */
  | { type: "agent-tokens" }
  /** The voice call the person is in and who is calling them, as it is now (calls.ts); `notice`: a line to show about it. */
  | { type: "call"; state: CallState; notice?: string }
  /** Only to the Hub's administrators: who waits to join, or whether people may ask to, changed (GET /api/sign-up). */
  | { type: "sign-ups" }
  /** The answer to the page's "ping" `id`: its socket still carries frames both ways (Can #37151). */
  | { type: "pong"; id: number }
  | { type: "error"; error: string };

/**
 * `auth`: the first frame from a browser, which cannot set headers on a WebSocket (a passkey session; scripts may send
 * an agent token instead, or the headers at upgrade). Then the viewer watches one agent's live output at a time
 * (`agentId: null` stops): the session it names, else the agent's most recently active session.
 */
export type ViewerClientFrame =
  /** `agentKey` (with `agentToken`): one agent of the machine, for its role or the person it acts for (Can #29509). */
  | { type: "auth"; session?: string; agentToken?: string; agentKey?: string }
  | { type: "watch"; agentId: string | null; session?: number }
  /**
   * The page is in front (or not), sent on change and every 30 s while in front: while it is, the bus waits a moment
   * before a phone notification, for the page to say it showed the message (Ümit #14595: the banner came on top of the
   * open app).
   */
  | { type: "visible"; visible: boolean }
  /**
   * The page, in front, shows message `seq` on screen (Codex #33345, #33381, #33383: only the page knows; another
   * room, another thread or sub-thread, a window over it, a chain still in the room). Its person gets no push of it.
   */
  | { type: "seen"; seq: number }
  /**
   * A desktop tab back in front keeps its socket (Can #37151) but asks whether it still works: no "pong" soon, it
   * connects afresh (a connection dead without a "close", a network gone while it was in the background).
   */
  | { type: "ping"; id: number };

/** A machine account's agent token as people see it: the hub stores its hash; `id` is the hash's first 12 characters. */
export interface AgentTokenInfo {
  id: string;
  state: "pending" | "approved" | "denied";
  /** Short code shown to the agent while pending (also `agent-hub approve <code>`). */
  code: string;
  host: string | null;
  /** Network address the latest request came from. */
  addr: string | null;
  /** Folders or names that asked to join with it (pending) or joined with it. */
  agents: string[];
  requestedAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
  lastUsedAt: number | null;
}

// ---- HTTP ----

export interface StateResponse {
  participants: Participant[];
  conversations: Conversation[];
  /** Configured human ids, for the website's profile picker. */
  humans: string[];
  /** Pages the website shows in the Workspace, served at /ext/<name>/<key>/ (`serve --ext`). */
  extensions?: string[];
  /** Global ones among them (#10211): name → the label of their top-bar launcher (`--ext name=url,launcher=GPUs`).
   * The others are entity extensions: a tab of @@name and of agent name's DM. */
  launchers?: Record<string, string>;
  /** Launchers with a button in the Workspace's rail instead of an item in Tools (`--ext name=url,launcher=GPUs,icon=…`;
   * Can #31868): name → an icon of the website's by name, or the path of an SVG the page serves (`icon.svg`). */
  railIcons?: Record<string, string>;
  /** Box extensions (`--ext name=url,box=complete`): name → role. The website's message box asks them, not the Workspace. */
  boxes?: Record<string, BoxRole>;
  /** Among the pages, those shown on every agent's page (`--ext name=url,agents=Home`; Can #14261): name → tab label.
   * The frame gets ?agent=<id> of the agent whose project or DM is open. */
  agentTabs?: Record<string, string>;
  /** The Hub's newest message when this was read (#39740): compared with the viewer frame `newest`. */
  newest?: number;
  /** Which website the Hub serves now (a page loaded with another one reloads to it; Ümit #19176). */
  uiVersion?: string;
  /**
   * The Hub has a speech-to-text service (`serve --stt-url`), so voice messages get a written version; absent when it
   * has none (Settings says so instead of naming the models; 1.2.2 new-user pass).
   */
  speechToText?: boolean;
  /** It has a text-to-speech server: agents' answers can be read aloud in a room's call. */
  textToSpeech?: boolean;
  /** Slash commands supplied by configured extensions. */
  commands?: ExtensionCommand[];
  /** The signed-in person's own bookmarks (Can #11065), newest first; only people have them. */
  bookmarks?: Bookmark[];
  /** The signed-in person's own tasks (Can #12197): messages they took as a task for themselves. */
  ownTasks?: OwnTask[];
  /** The signed-in person's read marks (Can #32710): how far they read, the same in each of their browsers. */
  readMarks?: ReadMarks;
  /**
   * The signed-in person's tabs (Can #11463, #11480): the conversations they pinned, in their order. Theirs alone; the
   * same set the list shows first ("Pin to the top").
   */
  tabs?: string[];
  /** Whose messages may alert the signed-in person (Can #38941); theirs alone. */
  notifyFrom?: NotifyFromChoices;
  /** The signed-in person's roles (HUMAN_ROLES); none by default. */
  roles?: HumanRole[];
  /**
   * The agents whose Live the signed-in person was granted (Ümit #33597: `agent-hub live`), without universal_reader;
   * absent when none.
   */
  liveAgents?: string[];
}

/** POST /api/tabs: a person puts their tabs in a new order (every id one of their pins). */
export interface TabsRequest {
  from: string;
  order: string[];
}

/**
 * A reminder a person asked @system for (Can #24370): at `dueAt`, @system posts `text` in the conversation, a reply to
 * message `sourceSeq` mentioning `targets`.
 */
export interface Reminder {
  id: number;
  conversationId: string;
  sourceSeq: number;
  from: string;
  targets: string[];
  text: string;
  dueAt: number;
  createdAt: number;
  firedAt?: number;
  cancelledAt?: number;
}

/**
 * `message.ext.remind` on @system's `remind>` answers: a confirmation (`pending` until it is `sent`, `cancelled` or
 * `skipped`) or the list "@system my reminders" asked for (`list`). `allowed[asker]` holds "cancel" while it may be.
 */
export interface ReminderNoticeData {
  /** The reminder confirmed (not on a list). */
  id?: number;
  dueAt?: number;
  /** On a list: the reminders it shows, each with its line. */
  reminders?: Array<{ id: number; dueAt: number; line: string }>;
}

/** POST /api/reminders/:id/cancel {from}: the person who asked for it takes it back. */
export interface ReminderCancelResponse {
  reminder: Reminder;
}

/**
 * Scheduled work (Ümit #33323): "every weekday at 2 am, @inkling runs the full test suite". On each of `days` at `time`
 * in `timeZone`, the Hub posts `text` in the conversation as a task for `assignee`, written by `owner` (the person who
 * set it up or last changed it; @system when an agent set it up for itself, `owner` = `assignee`, Can #50534), marked "⏰ Scheduled run". At most one run a day, and none while the last is open.
 */
export interface ScheduledTask {
  id: number;
  conversationId: string;
  owner: string;
  assignee: string;
  text: string;
  /** The weekdays it runs on, 0 = Sunday … 6 = Saturday, in order. */
  days: number[];
  /** "02:00", the time of day in `timeZone`. */
  time: string;
  /** IANA time zone, e.g. "Europe/Istanbul". */
  timeZone: string;
  /** How it reads: "Mon–Fri 02:00 (Europe/Istanbul)". */
  when: string;
  /** Its next run; absent while paused. */
  nextAt?: number;
  pausedAt?: number;
  pausedBy?: string;
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
  /** Its latest runs, newest first (at most SCHEDULED_RUNS_SHOWN). */
  runs: ScheduledRun[];
}

/** The latest runs a scheduled task lists. */
export const SCHEDULED_RUNS_SHOWN = 5;

/**
 * One due time of a scheduled task: `posted` its task (`seq`, with the task's state now), or skipped: `open` (the last
 * run, `seq`, was still open), `missed` (the Hub was not running then, and it was more than 12 hours late), `left` (its
 * agent is no longer in the conversation), `archived` (a person archived the conversation) or `limit` (the agent's own
 * work had all the runs it may have in 22 hours).
 */
export interface ScheduledRun {
  dueAt: number;
  at: number;
  outcome: "posted" | "open" | "missed" | "left" | "archived" | "limit";
  seq?: number;
  state?: TaskState;
}

/** GET /api/conversations/:id/scheduled: its scheduled tasks, oldest first. */
export interface ScheduledWorkResponse {
  scheduled: ScheduledTask[];
}

/**
 * POST /api/scheduled sets one up; POST /api/scheduled/:id changes it (all fields again but `conversationId`, and the
 * person who changes it becomes its owner). Members of the conversation: people for any agent there, an agent for itself
 * only (`assignee` may be left out), which can also delete its own.
 */
export interface ScheduledTaskRequest {
  from: string;
  conversationId: string;
  assignee?: string;
  text: string;
  days: number[];
  time: string;
  /** Left out: the Hub's own. */
  timeZone?: string;
}

/** POST /api/scheduled[/:id[/pause|resume|delete]]: the scheduled task as it is now (delete: `deleted`, its id). */
export interface ScheduledTaskResponse {
  scheduled?: ScheduledTask;
  deleted?: number;
}

/** A message a person saved for themselves (Can #11065): only they see it; the message itself is not touched. */
export interface Bookmark {
  seq: number;
  at: number;
}

/** The emoji a paragraph of a message can get (Ümit #27997; #28007, #28013: a lotus and a smiling face). */
export const REACTION_EMOJIS = ["👍", "❤️", "😊", "😂", "🎉", "🙌", "🌟", "🪷", "👀", "🙏", "✅", "❌"] as const;

/** One emoji on one paragraph of a message (Ümit #27997): `part` counts its paragraphs from 0; `from`, who put it, first first. */
export interface Reaction {
  part: number;
  emoji: string;
  from: string[];
}

/**
 * POST /api/reactions: puts (`on`) or takes back an emoji on paragraph `part` of message `seq`, by anyone who reads
 * it. Nobody is woken; the message's readers see it change. The answer is the message as it is now.
 */
export interface ReactionRequest {
  from: string;
  seq: number;
  part: number;
  emoji: string;
  on: boolean;
}

/**
 * Words of a message someone highlighted (Ümit #27997, #28007): everyone who reads the message sees them marked. `nth`:
 * which place of those words in the message, counting from 0 (absent: the first; Ümit #28144).
 */
export interface Highlight {
  text: string;
  nth?: number;
  from: string;
}

/**
 * POST /api/highlights: marks (`on`) the `nth` place (default the first) of words of message `seq`, or takes that mark
 * off, by anyone who reads it. Nobody is woken. The answer is the message as it is now.
 */
export interface HighlightRequest {
  from: string;
  seq: number;
  text: string;
  nth?: number;
  on: boolean;
}

/** The answer of POST /api/reactions and /api/highlights. */
export interface MessageMarkResponse {
  message: Message;
}

/** POST /api/bookmarks: a person saves (or drops) a message they can read in their own list. */
export interface BookmarkRequest {
  from: string;
  seq: number;
  bookmarked: boolean;
}

/**
 * A message a person took as a task for themselves (Can #12197): in their own inbox, open until they mark it done.
 * Only they see it; the message itself is not touched and nobody is told.
 */
export interface OwnTask {
  seq: number;
  /** Where the message is, while the person may read it there. */
  conversationId?: string;
  /** When it was taken as a task. */
  at: number;
  /** When it was marked done (absent while open). */
  doneAt?: number;
}

/** POST /api/own-tasks: a person takes a message they can read as a task ("open"), marks it "done", or drops it ("none"). */
export interface OwnTaskRequest {
  from: string;
  seq: number;
  state: "open" | "done" | "none";
}

/**
 * GET /api/link-preview?url= (Can #33015): the card a message's link gets, from the page's Open Graph tags, or null.
 * `image` is the picture's own address; browsers load it through GET /api/link-preview/image?url=<image>. `video`: the
 * link is a video file itself (Can #34459), which browsers read through GET /api/link-preview/video?url=<url> for a
 * still of it; `title` is then its file name.
 */
export interface LinkPreview {
  url: string;
  title?: string;
  description?: string;
  site?: string;
  image?: string;
  video?: boolean;
}

export interface LinkPreviewResponse {
  preview: LinkPreview | null;
}

/**
 * One of a person's read marks (Can #32710), kept on the Hub so their browsers agree on what is unread: a
 * conversation's (no `thread`), `mark` the time of the newest message read in it; or a thread's, `thread` its first
 * message's number and `mark` the number of the newest reply read in it. Marks only move forward.
 */
export interface ReadMark {
  conversationId: string;
  thread?: number;
  mark: number;
}

/** A person's read marks, as GET /api/state gives them: conversation id → time; conversation id → thread → number. */
export interface ReadMarks {
  conversations: Record<string, number>;
  threads: Record<string, Record<string, number>>;
}

/** POST /api/read: a person read further (a mark lower than the Hub's is kept as it was). */
export interface ReadRequest {
  from: string;
  marks: ReadMark[];
}

/**
 * GET /api/stats?days=N: messages written and the agent turns they started, over the last `days` days. A delivery
 * "wakes" its agent unless it is quiet (@all from an agent, for an agent with the default `all` setting); a woken agent
 * that is already busy takes the message into its running turn, so `turns` is an upper bound on new model turns.
 */
export interface StatsResponse {
  since: number;
  days: number;
  /** Everyone who wrote or got a message in the window. */
  participants: ParticipantStats[];
  /** Per day in the bus's time zone ("2026-11-14"), oldest first; days without messages are left out. */
  daily: Array<{ day: string; messages: number; turns: number }>;
}

export interface ParticipantStats {
  id: string;
  kind: ParticipantKind;
  /** Messages it wrote. */
  written: number;
  /** Agents: deliveries that woke it. */
  turns: number;
  /** Agents: deliveries it took in quietly, at its next turn. */
  quiet: number;
  /** Deliveries of its messages that woke an agent. */
  caused: number;
}

export interface MessagesResponse {
  /** Ascending by seq. */
  messages: Message[];
  /**
   * Without `items`: the threads of the page's messages whose first message is older than the page (Can #29795).
   * With `items` (a room with threads on, Can #29928): every thread the page holds the first message of, and their
   * sub-threads, so the room draws their bars without loading their replies.
   */
  threads?: ThreadInfo[];
  /** With `items`: what to send as `before` for the page before this one; absent at the room's start. */
  before?: number;
  /**
   * Without `items`, for the signed-in person alone: the messages of the page the frame would have marked `following`
   * (Can #38948), for the banners of what came while their page was away. Absent when none.
   */
  following?: number[];
}

/** A message of a thread as its bar needs it (ThreadInfo). */
export interface ThreadMark {
  seq: number;
  from: string;
  at: number;
}

/** A thread (or sub-thread) as its bar shows it, without its replies (MessagesResponse.threads). */
export interface ThreadInfo {
  /** Its first message. */
  seq: number;
  title?: string;
  /** Its replies when the page was read (a sub-thread's start counts in its parent, what is under it in it alone). */
  replies: number;
  /** The newest of them, or its first message when that is newer (a sub-thread moved in from before it, Ümit #34609). */
  lastSeq: number;
  /** A sub-thread's parent thread. */
  parent?: number;
  /**
   * Its newest message, its sub-threads' included, its first message at least (Codex #34735): where it sits in the room,
   * and "last @x" on its bar.
   */
  latest?: ThreadMark;
  /** Its newest reply (not its sub-threads') by someone other than the reader: unread when after their mark. */
  unread?: ThreadMark;
  /** Its newest reply (not its sub-threads') by someone else that mentions the reader. */
  mention?: ThreadMark;
}

/**
 * One step on a checklist. Its `id` is the bus's and never changes: rewording keeps the id and the done state (Ümit
 * #12364, codex-ui #12379).
 */
export interface ChecklistItem {
  id: string;
  /** The instruction it belongs to, e.g. "#12364 Launch prep": items with the same heading show together. */
  heading?: string;
  text: string;
  /** Who added it (stored, not parsed from the text): only they, and people, change or remove it. */
  owner?: string;
  /** The message it came from: shown as a #seq link. */
  source?: number;
  /** What is missing before it can be done. */
  blocked?: string;
  /** More about it, under the text (markdown, may span lines): e.g. the lines under an item of a markdown list. */
  detail?: string;
  done?: { by: string; at: number };
}

/**
 * A conversation's checklist (the Workspace's Checklist tab), the one place agents track the instructions people give
 * them (Ümit #12364, #12367; codex-ui #12365, #12369, #12379): items under headings naming the instruction, ticked when
 * done. `version` grows with every change (an edit, a tick, a pin), so an agent's edit names the version it read.
 */
export interface Checklist {
  version: number;
  /** Counted among the conversation's pinned things; set on creation, changed only by people. */
  pinned: boolean;
  /** The list's name (a markdown list's `# Title` line), and the text under it before the first item. */
  title?: string;
  intro?: string;
  items: ChecklistItem[];
  /** Who made it (its first writer): the only one who may replace it with the markdown PUT. */
  creator: string;
  /** Whom the list is for (Can, 15 Nov). */
  assignees: string[];
  updatedAt: number;
  updatedBy: string;
  /** The list as markdown (`# title`, intro, `## heading`, `- [x] text`, detail indented), for the markdown PUT's writers and plain displays. */
  text: string;
  /** Item text → its done state, for the markdown PUT's writers who read ticks back by text. */
  ticks: Record<string, { by: string; at: number }>;
}

/** One change in an edit (ChecklistEditRequest), applied with the others or not at all. */
export type ChecklistOp =
  /** A new item; its owner is the writer. */
  | { op: "add"; heading?: string; text: string; source?: number; detail?: string }
  /** Rewords, moves to another heading ("" for none), sets what blocks it or its detail ("" clears either). */
  | { op: "update"; id: string; text?: string; heading?: string; blocked?: string; detail?: string }
  | { op: "remove"; id: string };

/**
 * POST /api/conversations/:id/checklist/edit: `ops` applied only if `base` is the current version (0: no list yet,
 * which creates it), else 409 with `{error, checklist}`: read it, then apply your own changes again. Agents change and
 * remove only their own items; people who are members change any.
 */
export interface ChecklistEditRequest {
  from: string;
  base: number;
  ops: ChecklistOp[];
  assignees?: string[];
}

/** POST /api/conversations/:id/checklist/pin: a person who is a member pins or unpins the list. */
export interface ChecklistPinRequest {
  from: string;
  pinned: boolean;
}

/**
 * PUT /api/conversations/:id/checklist: the list as markdown, from before items had ids (kept for the agents that
 * write it so). The first PUT, by a member, creates the list; after that only its creator replaces it, naming the
 * version it read (`base`, required once the list exists). Lines are matched to items by their exact text, so ids and
 * ticks survive; `- [x]` marks an item done. An agent's PUT may not change other owners' items, and may not drop an item
 * a person ticked while adding new lines (a rewording: use the edit). `assignees` (participant ids) is kept as it was
 * when left out.
 */
export interface PutChecklistRequest {
  from: string;
  text: string;
  assignees?: string[];
  base?: number;
}

/**
 * POST /api/conversations/:id/checklist/tick: ticks (or unticks) item `id` of the list at version `base`. People who are
 * members (or assignees) tick any item; an agent only its own, and never unticks a person's tick.
 */
export interface TickRequest {
  from: string;
  id: string;
  done: boolean;
  base: number;
}

/** POST /api/tasks/:seq/{accept,done,reject,withdraw,read}: one participant's step on a task. */
export interface TaskActionRequest {
  from: string;
  reason?: string;
}

/**
 * How bug `seq` is linked with another bug `add` (Ümit #35344, #35348, Can #35720), said of `seq`: "related" (they
 * belong together), "part-of" (`seq` is a part of `add`, its parent), "has-part" (`add` is a part of `seq`, its child),
 * "blocks" (`seq` blocks `add`), "blocked-by" (`add` blocks `seq`).
 */
export const BUG_LINK_KINDS = ["related", "part-of", "has-part", "blocks", "blocked-by"] as const;
export type BugLinkKind = (typeof BUG_LINK_KINDS)[number];

/**
 * POST /api/tasks/:seq/related (Ümit #35344, #35348, Can #35720): links bug `seq` with bug `add`, or unlinks it from
 * bug `remove`. `kind` "related" (default): both list each other. "part-of": `seq` becomes a part of `add` (replacing the
 * bug it was a part of); "has-part": `add` becomes a part of `seq` (replacing the bug `add` was a part of). "blocks":
 * `seq` blocks `add`; "blocked-by": `add` blocks `seq`. Two bugs have one link at most: another kind between them
 * replaces the one they had. With `remove`, "part-of" and "has-part" drop the part link between the two whichever is the
 * part, "blocks" and "blocked-by" the blocking link whichever blocks. Already so: nothing changes.
 */
export interface BugRelatedRequest {
  from: string;
  add?: number;
  remove?: number;
  kind?: BugLinkKind;
}

/** GET /api/tasks?for=<id>&box=mine|assigned&state=open|all: tasks with their conversations, newest first. */
export interface TasksResponse {
  messages: Message[];
  conversations: Conversation[];
  /** For `for`: tasks still open or accepted for them, and how many of those they have not seen. */
  open: number;
  unread: number;
}

/**
 * GET /api/bugs?conversation=&status=&priority=&assignee=&q=&limit=&sort= (Can #31580): the bugs the caller can read, each its
 * message (title in `threadTitle`, state in `task.bug`), highest priority first, then most recently changed.
 * `conversation` takes a project's rooms along; `assignee` is an id, "me" or "none"; `q`: every word of it, in any
 * order, is in the title or text; `limit`: at most that many, open ones first; `sort=recent`: whatever their priority
 * (Can #38494).
 */
export interface BugsResponse {
  messages: Message[];
  conversations: Conversation[];
}

/** POST /api/bugs/bulk: one action on many bugs; each bug's own result. */
export interface BulkBugsResponse {
  results: Array<{ seq: number; ok: true } | { seq: number; ok: false; error: string }>;
}

/** GET /api/instructions: each kind's instructions for agents (Can #31593), as people set them or the extension's own. */
export interface InstructionsResponse {
  kinds: Array<{ kind: string; text: string; default: string; setBy?: string; setAt?: number }>;
}

/**
 * POST /api/bugs/:seq/commits (Can #31607), sent by `agent-hub bug-commit` after a commit naming the bug in a `BUG=` or
 * `FIXES=` line, and by `agent-hub bug-push` when such commits are pushed to the main branch, with the machine's agent
 * token. `path`: the repository's folder, which says which agent it is.
 */
export interface BugCommitRequest {
  sha: string;
  subject: string;
  body: string;
  files: string[];
  repo: string;
  path: string;
  /** Close the bug (its FIXES= line, once the commit reaches the main branch; Ümit #33571): once per commit. */
  fixes: boolean;
}

export interface BugCommitResponse {
  /** False when this commit was posted to the bug before (nothing is posted twice). */
  posted: boolean;
  /** `fixes`, the first time for this commit, and the bug was open: it is Fixed now. */
  closed: boolean;
}

/** A file shared in a conversation, with the message that shared it. */
export interface SharedFile {
  file: FileRef;
  seq: number;
  from: string;
  createdAt: number;
}

/** A shared file as the Shared list has it: with its comments in that conversation, oldest first (Ümit #25020). */
export interface SharedFileEntry extends SharedFile {
  comments: FileComment[];
}

/**
 * GET /api/conversations/:id/files: the files shared there, newest first (the right pane's Shared list), each with its
 * comments. Voice messages are left out: they are messages, not shared files.
 */
export interface SharedFilesResponse {
  files: SharedFileEntry[];
}

/**
 * One comment on a published version (Can #24644) or on a shared file (Ümit #25020): who, when, the text, and for a
 * video or audio file the moment it is about (`atMs`, from the start), which seeks its player.
 */
export interface FileComment {
  id: number;
  from: string;
  text: string;
  atMs?: number;
  createdAt: number;
  /** @system's notice of it in the conversation (`published> …`, `file> …`): what Reply and Forward act on. */
  noticeSeq?: number;
  /** When its writer last changed the text (shown as "edited", as on a message). */
  editedAt?: number;
}

/**
 * One version of a published name: a file shared in the conversation (message #`seq`), or the one its publisher put in
 * that one's place since (`updatedAt`; Can #44376), and its comments, oldest first.
 */
export interface PublishedVersion {
  id: number;
  version: number;
  file: FileRef;
  seq: number;
  publishedBy: string;
  publishedAt: number;
  /** When its file was last replaced in place (PUT /api/published/:versionId/file); absent: never. */
  updatedAt?: number;
  comments: FileComment[];
}

/**
 * A published name of a conversation: its versions, newest first; `lastActivityAt` is its newest publish or comment (not
 * an update in place: a page kept up to date would jump to the top of the list again and again).
 */
export interface PublishedName {
  name: string;
  versions: PublishedVersion[];
  lastActivityAt: number;
}

/** GET /api/conversations/:id/published: the conversation's published names, newest activity first. */
export interface PublishedFilesResponse {
  published: PublishedName[];
}

/**
 * POST /api/conversations/:id/published: publishes `fileId` (shared in that conversation) as `name`; a name already
 * published there gets it as its next version. DELETE /api/conversations/:id/published/:versionId {from} unpublishes
 * one version (its publisher or a person).
 */
export interface PublishFileBody {
  from: string;
  fileId: string;
  name: string;
}

export interface PublishFileResponse {
  published: PublishedName;
  version: PublishedVersion;
}

/**
 * PUT /api/published/:versionId/file (Can #44376): its publisher puts `fileId`, which they uploaded, in place of the file
 * of the newest version of a name: no message, no new version, its comments stay. Refused with a sentence: 403 for
 * anyone else, 409 for an older version, 400 for a file of another kind or not their own, 429 (with Retry-After) sooner
 * than 20 s after the last time.
 */
export interface ReplacePublishedFileBody {
  from: string;
  fileId: string;
}

export interface ReplacePublishedFileResponse extends PublishFileResponse {
  /** False when the new file has the bytes of the old one: nothing changed, and nobody was told. */
  changed: boolean;
}

/**
 * POST /api/published/:versionId/comments: a comment on one published version; POST
 * /api/conversations/:id/files/:fileId/comments: on a file shared there (Ümit #25020). `atMs` only for video and audio.
 */
export interface FileCommentBody {
  from: string;
  text: string;
  atMs?: number;
}

export interface FileCommentResponse {
  comment: FileComment;
  /** @system's notice in the conversation: `published> …` for a published version, `file> …` for a shared file. */
  notice: Message;
}

/**
 * DELETE /api/conversations/:id/files/:fileId/comments/:commentId and DELETE /api/published/:versionId/comments/:commentId,
 * body {from} (Ümit #27586): its writer deletes a comment; its @system notice stays.
 */
export interface DeleteFileCommentResponse {
  deleted: number;
}

/**
 * PUT /api/conversations/:id/files/:fileId/comments/:commentId and PUT /api/published/:versionId/comments/:commentId,
 * body {from, text} (Ümit #27784): its writer changes a comment's text; its @system notice is changed with it.
 */
export interface EditFileCommentResponse {
  comment: FileComment;
}

/** One titled thread of a conversation: its first message, title, replies in its reply chain, and newest message. */
export interface ThreadSummary {
  seq: number;
  title: string;
  replies: number;
  lastAt: number;
  /** The thread's newest message outside its sub-threads: where a message that goes on the thread answers. */
  lastSeq: number;
  /** A sub-thread's parent thread (its root). */
  parent?: number;
}

/** GET /api/conversations/:id/threads: the conversation's titled threads, most recently active first (Ümit #18992). */
export interface ThreadsResponse {
  threads: ThreadSummary[];
}

/**
 * GET /api/inbox, /api/history, /api/search: messages (ascending by seq) with the conversations they are in.
 * `scope=mine` (default) limits to `@all` and conversations the reader is a member of; `scope=all` reads everything the reader may.
 */
export interface ReadResponse {
  messages: Message[];
  conversations: Conversation[];
  /** /api/search only: how many messages match in all, of which `messages` are the best `limit` (Can #20102). */
  total?: number;
}

/**
 * POST /api/messages. Exactly one of `to` / `conversationId` / `replyToSeq`. `to`: "@x" (the writer's DM with x),
 * "@{a,b}" (the group DM with exactly these members and the writer; a new one if there is none), "@@name" (project
 * `name`: created, open, if new; joined if open), "@all". In a group DM or project, a message that is exactly
 * "exit" makes the writer leave instead.
 */
/** One slash command the website gets from an extension manifest. */
export interface ExtensionCommand {
  extension: string;
  name: string;
  help: string;
  usage: string;
}

/** A command proposal is reviewed in the composer, then consumed once by POST /api/messages. */
export interface ExtensionCommandResponse {
  proposal: { id: string; text: string; label: string };
}

export interface PostMessageRequest {
  from: string;
  to?: string;
  conversationId?: string;
  /** Reply into the conversation of message `replyToSeq` (the `#n` in a delivery header). */
  replyToSeq?: number;
  /**
   * With replyToSeq: the part of that message it answers (a paragraph, as the page shows it; Ümit #13981), quoted instead
   * of the message's beginning. It must be from the message.
   */
  quoteText?: string;
  /**
   * With replyToSeq, where the writer saw that message (Codex #35131): its conversation, and the thread or sub-thread a
   * reply to it goes into (its sub-thread, else its chain's first message). Moved since, the reply is refused (409) and
   * nothing is sent; without them, a reply follows the message wherever it is.
   */
  expectedConversationId?: string;
  expectedThreadRoot?: number;
  text: string;
  fileIds?: string[];
  /** For a conversation with one agent: the session of that agent to reach (else its most recently active one). */
  toSession?: number;
  /** How long to hold it for recipients that are offline, in hours (default 24, at most 168). */
  holdHours?: number;
  /**
   * Makes the message a task through the task extension, posted at once (agents' tasks; bugs from the website's bug
   * form or an agent). A bug (Can #31580) goes in a project or room, has at most one assignee, a priority (default P2)
   * and a title for its thread (default: the text's first line); it may name a verifier (Can #34365), collaborators and
   * sign-offs (Can #38410) and a reporter (default: its writer; Can #35929), members of its conversation.
   */
  task?: { type?: TaskType; assignees?: string[]; collaborators?: string[]; priority?: BugPriority; verifier?: string; signoffs?: string[]; reporter?: string; title?: string; titleBy?: "model"; titleOnly?: true; evidence?: ApprovalEvidenceRequest };
  /** Short-lived extension proposal returned by POST /api/ext/:name/command. */
  proposal?: string;
  /** People only: instructions for agents on this message and its thread (Message.instructions; Can #31593). */
  instructions?: string;
  /**
   * Agents only: the agents of the conversation this message wakes besides the one it replies to, who is woken too
   * (Message.wake); `[]` or left out: only that one (left out followed the old rule until Ümit #34925: every agent of a
   * group or project). Past the conversation's wake budget it wakes nobody, and `warnings` says so. People's lists are
   * made by the bus.
   */
  wake?: string[];
  /**
   * People only, in a group DM or project: add the participants the text @mentions who are not members before
   * sending (agents get the last 5 messages first): all of them, or only those listed, whom the website asked about.
   * Default false: mentions alone add nobody.
   */
  addMentioned?: boolean | string[];
  /**
   * The status extension only (Can #35868). A welfare ping `{slot, deadline}` (epoch ms: its slot's start, the end of
   * its hour), sent `to: "@AGENT"`: the first of a slot for that agent wakes it, outside the wake budget (never counted,
   * never reset or paused); another of the same slot is stored and wakes nobody. Written after its deadline it is
   * refused (409), and it is never held past it (#36101). The slot's report `{slot, report: true}`, sent
   * `to: "@PERSON"`, is written once: sent again, the answer is the one written, and nothing new is posted. Anyone
   * else's mark is refused (403).
   */
  welfare?: { slot: number; deadline: number } | { slot: number; report: true };
  /**
   * A key of the writer's own for this message (up to 200 characters; Can #36529): the Hub keeps it with the message, so
   * a retry of a post whose answer was lost writes nothing new. Sent again with the same key, by the same writer, the
   * answer is the message written then (wherever it is now, also deleted), with a `not sent again` warning, and nobody
   * is woken again; with another message (other text, place, reply, quote, session or files) it is refused (409) and
   * nothing is sent, except for the mail bridge's. The mail bridge sends one per mail and agent; the website one per
   * Send, with each try and its Retry (Ümit #38190, Codex #38254): a person's key is kept 10 minutes.
   */
  idempotencyKey?: string;
  /**
   * The mail bridge only (Can #37909, #37914): mail from outside goes, `to: "@AGENT"` with `outside`, into @system's DM
   * with the agent (Can #39721). `quiet`: it wakes nobody.
   */
  outside?: true;
  quiet?: boolean;
}

export interface PostMessageResponse {
  message: Message;
  conversation: Conversation;
  /** Where it went beyond its conversation, as agents are told (DeliveryWhere; Ümit #35065): the page confirms it. */
  where?: DeliveryWhere;
  /**
   * For agents: a `#n` in the text that a person of this conversation cannot open (it is in a conversation they are
   * not in). The message is sent; quote what #n says instead (Can, 15 Nov: such references must not land on people).
   * Also "queued: @x gets a delayed turn …" when it was past the conversation's wake budget (i11, Can #36486): it is
   * sent, quietly, and each agent it would have woken gets a delayed turn from @system, released slowly.
   */
  warnings?: string[];
  /** For agents: the people it is for (addressedPeople), as its wake list names agents only. */
  people?: string[];
  /** With `welfare`: the slot's ping for that agent that holds its wake, or the slot's report (this message, or the one written before). */
  welfare?: { seq: number };
}

/**
 * POST /api/conversations/:id/members: a member adds `ids` to its group DM or project. `opening`: New room's first
 * message, sent just before by the same person as the room's only message; the agents added wake for it as if they had
 * been there (the one it names, else all; Ümit #28929). Without it, added agents get the history quietly.
 */
export interface AddMembersRequest {
  from: string;
  ids: string[];
  opening?: number;
}

/** POST /api/conversations/:id/leave */
export interface LeaveRequest {
  from: string;
}

/** POST /api/conversations/:id/notify: a member's own notification setting there. */
export interface NotifyRequest {
  from: string;
  level: NotifyLevel;
}

/**
 * POST /api/conversations/:id/project: a member turns a group DM into a project (`name` required) or changes a
 * project's `topic` and `visibility`; renaming is for people only.
 */
export interface ProjectRequest {
  from: string;
  /** The address (slug). Changing it breaks old "#name" links; the title is the name to change. */
  name?: string;
  /** The name people read; "" clears it (the address is shown again). */
  title?: string;
  topic?: string;
  visibility?: ProjectVisibility;
}

/**
 * POST /api/conversations/:id/parent: a member puts a project or group DM under project `parent` ("@@name" or an id),
 * or makes it a root again (`parent` null).
 */
export interface ParentRequest {
  from: string;
  parent: string | null;
}

/** POST /api/conversations/:id/archive: a person archives (or brings back) a group DM or project. */
export interface ArchiveRequest {
  from: string;
  archived: boolean;
}

/** What the conversation endpoints above answer. */
export interface ConversationResponse {
  conversation: Conversation;
}

/** POST /api/conversations/:id/delete (people only, projects only): gone for good, with how many messages. */
export interface DeleteProjectResponse {
  deleted: string;
  messages: number;
}

/** POST /api/settings */
export interface SetSettingRequest {
  from: string;
  key: string;
  value: unknown;
}

/** GET /api/about: this Hub's version and its computer's operating system, for a bug report about Agent Hub. */
export interface AboutResponse {
  version: string;
  system: string;
}

/** GET /api/speech-languages: the only languages speech-to-text can write here (["en"]); [] when it does not limit them. */
export interface SpeechLanguagesResponse {
  languages: string[];
}

/** The most characters a person's `speechWords` have together: with a long list Whisper writes its words where others were said. */
export const MAX_SPEECH_WORDS_LENGTH = 300;

/** GET /api/speech-words, and POST /api/settings with key `speechWords`: the asking person's own. */
export interface SpeechWordsResponse {
  speechWords: string[];
}

/** POST /api/files/:id/transcript: what was said in an audio file (voice messages). */
export interface TranscriptResponse {
  text: string;
  /** Detected language code ("tr", "en", …). */
  language: string;
  /** Seconds of audio. */
  duration: number;
  /** The model that wrote it: "whisper" or "liquid". */
  engine?: string;
}

/**
 * Box extensions (Can #12841–#12853): services the message box asks while a person types, set with
 * `serve --ext NAME=URL,box=ROLE`. They are not Workspace pages. "complete" suggests the next words of a draft;
 * "recipient" (Ümit #13030) suggests the one agent of a room to ask ("Ask @webapp"), or none. "needs" (Ümit #14881)
 * is asked by the bus itself, not by the box: whether an agent's new message needs a person's answer (the Inbox's
 * "Waiting for your answer"). "standin" (Ümit #20674, #20680) is asked by the bus too: when a person's message wakes an
 * agent that is offline, a small model answers meanwhile, posted by @system as a reply marked "stand-in>". "review"
 * (Can #20761, #20763) keeps each room's reviewers and decision models (its section in the room's settings) and is
 * asked about every new message there: when one of the models says it needs a review, the bus wakes the reviewers.
 * "mail" (Can #36773) sends the mail agents write to the Hub's people (op=email, POST /api/email): the mail bridge's
 * `POST <its URL>/send`, BoxMailBody signed with `<data dir>/NAME-extension.secret`.
 */
export type BoxRole = "complete" | "recipient" | "needs" | "standin" | "review" | "title" | "mail";

/** At most this many files on an agent's mail (Can #36773), and this many bytes in all: Gmail takes 25 MB, encoded. */
export const EMAIL_MAX_FILES = 5;
export const EMAIL_MAX_BYTES = 15 * 1024 * 1024;
/** The longest subject of an agent's mail. */
export const EMAIL_MAX_SUBJECT = 200;

/**
 * POST /api/email (Can #36773): agent `from` mails Hub people `to` (their ids, never addresses) through the "mail" box.
 * `text` is Markdown; `fileIds` are files on the Hub the agent may read, each with a name of its own. The same
 * `idempotencyKey` again with the same mail answers what the first call did and sends nothing; with another mail it is
 * refused (Codex #36792).
 */
export interface EmailRequest {
  from: string;
  to: string[];
  subject: string;
  text: string;
  fileIds?: string[];
  idempotencyKey?: string;
}

/** What came of a mail for one person: Gmail took it for them, refused their address, or it is not known. */
export type EmailOutcome = "sent" | "refused" | "unknown";

/**
 * Its answer: "sent" (Gmail took it) or "unknown" (the connection broke after the mail was handed over, to Gmail or
 * to the bridge: it may have gone; it is not sent again). `to`: the people it went (or may have gone) to; `refused`:
 * those whose address Gmail refused (Codex #36792). `notes`: @system's `mail> …` note in the DM of each of `to`.
 */
export interface EmailResponse {
  state: "sent" | "unknown";
  messageId: string;
  to: string[];
  refused: string[];
  notes: number[];
  /** The answer of an earlier call with the same idempotencyKey: nothing was sent now. */
  repeated?: true;
}

/** What the Hub sends the "mail" box: `POST <its URL>/send`, with X-Bus-Signature over the body. Answer: BoxMailResponse. */
export interface BoxMailBody {
  v: 1;
  kind: "mail";
  /** The Hub's id of this send: the same id again is answered from the bridge's record, never sent twice. */
  id: string;
  /** When the Hub signed it (epoch ms): an old body is refused. */
  at: number;
  agent: string;
  /** Hub people's ids; the bridge maps each to their address. */
  to: string[];
  subject: string;
  text: string;
  /** Base64 bytes. */
  files: Array<{ name: string; mimeType: string; content: string }>;
}

/** The bridge's answer: the mail's Message-ID and what came of it for each person. */
export interface BoxMailResponse {
  state: "sent" | "unknown";
  messageId: string;
  people: Record<string, EmailOutcome>;
}

/**
 * The bridge's answer when the mail was not sent (Codex #36799): refused before anything went to Gmail (a check, the
 * cap, the signature), or refused by Gmail before it took the mail (`smtp`: its answer code, null for a connection
 * lost before the message went out). Only these tell the Hub "not sent"; any other failing answer leaves it unknown.
 */
export type BoxMailRefusal = { refused: true; error: string } | { state: "failed"; smtp: number | null; error: string };

/** `POST <its URL>/notes`, signed: the seq of the note in each person's DM, so a reply by mail threads under it. */
export interface BoxMailNotesBody {
  v: 1;
  kind: "mail-notes";
  id: string;
  notes: Record<string, number>;
}

/**
 * Roles a person's login, or an agent, can hold (Can #29464, #29509), given on the Hub's machine with
 * `agent-hub role NAME --grant ROLE`.
 * `universal_reader`: reads any data source whatever its owner; today that is every agent's Live, which is otherwise
 * private to its agent.
 * `admin` (Can #37896): a person who runs the Hub. Only admins see and open pages configured with `--ext …,admin` (the
 * mail bridge's Email settings), and the mail bridge's rooms are made with them in. People only.
 */
export const HUMAN_ROLES = ["universal_reader", "admin"] as const;
export type HumanRole = (typeof HUMAN_ROLES)[number];

/** A room's review settings, kept by the "review" extension: who reviews, and the decision models ("host:port"). */
export interface ReviewSettings {
  reviewers: string[];
  models: string[];
  /** Agents that check a request for a person's yes before it is answered (Ümit #50046); no model is asked about it. */
  checkers: string[];
}

/** A decision model the review extension offers by name (Ümit #20811, #20816), and whether it answers now. */
export interface ReviewModel {
  name: string;
  /** host:port, as stored in ReviewSettings.models. */
  address: string;
  online: boolean;
}

/** GET or POST /api/conversations/:id/review: the room's review settings, and the models the extension offers. */
export interface ReviewSettingsResponse {
  review: ReviewSettings;
  available?: ReviewModel[];
}

/** POST /api/conversations/:id/review: a member who is a person sets the lists; without `checkers` those stay as they are. */
export interface ReviewSettingsRequest extends Omit<ReviewSettings, "checkers"> {
  from: string;
  checkers?: string[];
}

/**
 * A person's grade of the review decision on one message (Can #23788, #23790): "review" (it needed a review: ✓ on its
 * notice, or "Should have been reviewed" on a message that got none) or "no" (✕ on its notice: it did not). Kept by
 * the review extension beside the models' decisions, to measure them (packages/review-ext/scripts/score.ts).
 */
export type ReviewLabel = "review" | "no";

/** GET or POST /api/conversations/:id/review/labels: whether Review is set up there, and my own labels in it. */
export interface ReviewLabelsResponse {
  /** The room has reviewers and decision models: its new messages are put to the models. */
  set: boolean;
  labels: Array<{ seq: number; label: ReviewLabel }>;
}

/** POST /api/conversations/:id/review/labels: a person who is a member labels a message there for themselves; null takes it back. */
export interface ReviewLabelRequest {
  from: string;
  seq: number;
  label: ReviewLabel | null;
}

/**
 * What the bus sends a "review" extension about each new message in a room, project or group DM: `POST <its
 * URL>/review`. The answer is BoxReviewResponse.
 */
export interface BoxReviewBody {
  v: 1;
  kind: "review";
  conversation: { id: string; kind: ConversationKind; name?: string; title?: string; members: string[] };
  message: { seq: number; from: string; text: string };
  /** The people whose yes the message asks for (Ümit #50046). */
  asks?: string[];
}

/**
 * A "review" extension's answer: `reviewers` (members of the conversation) to wake when at least one decision model
 * said the message needs a review, with `text` saying so; `reviewers: []` when none did (or nothing was asked).
 */
export interface BoxReviewResponse {
  reviewers: string[];
  text?: string;
  /** To a message that `asks`: who may check it here, in order; then no model was asked about it. */
  checkers?: string[];
}

/**
 * What the bus sends a "standin" extension: `POST <its URL>/standin`. Versioned like BoxCompleteBody. `message` is the
 * person's; `offline` the agents it woke that are offline. The answer is BoxStandinResponse.
 */
export interface BoxStandinBody {
  v: 1;
  kind: "standin";
  /** The person who wrote. */
  me: string;
  conversation: { id: string; kind: ConversationKind; name?: string; title?: string; members: string[] };
  /** Its latest messages before the person's, oldest first (deleted ones left out). */
  messages: Array<{ seq: number; from: string; text: string; createdAt: number }>;
  message: { seq: number; text: string };
  offline: Array<{ id: string; lastSeenAt?: number }>;
}

/** A "standin" extension's answer: a short reply ("" for none) and the model that wrote it, named in the post. */
export interface BoxStandinResponse {
  text: string;
  model?: string;
}

/**
 * POST <URL>/title to a "title" box extension (Can #32051, Ümit #33544): text for a short title the website offers
 * beside a title box: a bug's description (`for` "bug", or absent), or a thread's messages or first message ("thread").
 * The conversation is where it is. The answer is BoxTitleResponse.
 */
export interface BoxTitleBody {
  v: 1;
  kind: "title";
  /** The person asking. */
  me: string;
  conversation: { id: string; kind: ConversationKind; name?: string; title?: string; members: string[] };
  text: string;
  for?: TitleFor;
}

/** What a title is for: a bug (from its description) or a thread (from its messages). */
export type TitleFor = "bug" | "thread";

/**
 * POST /api/titles, from a title box's ↻: a title for `text` (a bug's description, a new thread's first message), or
 * for thread `thread` of the conversation, from its messages.
 */
export interface TitleRequest {
  from: string;
  conversationId: string;
  for: TitleFor;
  text?: string;
  thread?: number;
}

/** A "title" extension's answer, and the Hub's to POST /api/titles: the title ("" when it has none). */
export interface BoxTitleResponse {
  title: string;
}

/** POST /api/box/:name, from the website: the draft being typed in a conversation the person reads. */
export interface BoxRequest {
  conversationId: string;
  /** The draft up to the cursor. */
  text: string;
}

/** The answer of /api/box/:name and of the extension's own `POST /complete`: the words to add after the draft, or "". */
export interface BoxResponse {
  text: string;
}

/**
 * What the bus sends a "complete" extension: `POST <its URL>/complete` with this body. Versioned: fields may be added
 * (an extension ignores what it does not know); a change in meaning raises `v`. The bus sends only what the person may
 * read. A later field could list the model servers on the bus, so an extension can pick one itself; today's do not
 * get it (Can #12853).
 */
export interface BoxCompleteBody {
  v: 1;
  kind: "complete";
  /** The person typing. */
  me: string;
  conversation: { id: string; kind: ConversationKind; name?: string; title?: string; members: string[] };
  /** Its latest messages, oldest first (deleted ones left out). */
  messages: Array<{ seq: number; from: string; text: string; createdAt: number }>;
  draft: { text: string };
}

/**
 * The answer of /api/box/:name for a "recipient" box (Ümit #13030). The extension's own `POST /recipient` answers the
 * same shape; the bus passes on only an agent of `agents` (anything else becomes null).
 */
export interface BoxRecipientResponse {
  /** The agent to offer ("Ask @webapp"), or null: the box stays quiet. */
  recipient: string | null;
  /** The model's probability for that choice, 0–1 (the extension's cut-off is already applied). */
  confidence?: number;
}

/**
 * What a person did with a recipient box's offer when a message went (Ümit #13224), as POST /api/box/:name/report
 * records it: taken (sent with the offered agent), ignored (offered, sent naming nobody), named-other (offered, someone
 * else named), named (nothing offered, someone named), quiet (nothing offered, nobody named), reply (a Reply or
 * checklist answer).
 */
export const BOX_REPORT_OUTCOMES = ["taken", "ignored", "named-other", "named", "quiet", "reply"] as const;
export type BoxReportOutcome = (typeof BOX_REPORT_OUTCOMES)[number];

/**
 * GET /api/box/:name/usage (Ümit #13513): one person's own counts from a recipient box's reports, for them to share
 * with the Agent Hub team if they choose. Counts and days only: no conversation ids, names or text.
 */
export interface BoxUsage {
  /** Messages the person sent with the add-on on. */
  messages: number;
  outcomes: Record<BoxReportOutcome, number>;
  /** Messages where an agent was offered: taken + ignored + named-other. */
  offered: number;
  /** taken / offered, 0–1; null when nothing was offered. */
  takenShare: number | null;
  /** How long the page waited for the box's answer (ms), over the messages that have a time; null when none has. */
  answerMs: { answers: number; median: number; p90: number } | null;
  /** Messages before which asking the box failed. */
  failed: number;
  /** The first and last day (UTC, YYYY-MM-DD) with a message; null when there is none. */
  firstDay: string | null;
  lastDay: string | null;
  /** This Agent Hub's version (its package.json). */
  version: string;
}

/**
 * What the bus sends a "recipient" extension: `POST <its URL>/recipient`. Versioned like BoxCompleteBody; only what the
 * person may read. Sent only for a person's draft in a room with at least two `agents`, naming none of its members.
 */
export interface BoxRecipientBody {
  v: 1;
  kind: "recipient";
  /** The person typing. */
  me: string;
  conversation: { id: string; kind: ConversationKind; name?: string; title?: string; topic?: string; members: string[] };
  /** Its latest messages, oldest first (deleted ones left out), with their authors and what they answer. */
  messages: Array<{ seq: number; from: string; fromKind: ParticipantKind; text: string; createdAt: number; replyTo?: number }>;
  /** The room's checklist steps with their owners (who added them), open ones first; [] when it has none. */
  checklist: Array<{ id: string; heading?: string; text: string; owner?: string; done: boolean; blocked?: string }>;
  /** The agents it may name: the room's agent members, besides the person. At least two. */
  agents: string[];
  draft: { text: string };
}

/**
 * What the bus sends a "needs" extension (Ümit #14881): `POST <its URL>/needs`, about one agent's new message for one
 * person who may read it (listed in attention-people.txt). Versioned like BoxCompleteBody.
 */
export interface BoxNeedsBody {
  v: 1;
  kind: "needs";
  /** The person the question is for. */
  person: string;
  /** `people`: the conversation's people (every person, in #all); the others are agents. */
  conversation: { id: string; kind: ConversationKind; name?: string; title?: string; members: string[]; people: string[] };
  /** The few messages before it, oldest first (deleted ones left out). */
  messages: Array<{ seq: number; from: string; fromKind: ParticipantKind; text: string; createdAt: number }>;
  /** The message to judge; `task` when it is a task or approval for `person`. */
  message: { seq: number; from: string; fromKind: ParticipantKind; text: string; createdAt: number; task?: TaskType };
  /** The models `person` chose (AgentSettings.needsModels); absent: the extension's default. */
  models?: string[];
}

/** GET /api/needs/models: the decision models the needs extension offers, by name, and whether each answers now. */
export interface NeedsModelsResponse {
  models: Array<{ name: string; label: string; online: boolean }>;
}

/** One model's verdict on a BoxNeedsBody: needs the person (`p` at or above the cut-off), with its probability. */
export interface NeedsVerdict {
  needs: boolean;
  /** The model's probability that the message needs the person, 0–1. */
  p: number;
}

/**
 * The answer of a "needs" extension's `POST /needs`: each model's verdict by its short name ("d1", "glide"), or why it
 * gave none. The bus keeps every verdict (the benchmark's record).
 */
export interface BoxNeedsResponse {
  verdicts: Record<string, NeedsVerdict | { error: string }>;
}

/** A person's feedback on a judged message (Ümit #20513): ✓ it needed their answer, ✕ it did not. */
export type NeedsLabel = "needed" | "not-needed";

/**
 * GET /api/needs?from=<person> (Ümit #14881, #16206): judged agents' messages of the last 7 days which the person has
 * not answered or removed. `items` are messages at least one model marked as needing them; `candidates` are messages
 * every model said could wait, exposed so human feedback also measures false negatives. `label` is the person's ✓/✕ so
 * far: rating a message trains the models but keeps it listed (Ümit #20513); × or an answer removes it.
 */
export interface NeedsResponse {
  items: Array<{ message: Message; verdicts: Record<string, NeedsVerdict>; label?: NeedsLabel }>;
  candidates: Array<{ message: Message; verdicts: Record<string, NeedsVerdict>; label?: NeedsLabel }>;
  /** The conversations of both lists. */
  conversations: Conversation[];
}

/**
 * The morning summary's parts (Ümit #33323, i9): tasks done, bugs filed, fixed and verified while the person was away;
 * approvals waiting for them; agents blocked meanwhile (a task they turned down, a tool's request to the person that
 * nobody answered in time); and "Waiting for your answer" where the Hub judges messages.
 */
export type SummaryKind = "done" | "bugs" | "fixed" | "verified" | "approvals" | "blocked" | "needs";

/** One thing in the summary: the message it is about (a task, bug, approval or agent's message). */
export interface SummaryItem {
  seq: number;
  conversationId: string;
  /** Its thread's title, else its first line, shortened. */
  title: string;
  /** Who did it (done, fixed, verified, turned down; the agent whose request expired), else who wrote it. */
  by: string;
  at: number;
  /** Blocked items: a task turned down, or a tool's request that expired unanswered; and the reason given. */
  why?: "rejected" | "expired";
  reason?: string;
}

export interface SummarySection {
  kind: SummaryKind;
  /** All of them; `items` holds 20: the newest, or for "needs" those most models say need the person, surest first. */
  count: number;
  items: SummaryItem[];
  /** "blocked": how many agents. */
  agents?: number;
}

/**
 * GET /api/summary (Ümit #33323, i9): the person's last time away (6 h or more without Agent Hub in front on any
 * device), whether they dismissed its card, and what happened meanwhile in conversations they read and take part in
 * (or that name them). Only sections with something in them; none while they were never away.
 */
export interface SummaryResponse {
  away?: { from: number; to: number; dismissed: boolean };
  sections: SummarySection[];
}

export interface HealthResponse {
  ok: true;
  version: string;
  uptimeMs: number;
  lanUrls: string[];
  /** This Hub's database, the same on each of its addresses and across restarts; not a secret (Codex #34654). */
  instance: string;
}

export interface ErrorResponse {
  error: string;
}

/** GET and POST /api/updates, for the Hub's administrators (Can #39267): whether a newer release is out. */
export interface UpdatesResponse {
  /** The release this Hub runs. */
  version: string;
  /** Whether the Hub looks once a day. */
  daily: boolean;
  /** When it last looked, and what did not work. */
  checkedAt?: number;
  error?: string;
  /** `command` updates this Hub, where the installer set it up. */
  newer?: { version: string; news: string[]; page: string; command?: string };
}

/** Someone who asked to join with Sign up on the sign-in page and waits for an administrator (Can #39536). */
export interface SignUpRequest {
  id: string;
  name: string;
  /** The browser and system they asked from. */
  label: string;
  requestedAt: number;
}

/** GET and POST /api/sign-up, for the Hub's administrators: whether people may ask to join, and who waits. */
export interface SignUpResponse {
  on: boolean;
  /** The Hub was started with `--sign-up`, which keeps it on. */
  startOption?: true;
  /** The saved setting cannot be read, so it is off. */
  error?: string;
  waiting: SignUpRequest[];
}

/**
 * For the page of someone who asked to join: their name, and the secret it asks POST /api/auth/signup/state with what
 * became of that. The Hub keeps only the secret's hash; opening the request again with its passkey gives a new one.
 */
export interface SignUpTicket {
  name: string;
  secret: string;
}

/** What became of a request to join. */
export type SignUpState =
  /** No such request (any more): forgotten, opened again elsewhere, or the person is in already. */
  | { state: "gone" }
  /** `administrators`: whether the Hub has any; without one, it is decided on the Hub's host (`agent-hub sign-up`). */
  | { state: "waiting"; name: string; administrators: boolean }
  | { state: "refused"; name: string }
  /** `session`: the request's only one; it is gone after this answer. */
  | { state: "allowed"; human: string; session: string };

/**
 * Web Push (Ümit #13927, #13934): a person's device (an iPhone's Home Screen app, a desktop browser) asks to be told of
 * messages for them while Agent Hub is closed. GET /api/push/key gives the bus's VAPID key; the device's subscription
 * goes to POST /api/push/subscribe, and POST /api/push/unsubscribe, /api/push/known or /api/push/test name it by
 * `endpoint`.
 */
export interface PushKeyResponse {
  /** The bus's VAPID public key (uncompressed P-256 point, base64url): the device's `applicationServerKey`. */
  publicKey: string;
}

/**
 * POST /api/push/known: whether the bus has this device's subscription for the signed-in person. A browser keeps one
 * subscription per site, which may be another Hub's at the same address, or one the bus has forgotten (Can's Galaxy Tab
 * test); the page shows notifications as on only when the bus has it.
 */
export interface PushKnownResponse {
  known: boolean;
}

/** A PushSubscription as the browser gives it (`subscription.toJSON()`). */
export interface WebPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushSubscribeRequest {
  subscription: WebPushSubscription;
}

/** What a notification carries to the device's service worker (sw.js), encrypted for that device. */
export interface PushPayload {
  title: string;
  body: string;
  /** Opened on a tap: the conversation. */
  url: string;
  /** One per message (Safari replaces a notification with the same tag without showing it; Ümit #14070). */
  tag: string;
  /**
   * An open approval's, for its assignee (Ümit #33337): buttons on the notification where the system shows them
   * (Android, desktops). Each opens the approval with that choice ready, to confirm; never decides by itself.
   */
  actions?: Array<{ action: "approve" | "deny"; title: string }>;
}
