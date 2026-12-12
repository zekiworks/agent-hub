// Threads (Can #14203, codex-ui #14204): with threads on, a chain of messages joined by replies is a child conversation
// of the room. The room shows the chain's first message (its root) with a bar "↳ 3 replies · 1 new"; a click (or Enter)
// opens the chain in the main pane, under a breadcrumb back to the room (#/c/<room>/t/<root>). Off by default; on or
// off for the person in every browser they use (Ümit #28999). Built from the messages the page has loaded: a reply
// whose message is older than those stands in for its thread's start, which the Hub names (MessagesResponse.threadStarts;
// Can #29795: it showed untitled, with only the replies loaded, until the thread was opened once).
import type { Message, ThreadStart } from "@agent-bus/protocol";
import { postJson } from "./api";
import { threadHash } from "./routing";
import { state } from "./state";

/** This browser's copy of the choice: used before the Hub's state arrives, and for someone who never chose since. */
const THREADS_KEY = "agent-bus.threads";
/** The newest reply I saw in each thread, by conversation and root: the replies after it are new. */
const READ_KEY = "agent-bus.threadRead";
const SINCE_KEY = "agent-bus.threadsSince";

/** What the Hub said of messages whose thread starts before what was loaded with them, by message. */
const knownStarts = new Map<number, ThreadStart>();

/** Keeps what a page of messages said of the threads it does not show the start of. */
export function noteThreadStarts(starts: readonly ThreadStart[] | undefined): void {
  for (const start of starts ?? []) knownStarts.set(start.seq, start);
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

export interface Threads {
  /** Each message's root (itself when it answers nothing loaded); in a sub-thread, its start (the start's own too). */
  rootOf: Map<number, number>;
  /** Each root's replies, oldest first. A thread's own: a sub-thread's start is one, the messages under it are not. */
  replies: Map<number, Message[]>;
  /** Each sub-thread's start → its parent thread's root (Ümit #23979); the start is listed in the parent thread. */
  parentOf: Map<number, number>;
  /** Each thread's (and sub-thread's) newest message, its sub-threads' included: where it sits among the others. */
  latest: Map<number, Message>;
  /**
   * Roots that are not loaded threads' first messages but replies in an older thread (their start not loaded): that
   * thread, as the Hub named it. Its bar carries that thread's title, size and address.
   */
  starts: Map<number, ThreadStart>;
}

/**
 * Reply chains of the loaded messages. A chain folds into a thread only once a person has replied in it (Can #14532:
 * the decision is the person's): an agent answering me stays in the room, where I see it; my reply to that answer
 * moves the whole chain into its own thread. A person titling the chain decides too: a titled first message is a
 * thread from the start (Ümit #19573, "New thread…"), so agents' answers to it go into it. Inside a thread, a titled
 * message with a parent (Message.threadParent; Ümit #23979) starts a sub-thread: it and the replies under it.
 */
export function threadsOf(messages: readonly Message[]): Threads {
  const loaded = new Set(messages.map((m) => m.seq));
  const titled = new Set(messages.filter((m) => m.threadTitle).map((m) => m.seq));
  const parent = new Map<number, number>();
  for (const m of messages) if (m.quote && loaded.has(m.quote.seq) && m.quote.seq < m.seq) parent.set(m.seq, m.quote.seq);
  const rootOf = new Map<number, number>();
  const replies = new Map<number, Message[]>();
  for (const m of messages) {
    let root = m.seq;
    for (let p = parent.get(root); p !== undefined; p = parent.get(root)) root = rootOf.get(p) ?? p;
    rootOf.set(m.seq, root);
    if (root !== m.seq) (replies.get(root) ?? replies.set(root, []).get(root)!).push(m);
  }
  // A chain whose first loaded message answers one not loaded: in the thread the Hub named, if it named one. Several
  // such chains of one thread (replies to different older messages of it) are one thread here: the oldest stands in
  // for its start, the others are its replies (Can #29795: #demos showed three bars of "unscripted demo").
  const starts = new Map<number, ThreadStart>();
  const standIn = new Map<number, number>();
  for (const m of messages) {
    const start = m.quote && !loaded.has(m.quote.seq) && rootOf.get(m.seq) === m.seq ? knownStarts.get(m.seq) : undefined;
    if (!start || start.root === m.seq) continue;
    const first = standIn.get(start.root);
    if (first === undefined) {
      standIn.set(start.root, m.seq);
      starts.set(m.seq, start);
      continue;
    }
    const moved = [m, ...(replies.get(m.seq) ?? [])];
    replies.delete(m.seq);
    for (const r of moved) rootOf.set(r.seq, first);
    const into = [...(replies.get(first) ?? []), ...moved].sort((a, b) => a.seq - b.seq);
    replies.set(first, into);
    parent.set(m.seq, first);
  }
  for (const [root, chain] of replies) {
    if (titled.has(root) || starts.has(root) || chain.some((m) => m.fromKind === "human" || m.threadParent !== undefined)) continue;
    replies.delete(root);
    for (const m of chain) rootOf.set(m.seq, m.seq);
  }
  const parentOf = new Map<number, number>();
  const latest = new Map<number, Message>();
  const subReplies = new Map<number, Message[]>();
  for (const [root, chain] of replies) {
    latest.set(root, chain.at(-1)!);
    if (!chain.some((m) => m.threadParent !== undefined)) continue;
    const own: Message[] = [];
    for (const m of chain) {
      const up = parent.get(m.seq);
      const sub = m.threadParent !== undefined && m.threadTitle ? m.seq : up === undefined ? undefined : rootOf.get(up);
      if (sub === undefined || sub === root) {
        own.push(m);
        continue;
      }
      rootOf.set(m.seq, sub);
      if (sub === m.seq) {
        parentOf.set(sub, root);
        own.push(m);
      } else {
        (subReplies.get(sub) ?? subReplies.set(sub, []).get(sub)!).push(m);
        latest.set(sub, m);
      }
    }
    replies.set(root, own);
  }
  for (const [sub, chain] of subReplies) replies.set(sub, chain);
  return { rootOf, replies, parentOf, latest, starts };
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
  const lastSeq = (m: Message) => (m.seq === open ? m.seq : (threads.latest.get(m.seq)?.seq ?? m.seq));
  const inOpen =
    open !== undefined && threads.rootOf.get(open) === open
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

function readMarks(): Record<string, Record<string, number>> {
  try {
    return JSON.parse(localStorage.getItem(READ_KEY) ?? "{}") as Record<string, Record<string, number>>;
  } catch {
    return {};
  }
}

/**
 * Replies in thread `root` I have not seen (not mine): those after the last one I saw in it, or, in a thread never
 * opened, those that came after threads were turned on. Drawing its bar marks nothing read (codex-ui #14246: the first
 * reply that made a thread showed "0 new").
 */
export function newReplies(conversationId: string, root: number, replies: readonly Message[]): Message[] {
  const seen = readMarks()[conversationId]?.[root];
  const since = seen === undefined ? threadsSince() : 0;
  return replies.filter((m) => m.from !== state.me && (seen === undefined ? m.createdAt > since : m.seq > seen));
}

export function markThreadRead(conversationId: string, root: number, seq: number): void {
  const marks = readMarks();
  const conv = (marks[conversationId] ??= {});
  if ((conv[root] ?? 0) >= seq) return;
  conv[root] = seq;
  localStorage.setItem(READ_KEY, JSON.stringify(marks));
}

/**
 * Answering `message` (from its banner) is having read its thread up to it: its thread's bar stops saying "1 new"
 * (three-projects recording, 30 Nov). The root comes from the loaded page, else the message it quotes.
 */
export function markAnsweredRead(conversationId: string, message: Message): void {
  const messages = state.caches.get(conversationId)?.messages;
  const root = (messages ? threadsOf(messages).rootOf.get(message.seq) : undefined) ?? message.quote?.seq ?? message.seq;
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

// Esc in an open thread goes back to the room (from a sub-thread, to its thread), unless it is closing something else
// first (a reply, a recording, a menu, a dialog): capture, so it sees the state before those handlers change it.
document.addEventListener(
  "keydown",
  (event) => {
    const open = openThread();
    if (event.key !== "Escape" || event.defaultPrevented || open === undefined) return;
    if (state.replyTo || state.itemReply || state.voiceLatched || state.mention.open || document.querySelector("dialog[open]")) return;
    if (state.view.kind !== "conversation") return;
    event.preventDefault();
    const messages = state.caches.get(state.view.id)?.messages;
    const parent = messages ? threadsOf(messages).parentOf.get(open) : undefined;
    location.hash = parent === undefined ? `#/c/${encodeURIComponent(state.view.id)}` : threadHash(state.view.id, parent);
  },
  { capture: true }
);
