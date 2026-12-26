// Keeps the focus where the reader has it when a page changes by itself (follow.ts; Can #44376). No browser stops a page
// in a frame from taking the focus, as it loads or seconds later, out of the message box being written in. So a frame put
// in by itself may not keep it until the reader has moved there: whatever had it gets it back, with its selection.
//
// A press inside such a frame is not seen here; only that the frame has the focus. It was the reader's
// - after Tab, which had not moved the focus elsewhere on this page;
// - when the browser counts a press or a key as just made (navigator.userActivation, which a press in a frame sets for
//   the window around it too) and it was not one made on this page: the last of those is over, or the pointer has come
//   from elsewhere over the frame since.
// Not told apart, within ACTIVE_MS of the reader's last key or press on this page: a page that takes the focus after the
// pointer has come over it (it keeps it), and a finger's press, or one with a pointer that lay there all along, while a
// text box has the focus (it is given back; a later one counts). On a touch screen with no text box in use, a page that
// takes the focus then keeps it: nothing is being written.
import { h } from "./html";

/** How long browsers count a press or a key as just made: 5 s. */
const ACTIVE_MS = 5100;
/** Tab moves the focus at once. */
const TAB_MS = 500;
/** A page that takes the focus more often than this in TAKES_MS goes on for ever, and some keys go into it each time. */
const MAX_TAKES = 10;
const TAKES_MS = 5000;
/** Firefox says nothing when a page takes the focus, and no browser does while another window has it: looked for this often. */
const LOOK_MS = 100;

const HOVERS = matchMedia("(hover: hover)").matches;

/** The frames that may not keep the focus, and when each took it lately. */
const guarded = new Map<HTMLIFrameElement, number[]>();
/** What had the focus last, but for those. */
let held: Element | null = null;
/** The reader's last key or press on this page. */
let ownAt = -Infinity;
let tab: { event: KeyboardEvent; at: number } | undefined;
/** The frame the reader brought the pointer over, and when. */
let over: { frame: Element; since: number } | undefined;
/** Whether the pointer was over a frame when last seen: one put in its place comes under it with no move of the reader's. */
let inFrame = false;
let timer: ReturnType<typeof setInterval> | undefined;

for (const type of ["keydown", "pointerdown", "pointerup"] as const) {
  window.addEventListener(
    type,
    (event) => {
      ownAt = performance.now();
      tab = event instanceof KeyboardEvent && event.key === "Tab" ? { event, at: ownAt } : undefined;
    },
    { capture: true, passive: true }
  );
}
window.addEventListener(
  "pointerover",
  ({ target }) => {
    const frame = target instanceof HTMLIFrameElement ? target : undefined;
    if (!frame) over = undefined;
    else if (!inFrame) over = { frame, since: performance.now() };
    inFrame = !!frame;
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
  const takes = frame instanceof HTMLIFrameElement && frame.closest("[inert]") ? guarded.get(frame) : undefined;
  if (!takes) return;
  setTimeout(() => {
    if (document.activeElement !== document.body) return;
    held = target as Element;
    giveBack(frame as HTMLIFrameElement, takes);
  });
});

/** From now on `frame` may not keep the focus, until the reader moves there or it is released. */
export function guardFocus(frame: HTMLIFrameElement): void {
  guarded.set(frame, []);
  timer ??= setInterval(lookAtFocus, LOOK_MS);
  lookAtFocus();
}

export function releaseFocus(frame: HTMLIFrameElement): void {
  guarded.delete(frame);
  if (guarded.size > 0) return;
  clearInterval(timer);
  timer = undefined;
}

/** Whether the reader is in the page in `frame`, not the page that took the focus just now. */
export function readerIn(frame: HTMLIFrameElement): boolean {
  return document.activeElement === frame && !guarded.has(frame);
}

/** Gives the focus back if a guarded frame has it and the reader did not move there. */
export function lookAtFocus(): void {
  const now = document.activeElement;
  const takes = now instanceof HTMLIFrameElement ? guarded.get(now) : undefined;
  if (!takes) held = now;
  else if (movedInto(now as HTMLIFrameElement)) releaseFocus(now as HTMLIFrameElement);
  else giveBack(now as HTMLIFrameElement, takes);
}

function movedInto(frame: HTMLIFrameElement): boolean {
  // Still behind the page it is to replace.
  if (frame.closest("[inert]")) return false;
  const now = performance.now();
  // One a box took for itself, as to complete a name, moved nothing.
  if (tab && !tab.event.defaultPrevented && now - tab.at < TAB_MS) return true;
  if (navigator.userActivation?.isActive === false) return false;
  if (over?.frame === frame && over.since > ownAt) return true;
  // What is written in another frame is not seen here either.
  if (held instanceof HTMLIFrameElement) return false;
  return now - ownAt > ACTIVE_MS || (!HOVERS && !held?.matches("input, textarea, [contenteditable]"));
}

function giveBack(frame: HTMLIFrameElement, takes: number[]): void {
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
