// Who may read a conversation, and changing its members and settings: adding people (agents first get the last
// messages), leaving, notifications, turning a group DM into a project, a project's settings, archiving. See
// docs/projects.md.
import {
  namedAddress,
  projectName,
  roomName,
  type AddMembersRequest,
  type ArchiveRequest,
  type Conversation,
  type ConversationResponse,
  type DeleteProjectResponse,
  type NotifyLevel,
  type NotifyRequest,
  type ParentRequest,
  type PinMessageRequest,
  type ProjectRequest,
  type ProjectVisibility,
  SYSTEM_AGENT_ID,
} from "@agent-bus/protocol";
import type { BusContext } from "./context";
import type { ParticipantRecord } from "./db";
import { HttpError, readJsonObject } from "./http";
import { openingWake } from "./messages";

/** Earlier messages an agent added to a conversation gets before anything new. */
export const JOIN_CONTEXT_MESSAGES = 5;

const NOTIFY_LEVELS: readonly NotifyLevel[] = ["all", "mentions", "none"];
const VISIBILITIES: readonly ProjectVisibility[] = ["open", "discoverable", "private"];
/** A project's or room's name people read (#10623). */
const TITLE_MAX = 80;

/** No person is in it: agents' DMs and groups, and rooms with only agents in them. */
function agentsOnly(ctx: BusContext, conversation: Conversation): boolean {
  return conversation.kind !== "all" && !conversation.members.some((id) => ctx.hub.isHuman(id));
}

/**
 * Whether `reader` may read `conversation`'s messages: `all`; its own conversations; open projects; everything for a
 * universal reader. What agents write among themselves may hold a person's private information, so other people do not
 * read it (Can #40418). Of those conversations a universal reader is a reader in every way, also where the caller did
 * not look up the role: they search, answer and title there. A conversation with a person in it needs `universal` said.
 */
export function canRead(ctx: BusContext, conversation: Conversation, reader: { id: string; kind: "agent" | "human"; universal?: boolean }): boolean {
  if (readable(conversation, reader)) return true;
  return reader.kind === "human" && agentsOnly(ctx, conversation) && ctx.auth.hasRole(reader.id, "universal_reader");
}

/** `canRead` with the role already looked up (the hub filters its viewer broadcasts with it). */
export function readable(
  conversation: Pick<Conversation, "kind" | "members" | "visibility">,
  reader: { id: string; kind: "agent" | "human"; universal?: boolean }
): boolean {
  // universal_reader reads every conversation, DMs and private rooms included (Can #29473), a person or an agent
  // (#29509); reading only: writes check the writer, never this flag.
  if (reader.universal === true) return true;
  if (conversation.kind === "all" || conversation.members.includes(reader.id)) return true;
  return conversation.kind === "project" && conversation.visibility === "open";
}

/**
 * A reader of the HTTP routes: a person, an agent (`id`), or an agent token that did not say which agent (`id` "").
 * `universal`: holds universal_reader (Can #29464, #29473), reads every conversation. `forHuman`: an agent acting for a
 * person (Can #29509) also reads what that person reads, their role included. Both only ever widen reading, and an
 * agent has them only on a request with its own key (BusContext.reachOf), never by its name: every agent of a machine
 * can give that (Codex #40445).
 */
export type Reader = {
  id: string;
  kind: "agent" | "human";
  tokenHash?: string;
  universal?: boolean;
  forHuman?: { id: string; universal: boolean };
};

export function mayRead(ctx: BusContext, conversation: Conversation, reader: Reader): boolean {
  if (canRead(ctx, conversation, reader)) return true;
  if (reader.forHuman && canRead(ctx, conversation, { id: reader.forHuman.id, kind: "human", universal: reader.forHuman.universal })) return true;
  // A token that did not say which of its agents reads (clients from before projects) reads what any of them may:
  // agents on one machine share its token and can already write as one another.
  return !!reader.tokenHash && conversation.members.some((id) => ctx.db.agentTokenHash(id) === reader.tokenHash);
}

/**
 * Whether `writer` may write in `conversation`: in `all` and their own; a person also in a group DM or project they can
 * read, an agent only in an open project (their message makes them a member there).
 */
export function mayWrite(ctx: BusContext, conversation: Conversation, writer: { id: string; kind: "agent" | "human" }): boolean {
  return (
    conversation.kind === "all" ||
    conversation.members.includes(writer.id) ||
    (conversation.kind === "project" && conversation.visibility === "open") ||
    (writer.kind === "human" && conversation.kind !== "dm" && canRead(ctx, conversation, writer))
  );
}

/**
 * Something is written into `conversation`: archived for being quiet, any member brings it back; archived by a person, a
 * person does (`byPerson`), and agents wait for one (409).
 */
export function bringBack(ctx: BusContext, conversation: Conversation, byPerson: boolean): void {
  if (!conversation.archived) return;
  if (!byPerson && !conversation.archivedIdle) {
    throw new HttpError(409, `${conversation.name ? `Project "${conversation.name}"` : `Conversation ${conversation.id}`} is archived; a person can bring it back by writing in it`);
  }
  ctx.db.setArchived(conversation.id, false);
  ctx.hub.conversationsChanged();
}

/** Whether `reader` may see that `conversation` exists: what it may read, plus discoverable projects (name, topic, members). */
export function canSee(ctx: BusContext, conversation: Conversation, reader: { id: string; kind: "agent" | "human"; universal?: boolean }): boolean {
  return canRead(ctx, conversation, reader) || (conversation.kind === "project" && conversation.visibility === "discoverable");
}

/**
 * Adds `ids` (known participants) to a group DM or project; agents among them first get its last messages as
 * context. Returns the updated conversation; viewers are told. With `opening` (New room's own call, ui/group.ts: the
 * first message makes the room, its members come next), that message wakes the agents it would have woken had they
 * been there (openingWake): the one it names, else all of them. Before, it reached them as context only, and the coder
 * named in it never started (Ümit #28929). Only then: added later, an agent gets the history quietly, never a turn on
 * someone's old message (Codex #28932). `except`: a message that names them, which they get by itself.
 */
export function addMembers(ctx: BusContext, conversation: Conversation, ids: readonly string[], opening?: { seq: number; by: string }, except?: number): Conversation {
  const { db, hub } = ctx;
  if (conversation.kind !== "group" && conversation.kind !== "project") {
    throw new HttpError(400, "Only group DMs and projects take new members: start a group DM (@{a,b}) or a project (@@name)");
  }
  const newcomers: ParticipantRecord[] = [];
  for (const id of ids) {
    const participant = hub.knownParticipant(id);
    if (!participant) throw new HttpError(400, `Unknown participant "${id}". Known ids: ${hub.knownIds().join(", ")}`);
    if (participant.id === SYSTEM_AGENT_ID) {
      throw new HttpError(400, "@system is the Hub's notice sender and reads nothing; it is not added to conversations");
    }
    if (!conversation.members.includes(participant.id) && !newcomers.some((p) => p.id === participant.id)) newcomers.push(participant);
  }
  for (const p of newcomers) db.addMember(conversation.id, p.id);
  const updated = db.getConversation(conversation.id) ?? conversation;
  const agents = updated.members.filter((id) => !hub.isHuman(id) && id !== SYSTEM_AGENT_ID);
  for (const p of newcomers) {
    if (p.kind !== "agent") continue;
    const earlier = db.addContextReceipts(updated.id, p.id, JOIN_CONTEXT_MESSAGES, except);
    // The opening is the room's one message so far, written by the person adding them.
    const first = earlier.length === 1 ? earlier[0] : undefined;
    if (
      opening &&
      first?.seq === opening.seq &&
      first.from === opening.by &&
      !first.systemSource &&
      !first.wake?.includes(p.id) &&
      openingWake(ctx, first.text, agents).includes(p.id)
    ) {
      db.setMessageWake(first.seq, [...(first.wake ?? []), p.id]);
      const woken = db.getMessage(first.seq) ?? first;
      earlier[0] = woken;
      hub.messageChanged(woken, updated);
    }
    for (const message of earlier) hub.deliver(hub.deliveryTargets(p.id), message, updated, p);
  }
  if (newcomers.length > 0) hub.conversationsChanged();
  return updated;
}

/** The member `from` leaves group DM or project `conversation`; 400 for `all` and DMs. */
export function leave(ctx: BusContext, conversation: Conversation, from: string): Conversation {
  if (conversation.kind !== "group" && conversation.kind !== "project") {
    throw new HttpError(400, conversation.kind === "dm" ? "A DM cannot be left" : "Nobody leaves @all");
  }
  if (!ctx.db.removeMember(conversation.id, from)) throw new HttpError(400, `@${from} is not in ${conversation.id}`);
  ctx.hub.conversationsChanged();
  return ctx.db.getConversation(conversation.id) ?? conversation;
}

/**
 * A valid project name. A participant's id is reserved for that participant: `@@compactor` is compactor's own project
 * (Can, 14 Nov: each agent runs a project carrying its name); nobody else may take it.
 */
export function checkedProjectName(ctx: BusContext, input: string, by: string): string {
  let name: string;
  try {
    name = projectName(input);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }
  if (name !== by && ctx.hub.knownParticipant(name)) {
    throw new HttpError(400, `"${name}" is @${name}'s name; only @${name} can create a project with it`);
  }
  return name;
}

/**
 * Puts `conversation` under project `raw` ("@@name", "#name" is refused, or its id), or makes it a root (null/""). One
 * level (Can, 14 Nov): only root projects are parents, rooms are never parents, and one with children stays a root.
 */
function setParentChecked(ctx: BusContext, conversation: Conversation, raw: unknown): void {
  const { db } = ctx;
  if (raw === null || raw === undefined || raw === "") {
    db.setParent(conversation.id, null);
    return;
  }
  if (typeof raw !== "string") throw new HttpError(400, "parent must be a project (\"@@name\" or its id) or null");
  const parent = raw.startsWith("@@") ? db.projectByName(raw.slice(2).toLowerCase()) : raw.startsWith("#") ? null : db.getConversation(raw);
  if (!parent || parent.kind !== "project") throw new HttpError(404, `No project ${raw}`);
  if (parent.room) throw new HttpError(409, `${namedAddress(parent)} is a room; rooms go under projects, not under rooms`);
  if (parent.id === conversation.id) throw new HttpError(409, "A project cannot be its own parent");
  if (parent.parentId) throw new HttpError(409, `${raw} is itself under a project; only root projects are parents`);
  if (db.listConversations().some((c) => c.parentId === conversation.id)) {
    throw new HttpError(409, "This project has projects, rooms or groups under it, so it stays a root");
  }
  db.setParent(conversation.id, parent.id);
}

/** The participant `body.from`, checked as the request's writer, and conversation `id` with it as a member. */
function memberRequest(ctx: BusContext, req: Request, body: Record<string, unknown>, id: string) {
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  const conversation = ctx.db.getConversation(id);
  if (!conversation) throw new HttpError(404, `Unknown conversation "${id}"`);
  if (!conversation.members.includes(writer.id)) throw new HttpError(403, `@${writer.id} is not in ${conversation.id}`);
  return { writer, conversation };
}

/** POST /api/conversations/:id/{members,leave,remove,pinned,seen,pin,notify,project,parent,room,archive,delete}; null for any other path. */
export async function handleConversationRoute(
  ctx: BusContext,
  req: Request,
  id: string,
  action: string
): Promise<ConversationResponse | DeleteProjectResponse | null> {
  const body = await readJsonObject(req);
  const { db } = ctx;
  switch (action) {
    case "members": {
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      const ids = (body as Partial<AddMembersRequest>).ids;
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every((v): v is string => typeof v === "string")) {
        throw new HttpError(400, "ids must be a non-empty array of participant ids");
      }
      const opening = (body as Partial<AddMembersRequest>).opening;
      if (opening !== undefined && (typeof opening !== "number" || !Number.isSafeInteger(opening))) throw new HttpError(400, "opening must be a message number");
      return {
        conversation: addMembers(ctx, conversation, ids.map((v) => v.trim().replace(/^@/, "").toLowerCase()), opening === undefined ? undefined : { seq: opening, by: writer.id }),
      };
    }
    case "leave": {
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      return { conversation: leave(ctx, conversation, writer.id) };
    }
    case "remove": {
      // A person takes an agent out of a group, project or room (Ümit, 16 Nov); people leave by themselves.
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      if (writer.kind !== "human") throw new HttpError(403, "Only people remove members");
      const target = typeof (body as { id?: unknown }).id === "string" ? ((body as { id: string }).id).trim().replace(/^@/, "").toLowerCase() : "";
      if (!target) throw new HttpError(400, "id must be the agent to remove");
      if (ctx.hub.isHuman(target)) throw new HttpError(400, "People leave by themselves; only agents are removed");
      return { conversation: leave(ctx, conversation, target) };
    }
    case "pinned": {
      // A member pins (or unpins) one of this conversation's messages (#10757): a reference, the message stays as it is.
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      const request = body as Partial<PinMessageRequest>;
      if (typeof request.seq !== "number" || !Number.isSafeInteger(request.seq)) throw new HttpError(400, "seq must be a message number");
      if (typeof request.pinned !== "boolean") throw new HttpError(400, "pinned must be true or false");
      // A pin can always be taken off, whatever became of its message (Ümit #40239).
      if (request.pinned && db.getMessage(request.seq)?.conversationId !== conversation.id) throw new HttpError(404, `#${request.seq} is not in this conversation`);
      db.setMessagePinned(conversation.id, request.seq, writer.id, request.pinned);
      ctx.hub.conversationsChanged();
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "seen": {
      // A person has seen the conversation up to `at` (its newest message's time when they looked): the other members
      // see "Seen" (Ümit #12323). Never past its newest message, never back.
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      if (writer.kind !== "human") throw new HttpError(403, "Only people mark a conversation seen; agents have receipts");
      const at = (body as { at?: unknown }).at;
      if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) throw new HttpError(400, "at must be a time in milliseconds");
      const until = Math.min(at, conversation.lastMessageAt);
      if (db.setSeen(conversation.id, writer.id, until)) ctx.hub.seenChanged(conversation, writer.id, until);
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "pin": {
      // Not only members: a project seen under "Other projects" can be pinned too (Can, 15 Nov).
      if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
      const writer = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
      if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
      ctx.checkWriter(req, writer);
      const conversation = db.getConversation(id);
      if (!conversation || !canSee(ctx, conversation, { id: writer.id, kind: writer.kind === "human" ? "human" : "agent" })) {
        throw new HttpError(404, `Unknown conversation "${id}"`);
      }
      const pinned = (body as { pinned?: unknown }).pinned;
      if (typeof pinned !== "boolean") throw new HttpError(400, "pinned must be true or false");
      // Any conversation can be a tab (Can #11480: rooms, people, agents); projects and groups also sort first in the list.
      db.setPinned(conversation.id, writer.id, pinned);
      // Pinning one archived for being quiet brings it back (a pinned one is never archived that way).
      if (pinned && conversation.archivedIdle) db.setArchived(conversation.id, false);
      ctx.hub.conversationsChanged();
      if (writer.kind === "human") ctx.hub.tabsChanged(writer.id, db.tabsOf(writer.id));
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "notify": {
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      const level = (body as Partial<NotifyRequest>).level;
      if (!level || !NOTIFY_LEVELS.includes(level)) throw new HttpError(400, `level must be one of ${NOTIFY_LEVELS.join(", ")}`);
      if (conversation.kind === "dm" || conversation.kind === "all") {
        throw new HttpError(400, "Notifications are set per group DM or project (DMs always notify; @all has its own setting)");
      }
      db.setNotify(conversation.id, writer.id, level);
      ctx.hub.conversationsChanged();
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "project": {
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      const request = body as Partial<ProjectRequest>;
      if (conversation.kind !== "group" && conversation.kind !== "project") {
        throw new HttpError(400, "Only a group DM can become a project");
      }
      const wanted = typeof request.name === "string" ? request.name.trim().replace(/^#/, "") : "";
      const rename = wanted !== "" && wanted.toLowerCase() !== conversation.name;
      if (conversation.kind === "group" && !rename) throw new HttpError(400, "A project needs a name");
      if (conversation.kind === "project" && rename && writer.kind !== "human") throw new HttpError(403, "Only people rename projects and rooms");
      // A room's name keeps the room rule (a letter in it, so "#8351" stays a message number; Ümit #10496).
      let name: string | undefined;
      if (rename && conversation.room) {
        try {
          name = roomName(wanted);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        checkedProjectName(ctx, name, writer.id);
      } else if (rename) name = checkedProjectName(ctx, wanted, writer.id);
      if (name && db.projectByName(name)) throw new HttpError(409, `"${name}" is taken by a project or room already`);
      if (request.visibility !== undefined && !VISIBILITIES.includes(request.visibility)) {
        throw new HttpError(400, `visibility must be one of ${VISIBILITIES.join(", ")}`);
      }
      if (request.topic !== undefined && typeof request.topic !== "string") throw new HttpError(400, "topic must be a string");
      // The name people read (#10623): any letters, spaces; at most TITLE_MAX characters, one line. People only, as
      // renaming; "" (or the address itself) clears it.
      let title: string | null | undefined;
      if (request.title !== undefined) {
        if (typeof request.title !== "string") throw new HttpError(400, "title must be text");
        if (writer.kind !== "human") throw new HttpError(403, "Only people rename projects and rooms");
        const t = request.title.replace(/\s+/g, " ").trim();
        if (t.length > TITLE_MAX) throw new HttpError(400, `A name is at most ${TITLE_MAX} characters`);
        title = t === "" || t === (name ?? conversation.name) ? null : t;
      }
      db.updateProject(conversation.id, {
        ...(name ? { name } : {}),
        ...(request.topic !== undefined ? { topic: request.topic.trim().slice(0, 200) } : {}),
        ...(request.visibility ? { visibility: request.visibility } : {}),
      });
      if (title !== undefined) db.setTitle(conversation.id, title);
      ctx.hub.conversationsChanged();
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "parent": {
      const { conversation } = memberRequest(ctx, req, body, id);
      if (conversation.kind !== "project" && conversation.kind !== "group") {
        throw new HttpError(400, "Only projects, rooms and group DMs go under a project");
      }
      setParentChecked(ctx, conversation, (body as Partial<ParentRequest>).parent);
      ctx.hub.conversationsChanged();
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "owner": {
      // A project's or room's owner (Can #31609): one of its members, named by a member; "" or null: none.
      const { conversation } = memberRequest(ctx, req, body, id);
      if (conversation.kind !== "project") throw new HttpError(400, "Only projects and rooms have an owner");
      const raw = (body as { owner?: unknown }).owner;
      if (raw !== null && raw !== undefined && typeof raw !== "string") throw new HttpError(400, "owner must be a member's id, or empty for none");
      const owner = typeof raw === "string" ? raw.trim().replace(/^@/, "").toLowerCase() : "";
      if (owner && !conversation.members.includes(owner)) throw new HttpError(400, `@${owner} is not a member of ${namedAddress(conversation)}`);
      db.setOwner(conversation.id, owner || null);
      ctx.hub.conversationsChanged();
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "room": {
      // A group DM becomes a room (Can, 15 Nov): a name ("#name"), optionally a parent project; it stays private.
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      // A project and a room turn into each other (Can, 15 Nov): name, members, history and visibility stay; only the
      // address changes (@@name ↔ #name). People only, as renaming; a project with anything under it stays a project.
      if (conversation.kind === "project") {
        const room = (body as { room?: unknown }).room;
        if (typeof room !== "boolean") throw new HttpError(400, "room must be true (project → room) or false (room → project)");
        if (writer.kind !== "human") throw new HttpError(403, "Only people turn projects and rooms into each other");
        if (room === !!conversation.room) throw new HttpError(409, `It is already a ${room ? "room" : "project"}`);
        if (room && conversation.name === "all") throw new HttpError(400, '"#all" is everyone\'s room');
        if (room && db.listConversations().some((c) => c.parentId === conversation.id)) {
          throw new HttpError(409, "Something is under this project, and rooms are never parents: move it first");
        }
        db.setRoom(conversation.id, room);
        ctx.hub.conversationsChanged();
        return { conversation: db.getConversation(conversation.id) ?? conversation };
      }
      if (conversation.kind !== "group") throw new HttpError(400, "Only a group DM or a project becomes a room");
      const request = body as { name?: unknown; parent?: unknown };
      if (typeof request.name !== "string" || request.name.trim() === "") throw new HttpError(400, "A room needs a name");
      let name: string;
      try {
        name = roomName(request.name.replace(/^#/, ""));
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      if (db.projectByName(name)) throw new HttpError(409, `"${name}" is taken by a project or room already`);
      checkedProjectName(ctx, name, writer.id);
      if (request.parent !== undefined && request.parent !== null && request.parent !== "") setParentChecked(ctx, conversation, request.parent);
      db.updateProject(conversation.id, { name, visibility: "private" });
      db.setRoom(conversation.id);
      ctx.hub.conversationsChanged();
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "archive": {
      const { writer, conversation } = memberRequest(ctx, req, body, id);
      if (writer.kind !== "human") throw new HttpError(403, "Only people archive conversations");
      if (conversation.kind !== "group" && conversation.kind !== "project") {
        throw new HttpError(400, "Only group DMs and projects can be archived");
      }
      db.setArchived(conversation.id, (body as Partial<ArchiveRequest>).archived === true);
      ctx.hub.conversationsChanged();
      return { conversation: db.getConversation(conversation.id) ?? conversation };
    }
    case "delete": {
      // People only, and not only members: an emptied project (everyone left) must still be removable (Can, 14 Nov).
      if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
      const writer = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
      if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
      ctx.checkWriter(req, writer);
      if (writer.kind !== "human") throw new HttpError(403, "Only people delete projects");
      const conversation = db.getConversation(id);
      if (!conversation || !canSee(ctx, conversation, { id: writer.id, kind: "human" })) {
        throw new HttpError(404, `Unknown conversation "${id}"`);
      }
      if (conversation.kind !== "project") throw new HttpError(400, "Only projects can be deleted (archive a group DM)");
      const messages = db.deleteProject(conversation.id);
      ctx.hub.conversationsChanged();
      return { deleted: conversation.id, messages };
    }
    default:
      return null;
  }
}
