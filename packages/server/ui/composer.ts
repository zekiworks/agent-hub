// The message box: its state, size, reply bar and staged files. Sending is send.ts.
import { destinationPath, formatBytes, mentionedIds, RETIRED_AFTER_DAYS, type Conversation, type Message, type PathThread } from "@agent-bus/protocol";
import { besides, leastCall, MESSAGES_PX } from "./callfeed";
import { dom, headHeight, LOW, PHONE, showInView, STACKED } from "./dom";
import { fileUrl } from "./api";
import { insertText, pasteFileLink } from "./file-link";
import { nameList } from "./format";
import { dragLine } from "./grip";
import { hooks } from "./hooks";
import { h } from "./html";
import { setIcon } from "./icons";
import { viewHash } from "./routing";
import { conversationTitle, participantDisplayName, state, type ItemReply, type Staged, type View } from "./state";
import { openThread, threadTail } from "./threads";

/** What a message answers, taken when its sending (or recording) starts (codex-ui #10825, #11603, #11711). */
export interface Chosen {
  /** Said during a call into another room (whispered.ts). */
  whispered?: true;
  reply: Message | undefined;
  item: ItemReply | undefined;
  /** The paragraph of `reply` it answers (Ümit #13981). */
  part?: string;
}

/** Answers `message`, or `part` of it, in the box where it is drawn; `voice` starts recording there. */
export type Answer = (message: Message, part?: string, voice?: boolean) => void;

/** What the open conversation's message answers now: a message (or one paragraph of it), or a checklist item. */
export function chosenNow(view: View): Chosen {
  const here = (id: string) => view.kind === "conversation" && id === view.id;
  const chosen = state.replyTo && here(state.replyTo.conversationId) ? state.replyTo : undefined;
  const item = state.itemReply && here(state.itemReply.conversationId) ? state.itemReply : undefined;
  // In an open thread a message goes on the thread: it answers the thread's newest (Can #14203).
  const reply = chosen ?? (!item && view.kind === "conversation" ? threadTail(view.id) : undefined);
  return {
    reply,
    item,
    ...(chosen && state.replyPart ? { part: state.replyPart } : {}),
  };
}

/**
 * Where a person's message in `conv` lands, short (destinationPath): its title › `threads`. In a DM between others the
 * Hub writes it in the group DM of its members and her instead, with no thread (Codex #35131: the box named the DM):
 * that group, "new" while there is none yet.
 */
export function destinationText(conv: Conversation, threads: readonly PathThread[]): string {
  if (conv.kind !== "dm" || conv.members.includes(state.me)) return destinationPath([conversationTitle(conv)], threads, "short");
  const ids = new Set([state.me, ...conv.members]);
  const group = [...state.conversations.values()].find(
    (c) => c.kind === "group" && !c.parentId && c.members.length === ids.size && c.members.every((id) => ids.has(id))
  );
  return group ? `group DM ${conversationTitle(group)}` : `new group DM with ${nameList(conv.members.map(participantDisplayName))}`;
}

/** Shows `text` under the box, with a button for `action` when given (Retry for an unconfirmed message, send.ts). */
export function showError(text: string, action?: { label: string; run: () => void }): void {
  dom.composerError.textContent = text;
  if (action) {
    const button = h("button", "link-btn", action.label);
    button.type = "button";
    button.addEventListener("click", action.run);
    dom.composerError.append(" ", button);
  }
  dom.composerError.hidden = false;
}

export function hideError(): void {
  dom.composerError.hidden = true;
  dom.composerError.textContent = "";
}

/**
 * Offline agents the message being written is for: it is held until they are back. In a DM (or a new message) that is
 * every offline recipient; in a room, project or group only an offline agent the draft names (@id) or answers (the
 * message replied to is its): a room member who sleeps but is not addressed only reads the message later anyway, and a
 * standing "@x is offline" under the box said nothing she could act on (Ümit #18332). Retired ones (not seen for
 * RETIRED_AFTER_DAYS) apart: nothing is held for them (Can #26173).
 */
function offlineRecipients(): { held: string[]; retired: string[] } {
  const view = state.view;
  const conv = view.kind === "conversation" ? state.conversations.get(view.id) : undefined;
  const members = view.kind === "draft" ? view.to : (conv?.members ?? []);
  const named = new Set(mentionedIds(dom.input.value));
  if (state.replyTo) named.add(state.replyTo.from);
  const everyone = view.kind === "draft" || conv?.kind === "dm";
  const offline = state.participants.filter((p) => p.kind === "agent" && !p.online && members.includes(p.id) && (everyone || named.has(p.id)));
  return { held: offline.filter((p) => !p.retired).map((p) => p.id), retired: offline.filter((p) => p.retired).map((p) => p.id) };
}

/** Hours to hold the next message for offline agents (the box's "kept for" choice), or undefined for the default. */
export function holdHours(): number | undefined {
  if (dom.holdBar.hidden) return undefined;
  const hours = Number(dom.holdSelect.value);
  return hours === 24 ? undefined : hours;
}

/**
 * `view` (the open one by default) is someone else's conversation, shown only because I hold universal_reader (Can
 * #29473: their DM or private room): I read it, I don't write in it. The Hub refuses such a message, except in a DM
 * between others, where it would start a group DM of them and me (messages.ts); the box says so first, and neither
 * Send nor 🎤 posts there (#35351).
 */
export function readOnlyHere(view: View = state.view): boolean {
  const open = view.kind === "conversation" ? state.conversations.get(view.id) : undefined;
  if (!open || !state.me || open.kind === "all" || open.members.includes(state.me)) return false;
  if (open.kind === "project" && open.visibility === "open") return false;
  const human = (id: string) => state.participants.some((p) => p.id === id && p.kind === "human");
  return open.kind === "dm" || open.members.some(human);
}

/** The one thing written in the empty box: during a call in another room 🎤 is a whisper to this one (her drawing, Ümit #43688). */
export function drawWhisperHint(): void {
  dom.input.placeholder = !readOnlyHere() && hooks.callFrom(state.view) === "elsewhere" ? "Hold to whisper" : "";
}

export function updateComposerState(): void {
  // Nobody else in the open conversation (they all left): a message there reaches no one (Can, 14 Nov).
  const view0 = state.view;
  const open = view0.kind === "conversation" ? state.conversations.get(view0.id) : undefined;
  const alone = !!open && open.kind !== "all" && open.members.every((id) => id === state.me);
  const readOnly = readOnlyHere();
  const { held: offline, retired } = offlineRecipients();
  dom.nobodyBar.hidden = !alone && !readOnly && retired.length === 0;
  if (readOnly) {
    dom.nobodyBar.textContent = "You can read this because you have the universal_reader role. Only its members write here.";
  } else if (open && alone) {
    // Short, without the name, so it never fills a phone's screen with the keyboard up (codex-ui #11719).
    const what = open.kind === "project" ? (open.room ? "room" : "project") : open.kind === "group" ? "group" : "conversation";
    const add = open.kind === "project" || open.kind === "group" ? " Add people in its ⋯ menu." : "";
    dom.nobodyBar.textContent = `Only you are in this ${what}: a message here reaches no one.${add}`;
  } else if (retired.length > 0) {
    const them = retired.length > 1 ? "they get" : "it gets";
    dom.nobodyBar.textContent = `${retired.map((id) => `@${id}`).join(", ")} not seen for ${RETIRED_AFTER_DAYS} days: ${them} no messages until back.`;
  }
  dom.holdBar.hidden = offline.length === 0;
  if (offline.length > 0) {
    dom.holdBarText.textContent = `${offline.map((id) => `@${id}`).join(", ")} ${offline.length > 1 ? "are" : "is"} offline: your message waits for ${offline.length > 1 ? "them" : "it"},`;
  }
  const hasContent = dom.input.value.trim().length > 0 || state.staged.length > 0;
  dom.sendBtn.disabled = state.sending || !state.me || readOnly || (!hasContent && !state.voiceLatched && !state.voiceFinishing);
  setIcon(dom.sendBtn, "send");
  const sendName = state.sending ? "Sending" : state.voiceLatched ? "Send the voice message" : "Send";
  dom.sendBtn.setAttribute("aria-label", sendName);
  dom.sendBtn.title = state.sending ? "Sending…" : `${sendName} (Enter)`;
  const view = state.view;
  const conv = view.kind === "conversation" ? state.conversations.get(view.id) : undefined;
  const target = view.kind === "draft" ? nameList(view.to) : conv ? conversationTitle(conv) : "";
  // No placeholder (Ümit #24163: nothing written inside any box; #10686: even a short one read like text still in the
  // box); the conversation header names the room, screen readers get it from the label, the keys from the tooltip.
  dom.input.setAttribute("aria-label", target ? `Message to ${target}` : "Message");
  drawWhisperHint();
  dom.input.title = PHONE.matches ? "" : "Enter sends, Shift+Enter starts a new line, @ mentions someone";
}

/**
 * Height dragged for the room currently open, or undefined: it grows with its text. It deliberately does not persist
 * or follow the person to another room (Ümit #15889); every room opens at the same automatic baseline.
 */
const COMPOSER_MIN = 40;
const COMPOSER_AUTO_MAX = 240;
/** A call's low row (styles.css .as-row), which it becomes when a Workspace under the chat leaves it no more. */
const CALL_ROW_PX = 52;
localStorage.removeItem("agent-bus.composerHeight"); // Remove the old cross-room preference.
let composerHeight: number | undefined;

/**
 * The box as one thin row, its buttons beside the text (styles.css .box-thin; Ümit #45321: its line, pulled down, did
 * nothing). Like the small bar it is for all rooms of this browser, and stays; a low window has it anyway.
 */
const BOX_KEY = "agent-bus.box";
/** Pulled this far under its least height it is thin, and as far up from that it is not. */
const SNAP_PX = 20;
let thin = localStorage.getItem(BOX_KEY) === "thin";
const drawThin = (on: boolean): void => void dom.app.classList.toggle("box-thin", on || LOW.matches);
// Before anything is drawn in it.
drawThin(thin);
LOW.addEventListener("change", () => {
  drawThin(thin);
  autosize();
});
function keepThin(on: boolean): void {
  thin = on;
  localStorage.setItem(BOX_KEY, on ? "thin" : "large");
  drawThin(on);
  setComposerHeight(undefined);
}

/**
 * Tallest the text may be dragged: the whole box (its 📎 🎤 row and grip included) at most 70% of the chat, leaving room
 * to see the newest messages. With the keyboard up a tall box shrinks to that (codex-ui #11237: it ran under the keyboard).
 * A call and a few messages keep their place too, and a Workspace under the chat gives way down to its head (Ümit #43760).
 */
function composerMax(): number {
  const text = dom.input.offsetHeight;
  const stacked = STACKED.matches && !dom.pane.hidden;
  const chat = dom.chat.clientHeight + (stacked ? dom.pane.offsetHeight - headHeight() : 0);
  const call = stacked ? Math.min(leastCall(), CALL_ROW_PX) : leastCall();
  return Math.max(COMPOSER_MIN, Math.floor(Math.min(chat * 0.7 - (dom.composer.offsetHeight - text), chat - call - MESSAGES_PX - (besides() - text))));
}

export function autosize(): void {
  if (composerHeight !== undefined) {
    dom.input.style.height = `${Math.min(composerHeight, composerMax())}px`;
    return;
  }
  dom.input.style.height = "auto";
  // Growing with the text stops at 240 px, or sooner when the screen is short (keyboard up, big text), so Send and the
  // newest messages stay in view (codex-ui #11709).
  dom.input.style.height = `${Math.min(dom.input.scrollHeight, COMPOSER_AUTO_MAX, composerMax())}px`;
}

function setComposerHeight(height: number | undefined): void {
  composerHeight = height;
  autosize();
  const grip = dom.composerGrip;
  grip.setAttribute("aria-valuenow", String(dom.input.offsetHeight));
  if (dom.app.classList.contains("box-thin")) grip.setAttribute("aria-valuetext", "One thin row");
  else grip.removeAttribute("aria-valuetext");
}

/** Returns the box to the automatic baseline; a draft may then grow it only as its text needs. */
export function resetComposerHeight(): void {
  setComposerHeight(undefined);
}

/** A drag must not leave an empty phone composer covering the conversation when the person returns to it. */
export function resetEmptyPhoneComposer(): void {
  if (PHONE.matches && dom.input.value.length === 0 && composerHeight !== undefined) resetComposerHeight();
}
setIcon(dom.attachBtn, "paperclip");

{
  const grip = dom.composerGrip;
  dragLine(grip, () => {
    const start = dom.input.offsetHeight;
    const max = composerMax();
    const from = thin && !LOW.matches;
    // No longer thin, its buttons have a row of their own under the text: so much of the way up is theirs.
    const row = from ? dom.attachBtn.offsetHeight : 0;
    const at = (by: number): number => Math.round(Math.min(max, Math.max(COMPOSER_MIN, start - by - row)));
    const isThin = (by: number): boolean => !LOW.matches && (from ? by > -SNAP_PX : start - by <= COMPOSER_MIN - SNAP_PX);
    return {
      to: (by) => {
        drawThin(isThin(by));
        dom.input.style.height = `${isThin(by) ? (from ? start : COMPOSER_MIN) : at(by)}px`;
      },
      end: (by) => {
        if (isThin(by) !== from && !LOW.matches) keepThin(isThin(by));
        if (!isThin(by) && at(by) !== (from ? COMPOSER_MIN : start)) setComposerHeight(at(by));
        else if (isThin(by)) setComposerHeight(undefined);
      },
    };
  });
  grip.addEventListener("dblclick", () => (thin && !LOW.matches ? keepThin(false) : setComposerHeight(undefined)));
  grip.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    if (!LOW.matches && (thin ? event.key === "ArrowUp" : event.key === "ArrowDown" && dom.input.offsetHeight <= COMPOSER_MIN)) return keepThin(!thin);
    if (thin && !LOW.matches) return;
    const step = event.key === "ArrowUp" ? 24 : -24;
    setComposerHeight(Math.min(composerMax(), Math.max(COMPOSER_MIN, dom.input.offsetHeight + step)));
  });
  grip.setAttribute("aria-valuemin", String(COMPOSER_MIN));
}

/** What a reply to one file of a message quotes: "📎 " and the file's name (Ümit #20839). */
export const FILE_PART = "📎 ";

/**
 * Sets (or, with undefined, cancels) the message the next send replies to; also cancels a checklist item's reply.
 * `part`: the paragraph it answers, when one was framed (Ümit #13981); the reply then quotes only that.
 */
export function setReplyTo(message: Message | undefined, part?: string): void {
  state.replyTo = message;
  state.replyPart = message ? part : undefined;
  state.itemReply = undefined;
  dom.replyBar.hidden = !message;
  setReplyExpanded(false);
  // The message being replied to stays framed until the reply is sent or cancelled (✕, Esc, Reply again).
  for (const li of dom.messageList.querySelectorAll<HTMLLIElement>(".msg-replying")) li.classList.remove("msg-replying");
  if (message) {
    const li = dom.messageList.querySelector<HTMLLIElement>(`.msg[data-seq="${message.seq}"]`);
    li?.classList.add("msg-replying");
    // Its ⋯ row folds again: writing, the screen is for the box and what it answers (Ümit #14607).
    li?.querySelector(".msg-actions")?.classList.remove("msg-actions-open");
    const text = (part ?? (message.text || message.forwarded?.text || "")).trim();
    // A file of it (attachments.ts, "📎 name"; Ümit #20839) or words selected in it (Ümit #13981, #24797).
    const what = part?.startsWith(FILE_PART) ? "a file of" : part ? "part of" : "";
    dom.replyBarText.textContent = `Replying to ${what ? `${what} ` : ""}${message.from}: ${text || "(file)"}`;
    dom.input.focus();
    // The iPhone keyboard animates in after focus and repeatedly shortens the message view. Keep moving the message
    // answered into that shrinking view; otherwise the fixed composer covers it (Ümit #15082).
    if (PHONE.matches && li) {
      for (const ms of [0, 100, 400, 800]) {
        setTimeout(() => {
          if (state.replyTo?.seq === message.seq) showInView(li);
        }, ms);
      }
    }
  }
  // Answering an offline agent's message holds it for that agent: the "is offline" line follows the reply.
  updateComposerState();
}

/**
 * The reply bar stays one line. An explicit Show/Hide button opens the whole quote; the text itself is inert so an
 * accidental tap while reaching the message box cannot cover the original message (Ümit #15105).
 */
function setReplyExpanded(on: boolean): void {
  dom.replyBar.classList.toggle("expanded", on);
  dom.replyToggle.setAttribute("aria-expanded", String(on));
  dom.replyToggle.textContent = on ? "Hide ▴" : "Show ▾";
  dom.replyToggle.title = on ? "Hide the quoted message" : "Show the whole quoted message";
}
dom.replyToggle.addEventListener("click", () => setReplyExpanded(!dom.replyBar.classList.contains("expanded")));

/**
 * ↩ on a checklist item (Ümit #11598): the item shows above the message box like a reply, and goes in front of the
 * message as a quote when it is sent. The box keeps only what she writes; ↩ again replaces it, never adds a line.
 */
export function setItemReply(conversationId: string, item: string): void {
  setReplyTo(undefined);
  state.itemReply = { conversationId, item };
  dom.replyBar.hidden = false;
  dom.replyBarText.textContent = `Replying to the checklist item: ${item}`;
  dom.input.focus();
}

dom.replyCancel.addEventListener("click", () => setReplyTo(undefined));

/** Object URLs of the staged image previews currently shown; revoked on every re-render. */
let stagedPreviewUrls: string[] = [];

/** A staged picture's small preview, or undefined for another file; an object URL made for it goes in `made`, to revoke. */
export function stagedPicture(file: Staged, made: string[]): HTMLImageElement | undefined {
  if (!(file instanceof File ? file.type : file.mimeType).startsWith("image/")) return undefined;
  const img = h("img", "staged-preview");
  if (file instanceof File) made.push((img.src = URL.createObjectURL(file)));
  else img.src = fileUrl(file.id);
  img.alt = file.name;
  return img;
}

/** The staged files, above the box; those in `arrived` (just added, or dropped again) light up for a moment. */
export function renderStaged(arrived: ReadonlySet<Staged> = new Set()): void {
  for (const url of stagedPreviewUrls) URL.revokeObjectURL(url);
  stagedPreviewUrls = [];
  dom.stagedFiles.hidden = state.staged.length === 0;
  dom.stagedFiles.replaceChildren(
    ...state.staged.map((file, index) => {
      const li = h("li", arrived.has(file) ? "staged-file arrived" : "staged-file");
      const picture = stagedPicture(file, stagedPreviewUrls);
      if (picture) li.append(picture);
      li.append(h("span", "file-name", file.name), h("span", "file-size", formatBytes(file.size)));
      const remove = h("button", "staged-remove", "×");
      remove.type = "button";
      remove.title = "Remove";
      remove.disabled = state.sending;
      remove.addEventListener("click", () => {
        state.staged.splice(index, 1);
        renderStaged();
        updateComposerState();
      });
      li.append(remove);
      return li;
    })
  );
}

/** The same file again (same name, size and date): Ümit dropped a file twice, seeing nothing, and sent it twice (#28625). */
const sameFile = (a: Staged, b: Staged) =>
  a instanceof File ? b instanceof File && a.name === b.name && a.size === b.size && a.lastModified === b.lastModified : !(b instanceof File) && a.id === b.id;

/**
 * Puts files in the box. Each one lights up as it arrives, so a drop or paste visibly took (Ümit #28625: a dropped file
 * showed nothing she noticed); one already there is not added twice, it lights up again instead. `focus`: the box takes
 * the focus, not when they come a moment after the paste, with perhaps another box being typed in.
 */
function stageFiles(files: Iterable<Staged>, focus = true): void {
  const arrived = new Set<Staged>();
  for (const file of files) {
    const there = state.staged.find((f) => sameFile(f, file));
    if (there) arrived.add(there);
    else {
      state.staged.push(file);
      arrived.add(file);
    }
  }
  renderStaged(arrived);
  updateComposerState();
  if (focus) dom.input.focus();
}

/**
 * Files waiting in the box belong to the conversation they were added in (Ümit #14611: a pasted screenshot followed her
 * into #science-bench): leaving it keeps them there for coming back, and the box of the one opened shows its own.
 */
const stagedElsewhere = new Map<string, Staged[]>();
export function moveStaged(from: string, to: string): void {
  if (from === to) return;
  if (state.staged.length > 0) stagedElsewhere.set(from, state.staged);
  state.staged = stagedElsewhere.get(to) ?? [];
  stagedElsewhere.delete(to);
  renderStaged();
}

/** Sent files leave the box, wherever it is now (the conversation may have changed while they uploaded). */
export function unstage(files: readonly Staged[]): void {
  state.staged = state.staged.filter((f) => !files.includes(f));
  for (const [place, list] of stagedElsewhere) {
    const left = list.filter((f) => !files.includes(f));
    if (left.length > 0) stagedElsewhere.set(place, left);
    else stagedElsewhere.delete(place);
  }
  renderStaged();
}

/** The files waiting in the box of `place` (a view's hash): the open box's, or one left behind. */
export function stagedFor(place: string): Staged[] {
  return place === viewHash(state.view) ? [...state.staged] : [...(stagedElsewhere.get(place) ?? [])];
}

/** How many files wait in boxes, the open one's and ones left behind: lost if the page reloads. */
export function stagedCount(): number {
  let count = state.staged.length;
  for (const list of stagedElsewhere.values()) count += list.length;
  return count;
}

/** Browsers name every pasted image "image.png"; give each a distinct, dated name instead. */
export function pastedName(file: File, index: number): File {
  if (file.name && file.name !== "image.png" && file.name !== "image.jpeg") return file;
  const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return new File([file], `pasted-${stamp}${index > 0 ? `-${index + 1}` : ""}.${ext}`, { type: file.type });
}

// Safari's writing and autocorrection bubbles covered the right side of the phone composer, including Send
// (Ümit #15934, #15992). Keep both native overlays off; the keyboard's prediction bar and Agent Hub's dismissible
// local suggestion remain available.
dom.input.setAttribute("autocorrect", "off");

/** A cell's text on one line, its `|` escaped so it stays one Markdown cell. */
function cellText(cell: Element): string {
  return (cell.textContent ?? "").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
}

/** `table` as a Markdown table, its first row the header (as messages show it). */
function markdownTable(table: HTMLTableElement): string {
  return markdownRows(Array.from(table.rows).map((row) => Array.from(row.cells).map(cellText)));
}

/** Rows of cells as a Markdown table, the first row the header; shorter rows are filled with empty cells. */
function markdownRows(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: readonly string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  const [head = [], ...body] = rows;
  return [line(head), line(Array<string>(width).fill("---")), ...body.map(line)].join("\n");
}

const BLOCKS = new Set(["P", "DIV", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "SECTION", "ARTICLE", "HEADER", "FOOTER"]);

/**
 * Pasted HTML with a table as text, the tables as Markdown (Ümit #17989: a table copied from a message, a spreadsheet
 * or a page pasted as cells separated by invisible tabs). Read from the parsed HTML without putting it in the page.
 * Undefined when it has no table: the browser's own paste is fine then.
 */
function pastedWithTables(html: string): string | undefined {
  if (!/<table[\s>]/i.test(html)) return undefined;
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc.querySelector("table")) return undefined;
  const out: string[] = [];
  const walk = (node: Node, pre: boolean): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out.push(pre ? (node.textContent ?? "") : (node.textContent ?? "").replace(/\s+/g, " "));
      return;
    }
    if (!(node instanceof Element) || ["SCRIPT", "STYLE", "TEMPLATE"].includes(node.tagName)) return;
    if (node.tagName === "TABLE") return void out.push(`\n\n${markdownTable(node as HTMLTableElement)}\n\n`);
    if (node.tagName === "BR") return void out.push("\n");
    const block = BLOCKS.has(node.tagName) || node.tagName === "PRE";
    if (block) out.push("\n");
    for (const child of Array.from(node.childNodes)) walk(child, pre || node.tagName === "PRE");
    if (block) out.push("\n");
  };
  walk(doc.body, false);
  return out
    .join("")
    .split("\n")
    .map((line) => (line.startsWith("|") ? line : line.replace(/^ +| +$/g, "")))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Plain text whose runs of two or more tab-separated lines (the same number of tabs on each, not indentation) become
 * Markdown tables: what a copied table is on a clipboard without its HTML (Ümit #17997: Safari on the iPhone pastes
 * only the text into the message box). Undefined when it has no such run.
 */
function pastedTabTables(text: string): string | undefined {
  if (!text.includes("\t") || !text.includes("\n")) return undefined;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const tabs = (line: string) => line.split("\t").length - 1;
  const out: string[] = [];
  let changed = false;
  for (let i = 0; i < lines.length; ) {
    // A header row whose empty first cell was dropped has one tab fewer than the rows under it.
    const next = i + 1 < lines.length ? tabs(lines[i + 1] as string) : 0;
    const short = tabs(lines[i] as string) === next - 1 && next > 1;
    const count = short ? next : tabs(lines[i] as string);
    let end = i + 1;
    while (count > 0 && end < lines.length && tabs(lines[end] as string) === count) end++;
    const run = lines.slice(i, end);
    // Indented code starts most lines with a tab; a table's first cell starts at most the header row empty.
    if (run.length >= 2 && run.filter((line) => line.startsWith("\t")).length <= 1) {
      const rows = run.map((line) => line.split("\t").map((cell) => cell.trim().replace(/\|/g, "\\|")));
      if (short) rows[0]?.unshift("");
      // A blank line on each side, or Markdown would read the next line of text as another row.
      if (out.length > 0 && out.at(-1)?.trim() !== "") out.push("");
      out.push(markdownRows(rows));
      if (end < lines.length && (lines[end] as string).trim() !== "") out.push("");
      changed = true;
    } else out.push(...run);
    i = end;
  }
  return changed ? out.join("\n") : undefined;
}

// WebKit can interpret a copied "Name: message" as a custom URL. Prefer plain
// text and undo one layer of escaping only for prose addressed to a known name.
function addressedPaste(text: string): string | undefined {
  const prefix = /^([a-z][a-z0-9+.-]*):(?= |%20)/i.exec(text);
  if (!prefix || !state.participants.some((p) => p.id.toLowerCase() === prefix[1]!.toLowerCase())) return;
  if (text.startsWith(prefix[0] + " ")) return text;
  if (/\s/.test(text) || !/%20.*%(?:20|0a|0d)/i.test(text)) return;
  try {
    return decodeURIComponent(text);
  } catch {
    return;
  }
}

// Some iPhone keyboards insert a URL directly, without a readable paste event.
// Repair the actual insertion before other listeners save the draft.
dom.input.addEventListener("input", (event) => {
  if (event instanceof InputEvent && (event.isComposing || event.inputType.startsWith("delete") ||
      (event.inputType === "insertText" && event.data?.length === 1))) return;
  const box = dom.input;
  const before = box.value.slice(0, box.selectionEnd);
  const match = /(?:^|\s)([a-z][a-z0-9+.-]*:%20\S+)(?:\s*)$/i.exec(before);
  if (!match?.[1]) return;
  const original = match[1];
  const restored = addressedPaste(original);
  if (restored === undefined || restored === original) return;
  const start = before.lastIndexOf(original);
  box.setRangeText(restored, start, start + original.length, "preserve");
}, true);

// Ctrl/⌘+V of an image (a screenshot) or of copied files attaches them; text pastes as usual. When the clipboard holds
// text as well (copied from Notes, Mail or a web page, which also carry a picture of it), the text is what was meant:
// it pastes and nothing is attached (Ümit #12591: on the iPhone the text vanished and an image was attached instead).
// Copied tables paste as Markdown tables (pastedWithTables, else pastedTabTables), a copied file as that file.
dom.input.addEventListener("paste", (event) => {
  // The room and the thread: each thread has a draft of its own (send.ts placeNow).
  const place = () => `${viewHash(state.view)}/${openThread() ?? ""}`;
  if (pasteFileLink(event, dom.input, (file) => stageFiles([file], false), showError, place)) return;
  const data = event.clipboardData;
  const addressed = addressedPaste(data?.getData("text/plain") || data?.getData("text/uri-list")?.trim() || "");
  const withTables = pastedWithTables(data?.getData("text/html") ?? "") ??
    pastedTabTables(addressed ?? data?.getData("text/plain") ?? "") ?? addressed;
  if (withTables !== undefined) {
    event.preventDefault();
    insertText(dom.input, withTables);
    return;
  }
  const files = Array.from(data?.files ?? []);
  if (files.length === 0 || (data?.getData("text/plain") ?? "").trim() !== "") return;
  event.preventDefault();
  stageFiles(files.map(pastedName));
});

dom.attachBtn.addEventListener("click", () => dom.fileInput.click());
dom.fileInput.addEventListener("change", () => {
  if (dom.fileInput.files) stageFiles(Array.from(dom.fileInput.files));
  dom.fileInput.value = "";
});

// Drag and drop anywhere on the page.
let dragDepth = 0;

function hasFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes("Files") ?? false;
}

document.addEventListener("dragenter", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  dom.dropOverlay.hidden = false;
});
document.addEventListener("dragover", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
});
document.addEventListener("dragleave", (event) => {
  if (!hasFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dom.dropOverlay.hidden = true;
});
document.addEventListener("drop", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  dom.dropOverlay.hidden = true;
  if (event.dataTransfer) stageFiles(Array.from(event.dataTransfer.files));
});
