// Back and forward through what the main pane showed (Can #29742): two buttons first in the conversation's bar, so
// they keep one place in every room, project, DM and thread; on phones a sideways swipe over the messages instead.
// They step through the browser's own history, so they agree with the browser's buttons, and a Home Screen app, which
// has none, gets them too. Every entry of ours carries its place in history.state (navIndex): Back is offered above
// this tab's first entry, Forward below its newest (kept in sessionStorage, so a reload keeps both). Every history
// entry the page makes goes through pushAddress/replaceAddress, which keep that place.
import { dom, homeScreenApp, PHONE } from "./dom";

const NEWEST_KEY = "agent-bus.navNewest";
/** A swipe: at least this far sideways, at most half as far up or down, within this time. */
const SWIPE_PX = 70;
const SWIPE_MS = 700;
/** Where Safari (not a Home Screen app) has its own back swipe, from the screen's left edge. */
const EDGE_PX = 24;

let current = 0;

function placeOf(entry: unknown): number | undefined {
  const n = (entry as { navIndex?: unknown } | null)?.navIndex;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function newest(): number {
  const n = Number(sessionStorage.getItem(NEWEST_KEY));
  return Number.isSafeInteger(n) && n > current ? n : current;
}

function render(): void {
  dom.navBackBtn.disabled = current <= 0;
  dom.navForwardBtn.disabled = current >= newest();
}

/** A new entry after the current one (history.pushState): those ahead of it are gone, as in the browser. */
export function pushAddress(url: string): void {
  current += 1;
  history.pushState({ navIndex: current }, "", url);
  sessionStorage.setItem(NEWEST_KEY, String(current));
  render();
}

/** The current entry's address changed in place (history.replaceState), keeping its place. */
export function replaceAddress(url: string): void {
  history.replaceState({ navIndex: current }, "", url);
}

/**
 * After the entry changed: a step back or forward brings its place along; an entry without one is new (a link, a
 * conversation picked, an address typed) and comes after the current one. Both popstate and hashchange call it; the
 * second finds the place the first gave.
 */
function sync(): void {
  const at = placeOf(history.state);
  if (at !== undefined) {
    current = at;
  } else {
    current += 1;
    history.replaceState({ navIndex: current }, "", location.href);
    sessionStorage.setItem(NEWEST_KEY, String(current));
  }
  render();
}

function start(): void {
  const at = placeOf(history.state);
  if (at !== undefined) current = at;
  else {
    // This tab's first entry of the page (a new tab, or the page opened afresh where another site was).
    current = 0;
    history.replaceState({ navIndex: 0 }, "", location.href);
    sessionStorage.setItem(NEWEST_KEY, "0");
  }
  render();
}

function back(): void {
  if (current > 0) history.back();
}

function forward(): void {
  if (current < newest()) history.forward();
}

/** Whether `target` is inside something of the message list that scrolls sideways itself (code, a wide table). */
function scrollsSideways(target: EventTarget | null): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== dom.messageScroll; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

let swipe: { x: number; y: number; at: number } | undefined;

dom.messageScroll.addEventListener(
  "touchstart",
  (event) => {
    swipe = undefined;
    const touch = event.touches[0];
    if (!PHONE.matches || event.touches.length !== 1 || !touch) return;
    if (!homeScreenApp() && touch.clientX < EDGE_PX) return;
    if (scrollsSideways(event.target)) return;
    swipe = { x: touch.clientX, y: touch.clientY, at: Date.now() };
  },
  { passive: true }
);
dom.messageScroll.addEventListener("touchcancel", () => (swipe = undefined), { passive: true });
dom.messageScroll.addEventListener(
  "touchend",
  (event) => {
    const from = swipe;
    swipe = undefined;
    const touch = event.changedTouches[0];
    if (!from || !touch || Date.now() - from.at > SWIPE_MS) return;
    const dx = touch.clientX - from.x;
    const dy = touch.clientY - from.y;
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dy) > Math.abs(dx) / 2) return;
    // Selecting words, or a message held to move it, is not a swipe.
    if (getSelection()?.toString() || document.querySelector(".msg-lifted")) return;
    if (dx > 0) back();
    else forward();
  },
  { passive: true }
);

dom.navBackBtn.addEventListener("click", back);
dom.navForwardBtn.addEventListener("click", forward);
window.addEventListener("popstate", sync);
window.addEventListener("hashchange", sync);
start();
