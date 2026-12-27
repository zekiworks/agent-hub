// Phones: one screen at a time (the conversation list, or one conversation), sized above the keyboard.
import { fitCall } from "./callfeed";
import { autosize, resetEmptyPhoneComposer } from "./composer";
import { dom, nearBottom, PHONE, scrollToBottom } from "./dom";
import { isCurrent, state } from "./state";
import { openThread } from "./threads";

// The iOS keyboard covers the page instead of shrinking it: pin the page to the visible area above it
// (CSS vars --vvh and --vvt), so the message box sits on the keyboard and the newest messages right above.
// Without the keyboard the page sits at the top (Ümit #11234: after a tap the whole page was left halfway down, an
// offset from the keyboard's way out that no later event corrected): the offset is used only while the keyboard is up,
// the document is scrolled back to 0, and the fit is redone when focus leaves a field, after the keyboard has gone.
const viewport = window.visualViewport;
/** A text field has the focus: only then can the on-screen keyboard be up. */
function typing(): boolean {
  const el = document.activeElement;
  return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "range", "file"].includes(el.type));
}

/** The field in a window that was last brought into sight above the keyboard, and how high the view was then. */
let fitted: { field?: Element | null; height?: number } = {};

function fitViewport(): void {
  if (!viewport) return;
  // Turned to its side a phone may be wider than one (Codex #41591): nothing of the keyboard's stays behind.
  if (!PHONE.matches) return keyboardUp(false);
  const stick = nearBottom();
  // The layout viewport keeps its height when the keyboard comes up; the visual one shrinks by the keyboard's height.
  // Zooming in shrinks it too (Ümit #11400 enlarges the page; codex-ui #11401): zoomed, the page keeps its own size
  // and position and the zoomed view moves over it, as on any page; only at scale 1 does a short view mean a keyboard.
  // And only while a field has the focus (Ümit #11832, iPhone, keyboard gone: the page kept the keyboard-up height,
  // the message box floating mid-screen; the visual viewport had not grown back when the last event came).
  const zoomed = (viewport.scale ?? 1) > 1.05;
  const layout = document.documentElement.clientHeight;
  const keyboard = !zoomed && typing() && viewport.height < layout - 80;
  // While the keyboard is up more of the header steps aside (styles.css .keyboard-up), so the messages keep more than a
  // strip (Ümit #13794: about five lines were left between header and message box).
  keyboardUp(keyboard);
  if (!keyboard && !zoomed && window.scrollY !== 0) window.scrollTo(0, 0);
  // A window over the page has just become shorter: the field written in stays in it. Only then: this runs again and
  // again, and took back every scroll in the window, the one to a picture just pasted too (Codex #45351).
  const field = keyboard ? document.activeElement?.closest("dialog") && document.activeElement : null;
  if (field && (field !== fitted.field || viewport.height !== fitted.height)) field.scrollIntoView({ block: "nearest" });
  fitted = { field, height: viewport.height };
  // A message box dragged tall keeps within the space there is now (codex-ui #11237).
  autosize();
  if (stick) scrollToBottom();
}

function keyboardUp(on: boolean): void {
  const { classList, style } = document.documentElement;
  classList.toggle("keyboard-up", on);
  if (on) {
    document.addEventListener("touchmove", holdPage, { passive: false });
    style.setProperty("--vvh", `${Math.round(viewport!.height)}px`);
    style.setProperty("--vvt", `${Math.max(0, Math.round(viewport!.offsetTop))}px`);
  } else {
    // The whole screen (100dvh in styles.css), from the top.
    document.removeEventListener("touchmove", holdPage);
    style.removeProperty("--vvh");
    style.removeProperty("--vvt");
  }
  fitCall();
}

// With the keyboard up an iPhone can move the page itself, by the keyboard's height: a drag did that wherever nothing
// scrolls, or what does was at its end, and the page, put back in view a step later each time, jumped about under it (Ümit
// #41516). What scrolls keeps a drag to itself (styles.css, .keyboard-up); any other up or down goes nowhere.
let dragFrom: { x: number; y: number } | undefined;
document.addEventListener(
  "touchstart",
  ({ touches }) => (dragFrom = touches.length === 1 ? { x: touches[0]!.clientX, y: touches[0]!.clientY } : undefined),
  { passive: true }
);
function holdPage(event: TouchEvent): void {
  const touch = event.touches[0];
  if (!dragFrom || !touch || event.touches.length > 1 || !event.cancelable) return;
  // Sideways: a wide table, a swipe between conversations.
  if (Math.abs(touch.clientX - dragFrom.x) >= Math.abs(touch.clientY - dragFrom.y)) return;
  // The handles of selected text.
  if (getSelection()?.isCollapsed === false) return;
  if (!takesDrag(event.target)) event.preventDefault();
}
/** Something at `target` scrolls up and down, or is a field, whose caret and selection a finger moves. */
function takesDrag(target: EventTarget | null): boolean {
  // Safari may name the text under the finger instead of its element.
  for (let el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null; el; el = el.parentElement) {
    if (el.matches("textarea, input, select")) return true;
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return true;
  }
  return false;
}

viewport?.addEventListener("resize", fitViewport);
viewport?.addEventListener("scroll", fitViewport);
window.addEventListener("resize", fitViewport);
window.addEventListener("scroll", fitViewport, { passive: true });
window.addEventListener("pageshow", fitViewport);
document.addEventListener("focusin", (event) => {
  // A stale drag height must not turn an empty box into the screen-sized sheet Ümit captured (#15886, #15887).
  if (event.target === dom.input) resetEmptyPhoneComposer();
  // The keyboard animates in: fit as it comes.
  for (const ms of [100, 400, 800]) setTimeout(fitViewport, ms);
});
document.addEventListener("focusout", () => {
  // Leaving a field takes the keyboard away: the full screen at once, then again once iOS has finished.
  setTimeout(fitViewport, 0);
  for (const ms of [100, 400, 800]) setTimeout(fitViewport, ms);
});
// While a field has the focus the keyboard can also go without a blur (a hardware keyboard, iOS's own dismiss): check
// the viewport twice a second and refit when its height changed, in case no event came (codex-ui #11836).
let fittedHeight = 0;
setInterval(() => {
  if (!viewport || !PHONE.matches || !typing() || Math.round(viewport.height) === fittedHeight) return;
  fittedHeight = Math.round(viewport.height);
  fitViewport();
}, 500);

const LIST_KEY = "agent-bus.phoneList";

/**
 * Phones: show the conversation list (← in the conversation bar) instead of the open conversation. Remembered for this
 * tab, so a reload shows the list again (Ümit #11664: a reload opened the conversation she had left). `left`: the
 * Workspace comes in front of the list instead; the conversation behind both is still not in view (roomBehind), after a
 * reload too (Codex #39895).
 */
export function setPhoneList(on: boolean, left = false): void {
  dom.app.classList.toggle("phone-list", on);
  dom.app.classList.toggle("room-left", left);
  sessionStorage.setItem(LIST_KEY, on ? "1" : left ? "workspace" : "0");
}

/** What was in front of the open conversation when this tab was last reloaded, as roomBehind says it. */
export function wasBehind(): "list" | "workspace" | undefined {
  const kept = sessionStorage.getItem(LIST_KEY);
  return kept === "1" ? "list" : kept === "workspace" ? "workspace" : undefined;
}

// ← leaves an open thread for its room, not the room for the list (Ümit #14422: from a thread it took her out to the
// list), and a thread inside a thread for that one, as "‹ Back" does beside it on a computer (render.ts; Ümit #46211);
// from the room it goes to the list as before.
dom.backBtn.addEventListener("click", () => {
  dom.input.blur();
  if (openThread() !== undefined && state.view.kind === "conversation") location.hash = dom.backBtn.dataset.above ?? `#/c/${encodeURIComponent(state.view.id)}`;
  else setPhoneList(true);
});

/** Phones: members, subtitle and the agent panel stay folded behind ⓘ so the messages get the screen. */
export function setDetails(on: boolean): void {
  dom.main.classList.toggle("show-details", on);
  dom.detailsBtn.setAttribute("aria-pressed", String(on));
}
dom.detailsBtn.addEventListener("click", () => setDetails(!dom.main.classList.contains("show-details")));

/** Unread messages in the other conversations, on the ← button. */
export function renderBackBadge(): void {
  let n = 0;
  let forMe = false;
  for (const [id, count] of state.unread) {
    if (isCurrent(id)) continue;
    n += count;
    if ((state.attention.get(id) ?? 0) > 0) forMe = true;
  }
  dom.backBadge.hidden = n === 0;
  dom.backBadge.textContent = n > 99 ? "99+" : String(n);
  dom.backBadge.classList.toggle("badge-for-me", forMe);
}

// The title of a conversation with many names does not fit a phone's header: a tap unfolds it (and folds it again).
// Where the name opens the settings or the menu instead, their heading shows it whole.
dom.convTitle.addEventListener("click", () => {
  if (PHONE.matches && dom.convMenuBtn.classList.contains("no-menu")) dom.convTitle.classList.toggle("expanded");
});
