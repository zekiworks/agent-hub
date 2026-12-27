// Unread counts per conversation (from per-profile read markers), and which unread messages are for me.
import { isJsonObject, taskOf, type Conversation, type Message, type MessagesResponse, type ReadMark } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { chatClosed, dom, overChat, PHONE, roomBehind } from "./dom";
import { hooks } from "./hooks";
import { renderMessages } from "./render";
import { renderSidebar } from "./sidebar";
import { isCurrent, PAGE_SIZE, state } from "./state";
import { mentionsMe } from "./text";
import { carriedThreadMarks, raiseThreadMark } from "./threads";

/** Per-profile read markers: conversation id → createdAt of the newest message read; "*" = first visit. */
const READ_KEY_PREFIX = "agent-bus.read.";

/**
 * This browser's read markers, raised to the Hub's (Can #32710: each browser kept its own, and a phone counted as
 * unread everything read on the desktop since). What this browser read beyond the Hub's marks goes to the Hub, once
 * per load, so the person's other browsers catch up with it too.
 */
export function loadReadMarkers(): void {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(READ_KEY_PREFIX + state.me) ?? "{}");
    state.readAt = isJsonObject(raw) ? (raw as Record<string, number>) : {};
  } catch {
    state.readAt = {};
  }
  const hub = state.readMarks.conversations;
  const ahead: ReadMark[] = Object.entries(state.readAt)
    .filter(([id, at]) => id !== "*" && at > (hub[id] ?? 0) && state.conversations.has(id))
    .map(([conversationId, mark]) => ({ conversationId, mark }));
  adoptHubMarks();
  sendReadMarks([...ahead, ...carriedThreadMarks()]);
}

/** The Hub's read marks raised into this browser's (after the state loads again, on a reconnect). */
function adoptHubMarks(): void {
  for (const [id, at] of Object.entries(state.readMarks.conversations)) if (at > (state.readAt[id] ?? 0)) state.readAt[id] = at;
  saveReadMarkers();
}

export function sendReadMarks(marks: ReadMark[]): void {
  if (marks.length > 0 && state.me) void postJson("/api/read", { from: state.me, marks }).catch(() => undefined);
}

function saveReadMarkers(): void {
  localStorage.setItem(READ_KEY_PREFIX + state.me, JSON.stringify(state.readAt));
}

/** Messages in `conversationId` after this time are unread: its marker, else the first visit's. */
export function readSince(conversationId: string): number {
  return state.readAt[conversationId] ?? state.readAt["*"] ?? 0;
}

/**
 * Conversations with messages that came while their chat was closed for a call's pictures (Ümit #43605) or behind the
 * Workspace of a low window (overChat): they stay unread
 * until the newest message is really in sight (markViewed), wherever the chat opens again (Codex #44061).
 */
const unseen = new Set<string>();

/** Whether the open conversation `conversationId` has such messages. Asked before anything here marks it read. */
export function notSeenYet(conversationId: string): boolean {
  // Connected again, what came meanwhile is not counted yet, but its time is known (Codex #45250).
  const newer = (): boolean => (state.conversations.get(conversationId)?.lastMessageAt ?? 0) > readSince(conversationId);
  if (isCurrent(conversationId) && (chatClosed() || overChat()) && (state.unread.has(conversationId) || newer())) unseen.add(conversationId);
  return unseen.has(conversationId);
}

function newestInSight(): boolean {
  const newest = dom.messageList.lastElementChild?.getBoundingClientRect();
  const view = dom.messageScroll.getBoundingClientRect();
  return !!newest && newest.height > 0 && newest.top < view.bottom && newest.bottom > view.top;
}

// The chat opened, grew, was drawn or scrolled, and is laid out: what was not seen may be in sight now.
const look = (): void => {
  if (state.view.kind === "conversation" && unseen.has(state.view.id)) hooks.roomSeen();
};
dom.messageScroll.addEventListener("scroll", look, { passive: true });
const watch = new ResizeObserver(look);
for (const el of [dom.messageScroll, dom.messageList]) watch.observe(el);

/** The conversation is open, not closed for a call's pictures nor, on a phone, left for the list of conversations (#39818), and the tab is visible. */
const inView = (conversationId: string): boolean =>
  isCurrent(conversationId) && !chatClosed() && !overChat() && !(PHONE.matches && roomBehind()) && document.visibilityState === "visible";

/** Its messages are in view, and so is a new one that comes. */
export const viewingNow = (conversationId: string): boolean => inView(conversationId) && !notSeenYet(conversationId);

export function markRead(conversationId: string): void {
  unseen.delete(conversationId);
  state.unread.delete(conversationId);
  state.attention.delete(conversationId);
  state.urgent.delete(conversationId);
  const conv = state.conversations.get(conversationId);
  if (!conv || !state.me) return;
  // The bus learns it too, so the others see "Seen" (Ümit #12323): members, people, only when it moves on.
  if (conv.kind !== "all" && conv.members.includes(state.me) && (conv.seen?.[state.me] ?? 0) < conv.lastMessageAt) {
    conv.seen = { ...conv.seen, [state.me]: conv.lastMessageAt };
    void postJson(`/api/conversations/${encodeURIComponent(conversationId)}/seen`, { from: state.me, at: conv.lastMessageAt }).catch(() => undefined);
  }
  if ((state.readAt[conversationId] ?? 0) >= conv.lastMessageAt) return;
  state.readAt[conversationId] = conv.lastMessageAt;
  saveReadMarkers();
  if ((state.readMarks.conversations[conversationId] ?? 0) >= conv.lastMessageAt) return;
  state.readMarks.conversations[conversationId] = conv.lastMessageAt;
  sendReadMarks([{ conversationId, mark: conv.lastMessageAt }]);
}

/**
 * I read further in another of my browsers (Can #32710): a conversation read to its end there has nothing unread
 * here; one read partly is counted again; a thread's bar stops saying "new".
 */
export function readMarksChanged(marks: readonly ReadMark[]): void {
  let sidebar = false;
  let threads = false;
  for (const m of marks) {
    if (m.thread !== undefined) {
      if (raiseThreadMark(m.conversationId, m.thread, m.mark) && isCurrent(m.conversationId)) threads = true;
      continue;
    }
    state.readMarks.conversations[m.conversationId] = Math.max(m.mark, state.readMarks.conversations[m.conversationId] ?? 0);
    if (m.mark <= (state.readAt[m.conversationId] ?? 0)) continue;
    state.readAt[m.conversationId] = m.mark;
    const conv = state.conversations.get(m.conversationId);
    if (!conv || !state.unread.has(conv.id)) continue;
    if (m.mark >= conv.lastMessageAt) {
      state.unread.delete(conv.id);
      state.attention.delete(conv.id);
      state.urgent.delete(conv.id);
      sidebar = true;
    } else void recountUnread(conv);
  }
  saveReadMarkers();
  if (sidebar) renderSidebar();
  if (threads) renderMessages("messages");
}

type Counts = { conv: Conversation; unread: number; attention: number; urgent: number; newest: number };

/** `conv`'s unread messages, from its newest page; `onPage` sees that page. */
async function count(conv: Conversation, onPage?: (conv: Conversation, page: MessagesResponse) => void): Promise<Counts> {
  const res = await api<MessagesResponse>(`/api/conversations/${encodeURIComponent(conv.id)}/messages?limit=${PAGE_SIZE}`);
  const fresh = res.messages.filter((m) => m.createdAt > readSince(conv.id) && m.from !== state.me);
  onPage?.(conv, res);
  return {
    conv,
    unread: fresh.length,
    attention: fresh.filter((m) => isForMe(m, conv)).length,
    urgent: fresh.filter((m) => isUrgent(m, conv)).length,
    newest: res.messages.at(-1)?.seq ?? 0,
  };
}

/** The messages that came live while a refresh counts: its pages may be from before them (Codex #39751). */
let arrived: Array<{ message: Message; conv: Conversation }> = [];

/** Counts `message`, come live and not on screen, as unread. */
export function countUnread(message: Message, conv: Conversation): void {
  if (refreshing) arrived.push({ message, conv });
  addUnread(message, conv);
}

function addUnread(message: Message, conv: Conversation): void {
  const add = (map: Map<string, number>): void => void map.set(conv.id, (map.get(conv.id) ?? 0) + 1);
  add(state.unread);
  if (isCurrent(conv.id) && chatClosed()) unseen.add(conv.id);
  if (isForMe(message, conv)) add(state.attention);
  if (isUrgent(message, conv)) add(state.urgent);
}

function setCounts({ conv, unread, attention, urgent }: Counts): void {
  for (const [map, n] of [[state.unread, unread], [state.attention, attention], [state.urgent, urgent]] as const) {
    if (n > 0) map.set(conv.id, n);
    else map.delete(conv.id);
  }
}

/** One conversation counted again: read partly in another of my browsers, or a message in it edited to @mention me. */
export async function recountUnread(conv: Conversation): Promise<void> {
  const generation = refreshGeneration;
  try {
    const counts = await count(conv);
    if (generation !== refreshGeneration) return;
    setCounts(counts);
    renderSidebar();
  } catch {
    // Counted again at the next reconnect.
  }
}

/**
 * A task or approval assigned to me (Ümit #33337): its @names are taken off its text, so it mentions nobody. So too one
 * for me that names me nowhere (Message.notifies): a comment by its assignee on a bug I report (Can #35929).
 */
function assignedMe(message: Message): boolean {
  return !!taskOf(message)?.assignees.some((a) => a.id === state.me) || !!message.notifies?.includes(state.me);
}

/** Messages that get the red dot: they mention me, are assigned to me, or I am a member of their conversation. */
export function isForMe(message: Message, conv: Conversation): boolean {
  if (!state.me || message.from === state.me) return false;
  return mentionsMe(message.text) || assignedMe(message) || (conv.kind === "group" && conv.members.includes(state.me));
}

/** Messages that get two red dots and a browser notification: they mention me, are assigned to me, or their
 * conversation has exactly two members, me included. */
export function isUrgent(message: Message, conv: Conversation): boolean {
  if (!state.me || message.from === state.me) return false;
  return mentionsMe(message.text) || assignedMe(message) || (conv.kind === "group" && conv.members.length === 2 && conv.members.includes(state.me));
}

/** Bumped by every refresh; a refresh whose fetches finish after a newer one started drops its results. */
let refreshGeneration = 0;
let refreshing = false;

/**
 * Recomputes unread counts from the read markers (on boot, reconnect and profile switch). Conversations
 * without a marker count from the first visit, so on the very first visit everything existing is read. `onPage` sees
 * each conversation's freshly loaded newest page (a reconnect shows banners from it for what came while the page was
 * away).
 */
export async function refreshUnread(onPage?: (conv: Conversation, page: MessagesResponse) => void): Promise<void> {
  if (!state.me) return;
  const generation = ++refreshGeneration;
  refreshing = true;
  arrived = [];
  // Only the first visit's time: marking every conversation read here would carry "all read" to my other browsers.
  state.readAt["*"] ??= Date.now();
  adoptHubMarks();
  const stale = [...state.conversations.values()].filter((c) => c.lastMessageAt > readSince(c.id) && !viewingNow(c.id));
  let counts: Counts[];
  try {
    counts = await Promise.all(stale.map((conv) => count(conv, onPage)));
  } catch {
    // The network dropped mid-refresh (Can #18026: "Load failed" as the Home Screen app woke on an iPhone): the counts
    // stay as they were, and the next reconnect refreshes them. Not a crash.
    if (generation === refreshGeneration) refreshing = false;
    return;
  }
  if (generation !== refreshGeneration) return;
  refreshing = false;
  state.unread.clear();
  state.attention.clear();
  state.urgent.clear();
  for (const c of counts) setCounts(c);
  const counted = new Map(counts.map((c) => [c.conv.id, c.newest]));
  for (const { message, conv } of arrived) {
    if (message.seq > (counted.get(conv.id) ?? 0) && message.createdAt > readSince(conv.id)) addUnread(message, conv);
  }
  arrived = [];
  if (state.view.kind === "conversation" && viewingNow(state.view.id)) markRead(state.view.id);
  renderSidebar();
}

/**
 * The open conversation may be in view again (the tab in front, what covered it gone, scrolled): then it is read. Gives
 * whether it is. The one place that decides it for messages that came unseen, from the page as it is laid out now.
 */
export function markViewed(): boolean {
  if (state.view.kind !== "conversation" || !inView(state.view.id)) return false;
  if (notSeenYet(state.view.id) && !newestInSight()) return false;
  markRead(state.view.id);
  renderSidebar();
  return true;
}
document.addEventListener("visibilitychange", markViewed);
