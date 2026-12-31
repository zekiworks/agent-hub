// ✓ Approve and ✕ Deny under a message in which an agent asks me for a yes (Ümit #49552: such a message took her to its
// paragraph in the room, where nothing could be pressed). They open my answer right there, "Approved." or "Not approved",
// to read, change and send: what such a message asks is only guessed from its words, and it can ask two things at once
// (Codex #49709). An approval filed as a task says what it is for and takes one tap (inbox.ts).
import type { Message } from "@agent-bus/protocol";
import { asksForYes, isPlainDecision, looseDecision, mentionedIds, requestCheck, SYSTEM_AGENT_ID } from "@agent-bus/protocol";
import { postJson } from "./api";
import { dictated } from "./dictate";
import { errorText } from "./format";
import { h } from "./html";
import { state } from "./state";
import { mentionNodes, mentionsMe } from "./text";

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** An agent's message that asks me for a yes, answered or not. */
function asksMe(message: Message): boolean {
  if (!state.me || message.fromKind !== "agent" || message.systemSource || message.task || message.deletedAt || message.forwarded) return false;
  const toMe = mentionsMe(message.text) || message.quote?.from === state.me || state.conversations.get(message.conversationId)?.kind === "dm";
  return toMe && asksForYes(message.text, state.me);
}

/** A thread's first message carries no `threadId`: it is its own number. */
const threadOf = (message: Message): number => message.threadId ?? message.seq;

/**
 * I answered it: a reply to it, or later in its thread a message of mine that names it or its writer. A bare "Approved."
 * that quotes another message answers that one only (Can #50207: it hid the next question).
 */
function answered(message: Message): boolean {
  const messages = state.caches.get(message.conversationId)?.messages ?? [];
  return messages.some(
    (m) =>
      m.from === state.me &&
      m.seq > message.seq &&
      !m.deletedAt &&
      (m.quote?.seq === message.seq ||
        (threadOf(m) === threadOf(message) &&
          (m.text.includes(`#${message.seq}`) ||
            ((m.quote?.from === message.from || mentionedIds(m.text).includes(message.from)) && !(m.quote && isPlainDecision(m.text))))))
  );
}

const SOON_MS = 2 * 60 * 60_000;

/**
 * What I wrote into the room, not as a reply, that reads as my answer to `message`: a yes or a no, soon after, right
 * below it (Can #50207: his "yes" 21 seconds later was not taken for one). With other people's or agents' messages in
 * between it may be for those (Codex #50223), unless it begins with the name of the agent that asked.
 */
function looseAnswer(message: Message): Message | undefined {
  const messages = state.caches.get(message.conversationId)?.messages ?? [];
  return messages.find((m) => {
    if (m.from !== state.me || m.seq < message.seq || m.createdAt - message.createdAt >= SOON_MS || m.quote || m.deletedAt) return false;
    const answer = looseDecision(m.text);
    if (!answer || (answer.to !== undefined && answer.to !== message.from)) return false;
    const above = messages.findLast((o) => o.seq < m.seq && !o.deletedAt && !o.systemSource && o.from !== SYSTEM_AGENT_ID && (answer.to ? o.from === answer.to : o.from !== state.me));
    return above?.seq === message.seq;
  });
}

/** An agent's message of the last week that asks me for a yes I have not given or refused yet. */
export function waitsForMyYes(message: Message): boolean {
  return Date.now() - message.createdAt <= WEEK_MS && asksMe(message) && !answered(message);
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

/**
 * With a yes or a no of mine that was no reply, `row` says so instead of asking again, for as long as that is there;
 * "Answer again" brings the buttons back. In the room only: whatever I write there clears its messages from my Inbox.
 */
function drawLoose(row: HTMLElement, message: Message): void {
  // Not while I am writing an answer there.
  if (row.querySelector("form")) return;
  const mine = looseAnswer(message);
  const key = mine && `${mine.seq} ${mine.text}`;
  const shown = key === row.dataset.again ? undefined : key;
  if (shown === row.dataset.loose) return;
  row.querySelector(".msg-decide-loose")?.remove();
  const box = row.querySelector<HTMLElement>(".msg-decide-box")!;
  box.hidden = shown !== undefined;
  if (!mine || shown === undefined) return void delete row.dataset.loose;
  row.dataset.loose = shown;
  const line = h("span", "msg-decide-loose inbox-note");
  const words = mine.text.trim().split("\n")[0]!;
  const again = h("button", "btn inbox-btn", "Answer again");
  again.type = "button";
  again.title = `Answer @${message.from}'s question with a reply`;
  again.addEventListener("click", () => {
    row.dataset.again = shown;
    drawLoose(row, message);
    box.querySelector("button")?.focus();
  });
  line.append(`You wrote “${words.length > 60 ? `${words.slice(0, 59)}…` : words}” `, ...mentionNodes(`#${mine.seq}`), " ", again);
  row.prepend(line);
}

/** The same under the message in its room, kept while it waits: a redraw of the room does not take an answer being written. */
export function roomDecide(message: Message): HTMLElement | undefined {
  if (!waitsForMyYes(message)) {
    rows.delete(message.seq);
    answering.delete(message.seq);
    return undefined;
  }
  const row = rows.get(message.seq) ?? decideButtons(message);
  drawLoose(row, message);
  rows.set(message.seq, row);
  return row;
}
const rows = new Map<number, HTMLElement>();

/** A message of mine came, or changed: what it answers no longer asks. */
export function yesGiven(mine: Message): void {
  if (mine.from !== state.me) return;
  const messages = state.caches.get(mine.conversationId)?.messages ?? [];
  for (const row of document.querySelectorAll<HTMLElement>("#message-list .msg-decide[data-decide]")) {
    const asked = messages.find((m) => String(m.seq) === row.dataset.decide);
    if (asked && !waitsForMyYes(asked)) row.remove();
    else if (asked) drawLoose(row, asked);
  }
}
