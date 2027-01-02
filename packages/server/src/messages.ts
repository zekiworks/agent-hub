// Writing messages (recipients, holding for offline agents, replies that quote, the @resources notices) and the
// website's message reads: conversation pages and a message with its receipts.
import {
  addressedPeople,
  ALL_CONVERSATION_ID,
  chainParent,
  conversationLabel,
  isJsonObject,
  mentionedIds,
  CALL_SYSTEM_SOURCE,
  isPrivateTalk,
  isSpokenLine,
  MAIL_SYSTEM_SOURCE,
  MAX_TEXT_LENGTH,
  MOVED_SYSTEM_SOURCE,
  THREAD_SYSTEM_SOURCE,
  RESOURCES_AGENT_ID,
  REACTION_EMOJIS,
  RETIRED_AFTER_DAYS,
  SYSTEM_AGENT_ID,
  SYSTEM_SOURCE_AGENT_IDS,
  titledLabel,
  type Bookmark,
  type CallRoom,
  type OwnTask,
  type ReadMark,
  type Conversation,
  type DeliveryWhere,
  type FileRef,
  type ForwardedMessage,
  type ForwardResponse,
  type Message,
  type MessagesResponse,
  type ThreadInfo,
  type MoveMessageResponse,
  type MoveThreadResponse,
  type MoveThreadSummary,
  type OwnThreadResponse,
  type MisplacedCheckResponse,
  type ThreadsResponse,
  type PostMessageResponse,
  type Receipt,
  THREAD_TITLE_CHARS,
  UNANSWERED_NOTICES,
  type Task,
} from "@agent-bus/protocol";
import { createHash } from "node:crypto";
import { holdersOf } from "./auth";
import type { BusContext } from "./context";
import { addMembers, bringBack, canRead, canSee, checkedProjectName, leave, mayRead, mayWrite, type Reader } from "./conversations";
import { DEFAULT_HOLD_MS, GENERATED_TITLE_BY, type ParticipantRecord } from "./db";
import { mayReadFile } from "./files";
import { HttpError, readJsonObject } from "./http";
import { inheritedMisplaced, misplacedCheck, misplacedFlag, placeFor } from "./misplaced";
import { systemCommand } from "./reminders";
import { heldWarning, noticeHeld, owe, spendWakes, type Spent } from "./wake-budget";

/** Instructions for agents (a message's or a kind's; Can #31593) stay short: each comes with every delivery in a thread. */
export const MAX_INSTRUCTIONS = 1000;
/** The longest a writer may have a message held for offline recipients. */
const MAX_HOLD_HOURS = 168;
/** @resources notices are held a day: a holder offline for hours still needs to hear that its hold expired. */
export const NOTICE_HOLD_MS = 24 * 3600_000;
/** How often one message is handed on (op=handoff) at most (i11; Ümit #34925): enough to find its agent, not a loop. */
const MAX_HANDOFFS = 2;
/** The longest idempotencyKey (Can #36529): the mail bridge's are "mail:<mailbox>:<Gmail message id>:<agent>". */
const MAX_IDEMPOTENCY_KEY = 200;
/** How long a person's idempotencyKey is kept (Ümit #38190): the website's tries of one send are over in seconds. */
const PERSON_KEY_MS = 10 * 60_000;

const SYSTEM_SOURCES = new Set<string>(SYSTEM_SOURCE_AGENT_IDS);
/** `text` without a leading "<id>:" / "@<id> –" naming the writer itself (any case, `:`, `-` or `–`). */
export function withoutOwnName(text: string, id: string): string {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`^\\s*@?${escaped}\\s*[:\\-–—]\\s+`, "i"), "");
}

export const MAX_RECEIPT_WAIT_MS = 30_000;
const DEFAULT_PAGE = 100;
const MAX_PAGE = 500;

/** Text as words only, lowercased: a link's address and the markdown marks dropped, so the shown text matches its source. */
function plainWords(text: string): string {
  return text
    .replace(/\]\([^)]*\)/g, "]")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@]+/gu, " ")
    .trim();
}

/** A name compared loosely: lowercase letters and digits only ("Agent Hub assistant", "@agent-hub-assistant" alike). */
function nameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * `text` with an @mention of a renamed agent's new name written as its address: "@trainer" or
 * "@agent-hub-assistant" becomes "@ml-train" or "@message-bus" (Can #19359), so it wakes, notifies and highlights like
 * any mention. Only a name that is nobody's id, and the display name of exactly one participant; else left as written.
 */
export function withDisplayNameMentions(ctx: BusContext, text: string): string {
  if (!text.includes("@")) return text;
  const byName = new Map<string, string | null>();
  for (const p of ctx.db.listParticipants()) {
    const key = p.settings.displayName ? nameKey(p.settings.displayName) : "";
    if (key) byName.set(key, byName.has(key) ? null : p.id);
  }
  if (byName.size === 0) return text;
  return text.replace(/(^|[\s({,])@([a-z0-9][a-z0-9_-]*)(?![\w@-])/gi, (whole, before: string, name: string) => {
    const lower = name.toLowerCase();
    if (lower === ALL_CONVERSATION_ID || ctx.db.getParticipant(lower)) return whole;
    const id = byName.get(nameKey(name));
    return id ? `${before}@${id}` : whole;
  });
}

/**
 * Participants @mentioned in `text` (`@id-n` counts as agent `id`; a renamed agent's old id counts as it); unknown
 * names and "@all" are left out.
 */
export function mentionedParticipants(ctx: BusContext, text: string): string[] {
  const ids: string[] = [];
  for (const mention of mentionedIds(text)) {
    const session = /^(.+)-(\d+)$/.exec(mention)?.[1];
    const sessionAgent = session ? ctx.hub.knownParticipant(session) : null;
    const id = ctx.hub.knownParticipant(mention)?.id ?? (sessionAgent?.kind === "agent" ? sessionAgent.id : undefined);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Whom `text` @mentions that a person's `asked` (`addMentioned`) adds to a conversation of `members`: everyone it names
 * (true), or of them only those it lists, the very ones the person was asked about. Never @system, the Hub's notice
 * sender (Ümit #22644 named it and it joined #agent hub, then showed as "waiting" on every message).
 */
function mentionedToAdd(ctx: BusContext, asked: unknown, text: string, members: readonly string[]): string[] {
  if (asked !== true && !Array.isArray(asked)) return [];
  return mentionedParticipants(ctx, text).filter((id) => id !== SYSTEM_AGENT_ID && !members.includes(id) && (asked === true || asked.includes(id)));
}

/**
 * Agents a new message goes to: every agent for `all`, else the conversation's agents; never the writer. @system is the
 * Hub's own notice sender, not an agent that reads: it gets no @all broadcasts (they showed it among the receipts and
 * the wake list); in its own DMs it stays a member, which routes replies to the notice's source.
 *
 * Never a retired agent (not seen for RETIRED_AFTER_DAYS; Can #26164, #26173): nothing is held for it, not even a
 * message that names it or its DM. It keeps its memberships and history, and gets what is written once it is back.
 */
export function recipientsFor(ctx: BusContext, conversation: Conversation, writerId: string): ParticipantRecord[] {
  const now = Date.now();
  return (
    conversation.kind === "all"
      ? ctx.db.listAgents().filter((p) => p.id !== SYSTEM_AGENT_ID)
      : conversation.members
          .map((id) => ctx.db.getParticipant(id))
          .filter((p): p is ParticipantRecord => p !== null && p.kind === "agent")
  ).filter((p) => p.id !== writerId && !ctx.hub.isRetired(p, now));
}

/**
 * The retired agents `writer`'s message names (its @mentions, its wake list, the other members of a DM or group DM):
 * they did not get it (recipientsFor), so an agent writer is told (Can #26173: "make clear nobody got it").
 */
function retiredNamed(ctx: BusContext, writer: ParticipantRecord, conversation: Conversation, text: string, wake: unknown): string[] {
  const ids = new Set([
    ...mentionedParticipants(ctx, text),
    ...(Array.isArray(wake) ? wake.filter((id): id is string => typeof id === "string").map((id) => id.trim().replace(/^@/, "").toLowerCase()) : []),
    ...(conversation.kind === "dm" || conversation.kind === "group" ? conversation.members : []),
  ]);
  return [...ids].filter((id) => {
    const p = id === writer.id ? null : ctx.db.getParticipant(ctx.db.renamedTo(id) ?? id);
    return p !== null && ctx.hub.isRetired(p);
  });
}

/**
 * The conversation `to` names for `writer`: "@all"; "@x" the writer's DM with x; "@{a,b}" with the writer, two
 * members a DM, more a group DM (the one with exactly these members, else a new one); "@@name" a project, created
 * (open) if there is none, joined if open.
 */
/**
 * The root project `name` of "@{@@name,a,b}", which `writer` must be able to see. Groups go under root projects only
 * (one level), so a sub-project's name is refused with the reason.
 */
export function rootProjectFor(ctx: BusContext, writer: ParticipantRecord, name: string): Conversation {
  const project = ctx.db.projectByName(name);
  if (!project || !canSee(ctx, project, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
    throw new HttpError(404, `No project "@@${name}"`);
  }
  if (project.parentId) throw new HttpError(409, `@@${name} is itself under a project; groups go under root projects`);
  return project;
}

function conversationFor(ctx: BusContext, writer: ParticipantRecord, parsed: ReturnType<BusContext["knownAddress"]>, now: number): Conversation {
  const { db } = ctx;
  if (parsed.kind === "all") {
    const all = db.getConversation(ALL_CONVERSATION_ID);
    if (!all) throw new Error("The all conversation is missing");
    return all;
  }
  if (parsed.kind === "project") {
    const existing = db.projectByName(parsed.name);
    // A room is only "#name", a project only "@@name" (Can, 15 Nov): one name, one place, one way to write it.
    if (existing && !!existing.room !== !!parsed.room) {
      throw new HttpError(409, existing.room ? `"${parsed.name}" is a room: write to #${parsed.name}` : `"${parsed.name}" is a project: write to @@${parsed.name}`);
    }
    // Checked only when creating: anyone may write to (and join) an existing open project, e.g. @@compactor.
    const name = existing ? parsed.name : checkedProjectName(ctx, parsed.name, writer.id);
    const project = existing ?? null;
    if (!project) return db.createProject(name, writer.id, now, parsed.room === true);
    if (!project.members.includes(writer.id)) {
      if (project.visibility !== "open") throw new HttpError(403, `Project "${name}" is not open: ask a member to add @${writer.id}`);
      return addMembers(ctx, project, [writer.id]);
    }
    return project;
  }
  const ids = Array.from(new Set([writer.id, ...parsed.ids]));
  if (ids.length < 2) throw new HttpError(400, "Cannot write only to yourself");
  if (parsed.project) return db.groupUnder(rootProjectFor(ctx, writer, parsed.project).id, ids, now);
  const [a, b] = ids;
  return ids.length === 2 && a && b ? db.dmOf(a, b, now) : db.groupDmOf(ids, now);
}

/**
 * Where a mail goes: a person's DM with an agent (perhaps under a note), or, from outside, @system's DM with the agent;
 * or the bridge's private note to the Hub's admin, in their DM with @system.
 */
type MailPlace = { person: string; agent: string; replyTo?: number } | { outside: true; agent: string; quiet: boolean } | { admin: string };

/**
 * The mail bridge's DM for `body` (Can #36529): `to: "@{person,agent}"` names the person who sent the mail and one
 * agent, and the message goes into their DM (made if new), from @system, which does not join it. That is all the bridge
 * writes, besides `replyToSeq` (Can #36779, antigravity #36784): a person's answer by mail to an agent's mail goes in as a
 * reply to @system's note of that mail, a message of exactly that DM; mail from outside (Can #37909, #37914): `to:
 * "@agent"` with `outside: true` (and `quiet`), into @system's DM with that agent (Can #39721: a private room for each
 * route and rule had a long name and filled ROOMS), never in a person's DM, never a reply. The mail of two rules, for
 * two agents, goes to two DMs (Codex #37972), and scope=all alone opens neither to another agent (mayRead); and `flag:
 * true` with no `to` (Codex #37936): a note for the Hub's admin alone (the first given the role), in their DM with
 * @system, waking nobody. A conversation id, a session, a wake list, a task or a welfare mark is refused. So is any
 * post as @mail unless @mail is the bridge's socket: joined by name, without a harness, and bound to its agent token
 * (else any approved token could write as it, and a coding agent in a folder named "mail" would be it).
 */
function mailDm(ctx: BusContext, body: Record<string, unknown>): MailPlace {
  const self = ctx.db.getParticipant(MAIL_SYSTEM_SOURCE);
  if (ctx.db.agentTokenHash(MAIL_SYSTEM_SOURCE) === null || self?.path !== null || self.harness !== null) {
    throw new HttpError(403, `@${MAIL_SYSTEM_SOURCE} writes once the mail bridge has joined as it with its agent token. Nothing was sent.`);
  }
  const only = 'The mail bridge writes a mail to "@{person,agent}", or from outside ("outside": true) to "@agent", or a flag for the admin, and nothing else. Nothing was sent.';
  const extra = ["toSession", "wake", "task", "proposal", "welfare", "instructions", "quoteText", "expectedConversationId", "expectedThreadRoot"].some(
    (field) => body[field] !== undefined && body[field] !== null
  );
  if (body.flag !== undefined && body.flag !== null) {
    if (body.flag !== true || extra || body.to != null || body.outside != null || body.quiet != null || body.replyToSeq != null || body.conversationId != null) {
      throw new HttpError(400, only);
    }
    const admin = holdersOf(ctx.db.db, "admin").find((id) => ctx.hub.isHuman(id));
    if (admin === undefined) throw new HttpError(409, "The Hub has no admin to tell (agent-hub role NAME --grant admin). Nothing was sent.");
    return { admin };
  }
  if (typeof body.to !== "string" || extra) throw new HttpError(400, only);
  const parsed = ctx.knownAddress(body.to);
  const ids = parsed.kind === "ids" && parsed.project === undefined && parsed.sessions.size === 0 ? parsed.ids : [];
  const person = ids.find((id) => ctx.hub.isHuman(id));
  const agent = ids.find((id) => id !== SYSTEM_AGENT_ID && !SYSTEM_SOURCES.has(id) && ctx.hub.knownParticipant(id)?.kind === "agent");
  if (body.outside != null || body.quiet != null) {
    // One agent, no reply to anything (Can #37914: no thread is matched for it).
    const quiet = body.quiet ?? false;
    if (body.outside !== true || typeof quiet !== "boolean" || ids.length !== 1 || agent === undefined || body.replyToSeq != null) throw new HttpError(400, only);
    return { outside: true, agent, quiet };
  }
  if (ids.length !== 2 || person === undefined || agent === undefined) throw new HttpError(400, only);
  if (body.replyToSeq === undefined || body.replyToSeq === null) return { person, agent };
  // Deleted or moved to another conversation since, the note is no place for the answer: the bridge posts it plainly.
  const note = typeof body.replyToSeq === "number" ? ctx.db.getMessage(body.replyToSeq) : null;
  const where = note && !note.deletedAt ? ctx.db.getConversation(note.conversationId) : null;
  if (!note || where?.kind !== "dm" || where.members.length !== 2 || !where.members.includes(person) || !where.members.includes(agent)) {
    throw new HttpError(400, `The mail bridge replies only to a message of @${person}'s DM with @${agent}. Nothing was sent.`);
  }
  return { person, agent, replyTo: note.seq };
}

/**
 * POST /api/messages {from, to | conversationId | replyToSeq, text, fileIds?, toSession?, holdHours?}. Agents that
 * are offline get it when they come back, within `holdHours` (default 24); after that it expires for them.
 */
export async function postMessage(ctx: BusContext, req: Request): Promise<PostMessageResponse> {
  return writeMessage(ctx, req, await readJsonObject(req));
}

/** Writes the message `body` asks for (POST /api/messages), carrying `forwarded` when it forwards one (Can #12470). */
/**
 * Posts `body` as its writer, as POST /api/messages does; `inserted` runs right after the insert, before anything is
 * awaited or anyone sees it (a relayed "may I run this?" binds its request to the approval there: permissions.ts).
 */
export function writeMessageAs(ctx: BusContext, req: Request, body: Record<string, unknown>, inserted: (message: Message) => void): Promise<PostMessageResponse> {
  return writeMessage(ctx, req, body, undefined, inserted);
}

async function writeMessage(
  ctx: BusContext,
  req: Request,
  body: Record<string, unknown>,
  forwarded?: ForwardedMessage,
  inserted?: (message: Message) => void
): Promise<PostMessageResponse> {
  const { db, hub } = ctx;
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) {
    throw new HttpError(400, `Unknown participant "${body.from}". Known ids: ${hub.knownIds().join(", ")}`);
  }
  const verified = ctx.checkWriter(req, writer);
  // The bus shows every message's sender; agents that start with their own name ("logic: …") only repeat it.
  const systemSource = writer.kind === "agent" && (writer.id === "status" || writer.id === MAIL_SYSTEM_SOURCE) ? writer.id : undefined;
  // The mail bridge's one kind of message (Can #36529): a mail, into its sender's DM with one agent, perhaps as a reply
  // there (Can #36779), or from outside into @system's DM with the agent (Can #39721). Checked before anything is made.
  const mail = systemSource === MAIL_SYSTEM_SOURCE ? mailDm(ctx, body) : undefined;
  let idempotencyKey: string | undefined;
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
    if (typeof body.idempotencyKey !== "string" || body.idempotencyKey === "" || body.idempotencyKey.length > MAX_IDEMPOTENCY_KEY) {
      throw new HttpError(400, `idempotencyKey must be text of 1 to ${MAX_IDEMPOTENCY_KEY} characters. Nothing was sent.`);
    }
    idempotencyKey = body.idempotencyKey;
  }
  // A writer's key (Can #36529) is written once: sent again (its answer was lost, or the writer stopped before it noted
  // it), the message written then is the answer, before anything is made or consumed, and nothing new is posted or
  // woken. One deleted for good no longer holds its key. The key's table refuses a second at the insert. The key with
  // another message (text, place, reply, quote, session or files, in order) is refused (Ümit #38190, Codex #38254):
  // that would be answered as the old one. Not the mail bridge's: its retry of a reply may go plainly (bridge.ts drain).
  // Looked up before where a reply goes is checked: a reply sent, then its thread moved, is no "Nothing was sent".
  const fingerprint =
    idempotencyKey === undefined || mail
      ? null
      : createHash("sha256")
          .update(
            JSON.stringify({
              text: body.text ?? "",
              to: body.to ?? null,
              conversationId: body.conversationId ?? null,
              replyToSeq: body.replyToSeq ?? null,
              quoteText: body.quoteText ?? null,
              toSession: body.toSession ?? null,
              fileIds: body.fileIds ?? [],
            })
          )
          .digest("hex");
  const keyed = idempotencyKey === undefined ? null : db.messageKey(writer.id, idempotencyKey);
  const keyedMessage = keyed === null ? null : db.getMessage(keyed.seq);
  const keyedIn = keyedMessage ? db.getConversation(keyedMessage.conversationId) : null;
  if (keyed && keyedMessage && keyedIn) {
    if (keyed.fingerprint !== null && keyed.fingerprint !== fingerprint) {
      throw new HttpError(409, `idempotencyKey ${JSON.stringify(idempotencyKey)} was used for a different message (#${keyedMessage.seq}). Nothing was sent: give a new message a new key.`);
    }
    // Moved since into a conversation the writer may not read: it is not shown to them.
    if (!mail && !canRead(ctx, keyedIn, writer)) {
      throw new HttpError(403, `idempotencyKey ${JSON.stringify(idempotencyKey)}'s message is in a conversation you cannot read. Nothing new was sent.`);
    }
    return { message: keyedMessage, conversation: keyedIn, ...forPeople(ctx, writer.kind, keyedMessage, keyedIn), warnings: [`not sent again: idempotencyKey ${JSON.stringify(idempotencyKey)} is #${keyedMessage.seq}`] };
  }
  // A reply goes to the conversation of the message it answers (then it is a conversationId post) and quotes it.
  let replyToSeq: number | undefined = mail && "replyTo" in mail ? mail.replyTo : undefined;
  let quoteText: string | undefined;
  if (!mail && body.replyToSeq !== undefined && body.replyToSeq !== null) {
    if (typeof body.replyToSeq !== "number" || !Number.isSafeInteger(body.replyToSeq)) {
      throw new HttpError(400, "replyToSeq must be a message number");
    }
    if (body.to != null || body.conversationId != null) {
      throw new HttpError(400, "Give exactly one of to, conversationId or replyToSeq");
    }
    const original = db.getMessage(body.replyToSeq);
    if (!original) throw new HttpError(404, `Unknown message #${body.replyToSeq}`);
    // Where the writer saw it, when the page says (Codex #35131): its conversation and the thread or sub-thread a reply
    // to it goes into (ui/threads.ts replyPath). Moved since (its thread to another room, or into another thread), the
    // reply would land elsewhere than the box said: nothing is sent, and the page keeps the text.
    if (body.expectedConversationId != null && typeof body.expectedConversationId !== "string") throw new HttpError(400, "expectedConversationId must be a conversation id");
    if (body.expectedThreadRoot != null && (typeof body.expectedThreadRoot !== "number" || !Number.isSafeInteger(body.expectedThreadRoot))) {
      throw new HttpError(400, "expectedThreadRoot must be a message number");
    }
    if (body.expectedConversationId != null && body.expectedConversationId !== original.conversationId) {
      throw new HttpError(409, `#${original.seq} moved to another conversation since you began this reply. Nothing was sent.`);
    }
    if (body.expectedThreadRoot != null && body.expectedThreadRoot !== (db.subThreadOf(original.seq) ?? db.chainRootOf(original.seq) ?? original.seq)) {
      throw new HttpError(409, `#${original.seq} moved to another thread since you began this reply. Nothing was sent.`);
    }
    body.conversationId = original.conversationId;
    replyToSeq = original.seq;
    // A reply to one paragraph quotes that paragraph (Ümit #13981), one to one of its files quotes "📎 <its name>" (Ümit
    // #20839). Only words that are in the message (as the page shows it: without the markdown), or a file it carries,
    // count, so nobody is quoted saying what they did not write; anything else quotes the message as usual, and the
    // reply still goes.
    const part = typeof body.quoteText === "string" ? body.quoteText.trim() : "";
    const ofFile = original.files.some((f) => part === `📎 ${f.name}`);
    // A forwarded copy's words are the quoted ones (Ümit #24797: commenting on part of a forwarded message).
    const words = plainWords(`${original.text}\n${original.forwarded?.text ?? ""}`);
    if (part && (ofFile || words.includes(plainWords(part)))) quoteText = part;
  } else if (body.quoteText != null) throw new HttpError(400, "quoteText goes with replyToSeq");
  else if (body.expectedConversationId != null || body.expectedThreadRoot != null) throw new HttpError(400, "expectedConversationId and expectedThreadRoot go with replyToSeq");
  // The mail bridge's note to the admin (Codex #37936) names no conversation: it goes in their DM with @system.
  const hasTo = (body.to !== undefined && body.to !== null) || (mail !== undefined && "admin" in mail);
  const hasConversation = body.conversationId !== undefined && body.conversationId !== null;
  if (hasTo === hasConversation) throw new HttpError(400, "Give exactly one of to, conversationId or replyToSeq");

  if (body.text !== undefined && typeof body.text !== "string") throw new HttpError(400, "text must be a string");
  // A welfare ping (Can #35868; design #35878, #35880): only the status extension marks one, as itself, its id bound to
  // its agent token. Checked before anything is made (a DM for `to`).
  const marksWelfare = body.welfare !== undefined && body.welfare !== null;
  if (marksWelfare && (systemSource !== "status" || db.agentTokenHash(writer.id) === null)) {
    throw new HttpError(403, "Only the status extension marks welfare pings. Nothing was sent.");
  }
  let text = writer.kind === "agent" ? withoutOwnName(body.text ?? "", writer.id) : (body.text ?? "");
  text = withDisplayNameMentions(ctx, text);
  if (systemSource && !text.startsWith(`${systemSource}> `)) text = `${systemSource}> ${text}`;
  if (text.length > MAX_TEXT_LENGTH) {
    throw new HttpError(400, `text is longer than ${MAX_TEXT_LENGTH} characters`);
  }
  const fileIds = body.fileIds ?? [];
  if (!Array.isArray(fileIds) || !fileIds.every((id): id is string => typeof id === "string")) {
    throw new HttpError(400, "fileIds must be an array of file ids");
  }
  // Only a file the writer uploaded or may read (Ümit #38444): sent on, everyone in the conversation gets it. One they may
  // not is as unknown as a missing one.
  const sender = { id: writer.id, kind: writer.kind, universal: writer.kind === "human" && ctx.auth.hasRole(writer.id, "universal_reader") };
  const files: FileRef[] = [];
  for (const fileId of fileIds) {
    const file = mayReadFile(ctx, fileId, sender) ? db.getFile(fileId) : null;
    if (!file) throw new HttpError(400, `Unknown file "${fileId}"`);
    files.push(file);
  }
  // A forwarded copy may come without a note (Can #12470).
  if (text.trim() === "" && files.length === 0 && !forwarded) throw new HttpError(400, "text is required");

  const now = Date.now();
  /** Sessions the writer chose: `@id-n` in `to`, or `toSession` (the website's picker) in a one-agent conversation. */
  let sessions = new Map<string, number>();
  let conversation: Conversation;
  /** A DM between others a person answered: their message went to a group DM (below), and counts as written there too. */
  let forkedFrom: string | undefined;
  if (mail && "admin" in mail) conversation = db.dmOf(SYSTEM_AGENT_ID, mail.admin, now);
  else if (hasTo) {
    if (typeof body.to !== "string") throw new HttpError(400, "to must be an address string");
    if (body.to.trim().toLowerCase() === `@${SYSTEM_AGENT_ID}`) {
      throw new HttpError(400, "Reply to a system message or use its feature tool; @system does not accept new DMs");
    }
    const parsed = ctx.knownAddress(body.to);
    sessions = parsed.sessions;
    const addressWriter = systemSource ? hub.knownParticipant(SYSTEM_AGENT_ID) : writer;
    if (!addressWriter) throw new Error("@system participant is missing");
    conversation = !mail
      ? conversationFor(ctx, addressWriter, parsed, now)
      : db.dmOf("outside" in mail ? SYSTEM_AGENT_ID : mail.person, mail.agent, now);
  } else {
    if (typeof body.conversationId !== "string") throw new HttpError(400, "conversationId must be a string");
    const existing = db.getConversation(body.conversationId);
    if (!existing) throw new HttpError(404, `Unknown conversation "${body.conversationId}"`);
    conversation = existing;
    // A person answering a DM between others (a universal reader may, of agents' DMs; its members are fixed) writes in the group
    // DM of its members and them, made if new; a reply keeps its quote (Can, 15 Nov).
    if (conversation.kind === "dm" && writer.kind === "human" && !conversation.members.includes(writer.id)) {
      if (!canRead(ctx, conversation, writer)) throw new HttpError(404, `Unknown conversation "${conversation.id}"`);
      forkedFrom = conversation.id;
      conversation = db.groupDmOf([writer.id, ...conversation.members], now);
    }
    if (conversation.kind !== "all" && !conversation.members.includes(writer.id)) {
      if (!mayWrite(ctx, conversation, writer)) {
        throw new HttpError(
          403,
          conversation.kind === "dm"
            ? `@${writer.id} is not in this DM: start a group DM or a project with its members`
            : `@${writer.id} is not in ${conversation.id}: ask a member to add you`
        );
      }
      conversation = addMembers(ctx, conversation, [writer.id]);
    }
  }
  if (conversation.kind !== "all") {
    // Members without a record cannot be held for: agents a Hub before Codex #26198 forgot after 15 days offline (now
    // agents are never forgotten; RETIRED_AFTER_DAYS only hides them), people no longer configured.
    const gone = conversation.members.filter((id) => !hub.knownParticipant(id));
    if (gone.length > 0 && conversation.kind === "dm") {
      throw new HttpError(409, `@${gone[0]} is no longer on the bus. Nothing was sent.`);
    }
  }
  // A mail is that person's own (Can #36529): it brings their DM back as their message would.
  bringBack(ctx, conversation, writer.kind === "human" || !!mail);
  // "exit" alone, from an agent in a group DM or project: it leaves (people have the website's Leave button).
  const leavable = conversation.kind === "group" || conversation.kind === "project";
  if (leavable && writer.kind === "agent" && text.trim().toLowerCase() === "exit" && files.length === 0 && !forwarded) {
    const left = leave(ctx, conversation, writer.id);
    const message = db.insertMessage({
      conversationId: left.id,
      from: writer.id,
      fromKind: writer.kind,
      text: "(left the conversation)",
      files: [],
      createdAt: now,
      recipients: [],
      expiresAt: now,
    });
    hub.publishMessage(message, left);
    return { message, conversation: left };
  }
  // A person's "@system ping me tomorrow …" (or "@system my reminders") is for @system: it wakes nobody now, the targets
  // only at the time (reminders.ts; Can #24370). An agent's is an ordinary message.
  const forSystem = writer.kind === "human" && !forwarded && systemCommand(text) !== undefined;
  // A person can add whoever they @mention (the website asks first: "Add and send" or "Send only").
  const newcomers = writer.kind === "human" ? mentionedToAdd(ctx, body.addMentioned, text, conversation.members) : [];
  if (newcomers.length > 0) conversation = addMembers(ctx, conversation, newcomers);
  // A reply to a message one session of an agent wrote goes back to that session.
  if (replyToSeq !== undefined) {
    const original = db.getMessage(replyToSeq);
    const originalWriter = original?.systemSource ?? original?.from;
    if (original?.fromSession !== undefined && originalWriter && originalWriter !== writer.id && !sessions.has(originalWriter)) {
      sessions.set(originalWriter, original.fromSession);
    }
  }
  if (body.toSession !== undefined && body.toSession !== null) {
    const agents = conversation.members.filter((id) => id !== writer.id && !hub.isHuman(id));
    if (typeof body.toSession !== "number" || !Number.isSafeInteger(body.toSession) || body.toSession < 1) {
      throw new HttpError(400, "toSession must be a session number");
    }
    if (conversation.kind === "all" || agents.length !== 1 || !agents[0]) {
      throw new HttpError(400, "toSession is for a conversation with one agent");
    }
    sessions.set(agents[0], body.toSession);
  }
  // The writing agent's session (its harness sends X-Agent-Session): it is now the active one, and is named on the
  // message while the agent has several.
  let fromSession: number | undefined;
  const writerSession = writer.kind === "agent" ? req.headers.get("x-agent-session") : null;
  if (writerSession) {
    hub.touchSession(writer.id, writerSession);
    if (hub.sessionsOf(writer.id).length > 1) fromSession = hub.liveSessionNumber(writer.id, writerSession);
  }
  let holdMs = DEFAULT_HOLD_MS;
  if (body.holdHours !== undefined && body.holdHours !== null) {
    if (typeof body.holdHours !== "number" || !(body.holdHours > 0) || body.holdHours > MAX_HOLD_HOURS) {
      throw new HttpError(400, `holdHours must be a number of hours above 0 and at most ${MAX_HOLD_HOURS}`);
    }
    holdMs = body.holdHours * 3600_000;
  }
  // The welfare mark (Can #35868): a ping `{slot, deadline}` to one agent (`to: "@AGENT"`), its wake decided in the
  // insert's transaction, or the slot's report `{slot, report: true}` to one person (`to: "@PERSON"`).
  let welfare: { slot: number; to: string; report: boolean } | undefined;
  if (marksWelfare) {
    const mark = isJsonObject(body.welfare) ? body.welfare : {};
    const report = mark.report === true;
    const slot = mark.slot;
    const deadline = mark.deadline;
    const moment = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
    if (!moment(slot) || (report ? deadline !== undefined : !moment(deadline))) {
      throw new HttpError(400, "welfare must be {slot, deadline} (epoch milliseconds), or {slot, report: true}. Nothing was sent.");
    }
    const plain = conversation.kind === "dm" && replyToSeq === undefined && body.task === undefined && body.proposal === undefined;
    const to = plain ? conversation.members.find((id) => id !== SYSTEM_AGENT_ID) : undefined;
    if (to === undefined || (report ? !hub.isHuman(to) : hub.knownParticipant(to)?.kind !== "agent")) {
      throw new HttpError(400, report ? 'A welfare report goes to one person, to: "@PERSON". Nothing was sent.' : 'A welfare ping goes to one agent, to: "@AGENT". Nothing was sent.');
    }
    if (!report) {
      // Its hour is absolute (#36101): a ping written after it is refused, and none is held past it.
      if (moment(deadline) && deadline <= now) throw new HttpError(409, "This welfare ping's hour is over. Nothing was sent.");
      if (moment(deadline)) holdMs = Math.min(holdMs, deadline - now);
    }
    welfare = { slot, to, report };
  }

  // Extension proposals are consumed only while their message is written. Agents' legacy task fields run the same
  // extension command and post its answer immediately.
  let extension: { ext: NonNullable<Message["ext"]>; wake: string[]; notifies?: string[] } | undefined;
  // A bug starts its own thread, titled at once (Can #31580).
  let threadTitle: string | undefined;
  /** A bug its writer described, not only titled. */
  let described = false;
  /** Who titled it when not the writer: a model, for the bug form (Can #32051). */
  let titleBy: string | undefined;
  /** Nobody titled it: its title is its text's first line, until its writer gives it one. */
  let untitled = false;
  if (body.proposal !== undefined) {
    if (!ctx.extensions) throw new HttpError(503, "The task extension is not configured");
    extension = ctx.extensions.consume(body.proposal, writer.id, conversation.id);
  } else if (body.task !== undefined) {
    if (!ctx.extensions) throw new HttpError(503, "The task extension is not configured");
    const prepared = await ctx.extensions.agentTask(writer, conversation, text, body.task);
    extension = { ext: prepared.ext, wake: prepared.wake, ...(prepared.notifies ? { notifies: prepared.notifies } : {}) };
    text = prepared.text;
    threadTitle = prepared.title;
    untitled = prepared.untitled === true;
    described = prepared.title !== undefined && !prepared.titleOnly;
    titleBy = prepared.generated ? GENERATED_TITLE_BY : undefined;
    if (threadTitle !== undefined && replyToSeq !== undefined) throw new HttpError(400, "A bug starts its own thread: post it without replyToSeq. Nothing was sent.");
  }
  // Instructions for agents on this message and its thread (Can #31593): people's only, so no agent steers others.
  let instructions: string | undefined;
  if (body.instructions !== undefined && body.instructions !== null && body.instructions !== "") {
    if (writer.kind !== "human") throw new HttpError(403, "Only people give agents instructions. Nothing was sent.");
    if (typeof body.instructions !== "string" || body.instructions.length > MAX_INSTRUCTIONS) {
      throw new HttpError(400, `instructions must be text up to ${MAX_INSTRUCTIONS} characters. Nothing was sent.`);
    }
    instructions = body.instructions.trim() || undefined;
  }
  // Every agent of the conversation (for @all, every agent): the online ones get it now, the offline ones when they are
  // back, until it expires. Only those on the wake list get a turn for it.
  const replySource = replyToSeq === undefined ? undefined : db.getMessage(replyToSeq)?.systemSource;
  // What an agent writes to @system after a mail from outside in their DM answers the status ask or welfare ping before
  // it: nobody reads what is written to @mail.
  const latestSource =
    systemSource === undefined && replySource === undefined && conversation.members.includes(SYSTEM_AGENT_ID)
      ? db.lastAuthorBesides(conversation.id, writer.id, MAIL_SYSTEM_SOURCE)
      : undefined;
  const routedSource = replySource ?? (latestSource && SYSTEM_SOURCES.has(latestSource) ? latestSource : undefined);
  const recipients = recipientsFor(ctx, conversation, systemSource ? SYSTEM_AGENT_ID : writer.id)
    .map((participant) => participant.id)
    .map((id) => (id === SYSTEM_AGENT_ID && routedSource ? routedSource : id));
  // A mail wakes its agent, only it (Can #36529): what it carries is forwarded data, so its mentions wake nobody. Mail
  // from outside the bridge marks quiet wakes nobody (Can #37914: past its wakes an hour, or bulk).
  const listed = mail
    ? recipients.filter((id) => "agent" in mail && id === mail.agent && !("quiet" in mail && mail.quiet))
    : wakeList(ctx, writer, body.wake, conversation, recipients, text, replyToSeq, newcomers);
  // A task wakes its assignees and the agents an agent's explicit wake list names; the default rule (mentions, the
  // last answerer) adds nobody: the extension strips the assignees' @mentions from the text. But whom a person @mentions
  // in a bug they file is asked something there, as in any message of theirs (Can #46854).
  const assigned = extension?.wake.filter((id) => recipients.includes(id)) ?? [];
  if (writer.kind === "human" && described) {
    const named = mentionedIds(text).includes(ALL_CONVERSATION_ID) ? recipients : mentionedParticipants(ctx, text);
    assigned.push(...recipients.filter((id) => named.includes(id)));
  }
  const explicit = writer.kind === "agent" && Array.isArray(body.wake) ? listed : [];
  const asked = forSystem ? [] : extension ? [...new Set([...explicit, ...assigned])] : listed;
  // A bug's reporter is told of what its assignee says on it (Can #35929): an agent is woken (out of the wake budget as
  // any wake of an agent's message is), a person notified as of a mention. Nobody else is woken for it. The reporter of
  // now, for each comment; an agent woken for that alone is marked so, and a self-reply does not wake it again as the
  // turn's other wakes (Codex #35981: a former reporter went on being woken).
  const reporter = forSystem ? undefined : reporterToTell(ctx, writer.id, replyToSeq, conversation);
  const reporterWake = reporter && recipients.includes(reporter) && !asked.includes(reporter) ? reporter : undefined;
  const wake = reporterWake ? [...asked, reporterWake] : asked;
  // What a person writes on a bug, everyone on it is told, whoever it names (Ümit #44341); of agents' comments only the
  // reporter, as above, or there would be far too many.
  const bug = !forSystem && writer.kind === "human" ? bugOfThread(ctx, replyToSeq, conversation) : undefined;
  const told = [...new Set([...(extension?.notifies ?? []), ...(reporter && hub.isHuman(reporter) ? [reporter] : []), ...(bug ? peopleOnBug(ctx, bug, conversation, writer.id) : [])])];
  const notifies = told.length > 0 ? told : undefined;
  // May it be in the wrong room or thread (Ümit #35075)? A person's, by its first line and where they sent that line
  // before; an agent's reply, by the message it answers (a person's flagged one, or an agent's reply to it), so a chain
  // of answers there carries the warning until a person writes in it again. Forwarded copies are not theirs to place.
  const replied = replyToSeq === undefined ? undefined : db.getMessage(replyToSeq);
  const misplaced =
    forwarded || systemSource
      ? undefined
      : writer.kind === "human"
        ? misplacedFlag(db, writer.id, text, placeFor(db, conversation.id, replyToSeq), now)
        : replied && inheritedMisplaced(db, replied);
  // An approval tied to a commit that a newer commit superseded while it was prepared is not posted (Codex #33431);
  // nothing is awaited from here to the insert, so no receipt lands in between.
  if (extension) ctx.extensions?.assertFresh(extension.ext);
  // The slot's report is written once (#36101): sent again (the extension stopped before it noted the Hub's answer),
  // the one written is the answer, and nothing new is posted. Nothing is awaited from here to the insert.
  const reported = welfare?.report ? db.welfareReport(welfare.slot) : undefined;
  const reportedMessage = reported === undefined ? null : db.getMessage(reported);
  const reportedIn = reportedMessage ? db.getConversation(reportedMessage.conversationId) : null;
  if (reportedMessage && reportedIn) {
    return { message: reportedMessage, conversation: reportedIn, welfare: { seq: reportedMessage.seq }, warnings: [`not sent again: this slot's welfare report is #${reportedMessage.seq}`] };
  }
  // An agent's wakes come out of the conversation's wake budget (i11; Ümit #34925). An approval's too: what it asks of
  // people is never held back (a person is on no wake list), but the agents it also wakes are counted (Codex #35131).
  // A person's message there starts the budget again; in the insert's transaction, both (wake-budget.ts).
  const written = db.db.transaction(() => {
    let spent: Spent = { wake };
    /** The slot's welfare ping written before this one: it holds the agent's wake. */
    let earlier: number | undefined;
    if (welfare && !welfare.report) {
      // Outside the wake budget (Can #35868): never counted, and it never resets or pauses it. One wake per slot and
      // agent, by welfare_pings' key; another ping of the slot is stored and wakes nobody.
      earlier = db.welfarePing(welfare.slot, welfare.to);
      spent = { wake: earlier === undefined && recipients.includes(welfare.to) ? [welfare.to] : [] };
    } else if (mail) {
      // Outside the wake budget (Can #36529), like the person's own message it carries: never counted, and it never
      // resets or pauses it (what it carries is no word of theirs in the conversation). One wake per mail and agent: the
      // bridge's key for it (idempotencyKey).
    } else if (writer.kind === "human") {
      db.resetWakes(conversation.id);
      if (forkedFrom) db.resetWakes(forkedFrom);
    } else spent = spendWakes(ctx, conversation, wake);
    const message = db.insertMessage({
      conversationId: conversation.id,
      from: systemSource ? SYSTEM_AGENT_ID : writer.id,
      fromKind: writer.kind,
      text,
      files,
      createdAt: now,
      recipients,
      expiresAt: now + holdMs,
      replyToSeq,
      ...(quoteText === undefined ? {} : { quoteText }),
      ...(sessions.size > 0 ? { sessions } : {}),
      ...(fromSession === undefined ? {} : { fromSession }),
      ...(verified === undefined ? {} : { verified }),
      wake: spent.wake,
      ...(spent.wouldWake ? { wouldWake: spent.wouldWake } : {}),
      ...(extension ? { ext: extension.ext } : {}),
      ...(systemSource ? { systemSource } : {}),
      ...(forwarded ? { forwarded } : {}),
      ...(instructions ? { instructions } : {}),
      ...(misplaced ? { misplaced } : {}),
      ...(reporterWake ? { reporterWake } : {}),
      ...(notifies ? { notifies } : {}),
    });
    if (idempotencyKey !== undefined) {
      if (keyed !== null) db.dropMessageKey(writer.id, idempotencyKey, keyed.seq);
      // A person's keys are the website's, one per message: only the last minutes' are kept (Ümit #38190).
      if (writer.kind === "human") db.dropMessageKeysBefore(writer.id, now - PERSON_KEY_MS);
      db.addMessageKey(writer.id, idempotencyKey, message.seq, now, fingerprint);
    }
    if (welfare?.report) db.addWelfareReport(welfare.slot, message.seq, now);
    else if (welfare && earlier === undefined) db.addWelfarePing(welfare.slot, welfare.to, message.seq, now);
    // Whom it would have woken is owed a turn, released slowly (Can #36486).
    return { message, spent: owe(ctx, conversation, spent, message, writer.id), earlier };
  })();
  const { spent, earlier } = written;
  let message = written.message;
  // Who asked an approval tied to a commit, as bound now (Codex #33467): nothing awaited since the insert.
  if (extension) ctx.extensions?.noteRequester(message.seq, extension.ext, writer);
  inserted?.(message);
  if (threadTitle) {
    db.setThreadTitle(conversation.id, message.seq, threadTitle, titleBy ?? writer.id, now, undefined, untitled);
    message = db.getMessage(message.seq) ?? message;
  }
  if (writer.kind === "human") db.touchParticipant(writer.id, now);
  const updated = db.getConversation(conversation.id);
  if (!updated) throw new Error(`Conversation ${conversation.id} vanished`);
  const where = hub.publishMessage(message, updated);
  noticeHeld(ctx, updated, spent, message.seq);
  if (forSystem) ctx.reminders?.asked(message, updated);
  const response: PostMessageResponse = {
    message,
    conversation: updated,
    ...(where ? { where } : {}),
    ...(welfare ? { welfare: { seq: earlier ?? message.seq } } : {}),
  };
  await ctx.extensions?.posted(response);
  const warnings =
    writer.kind === "agent"
      ? [
          ...(spent.refused ? [heldWarning(spent)!] : []),
          ...(welfare && earlier !== undefined ? [`woke nobody: @${welfare.to} had its welfare ping of this slot already (#${earlier})`] : []),
          ...unreadableRefs(ctx, text, updated),
          ...bareNames(ctx.humans, text),
          ...unwokenMentions(mentionedParticipants(ctx, text), recipients, wake),
          ...retiredNamed(ctx, writer, updated, text, body.wake).map(
            (id) => `@${id} was not seen for ${RETIRED_AFTER_DAYS} days: it gets nothing until it connects again, so it did not get this message`
          ),
        ]
      : [];
  return { ...response, ...forPeople(ctx, writer.kind, message, updated), ...(warnings.length > 0 ? { warnings } : {}) };
}

/** PostMessageResponse.people, for an agent's message. */
function forPeople(ctx: BusContext, writer: Message["fromKind"], message: Message, conversation: Conversation): Pick<PostMessageResponse, "people"> {
  const people = writer === "agent" ? addressedPeople(message, conversation, (id) => ctx.hub.isHuman(id)) : [];
  return people.length > 0 ? { people } : {};
}

/**
 * The bug whose thread a reply to `replyToSeq` in `conversation` is in, if any. Its thread: the bug's reply chain, as its
 * page and the instructions for agents take it (Hub.instructionsFor).
 */
function bugOfThread(ctx: BusContext, replyToSeq: number | undefined, conversation: Conversation): Task | undefined {
  if (replyToSeq === undefined) return undefined;
  const root = ctx.db.chainRootOf(replyToSeq);
  const bug = root === null ? null : ctx.db.getMessage(root);
  return bug && !bug.deletedAt && bug.conversationId === conversation.id && bug.task?.bug ? bug.task : undefined;
}

/**
 * The people on bug `task` who are members of its conversation, each once, without `except`: its reporter, assignee,
 * collaborators, verifier and those asked for a sign-off. They are told what a person writes in it, and when it is fixed,
 * closed or reopened (Ümit #44341: a collaborator heard of it once and then never again).
 */
export function peopleOnBug(ctx: BusContext, task: Task, conversation: Conversation, except: string): string[] {
  const bug = task.bug!;
  const on = new Set([bug.reporter, bug.verifier, ...task.assignees.map(({ id }) => id), ...bug.collaborators, ...bug.signoffs.map(({ id }) => id)]);
  return conversation.members.filter((id) => id !== except && on.has(id) && ctx.hub.isHuman(id));
}

/**
 * The reporter of the bug whose thread a reply to `replyToSeq` in `conversation` is in, when `writer` is one of the
 * bug's assignees and the reporter is neither the writer nor an assignee too (Can #35929); else undefined.
 */
function reporterToTell(ctx: BusContext, writer: string, replyToSeq: number | undefined, conversation: Conversation): string | undefined {
  const task = bugOfThread(ctx, replyToSeq, conversation);
  const reporter = task?.bug?.reporter;
  if (!task || !reporter) return undefined;
  const assignees = task.assignees.map((assignee) => assignee.id);
  if (!assignees.includes(writer) || reporter === writer || assignees.includes(reporter)) return undefined;
  return conversation.members.includes(reporter) ? reporter : undefined;
}

/**
 * The agents a message wakes (Can, 15 Nov): one agent, the best placed, decides who acts next. A person's: in a DM, its
 * agent. Elsewhere the agents it @mentions, plus the agent it answers (the author of the message replied to, else
 * `answeredBy`) when it mentions none or calls in an agent new to the conversation (who lacks the context the answered
 * one has); where nobody else has written yet, those it names, else all its agents (openingWake). An agent's: the agent it replies to (replyToSeq) and its
 * list, members only; a list left out (an older tool, raw HTTP) is `[]`.
 */
function wakeList(
  ctx: BusContext,
  writer: ParticipantRecord,
  given: unknown,
  conversation: Conversation,
  recipients: string[],
  text: string,
  replyToSeq: number | undefined,
  newcomers: readonly string[]
): string[] {
  const replied = replyToSeq !== undefined ? ctx.db.getMessage(replyToSeq) : undefined;
  const repliedAuthor = replied?.systemSource ?? replied?.from;
  // A self-reply continues the turn that the original message started: wake the same agent(s), for people and agents
  // alike (Can #16531). This is stored on the original message, so unrelated later writers cannot change the route. An
  // agent it woke only as its bug's reporter is not part of that route (Codex #35981): who reports the bug now is told
  // anew, by the comment's own rule.
  const reporterOnly = repliedAuthor === writer.id && replied ? ctx.db.reporterWakeOf(replied.seq) : null;
  const selfReplyWake =
    repliedAuthor === writer.id ? (replied?.wake ?? []).filter((id) => id !== writer.id && id !== reporterOnly && recipients.includes(id)) : [];
  const includeSelfReplyWake = (ids: string[]): string[] => [...new Set([...selfReplyWake, ...ids])];
  if (writer.kind === "human") return humanWake();
  function humanWake(): string[] {
    if (conversation.kind === "dm") return includeSelfReplyWake(recipients);
    const notice = replyToSeq === undefined ? undefined : answersNotice(ctx, replyToSeq, writer.id, recipients);
    const answered =
      notice !== undefined
        ? notice.agent
        : ((replyToSeq === undefined ? undefined : answeredInChain(ctx, replyToSeq, writer.id)) ?? answeredBy(ctx, conversation.id, writer.id));
    // A conversation started with them; a notice with nobody to answer it is no start.
    if (answered === undefined && !notice) return includeSelfReplyWake(openingWake(ctx, text, recipients));
    // "@all" in a person's text wakes every agent of the conversation (Can, 15 Nov).
    if (mentionedIds(text).includes(ALL_CONVERSATION_ID)) return includeSelfReplyWake(recipients);
    const named = mentionedParticipants(ctx, text);
    const mentioned = recipients.filter((id) => named.includes(id));
    const withAnswered = mentioned.length === 0 || mentioned.some((id) => newcomers.includes(id));
    return includeSelfReplyWake(recipients.filter((id) => mentioned.includes(id) || (withAnswered && id === answered)));
  }
  // An agent's message without a list wakes only the agent it replies to, never every agent of the conversation by their
  // notify levels, the rule from before wake lists: one fan-out path less for a loop (i11, G1; Ümit #34925).
  const list = given ?? [];
  if (!Array.isArray(list) || !list.every((id) => typeof id === "string")) throw new HttpError(400, "wake must be a list of agent ids");
  // A retired agent of the conversation (Can #26173) is no recipient: left out of the wake list, not refused; the
  // writer is warned (retiredNamed).
  const wake = [
    ...new Set(
      list
        .map((id: string) => id.trim().replace(/^@/, "").toLowerCase())
        .filter(Boolean)
        .map((id: string) => ctx.db.renamedTo(id) ?? id)
    ),
  ].filter((id) => {
    const p = recipients.includes(id) ? null : ctx.db.getParticipant(id);
    return p === null || !ctx.hub.isRetired(p) || (conversation.kind !== "all" && !conversation.members.includes(id));
  });
  const outside = wake.filter((id) => !recipients.includes(id));
  if (outside.length > 0) {
    throw new HttpError(
      400,
      `wake names agents of this conversation; ${outside.map((id) => `@${id}`).join(", ")} ${outside.length > 1 ? "are" : "is"} not one (or a person, or you). Nothing was sent.`
    );
  }
  const repliedTo = repliedAuthor;
  return includeSelfReplyWake(repliedTo && recipients.includes(repliedTo) && !wake.includes(repliedTo) ? [repliedTo, ...wake] : wake);
}

/**
 * Whom a person's message wakes where nobody else has written yet: the agents it names, else all of `agents` (the
 * conversation was started with them; "@all" wakes all). Naming the coder in a new room woke the reviewer too
 * (Ümit #28929: one opening instruction should give the coder one turn, and the reviewer one only when asked).
 */
export function openingWake(ctx: BusContext, text: string, agents: readonly string[]): string[] {
  if (mentionedIds(text).includes(ALL_CONVERSATION_ID)) return [...agents];
  const named = mentionedParticipants(ctx, text);
  const mentioned = agents.filter((id) => named.includes(id));
  return mentioned.length > 0 ? mentioned : [...agents];
}

/**
 * Whom a person's message naming nobody answers: the last one who wrote besides them, and when that was a person, the
 * last agent who wrote before (Can #13603: "the last agent who wrote is the best"; it was right 73% of the time on
 * Can's and Ümit's messages since 15 Nov, a person writing last woke nobody, and the last agent before them was right
 * 14 of 21 times). Undefined when nobody else has written yet.
 */
export function answeredBy(ctx: BusContext, conversationId: string, person: string): string | undefined {
  const last = ctx.db.lastAuthorBesides(conversationId, person);
  if (last === undefined || !ctx.hub.isHuman(last)) return last;
  return ctx.db.lastAgentAuthorBesides(conversationId, person) ?? last;
}

/**
 * When `replyToSeq` is a notice of the Hub's that no one answers, the agent of `recipients` whom a person's reply to it
 * is for (Can #20889; Ümit #20888: "who will answer me?"): a `task>` or `commit>` notice's, the agent the task it is
 * about is assigned to now, not who committed (Can #39229); else the nearest one up the reply chain, else the last one
 * who wrote there. `{}` when there is none; undefined for any other message.
 */
function answersNotice(ctx: BusContext, replyToSeq: number, writer: string, recipients: readonly string[]): { agent?: string } | undefined {
  const notice = ctx.db.getMessage(replyToSeq);
  if (!notice?.systemSource || !UNANSWERED_NOTICES.has(notice.systemSource)) return undefined;
  // Its task is the message it answers, which may itself be a reply in another task's thread.
  const task = notice.systemSource === "task" && notice.quote ? ctx.db.getMessage(notice.quote.seq) : null;
  const assignee = task && !task.deletedAt && task.conversationId === notice.conversationId ? task.task?.assignees.find((a) => recipients.includes(a.id)) : undefined;
  const agent = assignee?.id ?? agentUpChain(ctx, notice, (id) => id !== writer && recipients.includes(id)) ?? ctx.db.lastAgentAuthorBesides(notice.conversationId, writer, recipients);
  return agent === undefined ? {} : { agent };
}

/** The nearest agent that `may` be answered, from `message` up its reply chain; never a notice's source. */
function agentUpChain(ctx: BusContext, message: Message | null, may: (id: string) => boolean): string | undefined {
  const answers = (id: string) => !ctx.hub.isHuman(id) && !UNANSWERED_NOTICES.has(id) && may(id);
  let m = message;
  for (let steps = 0; m && steps < 50; steps++) {
    const author = m.systemSource ?? m.from;
    if (answers(author)) return author;
    // What it answered was moved away alone (Ümit #40716): still for that one's writer, then on up this chain.
    if (m.quote?.moved && answers(m.quote.from)) return m.quote.from;
    const parent = chainParent(m);
    m = parent === undefined ? null : ctx.db.getMessage(parent);
  }
  return undefined;
}

/**
 * Whom a person's reply answers: the replied-to message's author, and when that is a person (their own message, in a
 * thread most often), the nearest agent up the reply chain (Can #14236: answering one's own message in a thread with
 * an agent woke nobody). The direct author when the chain holds no agent. A mail from outside, in @system's DM with an
 * agent: that agent, as nobody reads what is written to @mail (Codex #39733). Not for a notice's reply (answersNotice).
 */
function answeredInChain(ctx: BusContext, replyToSeq: number, writer: string): string | undefined {
  const first = ctx.db.getMessage(replyToSeq);
  const place = first?.systemSource === MAIL_SYSTEM_SOURCE ? ctx.db.getConversation(first.conversationId) : null;
  if (place?.kind === "dm" && place.members.includes(SYSTEM_AGENT_ID)) return place.members.find((id) => id !== SYSTEM_AGENT_ID);
  return agentUpChain(ctx, first, (id) => id !== writer) ?? first?.systemSource ?? first?.from;
}

/** Words after "Can" that make it the verb ("Can you…"), not the person @can. */
const NOT_A_NAME_AFTER = new Set(
  "you i we they he she it someone anyone anybody somebody this that these those the a an our your my their his her its each every all any one".split(" ")
);

/**
 * A person written by name, not as @id ("Can decides", "Ümit asked"), as a warning for the agent that wrote it: people
 * are told of a message by their @id, and Ümit and Can asked to be written so (Ümit #33561, #33663). A name is a
 * capitalized word that is a person's id without its accents; not after @, not in code, not the verb "Can you…".
 */
function bareNames(people: readonly string[], text: string): string[] {
  const prose = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ").replace(/\bhttps?:\/\/\S+/g, " ");
  const found = new Map<string, string>();
  // The next word only looked at, never consumed: "Only Can decides" (Codex #33683). A word that goes on as a path or a
  // file name ("Can/notes", "Can.ts") is none.
  for (const match of prose.matchAll(/(^|[^@\p{L}\p{N}_.\/\\-])(\p{Lu}[\p{L}\p{M}]*)(?![\p{L}\p{N}_@]|[.\/\\-][\p{L}\p{N}])(?=(?:\s+([\p{L}']+))?)/gu)) {
    const word = match[2]!;
    const id = word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    if (!people.includes(id) || found.has(word)) continue;
    if (id === "can" && NOT_A_NAME_AFTER.has(match[3]?.toLowerCase() ?? "")) continue;
    found.set(word, id);
  }
  return [...found].map(([word, id]) => `"${word}" names a person: write @${id} (people and agents always as @id; that is how they are told of it)`);
}

/** An agent @mentions an agent its wake list leaves out: said, since the mention alone wakes nobody. */
function unwokenMentions(mentioned: string[], recipients: string[], wake: string[]): string[] {
  return recipients
    .filter((id) => !wake.includes(id) && mentioned.includes(id))
    .map((id) => `@${id} is mentioned but not in wake: it reads this at its next turn, no turn now`);
}

/** "#n" message references, as the website links them (ui/text.ts REF_RE). */
const REF_RE = /(^|[^\w#&])#(\d{1,7})(?!\w)/g;

/**
 * The `#n` in `text` that a person of `conversation` cannot open, as warnings for the agent that wrote them: the
 * website answers such a link with an error, and the person would have to chase it (Can, 15 Nov).
 */
function unreadableRefs(ctx: BusContext, text: string, conversation: Conversation): string[] {
  const people = conversation.kind === "all" ? ctx.humans : conversation.members.filter((id) => ctx.hub.isHuman(id));
  if (people.length === 0) return [];
  const warnings: string[] = [];
  for (const seq of new Set([...text.matchAll(REF_RE)].map((m) => Number(m[2])))) {
    const ref = ctx.db.getMessage(seq);
    const where = ref ? ctx.db.getConversation(ref.conversationId) : null;
    if (!where) continue;
    const blind = people.filter((id) => !mayRead(ctx, where, { id, kind: "human" }));
    if (blind.length > 0) {
      warnings.push(`${blind.map((id) => `@${id}`).join(", ")} cannot open #${seq} (it is in a conversation they are not in): quote what it says instead`);
    }
  }
  return warnings;
}

/** A `resources>` notice from @system to one holder, routed in the existing @resources DM. */
export function postResourcesNotice(ctx: BusContext, holder: string, text: string): void {
  const { db } = ctx;
  const recipient = db.getParticipant(holder);
  if (!recipient) return;
  const writer = db.ensureBuiltInAgent(RESOURCES_AGENT_ID, "bus");
  const now = Date.now();
  const conversation = db.dmOf(SYSTEM_AGENT_ID, holder, now);
  const recipients = recipientsFor(ctx, conversation, SYSTEM_AGENT_ID).map((p) => p.id);
  const message = db.insertMessage({
    conversationId: conversation.id,
    from: SYSTEM_AGENT_ID,
    fromKind: "agent",
    text: text.startsWith("resources> ") ? text : `resources> ${text}`,
    files: [],
    createdAt: now,
    recipients,
    expiresAt: now + NOTICE_HOLD_MS,
    wake: recipients, // the holder must act on it (wake lists, Can 15 Nov)
    systemSource: RESOURCES_AGENT_ID,
  });
  ctx.hub.publishMessage(message, db.getConversation(conversation.id) ?? conversation);
}

/**
 * A `call>` line from @system in the two people's DM: `person` did not answer `from`'s voice call (Can #40093). It alerts
 * `person`, as a message there does, unless they keep `from` quiet. Of a call in `room` it names the room and, once the
 * call is written down there, where (Can #40594).
 */
export function postMissedCall(ctx: BusContext, person: string, from: string, quiet: boolean, room?: CallRoom, written?: number): void {
  const { db } = ctx;
  const now = Date.now();
  const place = room ? ` in ${room.name}${written === undefined ? "" : `. What is said there is written under #${written}`}` : "";
  const conversation = db.dmOf(from, person, now);
  const message = db.insertMessage({
    conversationId: conversation.id,
    from: SYSTEM_AGENT_ID,
    fromKind: "agent",
    text: `${CALL_SYSTEM_SOURCE}> 📞 @${person} missed a call from @${from}${place}`,
    files: [],
    createdAt: now,
    recipients: [],
    wake: [],
    expiresAt: now,
    systemSource: CALL_SYSTEM_SOURCE,
  });
  ctx.hub.publishMessage(message, db.getConversation(conversation.id) ?? conversation, quiet ? person : from);
}

/** GET /api/conversations/:id/messages?beforeSeq=&limit= (the website's pages). */
/** Most threads listed per conversation. */
const MAX_THREADS = 200;

/**
 * GET /api/conversations/:id/threads[?q=words], for whoever may read the conversation (Ümit #18992); `q` keeps the
 * threads whose title or messages hold every word (Ümit #19056).
 */
export function getThreads(ctx: BusContext, conversationId: string, url: URL, reader: Reader): ThreadsResponse {
  const conversation = ctx.db.getConversation(conversationId);
  if (!conversation || !mayRead(ctx, conversation, reader)) {
    throw new HttpError(404, `Unknown conversation "${conversationId}"`);
  }
  const words = (url.searchParams.get("q") ?? "").split(/\s+/).filter(Boolean).slice(0, 10);
  // `movable=SEQ` (Ümit #34192, #34609, Codex #34328): only the threads thread SEQ may move into (titled, not
  // sub-threads, not deleted, not itself; for an untitled SEQ the older ones first, see titledThreads), chosen before
  // the limit. Whether SEQ has a title is all that is read of it, and only for a reader of its room. `before=SEQ`
  // (Ümit #36115, Codex #36217): the threads and sub-threads message SEQ may move into, not deleted, those begun before
  // it chosen first, so a room's many newer threads do not crowd them out; nothing of SEQ is read.
  const movable = url.searchParams.get("movable");
  const before = url.searchParams.get("before");
  if (movable !== null && before !== null) throw new HttpError(400, "movable and before go one at a time");
  const seq = movable === null && before === null ? undefined : Number(movable ?? before);
  if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 1)) throw new HttpError(400, `${movable === null ? "before" : "movable"} must be a message number`);
  if (seq === undefined) return { threads: ctx.db.titledThreads(conversation.id, MAX_THREADS, words) };
  if (before !== null) return { threads: ctx.db.titledThreads(conversation.id, MAX_THREADS, words, { seq, titled: false, subThreads: true }) };
  const mover = ctx.db.getMessage(seq);
  const from = mover ? ctx.db.getConversation(mover.conversationId) : null;
  const titled = !!mover?.threadTitle && !!from && mayRead(ctx, from, reader);
  return { threads: ctx.db.titledThreads(conversation.id, MAX_THREADS, words, { seq, titled }) };
}

export function getMessages(
  ctx: BusContext,
  conversationId: string,
  url: URL,
  reader: Reader
): MessagesResponse {
  const conversation = ctx.db.getConversation(conversationId);
  if (!conversation || !mayRead(ctx, conversation, reader)) {
    throw new HttpError(404, `Unknown conversation "${conversationId}"`);
  }
  const parseIntParam = (key: string): number | null => {
    const raw = url.searchParams.get(key);
    if (raw === null || raw === "") return null;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new HttpError(400, `${key} must be a positive integer`);
    }
    return value;
  };
  const limit = Math.min(parseIntParam("limit") ?? DEFAULT_PAGE, MAX_PAGE);
  // `items`: a room with threads on (Can #29900, #29928): what it shows, a thread as its first message with a summary
  // for its bar, newest activity first; the thread's replies load when it is opened (getChainMessages).
  const items = parseIntParam("items");
  if (items !== null) {
    const page = ctx.db.roomItems(conversation.id, parseIntParam("before"), Math.min(items, MAX_PAGE));
    const roots = new Set(page.threads);
    const threads = threadSummaries(ctx, page.messages.filter((m) => roots.has(m.seq)), reader.id);
    const before = page.active.size < Math.min(items, MAX_PAGE) ? undefined : Math.min(...page.active.values());
    return { messages: page.messages, ...(threads.length > 0 ? { threads } : {}), ...(before === undefined ? {} : { before }) };
  }
  const messages = ctx.db.listMessages(conversation.id, parseIntParam("beforeSeq"), limit);
  const threads = offPageThreads(ctx, messages);
  const following = reader.kind === "human" ? ctx.hub.followedBy(reader.id, messages) : [];
  return { messages, ...(threads.length > 0 ? { threads } : {}), ...(following.length > 0 ? { following } : {}) };
}

/**
 * The bars of the threads starting at `roots` (their first messages) and of their sub-threads, for `reader` (Can
 * #29928, #29935: whether any reply is unread, not how many): size, newest message, and the newest reply by someone else
 * and the newest that mentions the reader. The reader's read marks stay in their browser, which compares.
 */
function threadSummaries(ctx: BusContext, roots: readonly Message[], reader: string): ThreadInfo[] {
  if (roots.length === 0) return [];
  const infos = new Map<number, ThreadInfo>();
  const info = (seq: number, parent?: number): ThreadInfo => {
    let found = infos.get(seq);
    if (!found) {
      const title = ctx.db.threadTitleOf(seq)?.title;
      found = { seq, ...(title ? { title } : {}), replies: 0, lastSeq: seq, ...(parent === undefined ? {} : { parent }) };
      infos.set(seq, found);
    }
    return found;
  };
  const firsts = new Map(roots.map((m) => [m.seq, m]));
  for (const root of roots) info(root.seq);
  for (const reply of ctx.db.chainReplies([...firsts.keys()])) {
    const knot = reply.knots.at(-1);
    const mark = { seq: reply.seq, from: reply.from, at: reply.at };
    // A sub-thread's start is a reply in its thread (and starts the sub-thread); what is under it is the sub-thread's.
    const scope = knot === undefined || knot === reply.seq ? reply.root : knot;
    const own = info(scope, scope === reply.root ? undefined : reply.root);
    if (knot === reply.seq) info(knot, reply.root);
    own.replies++;
    own.lastSeq = Math.max(own.lastSeq, reply.seq);
    // A thread sits at its newest message, its first one included: a sub-thread moved in from before it began (Ümit
    // #34609) counts and can be unread as ever, but takes the thread no further back than its start (Codex #34735).
    const top = info(reply.root);
    if (own !== top) own.latest = mark;
    if (reply.seq > reply.root) top.latest = mark;
    else if (!top.latest) {
      const first = firsts.get(reply.root)!;
      top.latest = { seq: first.seq, from: first.from, at: first.createdAt };
    }
    if (reply.from === reader) continue;
    own.unread = mark;
    if (mentionedIds(reply.text).includes(reader)) own.mention = mark;
  }
  return [...infos.values()];
}

/** GET /api/conversations/:id/threads/:seq/messages: the whole reply chain of message `seq`, when its thread opens. */
export function getChainMessages(ctx: BusContext, conversationId: string, seq: number, reader: Reader): MessagesResponse {
  const conversation = ctx.db.getConversation(conversationId);
  if (!conversation || !mayRead(ctx, conversation, reader)) {
    throw new HttpError(404, `Unknown conversation "${conversationId}"`);
  }
  const messages = ctx.db.chainMessages(seq);
  if (!messages.some((m) => m.seq === seq && m.conversationId === conversation.id)) {
    throw new HttpError(404, `#${seq} is not in this conversation`);
  }
  return { messages };
}

/**
 * The threads (and sub-threads) of `page`'s messages whose first message is older than the page, with title and size
 * (Can #29795, codex #29815): each message carries its thread (Message.threadId, threadKnots), not what it is called
 * or how big it is. A chain whose first message is older counts only once it is a thread (threadRootOf's rule).
 */
function offPageThreads(ctx: BusContext, page: readonly Message[]): ThreadInfo[] {
  const first = page[0]?.seq;
  if (first === undefined) return [];
  const threads = new Map<number, ThreadInfo | null>();
  const note = (seq: number, parent?: number): void => {
    if (threads.has(seq)) return;
    if (parent === undefined && ctx.db.chainThreadOf(seq) === null) {
      threads.set(seq, null);
      return;
    }
    const title = ctx.db.threadTitleOf(seq)?.title;
    threads.set(seq, { seq, ...(title ? { title } : {}), ...ctx.db.threadSize(seq), ...(parent === undefined ? {} : { parent }) });
  };
  for (const m of page) {
    const root = m.threadId ?? m.seq;
    if (root < first) note(root);
    const sub = m.threadKnots?.at(-1);
    if (sub !== undefined && sub < first) note(sub, root);
  }
  return [...threads.values()].filter((t): t is ThreadInfo => t !== null);
}

/** `message` without anything it says, and nothing of the conversation it is in but its id and kind: number, time, receipts. */
function receiptsOnly(
  { seq, id, conversationId, from, fromKind, createdAt, expiresAt, receipts, systemSource }: Message,
  { kind }: Conversation
): { message: Message; conversation: Conversation } {
  return {
    message: { seq, id, conversationId, from, fromKind, text: "", files: [], createdAt, expiresAt, receipts, ...(systemSource ? { systemSource } : {}) },
    conversation: { id: conversationId, kind, members: [], addressed: [], createdAt, lastMessageAt: createdAt },
  };
}

/**
 * GET /api/messages/:seq: the message with its receipts, its conversation and where it is in it (DeliveryWhere: a reply
 * refused because its message moved names where it is now, with titles; Codex #35131); with `waitMs`, first waits
 * (≤ 30 s) until every recipient has it (`until=delivered`, default) or has seen it (`until=seen`). With `of=woken` only
 * those it woke need to have seen it: the others read it at their next turn, so for them it is enough that they have it,
 * or are offline.
 */
export async function getMessageReceipts(
  ctx: BusContext,
  seq: number,
  url: URL,
  /** The request's reader, as it is when asked. */
  readerNow: () => Reader
): Promise<{ message: Message; conversation: Conversation; where?: DeliveryWhere }> {
  const reader = readerNow();
  const current = ctx.db.getMessage(seq);
  const own = current ? ctx.db.getConversation(current.conversationId) : null;
  if (!current || !own) throw new HttpError(404, `Unknown message ${seq}`);
  // Numbers are sequential, so saying it exists gives nothing away; saying why spares people a dead end (Can, 15 Nov).
  if (!mayRead(ctx, own, reader)) {
    // The status extension asks whether its own notices reached their agents: that alone, not what a notice says, as any
    // agent of its machine can give its name (Codex #40453).
    if (reader.kind === "agent" && current.systemSource === reader.id) return receiptsOnly(current, own);
    throw new HttpError(403, `#${seq} is in a conversation you are not in`);
  }
  const withConversation = (message: Message, conversation: Conversation): { message: Message; conversation: Conversation; where?: DeliveryWhere } => {
    const where = ctx.hub.whereOf(message, conversation);
    return { message, conversation, ...(where ? { where } : {}) };
  };
  const until = url.searchParams.get("until") ?? "delivered";
  if (until !== "delivered" && until !== "seen") throw new HttpError(400, 'until must be "delivered" or "seen"');
  const ofWoken = url.searchParams.get("of") === "woken";
  /** Whether nothing more of a receipt is waited for, by the message's wake list as it is now. */
  const doneBy = ({ wake }: Message) => (r: Receipt): boolean => {
    if (until === "delivered") return r.deliveredAt !== null;
    if (r.seenAt !== null) return true;
    return ofWoken && wake !== undefined && !wake.includes(r.to) && (r.deliveredAt !== null || ctx.hub.deliveryTargets(r.to).length === 0);
  };
  const waitMs = Math.min(Math.max(Number(url.searchParams.get("waitMs") ?? 0) || 0, 0), MAX_RECEIPT_WAIT_MS);
  if (waitMs === 0 || current.receipts.every(doneBy(current))) return withConversation(current, own);
  const deadline = Date.now() + waitMs;
  let latest: Message | null = current;
  // Handed on meanwhile, it woke someone else, who is waited for too, in what is left of the time (Codex, PR 108).
  while (latest && !latest.deletedAt && !latest.receipts.every(doneBy(latest))) {
    if (!(await ctx.hub.waitForReceipts(seq, doneBy(latest), Math.max(0, deadline - Date.now())))) break;
    latest = ctx.db.getMessage(seq);
  }
  // Moved while it waited (Codex #35197: its thread into a room this reader is not in), or the reader's role taken away:
  // what it is now, and where, only to whom may read that room now; to anyone else it is gone, as an unknown message is.
  latest = ctx.db.getMessage(seq);
  const there = latest ? ctx.db.getConversation(latest.conversationId) : null;
  if (!latest || !there || !mayRead(ctx, there, readerNow())) throw new HttpError(404, `Unknown message ${seq}`);
  return withConversation(latest, there);
}

/**
 * Why `writer` may not delete or move `message` of `conversation`, written by someone else, or undefined when they may
 * (Can #36411: "Move and delete makes sense; edit requires more justification"): a person in its conversation (any
 * person, in @all) deletes or moves an agent's message as their own. Not @system's notices (but what was said in a room's call), not an agent's task (an
 * approval, a task or a bug: its writer withdraws it), never another person's message, and never by an agent.
 * `act`: "move" is one message with or without its answers (moveMessage). That way a member moves another person's too,
 * in a room or project (Can #40910), but not out of a DM or group DM, nor within it (isPrivateTalk: said to the people
 * in it, Codex #40870); and a task, which stays in its room there (Ümit #40716). "move thread" is a message of an
 * agent's thread (threadMoveRefusal).
 */
function othersMessageRefusal(writer: { id: string; kind: string }, message: Message, conversation: Conversation, act: "delete" | "move" | "move thread"): string | undefined {
  const whose = `#${message.seq} is @${message.from}'s`;
  const verb = act === "delete" ? "delete" : "move";
  if (writer.kind !== "human") return `${whose}; only its writer ${verb}s it`;
  if (message.fromKind !== "agent" && act === "move") {
    if (isPrivateTalk(conversation)) return `${whose}, in a direct message: there you move only your own messages, the copies you forwarded and agents'`;
  } else if (message.fromKind !== "agent") return `${whose}; you ${verb} only your own messages${verb === "move" ? ", the copies you forwarded" : ""} and agents'`;
  // What was said in a room's call can go: it may be wrong, or not for writing down (Can #40096).
  const spoken = isSpokenLine(message) && verb === "delete";
  if (message.from === SYSTEM_AGENT_ID && !spoken) return `${whose}: @system's notices are not ${verb}d by hand`;
  if (message.task && act !== "move") return `${whose} ${message.task.type}: only its writer ${verb}s it`;
  if (conversation.kind !== "all" && !conversation.members.includes(writer.id)) {
    return `You are not in ${conversationLabel(conversation)}: only its members ${verb} its ${act === "move" ? "" : "agents' "}messages`;
  }
  return undefined;
}

/**
 * Why `what` ("#12", "The thread #12"), whose first message is `root`, may not take the rest of `chain` along (Codex
 * #36475), or undefined when it may: all of them `writer`'s, or theirs to move by the same rule (othersMessageRefusal). @system's notices on a message
 * that moves go with it (Ümit #51364: an approval always has some, so it never went with its answers), but not out of a
 * direct message or within it: a notice can hold another person's words there, as the reason for a Deny. Nor one whose
 * own message is not going (left behind when that one moved alone, db.leaveAnswers): a task's stays in its room as the
 * task does (Codex #51379).
 */
function carriedRefusal(ctx: BusContext, writer: { id: string; kind: string }, what: string, root: number, chain: readonly number[], source: Conversation, act: "move" | "move thread"): string | undefined {
  for (const n of chain) {
    if (n === root) continue;
    const message = ctx.db.getMessage(n);
    if (!message || message.from === writer.id) continue;
    const about = message.from === SYSTEM_AGENT_ID ? message.quote?.seq : undefined;
    if (act === "move" && about !== undefined && chain.includes(about) && !isPrivateTalk(source)) continue;
    const refused = othersMessageRefusal(writer, message, source, act);
    if (refused) return `${what} would take #${n} along, and ${refused}`;
  }
  return undefined;
}

/**
 * Message `before` was edited: whom its text now @mentions and did not before is told as by a new message (Can #41243).
 * A person's edit gives each such agent of the conversation the message again, as it is now, with a turn; not one it
 * woke already, which is on it or passed it on (op=handoff). A task's text wakes nobody (its assignees are woken by the task), nor does an agent's
 * edit, as its mentions never do. People newly named are alerted.
 */
function tellNewlyNamed(ctx: BusContext, writer: ParticipantRecord, before: Message, conversation: Conversation): void {
  const { db, hub } = ctx;
  const after = db.getMessage(before.seq) ?? before;
  let agents: string[] = [];
  if (writer.kind === "human" && !after.task) {
    const had = mentionedParticipants(ctx, before.text);
    const named = mentionedParticipants(ctx, after.text).filter((id) => !had.includes(id));
    const everyone = mentionedIds(after.text).includes(ALL_CONVERSATION_ID) && !mentionedIds(before.text).includes(ALL_CONVERSATION_ID);
    const woken = [...(after.wake ?? []), ...db.handoffsOf(after.seq)];
    agents = recipientsFor(ctx, conversation, writer.id)
      .map((agent) => agent.id)
      .filter((id) => (everyone || named.includes(id)) && !woken.includes(id) && conversation.notify?.[id] !== "none");
  }
  if (agents.length > 0) {
    db.db.transaction(() => {
      db.setMessageWake(after.seq, [...(after.wake ?? []), ...agents]);
      db.sendAgain(after.seq, agents);
    })();
  }
  const isHuman = (id: string): boolean => hub.isHuman(id);
  const told = addressedPeople(before, conversation, isHuman);
  const people = addressedPeople(after, conversation, isHuman).filter((id) => !told.includes(id));
  hub.edited(db.getMessage(after.seq) ?? after, conversation, agents, people);
}

/**
 * POST /api/messages/:seq/edit {from, text} and /delete {from} (Ümit #10890): its writer, signed in as itself
 * (checkWriter). Tasks are withdrawn, not edited or deleted: their steps and inboxes refer to the text. A bug is the
 * exception (Can #31589): its description is edited, and deleting its message deletes the bug. A person in its
 * conversation deletes an agent's message too (Can #36411; othersMessageRefusal), shown as deleted by them; only its
 * writer edits it. Whom an edit newly @mentions is told (tellNewlyNamed); with `addMentioned`, a person's adds those of
 * them who are not members, who get the message once, as it is now.
 */
export async function changeMessage(ctx: BusContext, req: Request, seq: number, action: "edit" | "delete"): Promise<{ message: Message }> {
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  const message = ctx.db.getMessage(seq);
  let conversation = message ? ctx.db.getConversation(message.conversationId) : null;
  if (!message || !conversation || !mayRead(ctx, conversation, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
    throw new HttpError(404, `Unknown message ${seq}`);
  }
  const others = message.from !== writer.id;
  if (others) {
    const refused = action === "edit" ? `#${seq} is @${message.from}'s; only its writer edits it` : othersMessageRefusal(writer, message, conversation, action);
    if (refused) throw new HttpError(403, refused);
  }
  if (message.deletedAt) throw new HttpError(409, `#${seq} is deleted already`);
  if (message.task && message.task.type !== "bug") throw new HttpError(409, `#${seq} is a task: withdraw it instead`);
  if (action === "edit") {
    if (typeof body.text !== "string") throw new HttpError(400, "text must be a string");
    const text = withDisplayNameMentions(ctx, body.text.trim());
    // A forwarded copy's note may be emptied: the copy is still there (Can #12470).
    if (text === "" && message.files.length === 0 && !message.forwarded) throw new HttpError(400, "The text is empty: delete the message instead");
    if (text.length > MAX_TEXT_LENGTH) throw new HttpError(400, `text is longer than ${MAX_TEXT_LENGTH} characters`);
    if (text !== message.text) {
      ctx.db.editMessage(seq, text);
      if (writer.kind === "human" && (conversation.kind === "group" || conversation.kind === "project")) {
        const had = mentionedParticipants(ctx, message.text);
        const newcomers = mentionedToAdd(ctx, body.addMentioned, text, [...conversation.members, ...had]);
        if (newcomers.length > 0) conversation = addMembers(ctx, conversation, newcomers, undefined, message.task ? undefined : seq);
      }
      tellNewlyNamed(ctx, writer, message, conversation);
    }
  } else {
    // An agent's message deleted by a person says by whom (Can #36411).
    ctx.db.deleteMessage(seq, others ? writer.id : undefined);
    // Deleting a "@system ping …" takes its reminder back.
    ctx.reminders?.sourceDeleted(seq);
    ctx.hub.messageChanged(ctx.db.getMessage(seq) ?? message, conversation);
  }
  const changed = ctx.db.getMessage(seq) ?? message;
  ctx.review?.onChanged(changed);
  // The task extension keeps a copy of a bug's message for the Inbox: give it the new text.
  if (changed.task && action === "edit") await ctx.extensions?.posted({ message: changed, conversation });
  return { message: changed };
}

/**
 * POST /api/messages/:seq/title {from, title, sub?} (Can #17615): anyone who may read its conversation titles the thread
 * message `seq` is in (`seq` its root or any reply in it); a person's later title replaces it, an agent's is refused
 * (agents name a thread once, Can #29723). A person may also title a reply
 * chain that is no thread yet, its first message alone included: that makes it one (Ümit #19573, "New thread…"), as a
 * person's reply would. So may an agent whose own message starts that chain: a bench agent opens a thread for its
 * report and sub-threads under it (Ümit #25765, compactor #25829). With `sub` (Ümit #23979, #23985), `seq` starts a sub-thread of the thread it is in: it must be
 * inside a thread, not the thread's first message, neither inside a sub-thread nor above one (one level). The root, as
 * it is now, goes to the viewers in a "changed" frame, so open pages show the title at once.
 */
export async function titleThread(ctx: BusContext, req: Request, seq: number): Promise<{ message: Message }> {
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  const message = ctx.db.getMessage(seq);
  const conversation = message ? ctx.db.getConversation(message.conversationId) : null;
  if (!message || !conversation || !mayRead(ctx, conversation, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
    throw new HttpError(404, `Unknown message ${seq}`);
  }
  if (body.sub !== undefined && typeof body.sub !== "boolean") throw new HttpError(400, "sub must be true or false");
  const title = checkedTitle(body.title, "title");
  let root: number | null;
  let parent: number | undefined;
  if (body.sub) {
    const sub = ctx.db.subThreadOf(seq);
    if (sub === seq) throw new HttpError(400, `#${seq} starts a sub-thread already; title it without sub to rename it`);
    if (sub !== null) throw new HttpError(400, `#${seq} is inside sub-thread #${sub}; a sub-thread has no sub-threads`);
    parent = ctx.db.chainThreadOf(seq) ?? undefined;
    if (parent === undefined) throw new HttpError(400, `#${seq} is not inside a thread; a sub-thread starts at a message inside one`);
    if (parent === seq) throw new HttpError(400, `#${seq} is a thread's first message; a sub-thread starts at a message inside the thread`);
    const below = ctx.db.subThreadBelow(seq);
    if (below !== null) throw new HttpError(400, `Sub-thread #${below} starts below #${seq}; a sub-thread has no sub-threads`);
    root = seq;
  } else {
    const chain = ctx.db.threadRootOf(seq) === null ? ctx.db.chainRootOf(seq) : null;
    const own = chain !== null && ctx.db.getMessage(chain)?.from === writer.id;
    root = ctx.db.threadRootOf(seq) ?? (writer.kind === "human" || own ? chain : null);
  }
  if (root === null) throw new HttpError(409, `#${seq} is not in a thread (a reply chain a person has replied in or titled, or that you started)`);
  // An agent names a thread once; only a person renames it (Can #29723). An agent's other title is its view that the
  // message belongs elsewhere: @system says so under the message, for the people to judge (Can #29727). A model's
  // title (the bug form's; Can #32056) is no agent's: an agent may still replace it once. Nor is the first line of a bug
  // its writer filed without a title, kept as such (not compared with the text, which changes; Codex #50837).
  const current = writer.kind === "human" ? null : ctx.db.threadTitleOf(root);
  if (current && current.setBy !== GENERATED_TITLE_BY && !(current.untitled && current.setBy === writer.id)) {
    const now = Date.now();
    const note = ctx.db.insertMessage({
      conversationId: conversation.id,
      from: SYSTEM_AGENT_ID,
      fromKind: "agent",
      text: `${THREAD_SYSTEM_SOURCE}> @${writer.id} thinks this message belongs to a different thread: "${title}"`,
      files: [],
      createdAt: now,
      recipients: [],
      replyToSeq: seq,
      wake: [],
      systemSource: THREAD_SYSTEM_SOURCE,
      expiresAt: now + NOTICE_HOLD_MS,
    });
    // Shown, not delivered: nobody is woken or notified.
    ctx.hub.showMessage(note, conversation);
    throw new HttpError(
      409,
      `#${root} is titled already ("${current.title}"${current.setBy ? `, by @${current.setBy}` : ""}) and keeps it: an agent names a thread once; only a person renames it. @system noted under #${seq} (#${note.seq}) that you think it belongs to a different thread, "${title}"; nothing more to do.`
    );
  }
  ctx.db.setThreadTitle(conversation.id, root, title, writer.id, Date.now(), parent);
  const titled = ctx.db.getMessage(root);
  if (!titled) throw new HttpError(404, `Unknown message ${root}`);
  ctx.hub.messageChanged(titled, conversation);
  return { message: titled };
}

/** A thread title as given: one line, not empty, at most THREAD_TITLE_CHARS. */
function checkedTitle(value: unknown, field: string): string {
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`);
  const title = value.trim();
  if (title === "") throw new HttpError(400, "The title is empty");
  if (/[\r\n]/.test(title)) throw new HttpError(400, "A title is one line");
  if (title.length > THREAD_TITLE_CHARS) throw new HttpError(400, `A title is at most ${THREAD_TITLE_CHARS} characters (this one is ${title.length})`);
  return title;
}

/**
 * POST /api/messages/:seq/move {from, intoThread} (Ümit #24785): a person moves a message of theirs (one they wrote, or
 * a copy they forwarded: its writer is its forwarder), an agent's in a conversation they are in, or another person's in a
 * room they are in, not in a DM (othersMessageRefusal), into another thread of the same conversation, `intoThread` that
 * thread's first message (titled or not, a sub-thread's start too). Only where it is in the chain changes: it now
 * answers the thread's newest message written before it (its last one, for a message newer than the thread), so it
 * lands at the end there; its number, time, text and files stay, and nobody is notified or woken again. Open pages get
 * it in a "changed" frame. What is not the mover's own says who moved it where it is now (Message.movedBy).
 *
 * An answered one goes as `withAnswers` says (Ümit #40716: she had answered an agent's message inside a long thread,
 * and could not move it). False: alone; its answers stay in their thread, in place, their quotes saying that it moved
 * (db.leaveAnswers). True: everything under it goes too, all of it or nothing: only what the mover may move (Codex
 * #36475: not another person's words in a DM), @system's notices along with what they are about, and, with `expectedRevision`, exactly what the
 * window counted, from where it showed it (moveSummary; else 409). Without `withAnswers`, as before there was a choice:
 * a loose message's answers (agents'; a person's would make it a thread) go with it, and one answered in a thread is
 * refused.
 *
 * With `toConversationId` (Ümit #36115: "moving a paragraph in to another room and another thread like moving a thread"),
 * it goes to that room, project or group, as Move thread takes a thread there (moveThread: the same rooms, the same
 * `moved>` note where it was, the same frames): into its thread `intoThread`, else into the room as it is (no thread).
 * It stops answering the message it answered where it was. The same room needs `intoThread`: it is in it already.
 */
export async function moveMessage(ctx: BusContext, req: Request, seq: number): Promise<MoveMessageResponse> {
  const { db, hub } = ctx;
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  const toId = body.toConversationId ?? undefined;
  if (toId !== undefined && (typeof toId !== "string" || toId.trim() === "")) throw new HttpError(400, "toConversationId must be a conversation id");
  const into = body.intoThread ?? undefined;
  if (into !== undefined && (typeof into !== "number" || !Number.isSafeInteger(into) || into < 1)) {
    throw new HttpError(400, "intoThread must be a thread's first message number");
  }
  // In its own conversation it goes into a thread: only another room named needs none.
  if (into === undefined && toId === undefined) throw new HttpError(400, "intoThread must be a thread's first message number");
  const withAnswers = body.withAnswers ?? undefined;
  if (withAnswers !== undefined && typeof withAnswers !== "boolean") throw new HttpError(400, "withAnswers must be true or false");
  const expectedRevision = body.expectedRevision ?? undefined;
  if (expectedRevision !== undefined && typeof expectedRevision !== "string") throw new HttpError(400, "expectedRevision must be a message's revision");
  const message = db.getMessage(seq);
  const conversation = message ? db.getConversation(message.conversationId) : null;
  if (!message || !conversation || !mayRead(ctx, conversation, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
    throw new HttpError(404, `Unknown message ${seq}`);
  }
  if (writer.kind !== "human") throw new HttpError(403, "Only a person moves a message");
  const others = message.from !== writer.id;
  // It and everything under it: its answers, theirs, a sub-thread there. Alone, all but itself stays.
  const chain = db.chainSeqs(seq);
  const answers = chain.filter((n) => n !== seq);
  const going = withAnswers === false ? [seq] : chain;
  if (others) {
    const refused = othersMessageRefusal(writer, message, conversation, "move");
    if (refused) throw new HttpError(403, refused);
  }
  // My own loose message moved without the choice takes everything along, as it always did.
  if (withAnswers || (others && withAnswers === undefined)) {
    const refused = carriedRefusal(ctx, writer, `#${seq}`, seq, chain, conversation, "move");
    if (refused) throw new HttpError(403, refused);
  }
  if (message.deletedAt) throw new HttpError(409, `#${seq} is deleted`);
  const current = db.threadRootOf(seq);
  const summary = threadSummary(message, chain);
  if (expectedRevision !== undefined && expectedRevision !== summary.revision) {
    const where = `${current === null ? "" : `the thread ${threadName(ctx, current)} of `}${conversationLabel(conversation)}`;
    throw new HttpError(409, `#${seq} moved, or what answers it changed, since you looked: with its answers it is ${summary.messages} message${summary.messages === 1 ? "" : "s"} now, in ${where}. Nothing was moved.`, { ...summary });
  }
  const target = toId === undefined ? conversation : db.getConversation(toId.trim());
  if (!target) throw new HttpError(404, `Unknown conversation "${toId}"`);
  const label = conversationLabel(target);
  const across = target.id !== conversation.id;
  // To another room by Move thread's rules: a member of both, and only to a room, project or group.
  if (across) {
    // A task (an approval, a task, a bug), this message or an answer that would go with it, stays in its room: the
    // Tasks list keeps where it was asked, and an assignee outside the new room could no longer answer it (Codex #36217).
    const task = going.find((n) => db.getMessage(n)?.task);
    if (task !== undefined) throw new HttpError(400, `#${task} is a task: it stays in its room${task === seq ? "" : `, and #${seq} with it`}`);
    if (conversation.kind !== "all" && !conversation.members.includes(writer.id)) {
      throw new HttpError(403, `You are not in ${conversationLabel(conversation)}: only its members move its messages`);
    }
    if (target.kind !== "group" && target.kind !== "project") {
      throw new HttpError(400, `A message moves only to a room, project or group, not to ${target.kind === "dm" ? "a direct message" : "@all"}`);
    }
    if (!target.members.includes(writer.id)) throw new HttpError(403, "You are not a member of that room: a message moves only to a room you are in");
  } else if (into === undefined) throw new HttpError(400, `#${seq} is in ${label} already: pick one of its threads, or another room`);
  if (into === seq) throw new HttpError(400, `#${seq} cannot go into itself`);
  let thread = "";
  if (into !== undefined) {
    const intoMessage = db.getMessage(into);
    if (!intoMessage) throw new HttpError(400, `There is no thread #${into}`);
    // As Move thread: a thread whose first message was deleted takes nothing more (antigravity-benchmark #36212).
    if (intoMessage.deletedAt) throw new HttpError(400, `#${into} is deleted: pick another thread`);
    if (intoMessage.conversationId !== target.id) throw new HttpError(400, `#${into} is in another conversation, not ${label}: pick its room to move it there`);
    if (db.threadRootOf(into) !== into) throw new HttpError(400, `#${into} is not the first message of a thread`);
    thread = threadName(ctx, into);
    if (current === into) throw new HttpError(400, `#${seq} is in the thread ${thread} already`);
    const below = withAnswers !== false && intoMessage.threadParent !== undefined ? db.subThreadBelow(seq) : null;
    if (below !== null) throw new HttpError(400, `The sub-thread #${below} would go with #${seq}, and ${thread} is a sub-thread, which holds none: pick a thread, or move #${seq} alone`);
  }
  if (current === seq) throw new HttpError(400, `#${seq} starts a thread of its own: moving it would break that thread`);
  if (current !== null && withAnswers === undefined && answers.length > 0) throw new HttpError(400, `#${seq} has replies in its thread: moving it would split that thread`);
  // A reply is always newer than what it answers (the threads are built that way).
  const after = into === undefined ? null : db.threadMessageBefore(into, seq);
  if (into !== undefined && after === null) throw new HttpError(400, `#${seq} was written before the thread ${thread} began: it goes only into a thread older than itself`);
  const now = Date.now();
  // All or nothing: an interrupted write never leaves it reparented without saying who moved it (Codex #36502).
  const note = db.db.transaction(() => {
    if (withAnswers === false) db.leaveAnswers(seq);
    else db.reparentSubThreads(answers, into ?? seq);
    // With what is under it still, as Move thread moves a thread's chain.
    if (across) db.moveThread(seq, target.id);
    // What it answered stays where it was: that quote would show the old room's text in the new one.
    db.setReplyTo(seq, after);
    // Their writers did not put them there: said on each where it is now (Codex #36475).
    db.setMovedBy(going, writer.id);
    // A person put it where it belongs, with anything under it: no longer flagged as in the wrong place (Ümit #35075).
    db.clearMisplaced(going);
    if (!across) return undefined;
    const along = going.length - 1;
    return db.insertMessage({
      conversationId: conversation.id,
      from: SYSTEM_AGENT_ID,
      fromKind: "agent",
      // The thread it went into is named only there (Codex #34321); another's message, whose it was (Can #36411).
      text: `${MOVED_SYSTEM_SOURCE}> @${writer.id} moved ${others ? `@${message.from}'s message` : "the message"} #${seq}${along > 0 ? ` and ${along === 1 ? "its answer" : `its ${along} answers`}` : ""} to ${label}`,
      files: [],
      createdAt: now,
      recipients: [],
      wake: [],
      systemSource: MOVED_SYSTEM_SOURCE,
      expiresAt: now + NOTICE_HOLD_MS,
    });
  })();
  const from = db.getConversation(conversation.id) ?? conversation;
  const to = db.getConversation(target.id) ?? target;
  tellMoved(ctx, going, from, to);
  // Its answers left in no thread: each begins a chain of its own now, for everything under it.
  if (withAnswers === false && message.threadId === undefined) for (const n of answers) hub.messageChanged(db.getMessage(n)!, from);
  if (note) {
    // Shown, not delivered: no agent is woken and nobody is notified.
    hub.showMessage(note, from);
    // The rooms' order in the list, and pinned messages, changed with it.
    hub.conversationsChanged();
  }
  return { message: db.getMessage(seq) ?? message, conversation: to, ...(note ? { note } : {}) };
}

/**
 * Tells open pages that messages `moved` went from room `from` to `to` (or to another thread of the same room): each, as
 * it is now, in a "changed" frame. The room they left only drops them: nothing of where they went (the thread there, the
 * message they now answer) reaches people who may not read that room (Codex #34321). And the answers any of them left
 * behind earlier or now: how far it moved shows in their quotes (Quote.moved; Ümit #40716).
 */
function tellMoved({ db, hub, review }: BusContext, moved: readonly number[], from: Conversation, to: Conversation): void {
  if (to.id !== from.id) review?.onMoved(moved, to);
  for (const n of moved) {
    const message = db.getMessage(n);
    if (!message) continue;
    if (to.id !== from.id) {
      const { quote: _quote, threadId: _threadId, threadKnots: _knots, threadParent: _parent, ...leaving } = message;
      hub.messageChanged(leaving, from, true);
    }
    hub.messageChanged(message, to, true);
  }
  for (const n of db.answersLeft(moved)) {
    const answer = db.getMessage(n);
    const room = answer && db.getConversation(answer.conversationId);
    if (room) hub.messageChanged(answer, room);
  }
}

/**
 * Thread `chain` (chainSeqs: `root` and everything under it, oldest first) as Move's window shows it and the mover
 * confirms it (Codex #36905, #36947): how many messages, and a revision of exactly which and where they are, the room,
 * the thread and the sub-thread, so any change to them, and a move of them all together, shows.
 */
function threadSummary(root: Message, chain: number[]): MoveThreadSummary {
  const shown = [root.conversationId, root.threadId ?? root.seq, root.threadKnots?.at(-1) ?? "", ...chain];
  return { messages: chain.length, revision: createHash("sha256").update(shown.join(",")).digest("base64url").slice(0, 16) };
}

/** Thread `root` as the Hub's answers name it: its title in quotes, else its first message's number. */
function threadName(ctx: BusContext, root: number): string {
  const titled = ctx.db.threadTitleOf(root);
  return titled ? `"${titled.title}"` : `#${root}`;
}

/**
 * Why `writer` may not move thread `root` (its first message) of `source`, carrying `chain` (chainSeqs), or undefined
 * when they may, wherever it goes (Ümit #25686, Can #36411): a person in its room. A thread an agent began goes by the
 * rule for an agent's message (antigravity-benchmark #36903; othersMessageRefusal): not an agent's task, and only when
 * everything it carries is that person's to move too (not another person's message, @system's or an agent's task). A
 * person's thread, mine or another's, carries everything, as ever (Ümit #25686: the room's members keep it in order).
 * But out of a direct message, or within it, no thread takes another person's words along: they were said to the people
 * in it (isPrivateTalk; Can #41918).
 * Move thread's POST refuses by it, and its GET says it, so every Move thread… of the page offers only what the Hub
 * moves.
 */
function threadMoveRefusal(ctx: BusContext, writer: { id: string; kind: string }, root: Message, source: Conversation, chain: number[]): string | undefined {
  if (writer.kind !== "human") return "Only a person moves a thread";
  if (source.kind !== "all" && !source.members.includes(writer.id)) return `You are not in ${conversationLabel(source)}: only its members move its threads`;
  if (isPrivateTalk(source)) {
    const theirs = chain.map((n) => ctx.db.getMessage(n)).find((m) => m?.fromKind === "human" && m.from !== writer.id && m.deletedAt === undefined);
    if (theirs) {
      const whose = `#${theirs.seq} is @${theirs.from}'s, in a direct message: there you move only your own and agents' messages`;
      return theirs.seq === root.seq ? whose : `The thread #${root.seq} would take #${theirs.seq} along, and ${whose}`;
    }
  }
  if (root.fromKind !== "agent" || root.from === writer.id) return undefined;
  return othersMessageRefusal(writer, root, source, "move thread") ?? carriedRefusal(ctx, writer, `The thread #${root.seq}`, root.seq, chain, source, "move thread");
}

/**
 * GET /api/messages/:seq/move-thread (Codex #36947): thread `seq` as Move thread would take it now, for its window to
 * show before Move thread is pressed, whether or not the page has its messages; the move then holds to it. With why
 * the Hub would not move it for `reader` (threadMoveRefusal), so the page does not offer a move it refuses (Can #36411).
 * GET /api/messages/:seq/move (`act` "move"; Ümit #40716): the same for message `seq` with everything that answers it, for
 * Move's choice between it alone and all of that; `refused`: why its answers may not go along.
 */
export function moveSummary(ctx: BusContext, seq: number, reader: Reader, act: "move" | "move thread"): MoveThreadSummary {
  const root = ctx.db.getMessage(seq);
  const conversation = root ? ctx.db.getConversation(root.conversationId) : null;
  if (!root || !conversation || !mayRead(ctx, conversation, reader)) throw new HttpError(404, `Unknown message ${seq}`);
  const chain = ctx.db.chainSeqs(seq);
  const refused =
    act === "move thread"
      ? threadMoveRefusal(ctx, reader, root, conversation, chain)
      : carriedRefusal(ctx, reader, `#${seq}`, seq, chain, conversation, act);
  return { ...threadSummary(root, chain), ...(refused ? { refused } : {}) };
}

/**
 * POST /api/messages/:seq/move-thread {from, toConversationId} (Ümit #25686): a person in both rooms moves thread `seq`
 * (its first message, titled or answered, or a bug) to another room, project or group: the first message and every reply in its
 * chain, its sub-threads included, with their numbers, times, text, files, quotes and receipts, and its title and its
 * sub-threads'. A sub-thread's start moves it alone (Ümit #27583): it leaves its thread first (see ownThread) and
 * arrives as a thread of its own. Only the new room's members read it from then on. @system leaves a one-line `moved>`
 * note where it was, waking and notifying nobody. Open pages of both get each moved message in a "changed" frame: the
 * old room's drop it, the new room's take it.
 *
 * With `intoThread` (Ümit #34192), it goes into that thread of the room (titled, not a sub-thread; the same room too),
 * at its end: its first message answers that thread's newest message written before it, so every reply stays newer
 * than what it answers. A titled thread becomes a sub-thread there, under its title; an untitled one's messages become
 * replies of that thread, and its sub-threads that thread's, so an untitled thread goes only into an older one. A
 * titled thread goes into a newer one too (Ümit #34609): its first message, older than that thread, answers nothing
 * there; it is that thread's sub-thread by its title alone (thread_titles.parent_root). A titled thread with
 * sub-threads of its own does not go (one level of sub-threads).
 *
 * Who may move it, wherever it goes: threadMoveRefusal (a person in its room; a thread an agent began only when all it
 * carries is theirs to move too, Can #36411), as GET …/move-thread tells the page beforehand.
 *
 * With `expectedConversationId` and `expectedRevision` (Codex #36905, #36947), what the mover confirmed: where the
 * thread was and exactly which messages it carried then (moveSummary). Moved since, or a message in it since (one
 * written, or an older one moved in), nothing moves (409, with the thread as it is now, to be confirmed again).
 */
export async function moveThread(ctx: BusContext, req: Request, seq: number): Promise<MoveThreadResponse> {
  const { db, hub } = ctx;
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  if (typeof body.toConversationId !== "string" || body.toConversationId.trim() === "") throw new HttpError(400, "toConversationId must be a conversation id");
  const into = body.intoThread ?? undefined;
  if (into !== undefined && (typeof into !== "number" || !Number.isSafeInteger(into) || into < 1)) {
    throw new HttpError(400, "intoThread must be a thread's first message number");
  }
  const root = db.getMessage(seq);
  const source = root ? db.getConversation(root.conversationId) : null;
  if (!root || !source || !mayRead(ctx, source, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
    throw new HttpError(404, `Unknown message ${seq}`);
  }
  const chain = db.chainSeqs(seq);
  const refused = threadMoveRefusal(ctx, writer, root, source, chain);
  if (refused) throw new HttpError(403, refused);
  const sub = root.threadParent !== undefined;
  if (!sub && (db.chainRootOf(seq) !== seq || (db.threadRootOf(seq) !== seq && !db.hasReplies(seq) && !root.task?.bug))) {
    throw new HttpError(400, `#${seq} is not the first message of a thread: open the thread and move it from its ⋯ menu`);
  }
  const expectedSource = body.expectedConversationId ?? undefined;
  if (expectedSource !== undefined && typeof expectedSource !== "string") throw new HttpError(400, "expectedConversationId must be a conversation id");
  const expectedRevision = body.expectedRevision ?? undefined;
  if (expectedRevision !== undefined && typeof expectedRevision !== "string") throw new HttpError(400, "expectedRevision must be a thread revision");
  if (expectedSource !== undefined && expectedSource !== source.id) {
    throw new HttpError(409, `The thread #${seq} moved to another conversation since you looked. Nothing was moved.`);
  }
  const current = threadSummary(root, chain);
  if (expectedRevision !== undefined && expectedRevision !== current.revision) {
    throw new HttpError(409, `The thread changed since you looked: it has ${current.messages} message${current.messages === 1 ? "" : "s"} now. Nothing was moved.`, { ...current });
  }
  const target = db.getConversation(body.toConversationId.trim());
  if (!target) throw new HttpError(404, `Unknown conversation "${body.toConversationId}"`);
  if (target.id === source.id && into === undefined) throw new HttpError(400, `The thread is in ${conversationLabel(source)} already: pick another room`);
  if (target.kind !== "group" && target.kind !== "project") {
    throw new HttpError(400, `A thread moves only to a room, project or group, not to ${target.kind === "dm" ? "a direct message" : "@all"}`);
  }
  if (!target.members.includes(writer.id)) throw new HttpError(403, "You are not a member of that room: a thread moves only to a room you are in");
  const label = conversationLabel(target);
  const title = root.threadTitle ? `"${root.threadTitle}" #${seq}` : `#${seq}`;
  // Into a thread: where its first message goes on (checked before anything changes).
  let into_: { seq: number; title: string; after: number | null } | undefined;
  const titled = db.threadTitleOf(seq);
  if (into !== undefined) {
    const thread = db.getMessage(into);
    if (!thread || thread.deletedAt || thread.conversationId !== target.id || into === seq || db.threadRootOf(into) !== into || thread.threadParent !== undefined || !thread.threadTitle) {
      throw new HttpError(400, `#${into} is not the first message of a titled thread of ${label}`);
    }
    if (root.threadParent === into) throw new HttpError(400, `${title} is a sub-thread of "${thread.threadTitle}" #${into} already`);
    const below = db.subThreadBelow(seq);
    if (titled && below !== null) {
      throw new HttpError(400, `${title} has sub-threads, and a sub-thread holds none: make them threads of their own first, or move it as a thread of its own`);
    }
    const after = db.threadMessageBefore(into, seq);
    if (after === null && !titled) {
      throw new HttpError(400, `${title} began before the thread "${thread.threadTitle}" #${into}: an untitled thread goes only into an older one; give it a title to move it into a newer one`);
    }
    into_ = { seq: into, title: thread.threadTitle, after };
  }
  // The note stays in the room it left: the thread it went into is named only there (Codex #34321).
  const where = into_ && target.id === source.id ? `into the thread "${into_.title}" #${into_.seq}` : `to ${label}`;
  const now = Date.now();
  const { moved, note } = db.db.transaction(() => {
    // Its start answered a message of the thread it leaves; that quote would show the old room's text in the new one.
    if (sub) db.detachSubThread(seq);
    const moved = target.id === source.id ? db.chainSeqs(seq) : db.moveThread(seq, target.id);
    if (into_) {
      // Untitled, its messages join the thread, and its sub-threads become the thread's; titled, it is a sub-thread.
      if (!titled) db.reparentSubThreads(moved, into_.seq);
      // Into a newer thread its first message answers nothing there (nothing older than it is in that thread). Its own
      // reply-to stays: a thread's first message answers nothing of its room (a sub-thread's was dropped above).
      if (into_.after !== null) db.setReplyTo(seq, into_.after);
      if (titled) db.setThreadTitle(target.id, seq, titled.title, titled.setBy ?? writer.id, now, into_.seq, titled.untitled);
    }
    // A person put the thread where it belongs: none of it is flagged as in the wrong place any more (Ümit #35075).
    db.clearMisplaced(moved);
    const note = db.insertMessage({
      conversationId: source.id,
      from: SYSTEM_AGENT_ID,
      fromKind: "agent",
      text: `${MOVED_SYSTEM_SOURCE}> @${writer.id} moved the ${sub ? "sub-thread" : "thread"} ${title} (${moved.length} message${moved.length === 1 ? "" : "s"}) ${where}`,
      files: [],
      createdAt: now,
      recipients: [],
      wake: [],
      systemSource: MOVED_SYSTEM_SOURCE,
      expiresAt: now + NOTICE_HOLD_MS,
    });
    return { moved, note };
  })();
  const from = db.getConversation(source.id) ?? source;
  const to = db.getConversation(target.id) ?? target;
  tellMoved(ctx, moved, from, to);
  // Shown, not delivered: no agent is woken and nobody is notified (publishMessage would push to the @mentioned mover).
  hub.showMessage(note, from);
  // Pinned messages, titles and the rooms' order in the list changed with it.
  hub.conversationsChanged();
  return { message: db.getMessage(seq) ?? root, conversation: to, moved: moved.length, note };
}

/**
 * POST /api/messages/:seq/own-thread {from} (Ümit #27583: a sub-thread grown too big for its thread): a person in the
 * room makes sub-thread `seq` (its start) a thread of its own there. Its start stops answering the message of the thread
 * it branched from (the quote goes), so it and its replies become one titled thread of the room, under the same title
 * and numbers; the thread it left keeps everything else. @system leaves a one-line `moved>` note in the room, waking and
 * notifying nobody; open pages get the start in a "changed" frame and work the threads out again.
 */
export async function ownThread(ctx: BusContext, req: Request, seq: number): Promise<OwnThreadResponse> {
  const { db, hub } = ctx;
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  const start = db.getMessage(seq);
  const conversation = start ? db.getConversation(start.conversationId) : null;
  if (!start || !conversation || !mayRead(ctx, conversation, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
    throw new HttpError(404, `Unknown message ${seq}`);
  }
  if (writer.kind !== "human") throw new HttpError(403, "Only a person makes a sub-thread a thread of its own");
  if (conversation.kind !== "all" && !conversation.members.includes(writer.id)) {
    throw new HttpError(403, `You are not in ${conversationLabel(conversation)}: only its members change its threads`);
  }
  if (start.threadParent === undefined) throw new HttpError(400, `#${seq} does not start a sub-thread`);
  const now = Date.now();
  const note = db.db.transaction(() => {
    db.detachSubThread(seq);
    // A person gave it its own place: none of it is flagged as in the wrong place any more (Ümit #35075).
    db.clearMisplaced(db.chainSeqs(seq));
    return db.insertMessage({
      conversationId: conversation.id,
      from: SYSTEM_AGENT_ID,
      fromKind: "agent",
      text: `${MOVED_SYSTEM_SOURCE}> @${writer.id} made the sub-thread "${start.threadTitle}" #${seq} a thread of its own`,
      files: [],
      createdAt: now,
      recipients: [],
      wake: [],
      systemSource: MOVED_SYSTEM_SOURCE,
      expiresAt: now + NOTICE_HOLD_MS,
    });
  })();
  const message = db.getMessage(seq) ?? start;
  hub.messageChanged(message, conversation, true);
  // Shown, not delivered, as moveThread's note.
  hub.showMessage(note, conversation);
  return { message, note };
}

/**
 * POST /api/messages/:seq/handoff {from, to} (Can #17876): an agent woken for message `seq` that is for other agents of
 * its conversation passes it on without writing anything. The message's wake list then names them instead of it, and
 * each gets the message again now, as a delivery that starts a turn and says who passed it on; the conversation shows
 * no new message, only its "woke …" line changed. Checked before anything changes: the targets are agents the message
 * went to, connected now (an offline one would only get it as backlog, if at all: the writer replies with `wake`
 * instead), and not muting the conversation. A message is handed on at most MAX_HANDOFFS times, never back to an agent
 * that handed it on (i11: two agents passing one message back and forth), and its wakes come out of the conversation's
 * wake budget (wake-budget.ts).
 */
export async function handOffMessage(ctx: BusContext, req: Request, seq: number): Promise<{ message: Message; handedTo: string[] }> {
  const { db, hub } = ctx;
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  if (writer.kind !== "agent") throw new HttpError(400, "Only an agent hands a message over");
  const message = db.getMessage(seq);
  const conversation = message ? db.getConversation(message.conversationId) : null;
  if (!message || !conversation || !message.receipts.some((r) => r.to === writer.id)) throw new HttpError(404, `Unknown message ${seq}`);
  if (message.deletedAt) throw new HttpError(409, `#${seq} is deleted`);
  if (!message.wake?.includes(writer.id)) throw new HttpError(409, `#${seq} did not wake you: only an agent it woke hands it over`);
  if (!Array.isArray(body.to) || body.to.length === 0 || !body.to.every((id) => typeof id === "string")) {
    throw new HttpError(400, "to must be a list of agent ids");
  }
  const ids = [
    ...new Set(
      (body.to as string[])
        .map((id) => id.trim().replace(/^@/, "").toLowerCase())
        .filter(Boolean)
        .map((id) => db.renamedTo(id) ?? id)
    ),
  ];
  const hubOwn = new Set<string>([SYSTEM_AGENT_ID, RESOURCES_AGENT_ID, ...SYSTEM_SOURCE_AGENT_IDS]);
  const notOne = ids.filter((id) => id === writer.id || hubOwn.has(id) || hub.isHuman(id) || !message.receipts.some((r) => r.to === id));
  if (notOne.length > 0) {
    throw new HttpError(
      400,
      `${notOne.map((id) => `@${id}`).join(", ")} ${notOne.length > 1 ? "are" : "is"} not another agent this message went to. Nothing was changed.`
    );
  }
  const fresh = ids.filter((id) => !message.wake?.includes(id));
  if (fresh.length === 0) throw new HttpError(409, `${ids.map((id) => `@${id}`).join(", ")} ${ids.length > 1 ? "were" : "was"} already woken by #${seq}. Nothing was changed.`);
  const handedBy = db.handoffsOf(seq);
  if (handedBy.length >= MAX_HANDOFFS) {
    throw new HttpError(409, `#${seq} was handed on ${MAX_HANDOFFS} times already; reply with \`wake\` instead. Nothing was changed.`);
  }
  const back = fresh.filter((id) => handedBy.includes(id));
  if (back.length > 0) {
    throw new HttpError(
      409,
      `${back.map((id) => `@${id}`).join(", ")} handed #${seq} on already: a message is not handed back; reply with \`wake\` instead. Nothing was changed.`
    );
  }
  const muted = fresh.filter((id) => conversation.notify?.[id] === "none");
  if (muted.length > 0) throw new HttpError(409, `${muted.map((id) => `@${id}`).join(", ")} muted this conversation. Nothing was changed.`);
  const offline = fresh.filter((id) => hub.deliveryTargets(id).length === 0);
  if (offline.length > 0) {
    throw new HttpError(
      409,
      `${offline.map((id) => `@${id}`).join(", ")} ${offline.length > 1 ? "are" : "is"} not connected now. Nothing was changed; reply with \`wake\` naming ${offline.length > 1 ? "them" : "it"} instead, so the Hub holds it until ${offline.length > 1 ? "they are" : "it is"} back.`
    );
  }
  const woken = [...message.wake.filter((id) => id !== writer.id), ...fresh];
  const spent = db.db.transaction(() => {
    const spent = spendWakes(ctx, conversation, fresh);
    if (spent.refused) return spent;
    db.setMessageWake(seq, woken);
    db.addHandoff(seq, writer.id, Date.now());
    return spent;
  })();
  if (spent.refused) {
    noticeHeld(ctx, conversation, spent, seq);
    throw new HttpError(409, `Not handed on: ${spent.refused}. Nothing was changed.`);
  }
  const updated = db.getMessage(seq);
  if (!updated) throw new HttpError(404, `Unknown message ${seq}`);
  hub.handedOver(updated, conversation, fresh, writer.id);
  return { message: updated, handedTo: fresh };
}

/**
 * POST /api/messages/:seq/forward {from, to, note?, threadTitle?, intoThread?} (Can #12470, #12471): `from`, who may
 * read message `seq`, shows it to `to`. A participant in its conversation (or anyone, for @all) gets a reply to it there
 * that @mentions them, which wakes them as a mention does; nothing is copied. Anyone else gets it in their DM with
 * `from`, and a conversation gets it posted there, as a copy of the message as it is now (Message.forwarded) under the
 * note. A participant who may read the conversation without being in it gets the copy too: a mention there would not
 * reach them. With `threadTitle`, a person's copy in a conversation starts a thread there with that title; with
 * `intoThread` (a titled thread's first message in that conversation) the copy goes on at the end of that thread
 * instead, answering its newest message outside its sub-threads (Ümit #24235). A person may also forward into the
 * message's own conversation (Ümit #23843: move a message into a thread of the same room; #23912: the name is never
 * required); an agent may not. The message records the forward (Message.forwards), which its readers see.
 */
export async function forwardMessage(ctx: BusContext, req: Request, seq: number): Promise<ForwardResponse> {
  const { db, hub } = ctx;
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  const original = db.getMessage(seq);
  const source = original ? db.getConversation(original.conversationId) : null;
  if (!original || !source || !mayRead(ctx, source, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
    throw new HttpError(404, `Unknown message ${seq}`);
  }
  if (original.deletedAt) throw new HttpError(409, `#${seq} is deleted`);
  if (typeof body.to !== "string" || body.to.trim() === "") throw new HttpError(400, "to must be a participant id or a conversation address");
  if (body.note !== undefined && body.note !== null && typeof body.note !== "string") throw new HttpError(400, "note must be a string");
  const note = typeof body.note === "string" ? body.note.trim() : "";
  const threadTitle = body.threadTitle === undefined || body.threadTitle === null ? undefined : checkedTitle(body.threadTitle, "threadTitle");
  if (threadTitle !== undefined && writer.kind !== "human") throw new HttpError(400, "Only a person starts a thread by forwarding");
  const intoThread = body.intoThread === undefined || body.intoThread === null ? undefined : body.intoThread;
  if (intoThread !== undefined && (typeof intoThread !== "number" || !Number.isSafeInteger(intoThread) || intoThread < 1)) {
    throw new HttpError(400, "intoThread must be a thread's first message number");
  }
  if (intoThread !== undefined && threadTitle !== undefined) throw new HttpError(400, "Give either threadTitle or intoThread, not both");
  const to = body.to.trim();
  const agentWriter = writer.kind === "agent";
  // A copy of a copy without a note of its own passes the first copy on: the message itself says nothing more.
  const copy: ForwardedMessage =
    original.forwarded && original.text === "" && original.files.length === 0
      ? original.forwarded
      : {
          seq,
          conversationId: source.id,
          conversationTitle: source.kind === "all" ? "#all" : titledLabel(source),
          from: original.from,
          createdAt: original.createdAt,
          text: original.text,
          files: original.files,
        };
  let sent: PostMessageResponse;
  let label: string;
  // "b" or "@b" is a participant; "#room", "@@project", "@{a,b}" and "@all" are conversations.
  const id = /^@?([a-z0-9][a-z0-9_-]*(?:@[a-z0-9][a-z0-9_-]*)?)$/i.exec(to)?.[1]?.toLowerCase();
  if (id && id !== ALL_CONVERSATION_ID) {
    const target = hub.knownParticipant(id);
    if (!target) throw new HttpError(400, `Unknown participant "${id}". Known ids: ${hub.knownIds().join(", ")}`);
    if (threadTitle !== undefined || intoThread !== undefined) throw new HttpError(400, "A thread goes with a conversation, not a person");
    if (target.id === writer.id) throw new HttpError(400, "Cannot forward to yourself");
    label = `@${target.id}`;
    // An agent's wake list names the agent it forwards to; people's lists follow the mention (or the DM).
    const wake = agentWriter ? { wake: target.kind === "agent" ? [target.id] : [] } : {};
    // An agent who can read it already gets a reply there that names it. A person always gets a copy in the DM: in a
    // busy room a mention was missed, and "forward to Can" was taken for not arriving (Ümit #13324).
    if (target.kind === "agent" && (source.kind === "all" || source.members.includes(target.id))) {
      sent = await writeMessage(ctx, req, { from: writer.id, replyToSeq: seq, text: `${label} ${note || "(forwarded to you)"}`, ...wake });
    } else {
      sent = await writeMessage(ctx, req, { from: writer.id, to: label, text: note, ...wake }, copy);
    }
  } else {
    const target = conversationFor(ctx, writer, ctx.knownAddress(to), Date.now());
    if (target.id === source.id && writer.kind !== "human") throw new HttpError(400, `#${seq} is in ${to} already`);
    label = target.kind === "all" ? "#all" : conversationLabel(target);
    // An agent forwarding into a DM wakes its other member; elsewhere nobody (it says whom in the note, with wake).
    const wake = agentWriter ? { wake: target.kind === "dm" ? target.members.filter((m) => m !== writer.id && !hub.isHuman(m)) : [] } : {};
    if (intoThread !== undefined) {
      const thread = db.titledThreads(target.id, Number.MAX_SAFE_INTEGER).find((t) => t.seq === intoThread);
      if (!thread) throw new HttpError(400, `#${intoThread} is not the first message of a titled thread in ${label}`);
      sent = await writeMessage(ctx, req, { from: writer.id, replyToSeq: thread.lastSeq, text: note, ...wake }, copy);
    } else {
      sent = await writeMessage(ctx, req, { from: writer.id, conversationId: target.id, text: note, ...wake }, copy);
    }
    if (threadTitle !== undefined) {
      db.setThreadTitle(target.id, sent.message.seq, threadTitle, writer.id);
      const titled = db.getMessage(sent.message.seq);
      if (titled) {
        hub.messageChanged(titled, target);
        sent = { ...sent, message: titled };
      }
    }
  }
  db.addForward(seq, writer.id, label);
  const updated = db.getMessage(seq);
  if (updated) hub.messageChanged(updated, db.getConversation(source.id) ?? source);
  return { ...sent, to: label };
}

/** POST /api/tabs {from, order} (Can #11480): a person puts their tabs in a new order; exactly their pins, each once. */
export async function postTabs(ctx: BusContext, req: Request): Promise<{ tabs: string[] }> {
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const who = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!who) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, who);
  const order = body.order;
  if (!Array.isArray(order) || !order.every((id): id is string => typeof id === "string")) throw new HttpError(400, "order must be a list of conversation ids");
  const mine = ctx.db.tabsOf(who.id);
  if (order.length !== mine.length || new Set(order).size !== order.length || !order.every((id) => mine.includes(id))) {
    throw new HttpError(409, "order must be exactly your tabs, each once (they changed meanwhile: reload them)");
  }
  ctx.db.setTabOrder(who.id, order);
  const tabs = ctx.db.tabsOf(who.id);
  if (who.kind === "human") ctx.hub.tabsChanged(who.id, tabs);
  return { tabs };
}

/** The message `seq` for `body.from` to mark (Ümit #27997): one they can read and that is not deleted. */
function markable(ctx: BusContext, req: Request, body: Record<string, unknown>): { who: ParticipantRecord; message: Message; conversation: Conversation; on: boolean } {
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const who = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!who) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, who);
  if (typeof body.seq !== "number" || !Number.isSafeInteger(body.seq)) throw new HttpError(400, "seq must be a message number");
  if (typeof body.on !== "boolean") throw new HttpError(400, "on must be true or false");
  const message = ctx.db.getMessage(body.seq);
  const conversation = message ? ctx.db.getConversation(message.conversationId) : null;
  if (!message || !conversation || !mayRead(ctx, conversation, { id: who.id, kind: who.kind })) throw new HttpError(404, `Unknown message ${body.seq}`);
  if (message.deletedAt) throw new HttpError(400, `#${message.seq} was deleted`);
  return { who, message, conversation, on: body.on };
}

/** The message as it is now, shown to its readers; wakes nobody. */
function remarked(ctx: BusContext, seq: number, conversation: Conversation): { message: Message } {
  const message = ctx.db.getMessage(seq);
  if (!message) throw new HttpError(404, `Unknown message ${seq}`);
  ctx.hub.messageChanged(message, conversation);
  return { message };
}

/**
 * POST /api/reactions {from, seq, part, emoji, on} (Ümit #27997): an emoji from REACTION_EMOJIS on paragraph `part`
 * of a message, by anyone who reads it, or taken back. Everyone who reads the message sees it; nobody is woken.
 */
export async function postReaction(ctx: BusContext, req: Request): Promise<{ message: Message }> {
  const body = await readJsonObject(req);
  const { who, message, conversation, on } = markable(ctx, req, body);
  if (typeof body.part !== "number" || !Number.isSafeInteger(body.part) || body.part < 0 || body.part > 500) throw new HttpError(400, "part must be a paragraph number");
  if (typeof body.emoji !== "string" || !(REACTION_EMOJIS as readonly string[]).includes(body.emoji)) {
    throw new HttpError(400, `emoji must be one of ${REACTION_EMOJIS.join(" ")}`);
  }
  ctx.db.setReaction(message.seq, body.part, body.emoji, who.id, on);
  return remarked(ctx, message.seq, conversation);
}

/** At most this many characters of a message highlighted at once. */
const HIGHLIGHT_CHARS = 2000;

/**
 * POST /api/highlights {from, seq, text, nth?, on} (Ümit #27997, #28007, #28144): words of a message highlighted by anyone who
 * reads it, for everyone who reads it; `on` false takes that highlight off, whoever made it. Nobody is woken.
 */
export async function postHighlight(ctx: BusContext, req: Request): Promise<{ message: Message }> {
  const body = await readJsonObject(req);
  const { who, message, conversation, on } = markable(ctx, req, body);
  const text = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  if (!text) throw new HttpError(400, "text must be the words to highlight");
  if (text.length > HIGHLIGHT_CHARS) throw new HttpError(400, `At most ${HIGHLIGHT_CHARS} characters are highlighted at once`);
  const nth = body.nth === undefined ? 0 : body.nth;
  if (typeof nth !== "number" || !Number.isSafeInteger(nth) || nth < 0 || nth > 10_000) throw new HttpError(400, "nth must be a place number from 0");
  ctx.db.setHighlight(message.seq, text, nth, who.id, on);
  return remarked(ctx, message.seq, conversation);
}

/**
 * POST /api/bookmarks {from, seq, bookmarked} (Can #11065): a person saves a message they can read in their own list,
 * or drops it. Only people, signed in as themselves; only they see the list.
 */
export async function postBookmark(ctx: BusContext, req: Request): Promise<{ bookmarks: Bookmark[] }> {
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const who = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!who) throw new HttpError(400, `Unknown participant "${body.from}"`);
  if (who.kind !== "human") throw new HttpError(403, "Bookmarks are people's");
  ctx.checkWriter(req, who);
  if (typeof body.seq !== "number" || !Number.isSafeInteger(body.seq)) throw new HttpError(400, "seq must be a message number");
  if (typeof body.bookmarked !== "boolean") throw new HttpError(400, "bookmarked must be true or false");
  if (body.bookmarked) {
    const message = ctx.db.getMessage(body.seq);
    const conversation = message ? ctx.db.getConversation(message.conversationId) : null;
    if (!message || !conversation || !mayRead(ctx, conversation, { id: who.id, kind: "human" })) throw new HttpError(404, `Unknown message ${body.seq}`);
  }
  ctx.db.setBookmark(who.id, body.seq, body.bookmarked);
  const bookmarks = ctx.db.bookmarksOf(who.id);
  ctx.hub.bookmarksChanged(who.id, bookmarks);
  return { bookmarks };
}

/**
 * POST /api/misplaced {from, text, conversationId | replyToSeq} (Ümit #35075): the flag a person's message would get
 * there (Message.misplaced), so the website asks before sending a line to a room or thread its writer does not send it to.
 */
export async function checkMisplaced(ctx: BusContext, req: Request): Promise<MisplacedCheckResponse> {
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const who = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!who) throw new HttpError(400, `Unknown participant "${body.from}"`);
  if (who.kind !== "human") throw new HttpError(403, "Only people's messages are checked");
  ctx.checkWriter(req, who);
  if (typeof body.text !== "string") throw new HttpError(400, "text must be a string");
  const replied = typeof body.replyToSeq === "number" ? ctx.db.getMessage(body.replyToSeq) : undefined;
  const conversationId = replied?.conversationId ?? body.conversationId;
  if (typeof conversationId !== "string") throw new HttpError(400, "Give conversationId or replyToSeq");
  const reader = { id: who.id, kind: "human" as const };
  const conversation = ctx.db.getConversation(conversationId);
  if (!conversation || !mayRead(ctx, conversation, reader)) throw new HttpError(404, `Unknown conversation "${conversationId}"`);
  // Where she usually sends the line, only from rooms she may read now (Codex #35184).
  const readable = (id: string) => {
    const room = ctx.db.getConversation(id);
    return !!room && mayRead(ctx, room, reader);
  };
  return { misplaced: misplacedCheck(ctx.db, who.id, body.text, placeFor(ctx.db, conversation.id, replied?.seq), readable) ?? null };
}

/**
 * `person`'s own tasks as they get them: without the conversation of one they may not read any longer. Its message may
 * have moved since, and where to is not theirs to know (Codex #49560).
 */
export function ownTasksFor(ctx: BusContext, person: string): OwnTask[] {
  const readable = new Map<string, boolean>();
  return ctx.db.ownTasksOf(person).map(({ conversationId, ...task }) => {
    if (conversationId === undefined) return task;
    if (!readable.has(conversationId)) {
      const conversation = ctx.db.getConversation(conversationId);
      readable.set(conversationId, !!conversation && mayRead(ctx, conversation, { id: person, kind: "human" }));
    }
    return readable.get(conversationId) ? { ...task, conversationId } : task;
  });
}

/**
 * POST /api/own-tasks {from, seq, state} (Can #12197): a person takes a message they can read as a task for themselves
 * ("open"), marks it "done" (or "open" again), or drops it ("none"). Only people, signed in as themselves; only they
 * see their tasks, the message is not touched and nobody is told.
 */
export async function postOwnTask(ctx: BusContext, req: Request): Promise<{ ownTasks: OwnTask[] }> {
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const who = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!who) throw new HttpError(400, `Unknown participant "${body.from}"`);
  if (who.kind !== "human") throw new HttpError(403, "Own tasks are people's");
  ctx.checkWriter(req, who);
  if (typeof body.seq !== "number" || !Number.isSafeInteger(body.seq)) throw new HttpError(400, "seq must be a message number");
  const taskState = body.state;
  if (taskState !== "open" && taskState !== "done" && taskState !== "none") throw new HttpError(400, 'state must be "open", "done" or "none"');
  if (taskState !== "none") {
    const message = ctx.db.getMessage(body.seq);
    const conversation = message ? ctx.db.getConversation(message.conversationId) : null;
    if (!message || !conversation || !mayRead(ctx, conversation, { id: who.id, kind: "human" })) throw new HttpError(404, `Unknown message ${body.seq}`);
  }
  ctx.db.setOwnTask(who.id, body.seq, taskState);
  const ownTasks = ownTasksFor(ctx, who.id);
  ctx.hub.ownTasksChanged(who.id, ownTasks);
  return { ownTasks };
}

/** At most this many read marks in one POST /api/read: a browser carrying its own marks to the Hub sends them all. */
const MAX_READ_MARKS = 20_000;

/**
 * POST /api/read (Can #32710): a person read further in a conversation or thread; their other browsers follow. Marks
 * of conversations they cannot read (gone, or never theirs) are left out, not refused: a browser's old marks may name
 * such conversations.
 */
export async function postRead(ctx: BusContext, req: Request): Promise<{ moved: number }> {
  const body = await readJsonObject(req);
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const who = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!who) throw new HttpError(400, `Unknown participant "${body.from}"`);
  if (who.kind !== "human") throw new HttpError(403, "Read marks are people's");
  ctx.checkWriter(req, who);
  if (!Array.isArray(body.marks) || body.marks.length > MAX_READ_MARKS) throw new HttpError(400, `marks must be a list of at most ${MAX_READ_MARKS}`);
  const readable = new Map<string, boolean>();
  const marks: ReadMark[] = [];
  for (const m of body.marks as unknown[]) {
    const { conversationId, thread, mark } = (m ?? {}) as Record<string, unknown>;
    if (typeof conversationId !== "string" || !Number.isSafeInteger(mark) || (mark as number) <= 0) throw new HttpError(400, "each mark needs conversationId and a positive mark");
    if (thread !== undefined && (!Number.isSafeInteger(thread) || (thread as number) <= 0)) throw new HttpError(400, "thread must be a message number");
    if (!readable.has(conversationId)) {
      const conversation = ctx.db.getConversation(conversationId);
      readable.set(conversationId, !!conversation && conversation.id === conversationId && mayRead(ctx, conversation, { id: who.id, kind: "human" }));
    }
    if (readable.get(conversationId)) marks.push({ conversationId, ...(thread !== undefined ? { thread: thread as number } : {}), mark: mark as number });
  }
  const moved = ctx.db.raiseReadMarks(who.id, marks);
  if (moved.length > 0) ctx.hub.readChanged(who.id, moved);
  return { moved: moved.length };
}
