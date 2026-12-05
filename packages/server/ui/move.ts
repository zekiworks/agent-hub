// Moving a message into a thread (Ümit #24785): my own message (or a copy I forwarded) goes on at the end of another
// thread of its room (POST /api/messages/:seq/move). With a mouse I drag it onto a thread's bar in the room (an open
// thread shows only its own messages, and Threads… is a modal window, so those are no places to drop on); on a phone,
// or from the keyboard, ⋯ → "Move into a thread…" picks the thread from a list. Only messages the bus would move can be
// dragged; the page redraws from the bus's "changed" frame.
import type { Message, MoveMessageResponse, ThreadsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { state } from "./state";
import { threadsOf, type Threads } from "./threads";

/** The dragged message's own type on the drag, so a drop on the message box or elsewhere takes no text from it. */
const MOVE_TYPE = "application/x-agent-hub-move";

/**
 * Whether I may move `message` into a thread, by the bus's rule: mine, not deleted, not a thread's first message, not a
 * reply that others in its thread answer (moving those would break or split their thread). Threads on only.
 */
export function movable(message: Message, threads: Threads | undefined): boolean {
  if (!threads || !state.me || message.from !== state.me || message.deletedAt) return false;
  if (message.threadTitle || threads.replies.has(message.seq)) return false;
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
 */
export function draggableMessage(li: HTMLElement, message: Message): void {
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
}

/**
 * The room's threads, newest first: its titled ones (from the bus, the whole room) and the untitled ones on the loaded
 * page, without the one the message is in and those begun after it (`later` counts them).
 */
async function choicesFor(message: Message): Promise<{ choices: Choice[]; later: number }> {
  const { threads } = await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(message.conversationId)}/threads`);
  const all = new Map<number, Choice>(threads.map((t) => [t.seq, { seq: t.seq, title: t.title, label: t.title, lastSeq: t.lastSeq, replies: t.replies }]));
  const messages = state.caches.get(message.conversationId)?.messages ?? [];
  const loaded = threadsOf(messages);
  for (const [root, replies] of loaded.replies) {
    if (all.has(root)) continue;
    const first = messages.find((m) => m.seq === root);
    const words = (first?.text ?? "").replace(/\s+/g, " ").trim();
    const label = `Thread of @${first?.from ?? "?"}: ${words.length > 60 ? `${words.slice(0, 59)}…` : words || "(file)"}`;
    all.set(root, { seq: root, title: first?.threadTitle, label, lastSeq: replies.at(-1)?.seq ?? root, replies: replies.length });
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
function openMove(message: Message): void {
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
  const shown = (): Choice[] => {
    const q = filter.value.trim().toLowerCase();
    return choices.filter((c) => !q || c.label.toLowerCase().includes(q));
  };
  const draw = (): void => {
    const now = shown();
    if (now.length === 0) {
      list.replaceChildren(h("p", "dialog-hint", choices.length === 0 ? "No other thread here to move it into." : "No thread by that name."));
      return;
    }
    list.replaceChildren(
      ...now.map((c) => {
        const on = c.seq === picked?.seq;
        const b = h("button", `threads-item${on ? " picked" : ""}`);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(on));
        b.append(h("span", "threads-title", `${on ? "✓ " : ""}${c.label}`), h("span", "threads-meta", `#${c.seq} · ${c.replies === 1 ? "1 reply" : `${c.replies} replies`}`));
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
    const first = shown()[0];
    if (picked && shown().some((c) => c.seq === picked?.seq)) void go();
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
