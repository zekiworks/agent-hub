// The page's shared mutable state (one object, read and written by every module) and the queries over it.
import { ALL_CONVERSATION_ID, SYSTEM_AGENT_ID, SYSTEM_SOURCE_AGENT_IDS, type Bookmark, type BoxRole, titledName, type Conversation, type ExtensionCommand, type FileRef, type HumanRole, type Message, type NotifyFromChoices, type OwnTask, type Participant, type PersonPresence, type ReadMarks } from "@agent-bus/protocol";
import { nameList, sortedUnique } from "./format";

export const UNREAD_ONLY_KEY = "agent-bus.unreadOnly";
/** The sidebar's entries without their second lines (folders, hosts, members, times; Can #31850). */
export const MINIMAL_KEY = "agent-bus.minimalSidebar";
const SYSTEM_SOURCES = new Set<string>(SYSTEM_SOURCE_AGENT_IDS);
/** Show offline agents and the conversations with them (off by default, to keep the list to who is working now). */
export const INCLUDE_OFFLINE_KEY = "agent-bus.includeOffline";
/** Also list the agents not seen for RETIRED_AFTER_DAYS (off by default; Can #26164). */
export const SHOW_RETIRED_KEY = "agent-bus.showRetired";

/** Messages per page fetched from a conversation. */
export const PAGE_SIZE = 100;

/**
 * What the main pane shows: an existing conversation, or a not-yet-created DM or group DM with `to` (ids besides me),
 * or a not-yet-created project `project` (`to` is then []).
 */
export type View = { kind: "conversation"; id: string } | { kind: "draft"; to: string[]; project?: string };

export interface MessageCache {
  messages: Message[];
  /** More messages exist before the first loaded one (with threads on: more of what the room shows). */
  hasEarlier: boolean;
  /** Loaded with threads on (by what the room shows, Can #29928); a cache loaded the other way is loaded again. */
  folded?: boolean;
  /** With threads on: the `before` of the page before the loaded ones (MessagesResponse.before). */
  before?: number;
  /** With threads on: the reply chains (by first message) loaded whole, because their thread was opened. */
  chains?: Set<number>;
}

export interface MentionCandidate {
  /** One of the people: with a dot whether they are here. */
  person?: true;
  id: string;
  label: string;
  /** A renamed agent's display name, which also finds it in the @ menu. */
  name?: string;
  hint: string;
}

/** A checklist item a message answers (↩ on the item; Ümit #11598). */
export interface ItemReply {
  conversationId: string;
  item: string;
}

/** A file waiting in a box: one to upload, or one already on the Hub, sent by its id (a copied file pasted, file-link.ts). */
export type Staged = File | FileRef;

export const state = {
  me: "",
  humans: [] as string[],
  /** Who of the people is here, as far as they show it (presence.ts). */
  presence: {} as Record<string, PersonPresence>,
  /** Whether the others see mine. */
  presenceShown: true,
  participants: [] as Participant[],
  conversations: new Map<string, Conversation>(),
  /** My own bookmarks (Can #11065), newest first: the bus keeps them, only I see them. */
  bookmarks: [] as Bookmark[],
  /** My roles (Can #29464): universal_reader shows every agent's Live and lets me read every conversation. */
  roles: [] as HumanRole[],
  /** Agents whose Live I was granted without universal_reader (Ümit #33597). */
  liveAgents: [] as string[],
  /** The Hub writes voice messages out (it has a speech-to-text service): Settings names the models only then. */
  speechToText: false,
  textToSpeech: false,
  /** My own tasks (Can #12197): messages I took as a task for myself; open first. The bus keeps them, only I see them. */
  ownTasks: [] as OwnTask[],
  /** My read marks as the Hub keeps them (Can #32710), raised as I read in any of my browsers. */
  readMarks: { conversations: {}, threads: {} } as ReadMarks,
  /** My tabs (Can #11480): conversations I pinned, in my order; the bus keeps them, only I see them. */
  tabs: [] as string[],
  /** Whose messages may alert me (Can #38941; Settings → Who may notify me); the bus keeps it, only I see it. */
  notifyFrom: { levels: {}, rev: 0 } as NotifyFromChoices,
  /** The bus's box extensions (`--ext name=url,box=complete`): name → role (suggest.ts asks a "complete" one). */
  boxes: {} as Record<string, BoxRole>,
  /** Slash commands supplied by configured extension manifests. */
  commands: [] as ExtensionCommand[],
  caches: new Map<string, MessageCache>(),
  /**
   * Rooms whose list may be out of date after the connection was down (Ümit #33906). Kept on screen; the room fetches
   * its list again when it is opened, and drops this then.
   */
  stale: new Set<string>(),
  /** Reconnects so far: a page fetched before one is out of date (the moves while the connection was down were missed). */
  reconnects: 0,
  /** Conversations whose first page is being fetched → live messages received meanwhile. */
  loading: new Map<string, Message[]>(),
  unread: new Map<string, number>(),
  /** Unread messages for me: mentioning me, or in a one-to-one/group conversation I am a member of. */
  attention: new Map<string, number>(),
  /** The most important of those: they mention me, or their conversation is just me and one other. */
  urgent: new Map<string, number>(),
  /** Agents whose conversations the sidebar is limited to (all of them must be members). */
  filter: new Set<string>(),
  /** Conversations with a task given to me, or a message waiting for my answer (inbox.ts); my own tasks are in ownTasks. */
  inInbox: new Set<string>(),
  /** Show only conversations with unread messages or something in my Inbox (the open one stays). Remembered in this browser. */
  unreadOnly: localStorage.getItem(UNREAD_ONLY_KEY) === "1",
  /** Names only in the sidebar (Can #31850). Remembered in this browser. */
  minimal: localStorage.getItem(MINIMAL_KEY) === "1",
  includeOffline: localStorage.getItem(INCLUDE_OFFLINE_KEY) === "1",
  /** "Other projects" is open. */
  browsing: false,
  /** "Other groups" is open. */
  /** Which Groups fold is open, if any. */
  otherGroupsOpen: "" as "" | "agentGroups" | "agentDms" | "archived",
  readAt: {} as Record<string, number>,
  view: { kind: "conversation", id: ALL_CONVERSATION_ID } as View,
  staged: [] as Staged[],
  /** Message the next send replies to (quotes), in the open conversation. */
  replyTo: undefined as Message | undefined,
  /** The paragraph of it the reply answers, as shown, when one was framed at ↩ (Ümit #13981); undefined: all of it. */
  replyPart: undefined as string | undefined,
  /** The thread open in the main pane (its root message's number; threads.ts), from the address's /t/<n>. */
  thread: undefined as number | undefined,
  /**
   * A checklist item the next send answers (↩ on the item): shown above the box and put in front of the message as a
   * quote when it is sent, never written into the box (Ümit #11598, codex-ui #11599).
   */
  itemReply: undefined as ItemReply | undefined,
  /**
   * The message I am "in" (Ümit #11622): the one I clicked, or the one a banner, #number, bookmark or search took me to.
   * Lit until I click it again, click another one, press Esc, or leave the conversation.
   */
  selectedSeq: undefined as number | undefined,
  /** Phones: the message whose buttons are showing (tapped), kept through redraws (Ümit #11869: they vanished). */
  tappedSeq: undefined as number | undefined,
  sending: false,
  /** A voice recording started with a click is running: Send sends it (voice.ts). */
  voiceLatched: false,
  /** The last words of a recording into the box are being written out: ➤ stays pressable and sends them once in. */
  voiceFinishing: false,
  mention: { open: false, start: 0, items: [] as MentionCandidate[], index: 0 },
  /** The sidebar also lists the agents not seen for RETIRED_AFTER_DAYS (Can #26164). Remembered in this browser. */
  showRetired: localStorage.getItem(SHOW_RETIRED_KEY) === "1",
};

/**
 * The agents, online first. Without `withRetired`, not those not seen for RETIRED_AFTER_DAYS (Can #26164, #26173):
 * they get no messages, so the @ autocomplete, Forward and the member pickers leave them out; the sidebar lists them
 * only under "Not seen for N days".
 */
export function agents(withRetired = false): Participant[] {
  return state.participants
    .filter((p) => p.kind === "agent" && (withRetired || !p.retired))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
}

/** A room's, project's or group's members as its members line shows them: without retired agents (Can #26164). */
export function listedMembers(conv: Conversation): string[] {
  return conv.kind === "dm" ? conv.members : conv.members.filter((id) => !state.participants.some((p) => p.id === id && p.retired === true));
}

/**
 * The DM (two ids) or group DM (more) whose members are exactly `ids`, as the server picks it for "@x" / "@{a,b}":
 * an unarchived one first, then the most recent.
 */
export function findByMembers(ids: readonly string[]): Conversation | undefined {
  const wanted = sortedUnique(ids);
  const kind = wanted.length === 2 ? "dm" : "group";
  return Array.from(state.conversations.values())
    .filter((c) => c.kind === kind && c.members.length === wanted.length && wanted.every((id) => c.members.includes(id)))
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || b.lastMessageAt - a.lastMessageAt)[0];
}

/** The conversation a draft would write to, once it exists. */
export function draftConversation(view: Extract<View, { kind: "draft" }>): Conversation | undefined {
  return view.project !== undefined ? projectNamed(view.project) : findByMembers([state.me, ...view.to]);
}

/** My DM with `id`, if there is one. */
export function dmWith(id: string): Conversation | undefined {
  return findByMembers([state.me, id]);
}

export function projectNamed(name: string): Conversation | undefined {
  return Array.from(state.conversations.values()).find((c) => c.kind === "project" && c.name === name);
}

/** No person is in it: agents' DMs and groups (universal readers may read them; the sidebar shows them behind a switch). */
export function isAgentOnly(conv: Conversation): boolean {
  return conv.kind !== "all" && !conv.members.some((id) => state.humans.includes(id));
}

/** A DM with an agent: the Agents section stands for it, so the conversation list leaves it out. */
export function isDmWithAgent(conv: Conversation): boolean {
  return conv.kind === "dm" && conv.members.includes(state.me) && conv.members.some((id) => id !== state.me && !state.humans.includes(id));
}

const byLast = (a: Conversation, b: Conversation) => b.lastMessageAt - a.lastMessageAt;

/** The sidebar's Projects list: `all`, then the projects I am in, by last message; archived ones left out. */
/** I pinned `conv`: it sorts first in my sidebar. */
export function pinnedByMe(conv: Conversation): boolean {
  return !!conv.pinnedBy?.includes(state.me);
}

/**
 * The Projects list: the projects I pinned, mine or not (Can, 15 Nov: first, no section of their own), then `all`,
 * then my other projects.
 */
export function sortedConversations(): Conversation[] {
  const projects = Array.from(state.conversations.values())
    .filter((c) => c.kind === "project" && !c.room && !c.archived)
    .sort(byLast);
  return [...projects.filter(pinnedByMe), ...projects.filter((c) => !pinnedByMe(c) && c.members.includes(state.me))];
}

/** The Rooms section (Can, 15 Nov: under Agents; #all is one): pinned rooms, then #all, then my other rooms. */
export function sortedRooms(): Conversation[] {
  const all = state.conversations.get(ALL_CONVERSATION_ID);
  const rooms = Array.from(state.conversations.values())
    .filter((c) => c.kind === "project" && c.room && !c.archived)
    .sort(byLast);
  return [...rooms.filter(pinnedByMe), ...(all ? [all] : []), ...rooms.filter((c) => !pinnedByMe(c) && c.members.includes(state.me))];
}

/** The sidebar's Groups list: the group DMs I am in (DMs with people are their People rows, with agents Agents rows). */
export function sortedGroups(): Conversation[] {
  return Array.from(state.conversations.values())
    .filter((c) => c.kind === "group" && !c.archived && c.members.includes(state.me))
    .sort(byLast);
}

/**
 * "Other groups": the group DMs and DMs I can read and am not in, i.e. the agents' own (no person in them; people
 * may read them for oversight, docs/projects.md), and my archived ones; the latter last.
 */
/**
 * The Groups section's folds (Can, 16 Nov: one "Other groups" mixed three kinds and read as growth): live agents-only
 * group DMs, DMs between two agents, and archived group DMs and DMs (mine, and agents-only ones).
 */
export function otherGroups(): { agentGroups: Conversation[]; agentDms: Conversation[]; archived: Conversation[] } {
  const all = Array.from(state.conversations.values()).filter((c) => (c.kind === "group" || c.kind === "dm") && !c.preview);
  const theirs = (c: Conversation) => !c.members.includes(state.me) && isAgentOnly(c);
  return {
    agentGroups: all.filter((c) => c.kind === "group" && !c.archived && theirs(c)).sort(byLast),
    agentDms: all.filter((c) => c.kind === "dm" && !c.archived && theirs(c)).sort(byLast),
    archived: all.filter((c) => c.archived && (c.members.includes(state.me) || theirs(c))).sort(byLast),
  };
}

/**
 * "Other projects": the projects I can see and am not in (open or discoverable), and my own archived ones (Can #22512:
 * a project of his archived after a quiet week was in no list at all), archived ones last.
 */
export function browsableProjects(rooms = false): Conversation[] {
  return Array.from(state.conversations.values())
    .filter((c) => c.kind === "project" && !!c.room === rooms && (!!c.archived || (!c.members.includes(state.me) && !pinnedByMe(c))))
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || b.lastMessageAt - a.lastMessageAt);
}

/**
 * An agent of this conversation is offline (or no longer on the bus). The bus's own participants (@resources, harness
 * "bus") never connect, so they never count: their notices must always show.
 */
function hasOfflineAgent(conv: Conversation): boolean {
  if (conv.kind === "all") return false;
  return conv.members.some((id) => {
    if (state.humans.includes(id)) return false;
    const participant = state.participants.find((p) => p.id === id);
    return participant?.harness !== "bus" && !participant?.online;
  });
}

/** Something in it is open in my Inbox: given to me, waiting for my answer, or taken as a task for myself. */
function hasInInbox(id: string): boolean {
  return state.inInbox.has(id) || state.ownTasks.some((task) => task.conversationId === id && task.doneAt === undefined);
}

/**
 * Agent filter: `@all` always passes, a group when every filtered agent is a member. Unread filter: unread, open, or
 * with something in my Inbox (Ümit #49527).
 * Without "Include offline", conversations with an offline agent are hidden (the open one stays), but not rooms: a
 * room is a shared place of people and agents, and one agent going offline must not take it out of the list
 * (Ümit #11394).
 */
export function passesFilter(conv: Conversation): boolean {
  if (state.unreadOnly && (state.unread.get(conv.id) ?? 0) === 0 && !hasInInbox(conv.id) && !isCurrent(conv.id)) return false;
  if (!state.includeOffline && !isCurrent(conv.id) && !(conv.kind === "project" && conv.room) && hasOfflineAgent(conv)) return false;
  if (conv.kind === "all" || state.filter.size === 0) return true;
  return [...state.filter].every((id) => conv.members.includes(id));
}

export function isCurrent(conversationId: string): boolean {
  return state.view.kind === "conversation" && state.view.id === conversationId;
}

/** Agent whose direct conversation (or draft) is open. */
export function currentDirectAgent(): string | undefined {
  return directAgentOf(state.view);
}

/** The one agent of `view` (an agent's DM, a draft to it, or a group DM with a single agent), if any. */
export function directAgentOf(view: View): string | undefined {
  if (view.kind === "draft") return view.to.length === 1 ? view.to[0] : undefined;
  const conv = state.conversations.get(view.id);
  if (!conv || conv.kind === "all" || conv.kind === "project") return undefined;
  const agentIds = new Set(agents(true).map((a) => a.id));
  const convAgents = conv.members.filter((id) => agentIds.has(id));
  return convAgents.length === 1 ? convAgents[0] : undefined;
}

/**
 * A project's own colour. Projects in the order they were made each step a golden angle (137.5°) round the colour
 * wheel, so every one gets a different hue, as far as possible from the ones before it, and keeps it: new projects
 * only add to the end. (A hash of the name gave 12 hues for 17 projects.) Lightness alternates a little to separate
 * neighbours further; both levels read on the dark theme. Nothing is stored.
 */
export function projectColor(conv: Conversation): string {
  const root = rootProject(conv) ?? conv;
  // Only root projects take a hue of their own; sub-projects and groups under a project wear their root's.
  const roots = Array.from(state.conversations.values())
    .filter((c) => c.kind === "project" && !c.parentId)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const rank = Math.max(0, roots.findIndex((c) => c.id === root.id));
  const hue = Math.round((rank * 137.508) % 360);
  return `hsl(${hue} 70% ${rank % 2 === 0 ? 62 : 70}%)`;
}

/** The root project of `conv`: its parent (one level only), itself when it is a root project, else undefined. */
export function rootProject(conv: Conversation): Conversation | undefined {
  const parent = conv.parentId ? state.conversations.get(conv.parentId) : undefined;
  return parent ?? (conv.kind === "project" ? conv : undefined);
}

/** Projects and anything under a project wear a project colour. */
export function hasProjectColor(conv: Conversation): boolean {
  return conv.kind === "project" || !!conv.parentId;
}

/** "#all", a project's or room's name (its title, "#Title" for a room, else "@@name"/"#name"), or the members: everyone but me (all of them
 * if I am not a member). */
export function conversationTitle(conv: Conversation): string {
  if (conv.kind === "all") return "#all"; // a room, everyone's (Can, 15 Nov)
  const titled = titledName(conv); // the name people gave it (#10623), "#" first for a room (Ümit #35340)
  if (titled) return titled;
  if (conv.kind === "project" && conv.name) return conversationAddress(conv) ?? conv.name;
  const others = conv.members.filter((id) => id !== state.me);
  const visible = [...new Set((others.length > 0 ? others : conv.members).map((id) => (SYSTEM_SOURCES.has(id) ? SYSTEM_AGENT_ID : id)))];
  return nameList(visible.map(participantDisplayName));
}

/** A human-chosen UI label. Mentions, direct-message routing and delivery continue to use the stable participant id. */
export function participantDisplayName(id: string): string {
  return state.participants.find((participant) => participant.id === id)?.settings.displayName || id;
}

/** A project's or room's address ("@@name", "#name"); undefined for everything else. */
export function conversationAddress(conv: Conversation): string | undefined {
  if (conv.kind !== "project" || !conv.name) return undefined;
  return conv.room ? `#${conv.name}` : `@@${conv.name}`;
}

export function mergeMessages(a: readonly Message[], b: readonly Message[]): Message[] {
  const bySeq = new Map<number, Message>();
  for (const m of a) bySeq.set(m.seq, m);
  for (const m of b) bySeq.set(m.seq, m);
  return Array.from(bySeq.values()).sort((x, y) => x.seq - y.seq);
}
