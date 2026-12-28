// Person and room completion in the message box, and in any other box given it (a file comment's: Ümit #27788).
import { ALL_CONVERSATION_ID } from "@agent-bus/protocol";
import { autosize, updateComposerState } from "./composer";
import { dom } from "./dom";
import { saveDraft } from "./drafts";
import { shortPath } from "./format";
import { h } from "./html";
import { presenceDot } from "./presence";
import { agents, state, type MentionCandidate } from "./state";

const MAX_MENTIONS = 8;

/**
 * Online agents, other agents, humans (not me), then `all`; the Forward dialog lists them too (Can #12470). A renamed
 * agent shows its new name and is found by it ("@train" offers @ml-train "Trainer"; Can #19359).
 */
export function mentionCandidates(): MentionCandidate[] {
  const out: MentionCandidate[] = agents().map((a) => ({
    id: a.id,
    label: `@${a.id}`,
    name: a.settings.displayName,
    hint: [a.settings.displayName, a.online ? "online" : "offline", a.path ? shortPath(a.path) : a.harness ?? ""].filter(Boolean).join(" · "),
  }));
  for (const id of state.humans) {
    if (id !== state.me) out.push({ id, label: `@${id}`, hint: "human", person: true });
  }
  out.push({ id: "all", label: "@all", hint: "everyone" });
  return out;
}

const matchKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function roomCandidates(prefix: string): MentionCandidate[] {
  const out: MentionCandidate[] = [];
  // A numeric # reference is a message number, not a room.
  if (/^\d+$/.test(prefix)) return out;
  if ("all".startsWith(prefix) && state.conversations.has(ALL_CONVERSATION_ID)) out.push({ id: "all", label: "#all", hint: "everyone’s room" });
  const key = matchKey(prefix);
  for (const room of state.conversations.values()) {
    if (room.kind !== "project" || !room.room || !room.name) continue;
    if (!room.name.startsWith(prefix) && !(key && room.title && matchKey(room.title).startsWith(key))) continue;
    out.push({ id: room.name, label: `#${room.name}`, hint: room.title || "room" });
    if (out.length === MAX_MENTIONS) break;
  }
  return out;
}

/** A box with @/# completion: its text field, the menu above it, and what else to do once a name is put in. */
interface MentionField {
  input: HTMLTextAreaElement;
  menu: HTMLUListElement;
  inserted: () => void;
}

let composerField: MentionField | undefined;
/** The room's message box: a name put in is also its draft. */
const composer = (): MentionField =>
  (composerField ??= {
    input: dom.input,
    menu: dom.mentionMenu,
    inserted: () => {
      autosize();
      saveDraft(state.view, dom.input.value);
      updateComposerState();
    },
  });
/** The box whose menu is open (or was last). */
let field: MentionField | undefined;

/** The menu for the message box (no `target`) or `target`, from the text before its caret. */
export function updateMention(target: MentionField = composer()): void {
  if (field && field !== target) closeMention();
  field = target;
  const { input } = target;
  const caret = input.selectionStart;
  if (caret === null || caret !== input.selectionEnd) {
    closeMention();
    return;
  }
  const before = input.value.slice(0, caret);
  const match = /(?:^|[\s({,])(?:@([a-z0-9_-]*(?:@[a-z0-9_-]*)?)|#([a-z0-9_-]*))$/i.exec(before);
  if (!match) {
    closeMention();
    return;
  }
  const prefix = (match[1] ?? match[2] ?? "").toLowerCase();
  const key = matchKey(prefix);
  const items = match[2] !== undefined
    ? roomCandidates(prefix)
    : mentionCandidates()
        .filter((c) => c.id.startsWith(prefix) || (key !== "" && c.name !== undefined && matchKey(c.name).startsWith(key)))
        .slice(0, MAX_MENTIONS);
  if (items.length === 0) {
    closeMention();
    return;
  }
  const start = caret - prefix.length - 1;
  const previous = state.mention.open ? state.mention.items[state.mention.index]?.label : undefined;
  const keep = previous ? items.findIndex((c) => c.label === previous) : -1;
  state.mention = { open: true, start, items, index: keep >= 0 ? keep : 0 };
  renderMention();
}

/** The open menu again, with the names as they are now (agents renamed, come online). */
export function refreshMention(): void {
  if (state.mention.open && field) updateMention(field);
}

/**
 * @/# completion for `input` (Ümit #27788: a file comment's box offered no names), as in the message box: the menu
 * goes into `container` above the box; ↑ ↓ choose, Enter or Tab puts the name in, Escape closes.
 */
export function mentionsIn(input: HTMLTextAreaElement, container: HTMLElement): void {
  const menu = h("ul", "mention-menu");
  menu.setAttribute("role", "listbox");
  menu.hidden = true;
  container.prepend(menu);
  const own: MentionField = { input, menu, inserted: () => input.dispatchEvent(new Event("input", { bubbles: true })) };
  input.addEventListener("input", () => updateMention(own));
  input.addEventListener("click", () => updateMention(own));
  input.addEventListener("blur", () => {
    if (field === own) closeMention();
  });
  input.addEventListener("keydown", (event) => {
    if (state.mention.open && field === own) handleMentionKey(event);
  });
}

function renderMention(): void {
  if (!field) return;
  const { items, index } = state.mention;
  field.menu.hidden = false;
  field.menu.replaceChildren(
    ...items.map((item, i) => {
      const li = h("li", i === index ? "mention-item selected" : "mention-item");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === index));
      li.append(...(item.person ? [presenceDot(item.id)] : []), h("span", "mention-label", item.label), h("span", "mention-hint", item.hint));
      // mousedown keeps focus in the textarea (no blur → close).
      li.addEventListener("mousedown", (event) => {
        event.preventDefault();
        insertMention(item);
      });
      return li;
    })
  );
  // Above its box, or under it where the messages' top would cut it off: a room's first message, edited (Can #41243).
  const { menu } = field;
  menu.classList.remove("below");
  const list = menu.closest("#message-scroll");
  menu.classList.toggle("below", !!list && menu.getBoundingClientRect().top < list.getBoundingClientRect().top);
}

export function closeMention(): void {
  if (!state.mention.open) return;
  state.mention = { open: false, start: 0, items: [], index: 0 };
  if (!field) return;
  field.menu.hidden = true;
  field.menu.replaceChildren();
}

function insertMention(item: MentionCandidate): void {
  if (!field) return;
  const { input } = field;
  const caret = input.selectionStart ?? input.value.length;
  const value = input.value;
  const insert = `${item.label} `;
  input.value = value.slice(0, state.mention.start) + insert + value.slice(caret);
  const pos = state.mention.start + insert.length;
  input.setSelectionRange(pos, pos);
  const done = field;
  closeMention();
  done.inserted();
  input.focus();
}

/** Returns true when the key was consumed by the menu. */
export function handleMentionKey(event: KeyboardEvent): boolean {
  const { items, index } = state.mention;
  switch (event.key) {
    case "ArrowDown":
      state.mention.index = (index + 1) % items.length;
      break;
    case "ArrowUp":
      state.mention.index = (index - 1 + items.length) % items.length;
      break;
    case "Enter":
    case "Tab": {
      if (event.shiftKey || event.isComposing) return false;
      // Ctrl/⌘+Enter sends or saves what the box holds, whether or not names are offered (Codex #41261).
      if (event.ctrlKey || event.metaKey) {
        closeMention();
        return false;
      }
      const item = items[index];
      if (!item) return false;
      event.preventDefault();
      insertMention(item);
      return true;
    }
    case "Escape":
      event.preventDefault();
      closeMention();
      return true;
    default:
      return false;
  }
  event.preventDefault();
  renderMention();
  return true;
}
