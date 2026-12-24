// Editing and deleting one's own messages (Ümit #10890): ✎ and 🗑 among a message's actions, the edit box or the
// "Delete it?" question inside the message; 🗑 on an agent's message too (Can #36411). The list is redrawn whenever
// anything arrives, so what is being edited (and the text typed so far) lives here, not in the page, and the redrawn
// message gets it back.
import { SYSTEM_AGENT_ID, isSpokenLine, type EditMessageRequest, type Message } from "@agent-bus/protocol";
import { postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { mentionsIn } from "./mentions";
import { renderMessages } from "./render";
import { outsidersToAdd } from "./send";
import { state } from "./state";
import { dictated } from "./dictate";

/** The edit box as tall as its text, within reason (the CSS caps it). */
function autosize(box: HTMLTextAreaElement): void {
  box.style.height = "auto";
  box.style.height = `${box.scrollHeight + 2}px`;
}

/**
 * The message being edited, the text so far and the caret; or the one whose deletion is being asked. `redraw` draws the
 * place it was asked in, the room or a bug's page (Ümit #39533), and says which: only there it shows. `form` is its box
 * as drawn, put into each redraw until it has something else to say, so its 🎤 goes on recording (Codex #39581).
 */
let editing: { seq: number; redraw: () => void; text: string; caret: number; error?: string; busy?: boolean; form?: HTMLElement; back?: () => void } | undefined;
let deleting: { seq: number; redraw: () => void; error?: string; busy?: boolean } | undefined;

/** Starts one of the two, ending what was asked before, here or in the other place. */
function begin(next: { editing?: typeof editing; deleting?: typeof deleting }, redraw: () => void): void {
  const before = (editing ?? deleting)?.redraw;
  editing = next.editing;
  deleting = next.deleting;
  if (before && before !== redraw) before();
  redraw();
}

/** Edits `message` in the place `redraw` draws, the box starting with `text`. */
export function startEditing(message: Message, redraw: () => void, text = message.text): void {
  begin({ editing: { seq: message.seq, redraw, text, caret: text.length } }, redraw);
}

/** Whether message `seq` is being edited in the place `redraw` draws. */
export function isEditing(seq: number, redraw: () => void): boolean {
  return editing?.seq === seq && editing.redraw === redraw;
}

/**
 * One of mine that can change: not deleted, and not a task (those are withdrawn), except a bug, whose message is its
 * description and deleting it deletes the bug, as on its page (Can #31589, Ümit #36114).
 */
export function changeable(message: Message): boolean {
  return message.from === state.me && (!message.task || message.task.type === "bug") && !message.deletedAt;
}

/**
 * An agent's message in a conversation I am in, which I may delete as my own, by the bus's rule (Can #36411: "Move and
 * delete makes sense; edit requires more justification"): not @system's notices, not an agent's task (an approval, a
 * task or a bug), not deleted.
 */
function agentMessageInMyRoom(message: Message): boolean {
  return message.from !== SYSTEM_AGENT_ID && agentsInMyRoom(message);
}

function agentsInMyRoom(message: Message): boolean {
  return message.fromKind === "agent" && !message.task && !message.deletedAt && inMyRoom(message);
}

/** Whether `message` is in a conversation I am in (any, for @all). */
export function inMyRoom(message: Message): boolean {
  const conv = state.me ? state.conversations.get(message.conversationId) : undefined;
  return !!conv && (conv.kind === "all" || conv.members.includes(state.me));
}

/**
 * ✎ and 🗑 for my own messages; 🗑 alone for an agent's in a conversation I am in (Can #36411), and for what @system
 * wrote down of a voice call there (Can #40096). They act where the
 * message is drawn: `redraw` draws that place again.
 */
export function changeButtons(message: Message, redraw: () => void = renderMessages): HTMLButtonElement[] {
  const mine = changeable(message);
  if (!mine && !agentMessageInMyRoom(message) && !(isSpokenLine(message) && agentsInMyRoom(message))) return [];
  const remove = h("button", "msg-action-btn msg-delete-btn");
  setIcon(remove, "trash");
  remove.type = "button";
  remove.title = mine ? "Delete this message" : `Delete @${message.from}'s message`;
  remove.setAttribute("aria-label", mine ? `Delete message #${message.seq}` : `Delete @${message.from}'s message #${message.seq}`);
  remove.addEventListener("click", () => begin({ deleting: { seq: message.seq, redraw } }, redraw));
  if (!mine) return [remove];
  const edit = h("button", "msg-action-btn msg-edit-btn");
  setIcon(edit, "pencil");
  edit.type = "button";
  edit.title = "Edit this message";
  edit.setAttribute("aria-label", `Edit message #${message.seq}`);
  edit.addEventListener("click", () => startEditing(message, redraw));
  return [edit, remove];
}

/** Agents that already have it keep the version they got: said where it matters. */
function agentsNote(message: Message): string {
  const got = message.receipts.filter((r) => r.deliveredAt !== null).length;
  return got === 0 ? "" : `${got === 1 ? "The agent that already received it keeps" : `The ${got} agents that already received it keep`} the original.`;
}

/** The edit box in place of the text, while `message` is being edited in the place `redraw` draws. */
export function editBox(message: Message, redraw: () => void = renderMessages): HTMLElement | undefined {
  if (!isEditing(message.seq, redraw) || !editing) return undefined;
  const now = editing;
  if (now.form && now.back) {
    queueMicrotask(now.back);
    return now.form;
  }
  const form = h("form", "msg-edit");
  const box = h("textarea", "msg-edit-input");
  box.value = now.text;
  box.rows = 2;
  box.setAttribute("aria-label", `Edit message #${message.seq}`);
  box.addEventListener("input", () => {
    now.text = box.value;
    now.caret = box.selectionStart;
    autosize(box);
  });
  box.addEventListener("keyup", () => (now.caret = box.selectionStart));
  // Its @/# menu (Can #41243) takes ↑ ↓ Enter Tab Escape first.
  mentionsIn(box, form);
  box.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  const save = h("button", "btn btn-primary", now.busy ? "Saving…" : "Save");
  save.type = "submit";
  save.disabled = !!now.busy;
  const cancelBtn = h("button", "btn", "Cancel");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", cancel);
  const row = h("div", "msg-edit-actions");
  const note = agentsNote(message);
  const unwoken = !message.task && message.receipts.some((r) => r.deliveredAt !== null && !message.wake?.includes(r.to));
  row.append(h("span", "msg-edit-hint", `Ctrl/⌘+Enter saves, Esc cancels.${note ? ` ${note}${unwoken ? " One it did not wake gets the new text if you @mention it now." : ""}` : ""}`), cancelBtn, save);
  form.append(dictated(box));
  if (now.error) form.append(h("p", "msg-edit-error", now.error));
  form.append(row);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (now.busy) return;
    const text = now.text.trim();
    if (text === message.text) return cancel();
    const request: EditMessageRequest = { from: state.me, text };
    const add = outsidersToAdd(text, state.conversations.get(message.conversationId), "save", message.text);
    if (add.length > 0) request.addMentioned = add;
    now.busy = true;
    now.error = undefined;
    now.form = undefined;
    redraw();
    try {
      await postJson(`/api/messages/${message.seq}/edit`, request);
      // The bus's "changed" frame brings the message as it is now.
      if (editing === now) editing = undefined;
    } catch (error) {
      now.busy = false;
      now.form = undefined;
      now.error = `Not saved: ${errorText(error)}`;
    }
    redraw();
  });
  // Back in the box after each redraw, the caret where it was.
  now.back = () => {
    if (!box.isConnected) return;
    autosize(box);
    box.focus();
    box.setSelectionRange(now.caret, now.caret);
  };
  now.form = form;
  queueMicrotask(now.back);
  return form;
}

/** "Delete this message?" under it, while asked in the place `redraw` draws. */
export function deleteQuestion(message: Message, redraw: () => void = renderMessages): HTMLElement | undefined {
  if (deleting?.seq !== message.seq || deleting.redraw !== redraw) return undefined;
  const now = deleting;
  const box = h("div", "msg-delete-ask");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", `Delete message #${message.seq}?`);
  const note = agentsNote(message);
  // An agent's message deleted by me shows so to everyone (Can #36411): the question says it.
  const question =
    message.task?.type === "bug"
      ? `Delete bug #${message.seq}? Its message is deleted; the replies stay.`
      : message.from === state.me
        ? "Delete this message?"
        : `Delete @${message.from}'s message? It will show as deleted by you.`;
  box.append(h("span", "msg-delete-text", `${question}${note ? ` ${note}` : ""}`));
  const yes = h("button", "btn btn-danger", now.busy ? "Deleting…" : "Delete");
  yes.type = "button";
  yes.disabled = !!now.busy;
  const no = h("button", "btn", "Cancel");
  no.type = "button";
  no.addEventListener("click", () => {
    deleting = undefined;
    redraw();
  });
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    deleting = undefined;
    redraw();
  });
  yes.addEventListener("click", async () => {
    now.busy = true;
    now.error = undefined;
    redraw();
    try {
      await postJson(`/api/messages/${message.seq}/delete`, { from: state.me });
      if (deleting === now) deleting = undefined;
    } catch (error) {
      now.busy = false;
      now.error = `Not deleted: ${errorText(error)}`;
    }
    redraw();
  });
  box.append(no, yes);
  if (now.error) box.append(h("p", "msg-edit-error", now.error));
  queueMicrotask(() => {
    if (box.isConnected && !now.busy) no.focus();
  });
  return box;
}

function cancel(): void {
  const redraw = editing?.redraw;
  editing = undefined;
  redraw?.();
}
