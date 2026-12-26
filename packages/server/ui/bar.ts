// The room's bar and, in a thread, the thread's (render.ts): large, as they always were, or one thin line for both, the
// room › the thread, Call and ⋯ (Ümit #44342). A line at their lower edge is dragged between the two, for all rooms alike,
// and stays as it was left in this browser. How each looks is in styles.css (.bar-small).
import { barSmall, dom, nearBottom } from "./dom";
import { dragLine } from "./grip";
import { renderHeader } from "./render";

const KEY = "agent-bus.bar";
/** Dragged this far, it is the other one. */
const SNAP_PX = 20;
const { barGrip: grip, convHeader: header, threadCrumb: crumb, messageScroll: scroll } = dom;

function show(small: boolean): void {
  if (small !== barSmall()) {
    const stays = !nearBottom();
    const top = scroll.getBoundingClientRect().top;
    dom.app.classList.toggle("bar-small", small);
    renderHeader();
    // The words I am reading stay where they are on the screen; at the newest message, that does (dom.ts).
    if (stays) scroll.scrollTop += scroll.getBoundingClientRect().top - top;
  }
  say();
}
function say(): void {
  grip.setAttribute("aria-valuenow", barSmall() ? "0" : "1");
  grip.setAttribute("aria-valuetext", barSmall() ? "Small: one line" : "Large");
}
function keep(small: boolean): void {
  show(small);
  localStorage.setItem(KEY, small ? "small" : "large");
}
// Before anything is drawn in it.
dom.app.classList.toggle("bar-small", localStorage.getItem(KEY) === "small");
say();

dragLine(grip, () => {
  const from = barSmall();
  const at = (by: number): boolean => (from ? by < SNAP_PX : by <= -SNAP_PX);
  return { to: (by) => show(at(by)), end: (by) => keep(at(by)) };
});
grip.addEventListener("dblclick", () => keep(false));
grip.addEventListener("keydown", (event) => {
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  keep(event.key === "ArrowUp" || event.key === "Home");
});

// The grip is as high as a finger needs, and takes no height for that: a tap on it, unless right at the line, which was
// meant for the grip and does nothing, is for what lies under it.
const LINE_PX = 9;
/** The line, in the window. */
let line = 0;
let tap: { x: number; y: number } | undefined;
grip.addEventListener("pointerdown", ({ pointerType, clientX: x, clientY: y }) => (tap = pointerType === "touch" ? { x, y } : undefined));
grip.addEventListener("pointerup", ({ clientX, clientY }) => {
  if (!tap || Math.hypot(clientX - tap.x, clientY - tap.y) > 10 || Math.abs(tap.y - line) < LINE_PX) return;
  const under = document.elementsFromPoint(clientX, clientY).find((el) => el !== grip);
  under?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX, clientY, detail: 1 }));
});

/** On the border under the lower of the two; with a call between them, under the room's. */
function place(): void {
  const both = crumb.offsetHeight > 0 && dom.callFeed.offsetHeight === 0;
  const main = dom.main.getBoundingClientRect();
  const chat = dom.chat.getBoundingClientRect();
  grip.hidden = header.offsetHeight === 0;
  line = (both ? crumb : header).getBoundingClientRect().bottom;
  grip.style.top = `${Math.round(line - main.top)}px`;
  grip.style.left = `${Math.round(chat.left + chat.width / 2 - main.left)}px`;
}
const moved = new ResizeObserver(place);
for (const el of [header, crumb, dom.callFeed, dom.chat, dom.main]) moved.observe(el);
