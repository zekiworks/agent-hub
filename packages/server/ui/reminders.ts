// @system's reminders (Can #24370): under its "remind> ⏰ …" answer, the person who asked gets ✕ Cancel while it
// waits, and everyone sees when it was sent or cancelled; under "@system my reminders", ✕ on each. A cancel changes
// the answer for everyone (the Hub sends it again); a list's line is struck here once cancelled.
import { REMIND_SYSTEM_SOURCE, SYSTEM_AGENT_ID, type Message, type ReminderCancelResponse, type ReminderNoticeData } from "@agent-bus/protocol";
import { postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { state } from "./state";

/** Reminders cancelled from a list on this page. */
const cancelled = new Set<number>();

const SAID: Record<string, string> = {
  sent: "Sent",
  cancelled: "Cancelled",
  skipped: "Not sent: its conversation or people were gone",
};

function cancelButton(id: number, label: string, title: string, note: HTMLElement, done: () => void): HTMLButtonElement {
  const button = h("button", "btn inbox-btn reminder-cancel", label);
  button.type = "button";
  button.title = title;
  button.addEventListener("click", () => {
    button.disabled = true;
    postJson<ReminderCancelResponse>(`/api/reminders/${id}/cancel`, { from: state.me }).then(
      () => {
        cancelled.add(id);
        done();
      },
      (error) => {
        button.disabled = false;
        note.textContent = `Not cancelled: ${errorText(error)}`;
      }
    );
  });
  return button;
}

/** The row under a `remind>` answer: ✕ Cancel (its asker, while it waits), what became of it, or a list's ✕ each. */
export function reminderRow(message: Message): HTMLElement | undefined {
  const notice = message.ext?.[REMIND_SYSTEM_SOURCE];
  if (!notice || message.from !== SYSTEM_AGENT_ID || message.deletedAt) return undefined;
  const data = notice.data as ReminderNoticeData;
  const mine = (notice.allowed[state.me] ?? []).includes("cancel");
  const row = h("div", "inbox-actions reminder-actions");
  const note = h("span", "inbox-note");
  if (notice.state === "list") {
    if (!mine) return undefined;
    row.classList.add("reminder-list");
    for (const item of data.reminders ?? []) {
      if (cancelled.has(item.id)) {
        row.append(h("span", "inbox-note reminder-gone", `Cancelled: ${item.line}`));
        continue;
      }
      row.append(cancelButton(item.id, `✕ ${item.line.split(" → ")[0]}`, `Cancel: ${item.line}`, note, () => row.replaceWith(reminderRow(message) ?? h("span"))));
    }
  } else if (notice.state === "pending") {
    if (!mine || data.id === undefined) return undefined;
    // The Hub sends the changed answer; until it is drawn again, say so here.
    row.append(cancelButton(data.id, "✕ Cancel", "Cancel this reminder: nobody is pinged", note, () => (note.textContent = "Cancelled")));
  } else {
    const said = SAID[notice.state];
    if (!said) return undefined;
    note.textContent = said;
  }
  row.append(note);
  return row;
}
