// Threads (Can #14203, codex-ui #14204): with threads on, a chain of messages joined by replies is a child conversation
// of the room. The room shows the chain's first message (its root) with a bar "↳ 3 replies · 1 new"; a click (or Enter)
// opens the chain in the main pane, under a breadcrumb back to the room (#/c/<room>/t/<root>). Off by default; on or
// off for the person in every browser they use (Ümit #28999). Each message says which chain and sub-thread it is in
// (Message.threadId, threadKnots; Can #29812); a thread whose first message is older than the page has one of its
// loaded messages stand in for it, under the title and size the Hub gives (MessagesResponse.threads; Can #29795).
import { chainParent, threadPath, whereThreads, type Conversation, type DeliveryWhere, type Message, type PathThread, type ReadMark, type ThreadInfo } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { threadHash } from "./routing";
import { mergeMessages, state } from "./state";
import { mentionsMe } from "./text";

/** This browser's copy of the choice: used before the Hub's state arrives, and for someone who never chose since. */
const THREADS_KEY = "agent-bus.threads";
/** The newest reply I saw in each thread, by conversation and root: the replies after it are new. */
const READ_KEY = "agent-bus.threadRead";
const SINCE_KEY = "agent-bus.threadsSince";

/** What the Hub said of threads (MessagesResponse.threads): their bars, without their replies loaded. By first message. */
const knownThreads = new Map<number, ThreadInfo>();
/**
 * Which request (askThreads) last said something of each first message, kept or dropped (Codex #37430): an answer that
 * comes late, to a request asked before one already answered (a room's load begun before a move, answered after the
 * count the move asked for), changes nothing that later one said.
 */
const saidBy = new Map<number, number>();
let asked = 0;

/** The number of a request for a page of messages, in the order they are asked: noteThreads keeps the latest's word. */
export function askThreads(): number {
  return ++asked;
}

/**
 * Keeps what a page of messages, asked as request `ask` (askThreads), said of its threads. `items`: with threads on,
 * the page's messages (the room's items there), each named among `threads` when it is a thread: one it does not name is
 * none, or no longer (Codex #37430: an untitled thread whose last person's reply moved out is a message again, with no
 * bar, moved as a message).
 */
export function noteThreads(threads: readonly ThreadInfo[] | undefined, ask: number, items?: readonly Message[]): void {
  for (const thread of threads ?? []) {
    if ((saidBy.get(thread.seq) ?? 0) > ask) continue;
    knownThreads.set(thread.seq, thread);
    saidBy.set(thread.seq, ask);
  }
  if (!items) return;
  const named = new Set(threads?.map((t) => t.seq));
  for (const m of items) {
    if (named.has(m.seq) || (saidBy.get(m.seq) ?? 0) > ask) continue;
    knownThreads.delete(m.seq);
    saidBy.set(m.seq, ask);
  }
}

/** The sub-threads of thread `root` the Hub has told of (its bar in the room shows their unread replies too). */
export function knownSubThreads(root: number): ThreadInfo[] {
  return [...knownThreads.values()].filter((t) => t.parent === root);
}

/** Whether a browser's own "on", from before the setting followed the person, was already sent to the Hub. */
let carried = false;

/**
 * The person's choice, saved on the Hub, so a new browser shows threads too (Ümit #28999: none in Chrome away from
 * home, with threads on in Safari). Before they ever chose there, this browser's own choice; an "on" from it is carried
 * to the Hub once, so their other browsers follow.
 */
export function threadsOn(): boolean {
  const local = localStorage.getItem(THREADS_KEY) === "1";
  const mine = state.me ? state.participants.find((p) => p.id === state.me)?.settings.threads : undefined;
  if (mine !== undefined) return mine;
  if (local && state.me && !carried) {
    carried = true;
    void postJson("/api/settings", { from: state.me, key: "threads", value: true }).catch(() => (carried = false));
  }
  return local;
}

export function setThreadsOn(on: boolean): void {
  localStorage.setItem(THREADS_KEY, on ? "1" : "0");
  if (on) localStorage.setItem(SINCE_KEY, String(Date.now()));
  // Shown at once here; the Hub's copy follows, and the person's other browsers with it.
  const me = state.participants.find((p) => p.id === state.me);
  if (me) me.settings = { ...me.settings, threads: on };
  if (state.me) void postJson("/api/settings", { from: state.me, key: "threads", value: on });
}

/** When threads were turned on here: replies older than that, in a thread never opened, count as read. */
function threadsSince(): number {
  const since = Number(localStorage.getItem(SINCE_KEY));
  if (since > 0) return since;
  const now = Date.now();
  localStorage.setItem(SINCE_KEY, String(now));
  return now;
}

/** The thread open in the main pane (its root's number), or undefined for the room. */
export function openThread(): number | undefined {
  return threadsOn() ? state.thread : undefined;
}

/** A thread's newest message, as far as its place in the room and its bar need it. */
export type ThreadActivity = Pick<Message, "seq" | "from" | "createdAt">;

export interface Threads {
  /** Each message's root (itself when it answers nothing loaded); in a sub-thread, its start (the start's own too). */
  rootOf: Map<number, number>;
  /** Each root's loaded replies, oldest first. A thread's own: a sub-thread's start is one, the messages under it are not. */
  replies: Map<number, Message[]>;
  /** Each sub-thread's start → its parent thread's root (Ümit #23979); the start is listed in the parent thread. */
  parentOf: Map<number, number>;
  /** Each thread's (and sub-thread's) newest message, its sub-threads' included: where it sits among the others. */
  latest: Map<number, ThreadActivity>;
  /**
   * Messages standing in for a thread (or sub-thread) whose first message is not loaded: that thread, as the Hub named
   * it. Its bar carries that thread's title, size and address.
   */
  starts: Map<number, ThreadInfo>;
  /** What the Hub said of each listed thread (Can #29928: its replies are loaded only once it is opened), by its root. */
  info: Map<number, ThreadInfo>;
}

/**
 * Threads of the loaded messages. A chain folds into a thread only once a person has replied in it (Can #14532: the
 * decision is the person's): an agent answering me stays in the room, where I see it; my reply to that answer moves the
 * whole chain into its own thread. A person titling the chain decides too: a titled first message is a thread from the
 * start (Ümit #19573, "New thread…"), so agents' answers to it go into it. Inside a thread, a titled message with a
 * parent (Message.threadParent; Ümit #23979) starts a sub-thread: it and the replies under it (their last knot).
 */
export function threadsOf(messages: readonly Message[]): Threads {
  const loaded = new Map(messages.map((m) => [m.seq, m]));
  const rootOf = new Map(messages.map((m) => [m.seq, m.seq]));
  const replies = new Map<number, Message[]>();
  const parentOf = new Map<number, number>();
  const latest = new Map<number, ThreadActivity>();
  const starts = new Map<number, ThreadInfo>();
  const chains = new Map<number, Message[]>();
  for (const m of messages) if (m.threadId !== undefined) (chains.get(m.threadId) ?? chains.set(m.threadId, []).get(m.threadId)!).push(m);
  const fold = (head: number, list: Message[]): void => {
    for (const m of list) rootOf.set(m.seq, head);
    replies.set(head, list);
    const last = list.at(-1);
    if (last) latest.set(head, last);
  };
  for (const [root, chain] of chains) {
    const first = loaded.get(root);
    const known = knownThreads.get(root);
    if (!first?.threadTitle && !known && !chain.some((m) => m.fromKind === "human" || m.threadParent !== undefined)) continue;
    const named = first ? undefined : known;
    const own: Message[] = [];
    const subs = new Map<number, Message[]>();
    for (const m of chain) {
      const knot = m.threadKnots?.at(-1);
      if (knot === undefined || knot === m.seq) own.push(m);
      else (subs.get(knot) ?? subs.set(knot, []).get(knot)!).push(m);
    }
    // Its first message; one older than the page: the oldest of its own messages loaded stands in for it (Can #29795:
    // replies to different older messages of one thread are one thread, not a bar each).
    const head = first?.seq ?? own.find((m) => m.threadKnots === undefined)?.seq;
    if (head !== undefined) {
      if (named) starts.set(head, named);
      fold(head, own.filter((m) => m.seq !== head));
      // A sub-thread's start is listed in the thread, as the sub-thread's root.
      for (const m of own) {
        if (m.seq === head || m.threadKnots === undefined) continue;
        rootOf.set(m.seq, m.seq);
        parentOf.set(m.seq, head);
      }
      // It sits at its newest message, its first one included: a sub-thread moved in from before it began (Ümit #34609)
      // takes it no further back than its start (Codex #34735).
      const newest = chain.findLast((m) => m.seq !== head);
      if (newest) latest.set(head, newest.seq > head ? newest : loaded.get(head)!);
    }
    for (const [knot, list] of subs) {
      const start = loaded.get(knot);
      const subHead = start ? knot : list[0]!.seq;
      const info = start ? undefined : knownThreads.get(knot);
      if (info) starts.set(subHead, info);
      if (head !== undefined) parentOf.set(subHead, head);
      fold(subHead, list.filter((m) => m.seq !== subHead));
    }
  }
  // Threads whose replies are not loaded (a room with threads on loads only their first messages): as the Hub said.
  const info = new Map<number, ThreadInfo>();
  for (const [head, start] of starts) info.set(head, start);
  for (const m of messages) {
    const known = knownThreads.get(m.seq);
    if (!known || (m.threadId !== undefined && known.parent === undefined)) continue;
    info.set(m.seq, known);
    const mark = known.latest;
    if (mark && (latest.get(m.seq)?.seq ?? 0) < mark.seq) latest.set(m.seq, { seq: mark.seq, from: mark.from, createdAt: mark.at });
  }
  return { rootOf, replies, parentOf, latest, starts, info };
}

/**
 * What the main pane lists: the room's messages (threads folded into their roots), or one thread (its sub-threads
 * folded into their starts). A thread sits where its newest reply is (Ümit #18011: replies into an older thread seemed
 * to vanish, its bar far up), so the bottom is always the newest activity; in a thread its sub-threads do the same.
 */
export function displayed(messages: readonly Message[]): { shown: readonly Message[]; threads?: Threads } {
  if (!threadsOn()) return { shown: messages };
  const threads = threadsOf(messages);
  const open = state.thread;
  const inThread = open !== undefined && threads.rootOf.get(open) === open;
  // An open thread's first message leads it, even before a sub-thread moved in from before it began, all of whose
  // activity is older (Ümit #34609).
  const lastSeq = (m: Message) => (m.seq === open ? (inThread ? 0 : m.seq) : (threads.latest.get(m.seq)?.seq ?? m.seq));
  const inOpen = inThread
    ? (m: Message) => threads.rootOf.get(m.seq) === open || threads.parentOf.get(m.seq) === open
    : (m: Message) => threads.rootOf.get(m.seq) === m.seq && !threads.parentOf.has(m.seq);
  return { shown: messages.filter(inOpen).sort((a, b) => lastSeq(a) - lastSeq(b)), threads };
}

/** Whether `message`, as listed, stands for a thread folded under it: a thread in the room, a sub-thread in its thread. */
export function foldsThread(message: Message, threads: Threads | undefined): boolean {
  return !!threads && message.seq !== openThread() && threads.latest.has(message.seq);
}

/** When a message listed was last active: for a thread folded under it, its newest reply's time; else its own. */
export function activeAt(message: Message, threads: Threads | undefined): number {
  return (foldsThread(message, threads) ? threads?.latest.get(message.seq)?.createdAt : undefined) ?? message.createdAt;
}

/** This browser's thread marks: conversation id → thread root → the newest reply read. */
function readMarks(): Record<string, Record<string, number>> {
  try {
    return JSON.parse(localStorage.getItem(READ_KEY) ?? "{}") as Record<string, Record<string, number>>;
  } catch {
    return {};
  }
}

/** The newest reply I read in thread `root`: this browser's mark or the Hub's (Can #32710), whichever is further. */
function seenIn(conversationId: string, root: number): number | undefined {
  const local = readMarks()[conversationId]?.[root];
  const hub = state.readMarks.threads[conversationId]?.[root];
  return local === undefined ? hub : hub === undefined ? local : Math.max(local, hub);
}

/**
 * Whether thread `root` has a reply I have not seen (not mine), and one that mentions me (Can #29935: whether, not how
 * many): after the last one I saw in it, or, in a thread never opened, after threads were turned on. From what the Hub
 * said of it (`info`) and its replies loaded since (`loaded`). Drawing its bar marks nothing read (codex-ui #14246).
 */
export function unreadIn(conversationId: string, root: number, info: ThreadInfo | undefined, loaded: readonly Message[]): { any: boolean; forMe: boolean } {
  const seen = seenIn(conversationId, root);
  const since = seen === undefined ? threadsSince() : 0;
  const after = (seq: number, at: number) => (seen === undefined ? at > since : seq > seen);
  const fresh = loaded.filter((m) => m.from !== state.me && after(m.seq, m.createdAt));
  return {
    any: (!!info?.unread && after(info.unread.seq, info.unread.at)) || fresh.length > 0,
    forMe: (!!info?.mention && after(info.mention.seq, info.mention.at)) || fresh.some((m) => mentionsMe(m.text)),
  };
}

/** Thread `root` read up to reply `seq`: here, and on the Hub for my other browsers (Can #32710). */
export function markThreadRead(conversationId: string, root: number, seq: number): void {
  const marks = readMarks();
  const conv = (marks[conversationId] ??= {});
  if ((conv[root] ?? 0) < seq) {
    conv[root] = seq;
    localStorage.setItem(READ_KEY, JSON.stringify(marks));
  }
  const hub = (state.readMarks.threads[conversationId] ??= {});
  if ((hub[root] ?? 0) >= seq || !state.me) return;
  hub[root] = seq;
  void postJson("/api/read", { from: state.me, marks: [{ conversationId, thread: root, mark: seq }] satisfies ReadMark[] }).catch(() => undefined);
}

/** Thread `root` read up to `seq` in another of my browsers; whether that is further than this one had read. */
export function raiseThreadMark(conversationId: string, root: number, seq: number): boolean {
  const before = seenIn(conversationId, root) ?? 0;
  const hub = (state.readMarks.threads[conversationId] ??= {});
  hub[root] = Math.max(seq, hub[root] ?? 0);
  return seq > before;
}

/** The thread marks this browser has beyond the Hub's, to carry there once per load (Can #32710). */
export function carriedThreadMarks(): ReadMark[] {
  return Object.entries(readMarks()).flatMap(([conversationId, roots]) =>
    state.conversations.has(conversationId)
      ? Object.entries(roots)
          .filter(([root, seq]) => seq > (state.readMarks.threads[conversationId]?.[root] ?? 0))
          .map(([root, seq]) => ({ conversationId, thread: Number(root), mark: seq }))
      : []
  );
}

/**
 * Answering `message` (from its banner) is having read its thread up to it: its thread's bar stops saying "1 new"
 * (three-projects recording, 30 Nov). The root comes from the loaded page, else the message before it in its chain.
 */
export function markAnsweredRead(conversationId: string, message: Message): void {
  const messages = state.caches.get(conversationId)?.messages;
  const root = (messages ? threadsOf(messages).rootOf.get(message.seq) : undefined) ?? chainParent(message) ?? message.seq;
  markThreadRead(conversationId, root, message.seq);
}

/**
 * The message a new one in the open thread answers: the thread's newest (so the chain goes on), not a sub-thread's
 * start (that would put it in the sub-thread).
 */
export function threadTail(conversationId: string): Message | undefined {
  const root = openThread();
  const messages = state.caches.get(conversationId)?.messages;
  if (root === undefined || !messages) return undefined;
  const threads = threadsOf(messages);
  if (threads.rootOf.get(root) !== root) return undefined;
  return threads.replies.get(root)?.findLast((m) => !threads.parentOf.has(m.seq)) ?? messages.find((m) => m.seq === root);
}

/** Thread `root`'s title and parent thread, as far as this page knows: its first message loaded, else what the Hub said. */
function threadStep(conversationId: string, root: number): { title?: string; parent?: number } {
  const first = state.caches.get(conversationId)?.messages.find((m) => m.seq === root);
  const known = knownThreads.get(root);
  const title = first?.threadTitle ?? known?.title;
  const parent = first?.threadParent ?? known?.parent;
  return { ...(title ? { title } : {}), ...(parent !== undefined ? { parent } : {}) };
}

/**
 * The thread and each sub-thread down to the one `message` is in, first to last (Ümit #35065): as the Hub said
 * (`where`, a new message's frame), else from its own thread fields: its sub-thread, else its chain's thread once that
 * is titled. Empty when it is in none (or, without `where`, in an untitled one).
 */
export function pathOf(conversationId: string, message: Message, where?: DeliveryWhere): PathThread[] {
  if (where) return whereThreads(where);
  const chain = message.threadId ?? message.seq;
  const start = message.threadKnots?.at(-1) ?? (threadStep(conversationId, chain).title ? chain : undefined);
  return threadPath(start, (root) => threadStep(conversationId, root));
}

/**
 * Where my reply to `message` goes (Ümit #35065, Codex #35066: the box shows it before Send): the thread or sub-thread
 * `message` is in, else its chain's, which my reply makes a thread (Can #14532).
 */
export function replyPath(conversationId: string, message: Message, where?: DeliveryWhere): PathThread[] {
  const path = pathOf(conversationId, message, where);
  return path.length > 0 ? path : threadPath(message.threadId ?? message.seq, (root) => threadStep(conversationId, root));
}

/**
 * What my reply to `message` expects to find, sent with it (Codex #35131): its conversation, and the thread or
 * sub-thread the box named (replyPath's last). The Hub refuses the reply (409) once `message` moved elsewhere.
 */
export function replyExpected(conversationId: string, message: Message, where?: DeliveryWhere): { expectedConversationId: string; expectedThreadRoot: number } {
  return { expectedConversationId: message.conversationId, expectedThreadRoot: replyPath(conversationId, message, where).at(-1)?.root ?? message.seq };
}

/**
 * Message `seq` as the Hub has it now, with where it is, kept in its conversation's loaded page: after a reply to it was
 * refused because it moved (409, Codex #35131), the box names where it is and the next reply expects that.
 */
export async function refetchMessage(seq: number): Promise<{ message: Message; conversation: Conversation; where?: DeliveryWhere }> {
  const now = await api<{ message: Message; conversation: Conversation; where?: DeliveryWhere }>(`/api/messages/${seq}`);
  const cache = state.caches.get(now.message.conversationId);
  if (cache) cache.messages = mergeMessages(cache.messages, [now.message]);
  return now;
}

// Esc in an open thread goes back to the room (from a sub-thread, to its thread), unless it is closing something else
// first (a reply, a recording, a menu, a dialog): capture, so it sees the state before those handlers change it. On a
// bug's page beside it, or in a message being edited, Esc is theirs (Codex #39583).
document.addEventListener(
  "keydown",
  (event) => {
    const open = openThread();
    if (event.key !== "Escape" || event.defaultPrevented || open === undefined) return;
    if (state.replyTo || state.itemReply || state.voiceLatched || state.mention.open || document.querySelector("dialog[open], .name-menu, .ws-menu")) return;
    if (state.view.kind !== "conversation" || (event.target instanceof Element && event.target.closest(".bug-page, .msg-edit"))) return;
    event.preventDefault();
    const messages = state.caches.get(state.view.id)?.messages;
    const parent = messages ? threadsOf(messages).parentOf.get(open) : undefined;
    location.hash = parent === undefined ? `#/c/${encodeURIComponent(state.view.id)}` : threadHash(state.view.id, parent);
  },
  { capture: true }
);
