// Keeps the focus where the reader has it when a page changes by itself (follow.ts; Can #44376), and on a computer when
// one was opened (files.ts; Codex #45034). No browser stops a page in a frame from taking the focus, as it loads or
// seconds later, out of the message box being written in. So such a frame may have it only while the reader is at the
// page, or writes nowhere; else whatever had it gets it back, with its selection.
//
// What the reader's pointer does over such a frame is not seen here, so while they write, a transparent cover lies over
// it (codex #44572). The pointer moved there, or a wheel, says that they are at the page now: the cover lets everything
// through, the press that follows too. The next key typed in a box of ours, or the pointer back over anything else, puts
// it on again. With no box in use there is none.
//
// What the cover costs: a press with a pointer that had not moved since the last key, or a finger's, brings the focus
// into the page but does not press what is there (as does one within a few ms of the first move, faster than a hand); and
// a wheel turned with such a pointer moves the page from the next turn on, as browsers keep one turn with what it began on.
import { h } from "./html";

/** Tab moves the focus at once. */
const TAB_MS = 500;
/** A page that takes the focus more often than this in TAKES_MS goes on for ever, and some keys go into it each time. */
const MAX_TAKES = 10;
const TAKES_MS = 5000;
/** Firefox says nothing when a page takes the focus, and no browser does while another window has it: looked for this often. */
const LOOK_MS = 100;

interface Guard {
  cover: HTMLElement;
  /** The page may have the focus: the cover lets everything through. */
  open: boolean;
  /** When the page took the focus lately and had to give it back. */
  takes: number[];
}
/** Of a page out of sight, in another tab, too: it is guarded again as it comes back. */
const guarded = new WeakMap<HTMLIFrameElement, Guard>();
/** What the reader gave the focus last. */
let held: Element | null = null;
let tab: { event: KeyboardEvent; at: number } | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

window.addEventListener(
  "keydown",
  (event) => {
    tab = event.key === "Tab" ? { event, at: performance.now() } : undefined;
    // Ctrl may be held for a press in the page.
    if (!/^(Tab|Shift|Control|Alt|Meta)$/.test(event.key)) readerHere();
  },
  { capture: true, passive: true }
);
window.addEventListener(
  "pointerover",
  ({ target }) => {
    if (!(target instanceof HTMLIFrameElement) && !(target as Element).matches(".doc-cover")) readerHere();
  },
  { capture: true, passive: true }
);
document.addEventListener("focusin", () => {
  tab = undefined;
  lookAtFocus();
});
// A moment later: given back while the browser is still moving it, the box looked focused and the keys went on into the
// page (Chrome).
window.addEventListener("blur", () => void setTimeout(lookAtFocus));
// Firefox takes the focus from a page still behind the old one by itself, and leaves it nowhere.
window.addEventListener("focusout", ({ target }) => {
  const frame = document.activeElement;
  const guard = frame instanceof HTMLIFrameElement && frame.closest("[inert]") ? guarded.get(frame) : undefined;
  if (!guard) return;
  setTimeout(() => {
    if (document.activeElement !== document.body) return;
    held = target as Element;
    giveBack(frame as HTMLIFrameElement, guard);
  });
});

/** From now on `frame` may have the focus only while the reader is there or writes nowhere, until it is released. */
export function guardFocus(frame: HTMLIFrameElement): void {
  if (guarded.has(frame)) return;
  const cover = h("div", "doc-cover");
  cover.setAttribute("aria-hidden", "true");
  const guard: Guard = { cover, open: false, takes: [] };
  // A page that comes under a still pointer makes one that moved by nothing.
  cover.addEventListener("pointermove", ({ movementX, movementY }) => {
    if (movementX || movementY) letThrough(guard, true);
  });
  cover.addEventListener("wheel", () => letThrough(guard, true), { passive: true });
  // One right after the first move is still told here (Chrome), of the frame.
  for (const pressed of [cover, frame]) {
    pressed.addEventListener("pointerdown", () => {
      letThrough(guard, true);
      frame.focus({ preventScroll: true });
    });
    pressed.addEventListener("mousedown", (event) => event.preventDefault());
  }
  frame.after(cover);
  guarded.set(frame, guard);
  // From the first such page on: one look at what has the focus.
  timer ??= setInterval(lookAtFocus, LOOK_MS);
  readerHere();
  // It may not be on the page yet.
  letThrough(guard, mayHave(frame));
}

export function releaseFocus(frame: HTMLIFrameElement): void {
  guarded.get(frame)?.cover.remove();
  guarded.delete(frame);
}

/** The reader is in the page `frame` replaces: it has the focus from here on. */
export function moveFocus(frame: HTMLIFrameElement): void {
  const guard = guarded.get(frame);
  if (guard) letThrough(guard, true);
  frame.focus({ preventScroll: true });
}

/** Whether the reader is in the page in `frame`, not the page that took the focus just now. */
export function readerIn(frame: HTMLIFrameElement): boolean {
  return document.activeElement === frame && guarded.get(frame)?.open !== false;
}

/** Gives the focus back if a guarded frame has it that may not. */
export function lookAtFocus(): void {
  const now = document.activeElement;
  const guard = now instanceof HTMLIFrameElement ? guarded.get(now) : undefined;
  // Not while it is still behind the page it is to replace.
  if (guard && (now!.closest("[inert]") || !(guard.open || tabbed()))) giveBack(now as HTMLIFrameElement, guard);
  else if (now !== held) {
    held = now;
    coverPages();
  }
}

/** The reader does something on this page, not in a frame. */
function readerHere(): void {
  lookAtFocus();
  coverPages();
}

function coverPages(): void {
  for (const frame of document.querySelectorAll<HTMLIFrameElement>("iframe.doc-frame")) {
    const guard = guarded.get(frame);
    if (guard) letThrough(guard, mayHave(frame));
  }
}

/** The reader is in `frame`, or writes nowhere. What is written in another frame is not seen here: they may be writing there. */
function mayHave(frame: HTMLIFrameElement): boolean {
  return frame === held || !held?.matches("input, textarea, [contenteditable], iframe");
}

function letThrough(guard: Guard, open: boolean): void {
  guard.open = open;
  guard.cover.style.pointerEvents = open ? "none" : "";
}

function tabbed(): boolean {
  // One a box took for itself, as to complete a name, moved nothing.
  return !!tab && !tab.event.defaultPrevented && performance.now() - tab.at < TAB_MS;
}

function giveBack(frame: HTMLIFrameElement, { takes }: Guard): void {
  const now = performance.now();
  takes.push(now);
  while (takes[0]! < now - TAKES_MS) takes.shift();
  if (takes.length > MAX_TAKES) putAway(frame);
  // First, or Firefox leaves the focus in the frame.
  frame.blur();
  if (held instanceof HTMLInputElement || held instanceof HTMLTextAreaElement) {
    const { selectionStart, selectionEnd, selectionDirection } = held;
    held.focus({ preventScroll: true });
    // None in a box for a date or a number.
    if (selectionStart !== null) held.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
  } else if (held instanceof HTMLIFrameElement) {
    held.focus({ preventScroll: true });
    // The browser forgot which box in it was written in: our script there knows (page-picture.ts; Codex #45067).
    held.contentWindow?.postMessage({ type: "agent-hub:focus" }, "*");
  } else if (held instanceof HTMLElement && held !== document.body) held.focus({ preventScroll: true });
}

/** A page not drawn cannot take the focus: one that does so again and again is shown when the reader wants it. */
function putAway(frame: HTMLIFrameElement): void {
  frame.style.display = "none";
  releaseFocus(frame);
  const note = h("div", "doc-note", "This page keeps taking the keyboard away from what you write, so it is hidden. ");
  const show = h("button", "link-btn", "Show it");
  show.type = "button";
  show.addEventListener("click", () => {
    note.remove();
    frame.style.display = "";
    frame.focus({ preventScroll: true });
  });
  note.append(show);
  frame.before(note);
}
