// A message's buttons (copy, read, reply …) on mouse hover, not for as long as the pointer rests there: they sat over
// the end of the text and over links (Can #19273). They show while the mouse moves over a message and leave one second
// after it stops, unless it is on the buttons themselves or the ⋯ row is open; holding Option/Alt keeps them away, to
// read or click what is under them.
import { dom } from "./dom";

const HIDE_AFTER_MS = 1000;
let shown: HTMLElement | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function hide(): void {
  shown?.classList.remove("msg-hovered");
  shown = undefined;
}

function later(): void {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (!shown) return;
    if (shown.querySelector(".msg-actions:hover, .msg-actions-open")) return later();
    hide();
  }, HIDE_AFTER_MS);
}

/**
 * Message `old`, under the mouse, drawn again as `now` (render.ts): its buttons stay up on `now` and leave as they would
 * have (Codex #36217: a redraw took them away while the pointer rested on the message).
 */
export function hoverRedrawn(old: HTMLElement, now: HTMLElement): void {
  if (shown !== old) return;
  shown = now;
  now.classList.add("msg-hovered");
}

/** Shows the buttons of the message under the mouse in `list`: the room's, and the Bookmarks panel's (Can #30205). */
export function showActionsOnHover(list: HTMLElement): void {
  list.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
    const msg = (event.target as Element | null)?.closest<HTMLElement>(".msg") ?? undefined;
    if (msg !== shown) hide();
    if (!msg || event.altKey) return;
    shown = msg;
    msg.classList.add("msg-hovered");
    later();
  });
  list.addEventListener("pointerleave", () => {
    clearTimeout(timer);
    hide();
  });
}

showActionsOnHover(dom.messageList);

for (const type of ["keydown", "keyup"] as const) {
  document.addEventListener(type, (event) => {
    if (event.key !== "Alt") return;
    document.documentElement.classList.toggle("alt-down", type === "keydown");
    if (type === "keydown") hide();
  });
}
window.addEventListener("blur", () => document.documentElement.classList.remove("alt-down"));
