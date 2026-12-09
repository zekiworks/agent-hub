// Selecting words in a message offers "↩ Reply to this": the reply quotes just that part, so a paragraph (or a
// sentence) of a long message, or of a forwarded copy, can be commented on by itself (Ümit #24797). The server keeps
// the quote only when the words are in the message (messages.ts), as with a file's reply. Beside it, 🖍 highlights
// the words for everyone and 🙂 puts an emoji on their paragraph (Ümit #27997, #28007; marks.ts).
import type { Message } from "@agent-bus/protocol";
import { setReplyTo } from "./composer";
import { h } from "./html";
import { dom } from "./dom";
import { setIcon, type IconName } from "./icons";
import { highlight, normalized, openPicker, partOf } from "./marks";

const owners = new WeakMap<HTMLElement, Message>();
let bar: HTMLElement | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const COARSE = window.matchMedia("(pointer: coarse)");

/** Lets a selection inside this message's text (or its forwarded text) offer "Reply to this". */
export function offerPartReply(li: HTMLElement, message: Message): void {
  owners.set(li, message);
}

function hide(): void {
  bar?.remove();
  bar = undefined;
}

function tool(icon: IconName, label: string, title: string, act: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const button = h("button", "part-reply-btn");
  button.type = "button";
  setIcon(button, icon);
  if (label) button.append(label);
  button.title = title;
  button.setAttribute("aria-label", title);
  // Pressing it must not drop the selection before the click reads it.
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => act(button));
  return button;
}

function update(): void {
  const selection = getSelection();
  const text = normalized(String(selection ?? ""));
  if (!selection || selection.rangeCount === 0 || !text) return hide();
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el = node instanceof Element ? node : node.parentElement;
  const body = el?.closest(".msg-text, .msg-forwarded-text");
  const li = body?.closest<HTMLElement>(".msg");
  const message = li ? owners.get(li) : undefined;
  if (!body || !li || !message || message.deletedAt) return hide();
  const done = () => {
    getSelection()?.removeAllRanges();
    hide();
  };
  // Inside a highlight, 🖍 takes it off; elsewhere it highlights the selected words.
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const marked = start?.closest<HTMLElement>("mark.msg-highlight")?.dataset.text;
  const part = Math.max(0, partOf(li, range.startContainer));
  hide();
  bar = h("div", "part-reply-bar");
  bar.append(
    tool("reply", "Reply to this", "Reply to the selected words only (the reply quotes them)", () => {
      setReplyTo(message, text);
      done();
    }),
    tool(
      "highlighter",
      "",
      marked ? "Take this highlight off, for everyone here" : "Highlight these words, for everyone here",
      () => {
        void highlight(message, marked ?? text, !marked);
        done();
      }
    ),
    tool("smile-plus", "", "Put an emoji on this paragraph", (button) => {
      openPicker(button, message, part);
    })
  );
  document.body.append(bar);
  const rect = range.getBoundingClientRect();
  const width = bar.offsetWidth;
  // On a touch screen the phone's own Copy / Look Up / Translate menu sits right above or right below the words,
  // wherever it finds room, and covered the bar either way (Ümit #28006, #28068). There the bar stays away from the
  // words: centred just above the message box, or at the top of the messages when the words are right above the box.
  if (COARSE.matches) {
    const above = dom.composer.getBoundingClientRect().top;
    const bottom = above > 0 && above < window.innerHeight ? above : window.innerHeight;
    let top = bottom - bar.offsetHeight - 10;
    // The phone's menu, about 50 px, can sit under the words: the bar keeps clear of that too.
    if (top < rect.bottom + 70) top = Math.max(8, dom.messageScroll.getBoundingClientRect().top + 10);
    Object.assign(bar.style, { left: `${Math.max(8, (window.innerWidth - width) / 2)}px`, top: `${top}px` });
    return;
  }
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
  Object.assign(bar.style, { left: `${left}px`, top: `${rect.top > 52 ? rect.top - 44 : rect.bottom + 8}px` });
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
