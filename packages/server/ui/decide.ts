// ✓ Approve and ✕ Deny under a message in which an agent asks me for a yes (Ümit #49552: such a message took her to its
// paragraph in the room, where nothing could be pressed). They open my answer right there, "Approved." or "Not approved",
// to read, change and send: what such a message asks is only guessed from its words, and it can ask two things at once
// (Codex #49709). An approval filed as a task says what it is for and takes one tap (inbox.ts).
import type { Message } from "@agent-bus/protocol";
import { asksForYes, mentionedIds, requestCheck } from "@agent-bus/protocol";
import { postJson } from "./api";
import { dictated } from "./dictate";
import { errorText } from "./format";
import { h } from "./html";
import { state } from "./state";
import { mentionNodes, mentionsMe } from "./text";

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** I answered it: a reply to it, or later in its thread a message of mine that names it or its writer. */
function answered(message: Message): boolean {
  return (state.caches.get(message.conversationId)?.messages ?? []).some(
    (m) =>
      m.from === state.me &&
      m.seq > message.seq &&
      !m.deletedAt &&
      (m.quote?.seq === message.seq ||
        (m.threadId === message.threadId && (m.text.includes(`#${message.seq}`) || m.quote?.from === message.from || mentionedIds(m.text).includes(message.from))))
  );
}

/** An agent's message of the last week that asks me for a yes I have not given or refused yet. */
export function waitsForMyYes(message: Message): boolean {
  if (!state.me || message.fromKind !== "agent" || message.systemSource || message.task || message.deletedAt || message.forwarded) return false;
  if (Date.now() - message.createdAt > WEEK_MS) return false;
  const toMe = mentionsMe(message.text) || message.quote?.from === state.me || state.conversations.get(message.conversationId)?.kind === "dm";
  return toMe && asksForYes(message.text, state.me) && !answered(message);
}

/** Messages my answer to is on its way or sent: one answer each, from the room and the Inbox together (Codex #49739). */
const answering = new Set<number>();

/** Everything to press or write in for `seq`, wherever it is drawn: off while its answer is on its way, on again if that failed. */
function lock(seq: number, on: boolean): void {
  if (on) answering.add(seq);
  else answering.delete(seq);
  const drawn = [rows.get(seq), ...document.querySelectorAll<HTMLElement>(`.msg-decide[data-decide="${seq}"]`)];
  for (const row of drawn) row?.querySelector("fieldset")?.toggleAttribute("disabled", on);
}

/**
 * What the agents who check requests say of this one, under it for everyone who reads it (Ümit #50046): "@codex is
 * checking this request", then "Review approved by @codex". A person's own approval is said elsewhere (Codex #50053).
 */
export function checkLines(message: Message): HTMLElement | undefined {
  const check = message.deletedAt ? undefined : requestCheck(message);
  if (!check) return undefined;
  const box = h("div", "msg-check");
  const line = (kind: string, mark: string, what: string, rest = "", seq?: number): void => {
    const p = h("p", `msg-check-line msg-check-${kind}`);
    p.append(h("strong", "", mark ? `${mark} ${what}` : what));
    if (rest) p.append(`: ${rest}`);
    if (seq !== undefined) p.append(" ", ...mentionNodes(`#${seq}`));
    box.append(p);
  };
  for (const r of check.reviews) {
    if (r.verdict === "approved") line("approved", "✓", `Review approved by @${r.by}`, r.text, r.seq);
    else if (r.verdict === "changes") line("changes", "✕", `@${r.by} says: changes needed`, r.text, r.seq);
    else line("said", "", `@${r.by} answered without a verdict`, r.text, r.seq);
  }
  if (check.reviews.length === 0) {
    if (check.asked) line("asked", "⏳", `@${check.asked} is checking this request`);
    else line("changes", "⚠", "Not reviewed", `${check.checkers.filter((id) => id !== message.from).map((id) => `@${id}`).join(" or ") || "another agent"} is not in this conversation`);
  }
  return box;
}

/** The two buttons; either opens my answer to `message`, which is still to be sent. `after`: it is. */
export function decideButtons(message: Message, after: () => void = () => {}): HTMLElement {
  const row = h("div", "msg-decide");
  row.dataset.decide = String(message.seq);
  const box = h("fieldset", "msg-decide-box");
  box.disabled = answering.has(message.seq);
  const note = h("span", "inbox-note");
  note.setAttribute("role", "status");
  const button = (label: string, title: string, kind: string, run: () => void): HTMLButtonElement => {
    const b = h("button", `btn inbox-btn ${kind}`, label);
    b.type = "button";
    b.title = title;
    b.addEventListener("click", run);
    return b;
  };
  const opens = (label: string, kind: string, text: string): HTMLButtonElement => {
    const opener = button(label, `Write "${text}" to @${message.from}; you can change it before you send it`, kind, () => {
      const form = h("form", "inbox-reason");
      const input = h("input");
      input.type = "text";
      input.value = text;
      const answer = h("label", "inbox-reason-label", `Your answer to @${message.from}`);
      const send = button("Send", "Send this answer", "btn-primary", () => {});
      send.type = "submit";
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const written = input.value.trim();
        if (!written || answering.has(message.seq)) return;
        lock(message.seq, true);
        note.textContent = "Sending…";
        postJson("/api/messages", { from: state.me, replyToSeq: message.seq, text: written }).then(
          () => {
            row.replaceChildren(note);
            note.textContent = `Sent to @${message.from} ✓`;
            after();
          },
          (error: unknown) => {
            note.textContent = `Not sent: ${errorText(error)}`;
            lock(message.seq, false);
          }
        );
      });
      const cancel = button("Cancel", "Send nothing", "", () => {
        form.remove();
        note.textContent = "";
        approve.hidden = deny.hidden = false;
        opener.focus();
      });
      answer.append(dictated(input));
      form.append(answer, send, cancel);
      approve.hidden = deny.hidden = true;
      box.prepend(form);
      input.focus();
      input.setSelectionRange(text.length, text.length);
    });
    return opener;
  };
  const approve = opens("✓ Approve…", "btn-primary", "Approved.");
  const deny = opens("✕ Deny…", "", "Not approved: ");
  box.append(approve, deny);
  row.append(box, note);
  return row;
}

/** The same under the message in its room, kept while it waits: a redraw of the room does not take an answer being written. */
export function roomDecide(message: Message): HTMLElement | undefined {
  if (!waitsForMyYes(message)) {
    rows.delete(message.seq);
    answering.delete(message.seq);
    return undefined;
  }
  const row = rows.get(message.seq) ?? decideButtons(message);
  rows.set(message.seq, row);
  return row;
}
const rows = new Map<number, HTMLElement>();

/** A message of mine came: what it answers no longer asks. */
export function yesGiven(mine: Message): void {
  if (mine.from !== state.me) return;
  const messages = state.caches.get(mine.conversationId)?.messages ?? [];
  for (const row of document.querySelectorAll<HTMLElement>("#message-list .msg-decide[data-decide]")) {
    const asked = messages.find((m) => String(m.seq) === row.dataset.decide);
    if (asked && !waitsForMyYes(asked)) row.remove();
  }
}
