// Grading review notices (Can #23788, #23790), so the decision models can be measured and later chosen or fine-tuned:
// on each "review>" notice the room's people get ✓ (right to flag) and ✕ (no review needed), as on Inbox cards; on a
// message that got no notice, "Should have been reviewed" among its More (⋯) buttons, in rooms with Review set up.
// One answer per person and message, changed with the other button and taken back with the same one; the review
// extension keeps them beside the models' decisions (GET/POST /api/conversations/:id/review/labels). Nothing is posted
// and nobody is woken.
import { isCheckNotice, SYSTEM_AGENT_ID, type Message, type ReviewLabel, type ReviewLabelsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { icon } from "./icons";
import { renderMessages } from "./render";
import { state } from "./state";

interface Room {
  /** Review is set up: the room's new messages are put to its models. */
  set: boolean;
  /** My labels, by the number of the message they grade. */
  labels: Map<number, ReviewLabel>;
}

/** Per conversation; undefined while its labels load. */
const rooms = new Map<string, Room | undefined>();
/** The messages each loaded page shows a notice for. */
const flaggedIn = new WeakMap<readonly Message[], Set<number>>();

function labelsPath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/review/labels`;
}

function remember(conversationId: string, res: ReviewLabelsResponse): Room {
  const room = { set: res.set, labels: new Map(res.labels.map((l) => [l.seq, l.label])) };
  rooms.set(conversationId, room);
  return room;
}

/** My labels in a room, project or group DM of mine on a Hub with a review extension; loaded (then redrawn) once. */
function roomOf(conversationId: string): Room | undefined {
  if (!state.humans.includes(state.me) || !Object.values(state.boxes).includes("review")) return undefined;
  const conv = state.conversations.get(conversationId);
  if (!conv || conv.kind === "dm" || conv.kind === "all" || !conv.members.includes(state.me)) return undefined;
  if (!rooms.has(conversationId)) {
    rooms.set(conversationId, undefined);
    api<ReviewLabelsResponse>(labelsPath(conversationId)).then(
      (res) => {
        remember(conversationId, res);
        renderMessages();
      },
      // Asked again at the next drawing.
      () => rooms.delete(conversationId)
    );
  }
  return rooms.get(conversationId);
}

/** The room's Review settings changed: whether it is set up is asked again. */
export function forgetReviewLabels(conversationId: string): void {
  rooms.delete(conversationId);
}

async function saveLabel(conversationId: string, seq: number, label: ReviewLabel | null): Promise<Room> {
  return remember(conversationId, await postJson<ReviewLabelsResponse>(labelsPath(conversationId), { from: state.me, seq, label }));
}

/** ✓ / ✕ under a review notice, for the message it is about; "Saved for training" once answered. */
export function noticeRating(message: Message): HTMLElement | undefined {
  const seq = message.quote?.seq;
  // One that moved to another room is no longer this room's to judge (Ümit #40716).
  if (message.from !== SYSTEM_AGENT_ID || message.systemSource !== "review" || seq === undefined || message.quote?.moved === "room" || message.deletedAt || isCheckNotice(message.text)) return undefined;
  let room = roomOf(message.conversationId);
  if (!room) return undefined;
  const row = h("div", "inbox-actions needs-actions review-rating");
  const note = h("span", "inbox-note");
  const choices: Array<[ReviewLabel, HTMLButtonElement]> = [];
  const draw = () => {
    const mine = room!.labels.get(seq);
    for (const [value, button] of choices) {
      button.classList.toggle("on", mine === value);
      button.setAttribute("aria-pressed", String(mine === value));
    }
    note.textContent = mine ? "Saved for training" : "";
  };
  const choice = (mark: string, value: ReviewLabel, className: string, title: string) => {
    const button = h("button", `btn inbox-btn ${className}`, mark);
    button.type = "button";
    button.title = `${title}; click again to take it back`;
    button.setAttribute("aria-label", `${title}: message #${seq}`);
    button.addEventListener("click", () => {
      for (const [, b] of choices) b.disabled = true;
      saveLabel(message.conversationId, seq, room!.labels.get(seq) === value ? null : value)
        .then((saved) => {
          room = saved;
          draw();
        })
        .catch((error) => {
          note.textContent = `Not saved: ${errorText(error)}`;
        })
        .finally(() => {
          for (const [, b] of choices) b.disabled = false;
        });
    });
    choices.push([value, button]);
    row.append(button);
  };
  choice("✓", "review", "needs-rating-needed", "Right to flag: it needed a review");
  choice("✕", "no", "needs-rating-not-needed", "No review needed");
  row.append(note);
  draw();
  return row;
}

/** Whether the room's loaded messages show a review notice for `message`. */
function flagged(message: Message): boolean {
  const messages = state.caches.get(message.conversationId)?.messages;
  if (!messages) return false;
  let seqs = flaggedIn.get(messages);
  if (!seqs) {
    seqs = new Set(messages.flatMap((m) => (m.from === SYSTEM_AGENT_ID && m.systemSource === "review" && m.quote ? [m.quote.seq] : [])));
    flaggedIn.set(messages, seqs);
  }
  return seqs.has(message.seq);
}

/** A message I may mark, or have marked, "Should have been reviewed": someone's, with no notice, where Review is set up. */
function missable(message: Message): ReviewLabel | null | undefined {
  if (message.from === SYSTEM_AGENT_ID || message.deletedAt || flagged(message)) return undefined;
  const room = roomOf(message.conversationId);
  const mine = room?.labels.get(message.seq) ?? null;
  return room && (room.set || mine) ? mine : undefined;
}

/** "Should have been reviewed" among the message's More (⋯) buttons; a click again takes it back. */
export function missedReviewButton(message: Message): HTMLButtonElement | undefined {
  const mine = missable(message);
  if (mine === undefined) return undefined;
  const on = mine === "review";
  const button = h("button", `msg-action-btn msg-review-missed-btn${on ? " on" : ""}`);
  button.append(icon("flag", on));
  button.type = "button";
  button.title = on ? "Marked: should have been reviewed (saved for training); click to take it back" : "Should have been reviewed: it needed a review but got no notice";
  button.setAttribute("aria-label", on ? `Take back "should have been reviewed" on message #${message.seq}` : `Message #${message.seq} should have been reviewed`);
  button.setAttribute("aria-pressed", String(on));
  button.addEventListener("click", () => {
    button.disabled = true;
    saveLabel(message.conversationId, message.seq, on ? null : "review").then(() => renderMessages(), (error) => {
      button.disabled = false;
      button.title = `Not saved: ${errorText(error)}`;
    });
  });
  return button;
}

/** Under a message I marked: says so plainly, as the notices' "Saved for training". */
export function missedReviewNote(message: Message): HTMLElement | undefined {
  return missable(message) === "review" ? h("div", "inbox-note review-missed-note", "Should have been reviewed: saved for training") : undefined;
}
