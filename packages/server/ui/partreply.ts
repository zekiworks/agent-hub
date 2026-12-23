// Selecting words in a message offers "↩ Reply to this": the reply quotes just that part, so a paragraph (or a
// sentence) of a long message, or of a forwarded copy, can be commented on by itself (Ümit #24797). The server keeps
// the quote only when the words are in the message (messages.ts), as with a file's reply. Beside it, 🖍 highlights
// the words for everyone and 🙂 puts an emoji on their paragraph (Ümit #27997, #28007; marks.ts).
import type { Message } from "@agent-bus/protocol";
import { setReplyTo, type Answer } from "./composer";
import { h } from "./html";
import { dom } from "./dom";
import { setIcon, type IconName } from "./icons";
import { highlight, hostOf, normalized, noteSelectedWords, openPicker, partOf, placeOf } from "./marks";

const owners = new WeakMap<HTMLElement, { message: Message; answer: Answer }>();
let bar: HTMLElement | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const COARSE = window.matchMedia("(pointer: coarse)");

/**
 * Lets a selection inside this message's text (or its forwarded text) offer "Reply to this": in the message box, or by
 * `answer` where the message is drawn with a box of its own (a bug's page; Ümit #39533).
 */
export function offerPartReply(li: HTMLElement, message: Message, answer: Answer = setReplyTo): void {
  owners.set(li, { message, answer });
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
  const owner = li ? owners.get(li) : undefined;
  if (!body || !li || !owner || owner.message.deletedAt) return hide();
  const { message, answer } = owner;
  // Which place of these words in the message was selected (Ümit #28144), for the bar's and the row's 🖍.
  const nth = placeOf(li, range, text);
  noteSelectedWords(message.seq, text, nth);
  const done = () => {
    getSelection()?.removeAllRanges();
    hide();
  };
  // Inside a highlight, 🖍 takes that one off; elsewhere it highlights the selected words.
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const markEl = start?.closest<HTMLElement>("mark.msg-highlight");
  const marked = markEl?.dataset.text;
  const markedNth = Number(markEl?.dataset.nth ?? 0);
  const part = Math.max(0, partOf(li, range.startContainer));
  hide();
  bar = h("div", "part-reply-bar");
  bar.append(grip(bar));
  bar.append(
    tool("reply", "Reply to this", "Reply to the selected words only (the reply quotes them)", () => {
      answer(message, text);
      done();
    }),
    tool(
      "highlighter",
      "",
      marked ? "Take this highlight off, for everyone here" : "Highlight these words, for everyone here",
      () => {
        void (marked ? highlight(message, marked, false, markedNth) : highlight(message, text, true, nth));
        done();
      }
    ),
    tool("smile-plus", "", "Put an emoji on this paragraph", (button) => {
      openPicker(button, message, part);
    })
  );
  hostOf(li).append(bar);
  const rect = range.getBoundingClientRect();
  const width = bar.offsetWidth;
  // On a touch screen the phone's own Copy / Look Up / Translate menu sits right above or right below the words,
  // wherever it finds room, and covered the bar either way (Ümit #28006, #28068). There the bar stays away from the
  // words: centred just above the message box, or just above the phone's menu when the words are right above the box;
  // ⠿ drags it anywhere else, and it stays there.
  if (COARSE.matches) {
    // Where she last dragged it (Ümit #28139), kept on screen.
    const saved = placed();
    if (saved) {
      Object.assign(bar.style, {
        left: `${Math.min(Math.max(8, saved.left), window.innerWidth - width - 8)}px`,
        top: `${Math.min(Math.max(8, saved.top), window.innerHeight - bar.offsetHeight - 8)}px`,
      });
      return;
    }
    const above = (li.closest(".bug-page")?.querySelector(".bug-reply") ?? dom.composer).getBoundingClientRect().top;
    const bottom = above > 0 && above < window.innerHeight ? above : window.innerHeight;
    let top = bottom - bar.offsetHeight - 10;
    // Words right above the box: the phone's menu then sits above them (about 60 px), so the bar goes just above that
    // menu, not to the far top of the messages (Ümit #28142: "too high").
    if (top < rect.bottom + 12) top = Math.max(dom.messageScroll.getBoundingClientRect().top + 8, rect.top - 64 - bar.offsetHeight - 8);
    Object.assign(bar.style, { left: `${Math.max(8, (window.innerWidth - width) / 2)}px`, top: `${top}px` });
    return;
  }
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
  Object.assign(bar.style, { left: `${left}px`, top: `${rect.top > 52 ? rect.top - 44 : rect.bottom + 8}px` });
}

/** Where the bar was last dragged to on this device (touch screens), or none. */
const PLACE_KEY = "agent-bus.selectionBar";
function placed(): { left: number; top: number } | undefined {
  try {
    const at = JSON.parse(localStorage.getItem(PLACE_KEY) ?? "null") as { left?: unknown; top?: unknown } | null;
    return at && typeof at.left === "number" && typeof at.top === "number" ? { left: at.left, top: at.top } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * ⠿ at the bar's start: a finger or mouse drags the bar elsewhere, and on a touch screen it comes back there next time
 * (Ümit #28139: it sat over the message's own buttons). Pressing it keeps the selected words selected.
 */
function grip(owner: HTMLElement): HTMLElement {
  const handle = h("span", "part-reply-grip", "⠿");
  handle.title = "Drag to move this bar";
  handle.setAttribute("aria-hidden", "true");
  let from: { x: number; y: number; left: number; top: number } | undefined;
  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    const box = owner.getBoundingClientRect();
    from = { x: event.clientX, y: event.clientY, left: box.left, top: box.top };
    // Keeps the moves coming when the finger slides off the grip; a browser that refuses just sends fewer.
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // nothing to undo
    }
  });
  handle.addEventListener("pointermove", (event) => {
    if (!from) return;
    const left = Math.min(Math.max(8, from.left + event.clientX - from.x), window.innerWidth - owner.offsetWidth - 8);
    const top = Math.min(Math.max(8, from.top + event.clientY - from.y), window.innerHeight - owner.offsetHeight - 8);
    Object.assign(owner.style, { left: `${left}px`, top: `${top}px` });
  });
  const drop = () => {
    if (!from) return;
    from = undefined;
    if (COARSE.matches) {
      const box = owner.getBoundingClientRect();
      localStorage.setItem(PLACE_KEY, JSON.stringify({ left: Math.round(box.left), top: Math.round(box.top) }));
    }
  };
  handle.addEventListener("pointerup", drop);
  handle.addEventListener("pointercancel", drop);
  return handle;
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
