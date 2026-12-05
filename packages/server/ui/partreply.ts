// Selecting words in a message offers "↩ Reply to this": the reply quotes just that part, so a paragraph (or a
// sentence) of a long message, or of a forwarded copy, can be commented on by itself (Ümit #24797). The server keeps
// the quote only when the words are in the message (messages.ts), as with a file's reply.
import type { Message } from "@agent-bus/protocol";
import { setReplyTo } from "./composer";
import { h } from "./html";
import { setIcon } from "./icons";

const owners = new WeakMap<HTMLElement, Message>();
let button: HTMLButtonElement | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Lets a selection inside this message's text (or its forwarded text) offer "Reply to this". */
export function offerPartReply(li: HTMLElement, message: Message): void {
  owners.set(li, message);
}

function hide(): void {
  button?.remove();
  button = undefined;
}

function update(): void {
  const selection = getSelection();
  const text = String(selection ?? "").replace(/\s+/g, " ").trim();
  if (!selection || selection.rangeCount === 0 || !text) return hide();
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = node instanceof Element ? node : node.parentElement;
  const body = el?.closest(".msg-text, .msg-forwarded-text");
  const li = body?.closest<HTMLElement>(".msg");
  const message = li ? owners.get(li) : undefined;
  if (!body || !message || message.deletedAt) return hide();
  if (!button) {
    button = h("button", "part-reply-btn");
    button.type = "button";
    setIcon(button, "reply");
    button.append("Reply to this");
    button.title = "Reply to the selected words only (the reply quotes them)";
    // Pressing it must not drop the selection before the click reads it.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    document.body.append(button);
  }
  button.onclick = () => {
    setReplyTo(message, text);
    getSelection()?.removeAllRanges();
    hide();
  };
  const rect = range.getBoundingClientRect();
  const width = button.offsetWidth;
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
  const top = rect.top > 52 ? rect.top - 44 : rect.bottom + 8;
  Object.assign(button.style, { left: `${left}px`, top: `${top}px` });
}

document.addEventListener("selectionchange", () => {
  clearTimeout(timer);
  timer = setTimeout(update, 150);
});
// It sits where the words were; once they move, it would point at something else.
document.addEventListener("scroll", hide, true);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") hide();
});
