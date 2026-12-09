// Emoji on a paragraph and highlighted words (Ümit #27997, #28007): both are seen by everyone who reads the message
// and wake nobody. Selected words offer 🖍 and 🙂 beside "↩ Reply to this" (partreply.ts); the message's row has them
// too, for the paragraph last tapped, since a phone's own menu covers a selection (Ümit #28009).
import { REACTION_EMOJIS, type Message } from "@agent-bus/protocol";
import { postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { participantDisplayName, state } from "./state";
import { textBlocks } from "./text";

/** A row of emoji under a paragraph; not a paragraph itself (text.ts textBlocks leaves it out). */
export const REACTIONS_CLASS = "para-reactions";

/** The paragraph of each message last tapped or clicked, for the row's 🙂 and 🖍. */
const tappedParts = new Map<number, number>();

/**
 * Words last selected in each message, and when: the row's 🖍 marks those instead of the whole paragraph (Ümit #28140,
 * #28141: a phone drops the selection when a button is tapped, so it is kept here as it is made).
 */
const selectedWords = new Map<number, { text: string; at: number }>();
const SELECTION_KEPT_MS = 30_000;

export function noteSelectedWords(seq: number, text: string): void {
  selectedWords.set(seq, { text: normalized(text), at: Date.now() });
}

/** The text a message's paragraphs are in: its own, or a forwarded copy's quoted text. */
function textRoot(li: HTMLElement): HTMLElement | null {
  return li.querySelector<HTMLElement>(":scope > .msg-text") ?? li.querySelector<HTMLElement>(":scope > .msg-forwarded > .msg-forwarded-text");
}

/** Which paragraph of message `li` holds `node`, or -1. */
export function partOf(li: HTMLElement, node: Node | null): number {
  const el = node instanceof Element ? node : node?.parentElement;
  return textBlocks(li).findIndex((block) => block.contains(el ?? null));
}

/** Remembers the paragraph a tap or click on message `seq` landed on. */
export function noteTappedPart(li: HTMLElement, seq: number, target: EventTarget | null): void {
  const part = partOf(li, target instanceof Node ? target : null);
  if (part >= 0) tappedParts.set(seq, part);
}

/** Words as the server keeps them: spaces run together, trimmed. */
export function normalized(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

async function send(path: string, body: Record<string, unknown>): Promise<void> {
  try {
    await postJson(path, { from: state.me, ...body });
  } catch (error) {
    alert(errorText(error));
  }
}

export function react(message: Message, part: number, emoji: string, on: boolean): Promise<void> {
  return send("/api/reactions", { seq: message.seq, part, emoji, on });
}

export function highlight(message: Message, text: string, on: boolean): Promise<void> {
  return send("/api/highlights", { seq: message.seq, text: normalized(text), on });
}

let picker: HTMLElement | undefined;

function closePicker(): void {
  picker?.remove();
  picker = undefined;
}

document.addEventListener("pointerdown", (event) => {
  if (picker && !picker.contains(event.target as Node)) closePicker();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closePicker();
});
document.addEventListener("scroll", closePicker, true);

/** The emoji to pick from, by `anchor`; a pick puts it on paragraph `part` of `message`. */
export function openPicker(anchor: Element, message: Message, part: number): void {
  closePicker();
  const box = h("div", "emoji-picker");
  box.setAttribute("role", "menu");
  box.setAttribute("aria-label", "Pick an emoji");
  const mine = new Set((message.reactions ?? []).filter((r) => r.part === part && r.from.includes(state.me)).map((r) => r.emoji));
  for (const emoji of REACTION_EMOJIS) {
    const b = h("button", mine.has(emoji) ? "emoji-pick mine" : "emoji-pick", emoji);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.title = mine.has(emoji) ? `Take back your ${emoji}` : `Put ${emoji} on this paragraph`;
    // Keeps a selection of words alive until the pick reads it.
    b.addEventListener("mousedown", (event) => event.preventDefault());
    b.addEventListener("click", () => {
      closePicker();
      void react(message, part, emoji, !mine.has(emoji));
    });
    box.append(b);
  }
  document.body.append(box);
  picker = box;
  const rect = anchor.getBoundingClientRect();
  const width = box.offsetWidth;
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
  const below = rect.bottom + 6 + box.offsetHeight < window.innerHeight - 8;
  Object.assign(box.style, { left: `${left}px`, top: `${below ? rect.bottom + 6 : Math.max(8, rect.top - box.offsetHeight - 6)}px` });
  box.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
}

function names(ids: readonly string[]): string {
  return ids.map((id) => (id === state.me ? "you" : `@${participantDisplayName(id)}`)).join(", ");
}

/** The message row's 🙂: an emoji on the paragraph last tapped (the first when none was). */
export function reactButton(message: Message): HTMLButtonElement {
  const button = h("button", "msg-action-btn msg-react-btn");
  button.type = "button";
  setIcon(button, "smile-plus");
  button.title = "Put an emoji on the paragraph you tapped";
  button.setAttribute("aria-label", `Put an emoji on message #${message.seq}`);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openPicker(button, message, tappedParts.get(message.seq) ?? 0);
  });
  return button;
}

/** The message row's 🖍: highlights the paragraph last tapped, or takes its highlights off. */
export function highlightButton(message: Message): HTMLButtonElement {
  const button = h("button", "msg-action-btn msg-highlight-btn");
  button.type = "button";
  setIcon(button, "highlighter");
  button.title = "Highlight the words you selected, or else the paragraph you tapped, for everyone here (again: take it off)";
  button.setAttribute("aria-label", `Highlight in message #${message.seq}`);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const chosen = selectedWords.get(message.seq);
    selectedWords.delete(message.seq);
    const li = button.closest<HTMLElement>(".msg");
    const block = li ? textBlocks(li)[tappedParts.get(message.seq) ?? 0] : undefined;
    // innerText, not textContent: list items and lines count as spaces, as in a selection of the same words.
    const words = chosen && Date.now() - chosen.at < SELECTION_KEPT_MS ? chosen.text : block ? normalized(block.innerText) : "";
    if (!words) return;
    const inIt = (message.highlights ?? []).filter((x) => words.includes(x.text) || x.text.includes(words));
    if (inIt.length > 0) for (const x of new Set(inIt.map((x) => x.text))) void highlight(message, x, false);
    else void highlight(message, words, true);
  });
  return button;
}

/**
 * Wraps the first place `wanted` (spaces run together) appears in `root`'s text in a <mark>; a paragraph break
 * counts as a space, as it does in a selection of words.
 */
function markText(root: HTMLElement, wanted: string, title: string): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest(`.${REACTIONS_CLASS}, mark.msg-highlight`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let flat = "";
  const at: Array<[Text, number]> = [];
  let space = true;
  let lastBlock: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    // A paragraph (a child of the text) or list item ends where the next begins.
    let block: Element | null = node.parentElement?.closest("li, td, th") ?? null;
    if (!block) for (block = node.parentElement; block && block.parentElement !== root; block = block.parentElement);
    if (block !== lastBlock && !space) {
      flat += " ";
      at.push([node, 0]);
      space = true;
    }
    lastBlock = block;
    const text = node.data;
    for (let i = 0; i < text.length; i += 1) {
      if (/\s/.test(text[i]!)) {
        if (space) continue;
        space = true;
        flat += " ";
      } else {
        space = false;
        flat += text[i];
      }
      at.push([node, i]);
    }
  }
  const start = flat.indexOf(wanted);
  if (start < 0 || wanted.length === 0) return;
  const ranges = new Map<Text, [number, number]>();
  for (let k = start; k < start + wanted.length; k += 1) {
    const [node, i] = at[k]!;
    const seen = ranges.get(node);
    ranges.set(node, seen ? [seen[0], i + 1] : [i, i + 1]);
  }
  for (const [node, [from, to]] of ranges) {
    if (!node.data.slice(from, to).trim()) continue;
    let piece = node;
    if (from > 0) piece = piece.splitText(from);
    if (to - from < piece.length) piece.splitText(to - from);
    const mark = h("mark", "msg-highlight");
    mark.title = title;
    mark.dataset.text = wanted;
    piece.replaceWith(mark);
    mark.append(piece);
  }
}

/** Draws a message's highlights and the emoji under its paragraphs. */
export function drawMarks(li: HTMLElement, message: Message): void {
  const root = textRoot(li);
  if (!root || message.deletedAt) return;
  const byText = new Map<string, string[]>();
  for (const x of message.highlights ?? []) byText.set(x.text, [...(byText.get(x.text) ?? []), x.from]);
  for (const [text, from] of byText) markText(root, text, `Highlighted by ${names(from)}`);
  const blocks = textBlocks(li);
  const parts = new Map<number, NonNullable<Message["reactions"]>>();
  for (const r of message.reactions ?? []) {
    const part = Math.min(r.part, blocks.length - 1);
    parts.set(part, [...(parts.get(part) ?? []), r]);
  }
  for (const [part, reactions] of parts) {
    const block = blocks[part];
    if (!block) continue;
    const row = h("div", REACTIONS_CLASS);
    for (const r of reactions) {
      const mine = r.from.includes(state.me);
      const chip = h("button", mine ? "reaction mine" : "reaction", `${r.emoji} ${r.from.length}`);
      chip.type = "button";
      chip.title = `${r.emoji} ${names(r.from)}${mine ? " (tap to take yours back)" : ""}`;
      chip.setAttribute("aria-pressed", String(mine));
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        void react(message, r.part, r.emoji, !mine);
      });
      row.append(chip);
    }
    const more = h("button", "reaction reaction-add");
    more.type = "button";
    setIcon(more, "smile-plus");
    more.title = "Put another emoji on this paragraph";
    more.setAttribute("aria-label", more.title);
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      openPicker(more, message, part);
    });
    row.append(more);
    block.after(row);
  }
}
