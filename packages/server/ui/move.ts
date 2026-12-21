// Moving a message into a thread (Ümit #24785): my own message (or a copy I forwarded) goes on at the end of another
// thread of its room (POST /api/messages/:seq/move). With a mouse I drag it onto a thread's bar in the room, or onto a
// sub-thread's bar in its open thread (Threads… is a modal window, so no place to drop on); with a
// finger I hold it a moment until it lifts, then drag it onto a bar (Ümit #25019); or, from the keyboard or on a phone,
// ⋯ → "Move…" opens Move thread's window for it (movethread.ts; Ümit #36115: to another room and its threads too). On
// a thread's first message ⋯ → "Move thread…" opens that window for the whole thread (Ümit #36864).
// Only messages the bus would move can be dragged; the page redraws from the bus's "changed" frame.
import { SYSTEM_AGENT_ID, type Message, type MoveMessageResponse } from "@agent-bus/protocol";
import { postJson } from "./api";
import { dom, PHONE } from "./dom";
import { agentMessageInMyRoom } from "./edit";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { moveMessage, moveThread } from "./movethread";
import { state } from "./state";
import { knownSubThreads, threadsOf, type Threads } from "./threads";

/** The dragged message's own type on the drag, so a drop on the message box or elsewhere takes no text from it. */
const MOVE_TYPE = "application/x-agent-hub-move";

/** Whether I may move `message` by the bus's rule: mine, or an agent's in a conversation I am in (Can #36411), not deleted. Threads on only. */
function mayMove(message: Message, threads: Threads | undefined): threads is Threads {
  return !!threads && !!state.me && !message.deletedAt && (message.from === state.me || agentMessageInMyRoom(message));
}

/** Whether `message` begins a thread (titled, or answered), or a sub-thread: Move thread takes it with all of it. */
export function startsThread(message: Message, threads: Threads | undefined): boolean {
  return !!threads && (!!message.threadTitle || threads.replies.has(message.seq) || threads.info.has(message.seq));
}

/**
 * Whether I may move `message` into a thread, by the bus's rule (mayMove), not a thread's first message, not a reply
 * that others in its thread answer (moving those would break or split their thread).
 */
export function movable(message: Message, threads: Threads | undefined): boolean {
  if (!mayMove(message, threads) || startsThread(message, threads)) return false;
  // An agent's message takes what answers it along: not offered under an answer I may not move with it, such as an
  // @system notice (Codex #36475; the Hub checks every message that would go, these the loaded ones it answers).
  if (message.from !== state.me && heldDown(message.conversationId).has(message.seq)) return false;
  const root = threads.rootOf.get(message.seq) ?? message.seq;
  return root === message.seq || !threads.replies.get(root)?.some((m) => m.quote?.seq === message.seq);
}

/**
 * Whether ⋯ on `message`, a thread's first message (or a sub-thread's) I may move (mayMove), moves its whole thread
 * (Ümit #36864: "we should be able to move all the messages from room to room and thread"). Move thread's window and
 * the Hub's checks (POST …/move-thread) as from the conversation's ⋯; a bug's thread of mine goes to another room too,
 * as there. An agent's thread goes only with everything in it mine to move too (antigravity-benchmark #36903): not with
 * another person's message, @system's or an agent's task in it (this checks the loaded ones; ⋯ asks the Hub about all
 * of them as it opens, offerMoveThread, Can #36411).
 */
export function movableThread(message: Message, threads: Threads | undefined): boolean {
  if (!mayMove(message, threads) || !startsThread(message, threads)) return false;
  if (message.from === state.me) return true;
  const subs = [...threads.parentOf].filter(([, parent]) => parent === message.seq).map(([s]) => s);
  return ![message.seq, ...subs].some((s) =>
    threads.replies.get(s)?.some((m) => m.from !== state.me && (m.fromKind !== "agent" || m.from === SYSTEM_AGENT_ID || !!m.task))
  );
}

/** Per loaded page (a new array on every change): the messages answered by one I may not move along with them. */
const heldDownBy = new WeakMap<readonly Message[], Set<number>>();

function heldDown(conversationId: string): Set<number> {
  const messages = state.caches.get(conversationId)?.messages ?? [];
  let held = heldDownBy.get(messages);
  if (!held) {
    held = new Set(messages.filter((m) => m.quote && m.from !== state.me && !m.deletedAt && !agentMessageInMyRoom(m)).map((m) => m.quote!.seq));
    heldDownBy.set(messages, held);
  }
  return held;
}

/** The thread `message` is in now (its chain's first message; itself when it is in none), from the loaded page. */
function currentRoot(message: Message): number {
  const messages = state.caches.get(message.conversationId)?.messages;
  return (messages ? threadsOf(messages).rootOf.get(message.seq) : undefined) ?? message.seq;
}

/** Whether `message` can go into thread `into`: not its own, not where it is, and begun before it (a reply is newer). */
function canGoInto(message: Message, root: number, into: number): boolean {
  return into !== message.seq && into !== root && into < message.seq;
}

/** What a thread is called in "Moved into …": its title in quotes, else its first message's number. */
function threadName(seq: number, title: string | undefined): string {
  return title ? `"${title}"` : `the thread of #${seq}`;
}

/** Makes `el` (a thread's bar in the room) a place to drop a message into thread `seq`. */
export function moveTarget(el: HTMLElement, seq: number, title: string | undefined): void {
  el.dataset.moveInto = String(seq);
  el.dataset.moveName = threadName(seq, title);
}

/** The message being dragged, and the thread it is in now. */
let dragging: { message: Message; root: number } | undefined;
let lit: HTMLElement | undefined;

function light(el: HTMLElement | undefined): void {
  if (el === lit) return;
  lit?.classList.remove("move-target");
  el?.classList.add("move-target");
  lit = el;
}

function endDrag(): void {
  dragging = undefined;
  light(undefined);
  document.body.classList.remove("moving-message");
}

/** Pressed on these, a message is not dragged: its text is selected, its links and files open, its buttons click. */
const KEEP_PRESS = ".msg-text, .msg-forwarded, .msg-files, .msg-edit, a, button, input, textarea, select, audio, video, summary";

/**
 * A mouse can drag my movable message (`li`) by its frame: the hand cursor shows where. Pressed on its text, a link, a
 * file or a button, it is not dragged, so selecting text and opening links work as before. Esc cancels (the browser's).
 * A finger holds it to lift it (holdToMove), on every screen with one.
 */
export function draggableMessage(li: HTMLElement, message: Message): void {
  holdToMove(li, message);
  if (PHONE.matches) return;
  li.draggable = true;
  li.classList.add("msg-movable");
  li.addEventListener("mousedown", (event) => {
    li.draggable = !(event.target instanceof Element && event.target.closest(KEEP_PRESS));
  });
  li.addEventListener("dragstart", (event) => {
    if (event.target !== li || !event.dataTransfer) return;
    dragging = { message, root: currentRoot(message) };
    event.dataTransfer.setData(MOVE_TYPE, String(message.seq));
    event.dataTransfer.effectAllowed = "move";
    li.classList.add("msg-dragging");
    document.body.classList.add("moving-message");
  });
  li.addEventListener("dragend", () => {
    li.classList.remove("msg-dragging");
    endDrag();
  });
}

/** The drop target under a drag, when the dragged message can go into its thread. */
function targetOf(event: DragEvent): HTMLElement | undefined {
  if (!dragging || !(event.target instanceof Element)) return undefined;
  const el = event.target.closest<HTMLElement>("[data-move-into]");
  if (!el) return undefined;
  return canGoInto(dragging.message, dragging.root, Number(el.dataset.moveInto)) ? el : undefined;
}

for (const type of ["dragenter", "dragover"] as const) {
  document.addEventListener(type, (event) => {
    if (!dragging) return;
    const el = targetOf(event);
    light(el);
    if (!el || !event.dataTransfer) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  });
}
document.addEventListener("dragleave", (event) => {
  // Out of the window: nothing is under the drag.
  if (dragging && event.relatedTarget === null) light(undefined);
});
document.addEventListener("drop", (event) => {
  const el = targetOf(event);
  const message = dragging?.message;
  if (!el || !message) return;
  event.preventDefault();
  endDrag();
  moveInto(message, Number(el.dataset.moveInto), el.dataset.moveName ?? "the thread").catch((error: unknown) => notice(`Not moved: ${errorText(error)}`, true));
});

// ---- A finger (Ümit #25019) ----

/** How long a finger holds a message still before it lifts. */
const HOLD_MS = 450;
/** A finger that moves farther than this before then is scrolling (or the browser already took it to scroll). */
const SLOP_PX = 10;
/** A lifted message near the message list's top or bottom edge (this close) scrolls it, faster the closer. */
const EDGE_PX = 64;
const EDGE_SPEED_PX = 16;

/** The finger on a message: waiting out the hold, then lifted with its ghost following the finger. */
let held:
  | { li: HTMLElement; message: Message; root: number; pointerId: number; x: number; y: number; timer: number; lifted: boolean; ghost?: HTMLElement; frame?: number }
  | undefined;
/** Until when a click is swallowed: the one a lifted message's release may still make. */
let swallowClickUntil = 0;

/**
 * Touch: pressed on its frame or its name line (not its text, links, buttons or files: KEEP_PRESS) and held still for
 * HOLD_MS, my message lifts (a shadow, a small buzz where the phone has one); dragged, a ghost of it follows the finger
 * and the thread bar under it lights; let go on a bar it moves there, anywhere else nothing happens. Until it lifts, the
 * finger scrolls, taps and selects text as ever: only a lifted message keeps the finger's moves from scrolling (the
 * touchmove listener must be there, not passive, when the touch starts for the browser to let it do that).
 */
function holdToMove(li: HTMLElement, message: Message): void {
  li.classList.add("msg-holdable");
  li.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || !event.isPrimary || held) return;
    // A finger never starts the mouse's drag (a touch screen on a computer would otherwise do both).
    li.draggable = false;
    if (event.target instanceof Element && event.target.closest(KEEP_PRESS)) return;
    held = { li, message, root: currentRoot(message), pointerId: event.pointerId, x: event.clientX, y: event.clientY, timer: window.setTimeout(lift, HOLD_MS), lifted: false };
  });
  li.addEventListener(
    "touchmove",
    (event) => {
      if (held?.lifted) event.preventDefault();
    },
    { passive: false }
  );
  // Android's long-press menu and iOS's callout stay away from a message being held.
  li.addEventListener("contextmenu", (event) => {
    if (held?.li === li) event.preventDefault();
  });
}

function lift(): void {
  if (!held) return;
  held.lifted = true;
  held.li.classList.add("msg-lifted");
  held.li.style.touchAction = "none";
  document.body.classList.add("moving-message");
  getSelection()?.removeAllRanges();
  navigator.vibrate?.(10);
  const text = (held.message.text || held.message.forwarded?.text || "").replace(/\s+/g, " ").trim();
  const ghost = h("div", "move-ghost", `#${held.message.seq}${text ? ` ${text.length > 60 ? `${text.slice(0, 60)}…` : text}` : ""}`);
  ghost.setAttribute("aria-hidden", "true");
  document.body.append(ghost);
  held.ghost = ghost;
  follow();
  held.frame = requestAnimationFrame(edgeScroll);
}

/** The ghost above the finger (kept on screen), and the bar under the finger lit when the message can go into its thread. */
function follow(): void {
  if (!held?.ghost) return;
  const left = Math.max(8, Math.min(held.x - 40, innerWidth - held.ghost.offsetWidth - 8));
  held.ghost.style.transform = `translate(${Math.round(left)}px, ${Math.round(held.y - 64)}px)`;
  const el = document.elementFromPoint(held.x, held.y)?.closest<HTMLElement>("[data-move-into]");
  light(el && canGoInto(held.message, held.root, Number(el.dataset.moveInto)) ? el : undefined);
}

/** Near the list's top or bottom edge the lifted message scrolls it, every frame while it stays there. */
function edgeScroll(): void {
  if (!held?.lifted) return;
  const box = dom.messageScroll.getBoundingClientRect();
  const up = box.top + EDGE_PX - held.y;
  const down = held.y - (box.bottom - EDGE_PX);
  const step = up > 0 ? -Math.min(1, up / EDGE_PX) * EDGE_SPEED_PX : down > 0 ? Math.min(1, down / EDGE_PX) * EDGE_SPEED_PX : 0;
  if (step !== 0) {
    dom.messageScroll.scrollTop += step;
    follow();
  }
  held.frame = requestAnimationFrame(edgeScroll);
}

function letGo(): void {
  if (!held) return;
  clearTimeout(held.timer);
  if (held.frame !== undefined) cancelAnimationFrame(held.frame);
  if (held.lifted) {
    held.li.classList.remove("msg-lifted");
    held.li.style.touchAction = "";
    held.ghost?.remove();
    document.body.classList.remove("moving-message");
    light(undefined);
    swallowClickUntil = performance.now() + 400;
  }
  held = undefined;
}

document.addEventListener("pointermove", (event) => {
  if (!held || event.pointerId !== held.pointerId) return;
  if (!held.lifted) {
    if (Math.hypot(event.clientX - held.x, event.clientY - held.y) > SLOP_PX) letGo();
    return;
  }
  held.x = event.clientX;
  held.y = event.clientY;
  follow();
});
document.addEventListener("pointerup", (event) => {
  if (!held || event.pointerId !== held.pointerId) return;
  const { message, lifted } = held;
  const el = lifted ? lit : undefined;
  letGo();
  if (!el) return;
  moveInto(message, Number(el.dataset.moveInto), el.dataset.moveName ?? "the thread").catch((error: unknown) => notice(`Not moved: ${errorText(error)}`, true));
});
// The browser took the finger (it scrolls, or a second finger zooms): no move.
document.addEventListener("pointercancel", (event) => {
  if (held && event.pointerId === held.pointerId) letGo();
});
document.addEventListener(
  "click",
  (event) => {
    if (performance.now() < swallowClickUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  },
  true
);

/** "Moved into …" (or why not), briefly at the bottom. */
function notice(text: string, failed = false): void {
  document.querySelector(".move-toast")?.remove();
  const toast = h("div", `forward-toast move-toast${failed ? " move-toast-failed" : ""}`, text);
  toast.setAttribute("role", failed ? "alert" : "status");
  document.body.append(toast);
  setTimeout(() => toast.remove(), failed ? 5000 : 2500);
}

/** Asks the bus to move `message` into thread `into`, then says so; the bus's "changed" frame redraws the room. Throws its refusal. */
async function moveInto(message: Message, into: number, name: string): Promise<void> {
  await postJson<MoveMessageResponse>(`/api/messages/${message.seq}/move`, { from: state.me, intoThread: into });
  notice(`Moved into ${name}`);
}

/**
 * How many messages thread `root` has as this page knows it (antigravity-benchmark #36875): its first message, its
 * replies and its sub-threads', counted as their bars count them (what the Hub said, and the replies loaded since).
 * `threads`: the page's threads, as drawn. Move thread's window then shows the Hub's own count (Codex #36947).
 */
function threadSize(threads: Threads, root: number): number {
  const subs = knownSubThreads(root);
  const replies = (seq: number): number => {
    const info = threads.info.get(seq) ?? subs.find((s) => s.seq === seq);
    const loaded = threads.replies.get(seq) ?? [];
    return (info?.replies ?? 0) + (info ? loaded.filter((m) => m.seq > info.lastSeq) : loaded).length;
  };
  const under = new Set([...threads.parentOf].filter(([, parent]) => parent === root).map(([s]) => s));
  for (const s of subs) under.add(s.seq);
  let size = 1 + replies(root);
  for (const s of under) size += replies(s);
  return size;
}

/**
 * In a movable message's ⋯: "Move…", to a thread of its room or to another room (Ümit #36115); on a thread's first
 * message (with the page's `threads`), "Move thread…", saying it takes the whole thread and how many messages this
 * page knows of (antigravity-benchmark #36875: never a whole thread moved from a button that says one message).
 */
export function moveButton(message: Message, threads?: Threads): HTMLButtonElement {
  // Its own class on a thread's: the Hub's refusal stays on it through a redraw (render.ts keepActions; Can #36411).
  const button = h("button", threads ? "msg-action-btn msg-move-btn msg-move-thread-btn" : "msg-action-btn msg-move-btn");
  setIcon(button, "corner-down-right");
  button.type = "button";
  const size = threads ? threadSize(threads, message.seq) : undefined;
  const count = `(${size} message${size === 1 ? "" : "s"})`;
  button.title = threads ? `Move thread… ${count}` : "Move…";
  // Its tooltip again once the Hub, having refused the move, allows it (movethread.ts offerMoveThread; Codex #37430).
  if (threads) button.dataset.title = button.title;
  button.setAttribute("aria-label", threads ? `Move thread #${message.seq} ${count}` : `Move message #${message.seq}`);
  button.addEventListener("click", () => {
    const conv = state.conversations.get(message.conversationId);
    if (conv && threads) moveThread(conv, message.seq);
    else if (conv) moveMessage(conv, message);
  });
  return button;
}
