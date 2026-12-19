// Moving a message into a thread (Ümit #24785): my own message (or a copy I forwarded) goes on at the end of another
// thread of its room (POST /api/messages/:seq/move). With a mouse I drag it onto a thread's bar in the room, or onto a
// sub-thread's bar in its open thread (Threads… is a modal window, so no place to drop on); with a
// finger I hold it a moment until it lifts, then drag it onto a bar (Ümit #25019); or, from the keyboard or on a phone,
// ⋯ → "Move into a thread…" picks the thread from a list. Only messages the bus would move can be dragged; the page
// redraws from the bus's "changed" frame.
import type { Message, MoveMessageResponse, ThreadsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { dom, PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { state } from "./state";
import { nestedThreads } from "./nestedthreads";
import { threadsOf, type Threads } from "./threads";

/** The dragged message's own type on the drag, so a drop on the message box or elsewhere takes no text from it. */
const MOVE_TYPE = "application/x-agent-hub-move";

/**
 * Whether I may move `message` into a thread, by the bus's rule: mine, not deleted, not a thread's first message, not a
 * reply that others in its thread answer (moving those would break or split their thread). Threads on only.
 */
export function movable(message: Message, threads: Threads | undefined): boolean {
  if (!threads || !state.me || message.from !== state.me || message.deletedAt) return false;
  if (message.threadTitle || threads.replies.has(message.seq) || threads.info.has(message.seq)) return false;
  const root = threads.rootOf.get(message.seq) ?? message.seq;
  return root === message.seq || !threads.replies.get(root)?.some((m) => m.quote?.seq === message.seq);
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

/** A thread a message can be moved into, as the picker lists it. */
interface Choice {
  seq: number;
  title: string | undefined;
  /** What the list shows: its title, else its first message's start. */
  label: string;
  lastSeq: number;
  replies: number;
  /** A sub-thread's thread (Ümit #23979): listed under it. */
  parent?: number;
}

/**
 * The room's threads, newest first, each sub-thread under its thread: its titled ones (from the bus, the whole room)
 * and the untitled ones on the loaded page, without the one the message is in and those begun after it (`later` counts
 * them).
 */
async function choicesFor(message: Message): Promise<{ choices: Choice[]; later: number }> {
  const { threads } = await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(message.conversationId)}/threads`);
  const all = new Map<number, Choice>(
    threads.map((t) => [t.seq, { seq: t.seq, title: t.title, label: t.title, lastSeq: t.lastSeq, replies: t.replies, parent: t.parent }])
  );
  const messages = state.caches.get(message.conversationId)?.messages ?? [];
  const loaded = threadsOf(messages);
  // The room's untitled threads too, as far as loaded or summarized (Can #29928: a thread's replies load when opened).
  for (const root of new Set([...loaded.replies.keys(), ...loaded.info.keys()])) {
    if (all.has(root)) continue;
    const replies = loaded.replies.get(root) ?? [];
    const info = loaded.info.get(root);
    const since = info ? replies.filter((m) => m.seq > info.lastSeq) : replies;
    const first = messages.find((m) => m.seq === root);
    const words = (first?.text ?? "").replace(/\s+/g, " ").trim();
    const label = `Thread of @${first?.from ?? "?"}: ${words.length > 60 ? `${words.slice(0, 59)}…` : words || "(file)"}`;
    const lastSeq = since.at(-1)?.seq ?? info?.lastSeq ?? root;
    all.set(root, { seq: root, title: first?.threadTitle, label, lastSeq, replies: (info?.replies ?? 0) + since.length, parent: loaded.parentOf.get(root) ?? info?.parent });
  }
  const root = loaded.rootOf.get(message.seq) ?? message.seq;
  const sorted = [...all.values()].filter((c) => c.seq !== root && c.seq !== message.seq).sort((a, b) => b.lastSeq - a.lastSeq);
  const choices = sorted.filter((c) => canGoInto(message, root, c.seq));
  return { choices, later: sorted.length - choices.length };
}

/**
 * "Move into a thread…": the room's threads newest first, a search over their names (its label above the box, nothing
 * written inside: Ümit #24163), one picked, then Move. ✕ closes, as in Forward (no Cancel).
 */
export function openMove(message: Message): void {
  const dialog = h("dialog", "dialog threads-dialog move-dialog");
  const head = h("div", "group-head");
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  head.append(h("h2", "", `Move #${message.seq} into a thread`), close);
  const words = (message.text || message.forwarded?.text || "").replace(/\s+/g, " ").trim();
  const preview = h("p", "dialog-hint forward-preview", `@${message.from}: ${words.length > 120 ? `${words.slice(0, 119)}…` : words || "(no text)"}`);
  const filter = h("input", "threads-filter");
  filter.type = "search";
  filter.autocomplete = "off";
  filter.setAttribute("autocorrect", "off");
  filter.autocapitalize = "off";
  filter.spellcheck = false;
  const filterLabel = h("label", "threads-filter-label", "Find a thread");
  filterLabel.append(filter);
  const list = h("div", "threads-list forward-thread-list move-thread-list");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", "The thread to move it into");
  list.append(h("p", "dialog-hint", "Loading…"));
  const later = h("p", "dialog-hint");
  later.hidden = true;
  const error = h("div", "composer-error");
  error.hidden = true;
  error.setAttribute("role", "alert");
  const send = h("button", "btn btn-primary", "Move");
  send.type = "button";
  const actions = h("div", "dialog-actions");
  actions.append(send);
  dialog.append(head, preview, filterLabel, list, later, error, actions);

  let choices: Choice[] = [];
  let picked: Choice | undefined;
  // The search's matches, each sub-thread under its thread, indented, as in Threads… (Ümit #25702).
  const shown = (): { thread: Choice; sub: boolean }[] => {
    const q = filter.value.trim().toLowerCase();
    return nestedThreads(choices.filter((c) => !q || c.label.toLowerCase().includes(q)));
  };
  const draw = (): void => {
    const now = shown();
    if (now.length === 0) {
      list.replaceChildren(h("p", "dialog-hint", choices.length === 0 ? "No other thread here to move it into." : "No thread by that name."));
      return;
    }
    list.replaceChildren(
      ...now.map(({ thread: c, sub }) => {
        const on = c.seq === picked?.seq;
        const b = h("button", `threads-item${sub ? " threads-item-sub" : ""}${on ? " picked" : ""}`);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(on));
        b.append(
          h("span", "threads-title", `${on ? "✓ " : ""}${sub ? "↳ " : ""}${c.label}`),
          h("span", "threads-meta", `#${c.seq} · ${c.replies === 1 ? "1 reply" : `${c.replies} replies`}`)
        );
        b.addEventListener("click", () => {
          picked = c;
          error.hidden = true;
          draw();
          list.querySelector<HTMLElement>(".threads-item.picked")?.focus();
        });
        return b;
      })
    );
  };
  let moving = false;
  const go = async (): Promise<void> => {
    if (moving) return;
    if (!picked) {
      error.textContent = "Pick the thread to move it into.";
      error.hidden = false;
      return;
    }
    moving = true;
    send.disabled = true;
    try {
      await moveInto(message, picked.seq, threadName(picked.seq, picked.title));
      dialog.close();
    } catch (err) {
      error.textContent = errorText(err);
      error.hidden = false;
      send.disabled = false;
    } finally {
      moving = false;
    }
  };
  filter.addEventListener("input", draw);
  // Enter in the search picks the first thread shown; with one picked, it moves.
  filter.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    const now = shown();
    const first = now[0]?.thread;
    if (picked && now.some(({ thread }) => thread.seq === picked?.seq)) void go();
    else if (first) {
      picked = first;
      draw();
    }
  });
  send.addEventListener("click", () => void go());
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  // Phones: no keyboard over the list until the search is tapped (as in Forward).
  if (!PHONE.matches) filter.focus();
  void choicesFor(message).then(
    (found) => {
      choices = found.choices;
      later.hidden = found.later === 0;
      later.textContent = `${found.later === 1 ? "A thread" : `${found.later} threads`} begun after this message ${found.later === 1 ? "is" : "are"} not listed: a message goes only into a thread older than itself.`;
      draw();
    },
    (err) => list.replaceChildren(h("p", "dialog-hint", `Not loaded: ${errorText(err)}`))
  );
}

/** In a movable message's ⋯: "Move into a thread…". */
export function moveButton(message: Message): HTMLButtonElement {
  const button = h("button", "msg-action-btn msg-move-btn");
  setIcon(button, "corner-down-right");
  button.type = "button";
  button.title = "Move into a thread…";
  button.setAttribute("aria-label", `Move message #${message.seq} into a thread`);
  button.addEventListener("click", () => openMove(message));
  return button;
}
