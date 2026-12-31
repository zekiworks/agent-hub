// ✓ Approve and ✕ Deny under a message in which an agent asks me for a yes (Ümit #49552: such a message took her to its
// paragraph in the room, where nothing could be pressed). They open my answer right there, "Approved." or "Not approved",
// to read, change and send: what such a message asks is only guessed from its words, and it can ask two things at once
// (Codex #49709). An approval filed as a task says what it is for and takes one tap (inbox.ts).
import type { Message } from "@agent-bus/protocol";
import { mentionedIds } from "@agent-bus/protocol";
import { postJson } from "./api";
import { dictated } from "./dictate";
import { errorText } from "./format";
import { h } from "./html";
import { state } from "./state";
import { mentionsMe } from "./text";

const WEEK_MS = 7 * 24 * 60 * 60_000;
const YES = "(?:yes|OK|okay|approval|go-ahead|permission|decision)";
/** How agents ask for a yes, in English and Turkish. */
const ASKS = new RegExp(
  [
    `\\b(?:may|shall|should|can) (?:I|we)\\b[^.!?\\n]{0,240}\\?`,
    `\\b(?:needs?|wait(?:s|ing)? (?:for|on)|until|pending|without|after|with) (?:an? |the |any |your |(?<whose>@[\\w-]+)(?:['’]s)? )?${YES}\\b(?! (?:as|to #|in #))(?: (?:from|by|of) (?<from>@[\\w-]+))?`,
    `\\bapproval (?:is )?(?:needed|required|pending)\\b`,
    `\\bplease approve\\b`,
    `\\b(?:do you approve|OK (?:to|with|for))\\b[^.!?\\n]{0,240}\\?`,
    `\\bonay(?:ın|ını|ınız|ınızı)?\\b[^.\\n]{0,40}(?:bekl|gerek|lazım|ver)`,
    `\\bonaylıyor mu`,
  ].join("|"),
  "gi"
);
/** Whom a sentence or a line speaks to: the names it starts with. "@codex's check" speaks of someone. */
const SPEAKS_TO = /^[\s*_>-]*((?:@(?:\{[^}\n]*\}|[\w-]+)(?!['’\w-])[\s,:*]*(?:and |ve )?)+)/;

/** `text` asks `me` for a yes, in its own words (not in a quote or in code), in a sentence that is not for somebody else. */
export function asksForYes(text: string, me: string): boolean {
  const own = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ").replace(/^>.*$/gm, " ");
  for (const { index, groups } of own.matchAll(ASKS)) {
    // "I wait for @codex's go-ahead" asks codex; "May I send it to @codex?" asks me.
    const giver = groups?.whose ?? groups?.from;
    if (giver && !mentionedIds(giver).includes(me)) continue;
    const line = own.slice(own.lastIndexOf("\n", index - 1) + 1);
    const before = own.slice(0, index).split(/[.!?:]\s+|\n/).at(-1)!.length;
    const names = SPEAKS_TO.exec(own.slice(index - before)) ?? SPEAKS_TO.exec(line);
    if (!names || mentionedIds(names[1]!).includes(me)) return true;
  }
  return false;
}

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
