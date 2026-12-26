// "Show this to zeki": agents in a call only hear, so one picture of my camera or screen goes into the call's thread for
// those listening, after I have seen it (Ümit #42990).
import { postJson } from "./api";
import { still } from "./cameras";
import { errorText } from "./format";
import { h } from "./html";
import { uploadFile } from "./send";
import { participantDisplayName, state } from "./state";

const named = (ids: readonly string[]): string => ids.map(participantDisplayName).join(", ").replace(/, ([^,]*)$/, " and $1");

/** The button for it in the call's line, for the `agents` listening to the call that is written in `thread` of `room`. */
export function showPictureButton(agents: readonly string[], room: string, thread: number): HTMLButtonElement {
  const button = h("button", "link-btn", `Show this to ${named(agents)}`);
  button.type = "button";
  button.addEventListener("click", () => {
    if (asking) return;
    asking = true;
    void showPicture(agents, room, thread).catch(() => (asking = false));
  });
  return button;
}

/** One at a time: the button is drawn anew with the call's line, so it cannot keep that itself. */
let asking = false;

async function showPicture(agents: readonly string[], room: string, thread: number): Promise<void> {
  const taken = await still();
  const dialog = h("dialog", "dialog ask-dialog show-picture");
  const note = h("p", "bug-note");
  note.setAttribute("role", "alert");
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => dialog.close());
  const actions = h("div", "dialog-actions");
  const form = h("form");
  form.append(h("h2", "", `Show this to ${named(agents)}`));
  let address = "";
  if (!taken) {
    note.textContent = "There is no picture yet. Try again in a moment.";
    actions.append(cancel);
    form.append(note, actions);
  } else {
    // What is seen here is the very file that is sent (Codex #42997).
    const picture = h("img");
    address = URL.createObjectURL(taken.file);
    picture.src = address;
    picture.alt = taken.of === "screen" ? "Your screen, as it is sent" : "Your camera's picture, as it is sent";
    const question = h("input");
    question.type = "text";
    question.placeholder = "Ask about it here, or by voice";
    question.setAttribute("aria-label", "Your question about it");
    const send = h("button", "btn btn-primary", "Send to the call thread");
    send.type = "submit";
    actions.append(cancel, send);
    form.append(picture, h("p", "dialog-hint", "Everyone in the room can see it there."), question, note, actions);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (send.disabled) return;
      send.disabled = true;
      send.textContent = "Sending…";
      note.textContent = "";
      try {
        const { id } = await uploadFile(taken.file);
        // Cancelled meanwhile.
        if (!dialog.open) return;
        await postJson("/api/messages", {
          from: state.me,
          replyToSeq: thread,
          expectedConversationId: room,
          expectedThreadRoot: thread,
          text: `${agents.map((agent) => `@${agent}`).join(" ")} ${question.value.trim() || `This is what my ${taken.of} shows now.`}`,
          fileIds: [id],
        });
        dialog.close();
      } catch (error) {
        note.textContent = errorText(error);
        send.disabled = false;
        send.textContent = "Send to the call thread";
      }
    });
  }
  dialog.append(form);
  dialog.addEventListener("close", () => {
    if (address) URL.revokeObjectURL(address);
    dialog.remove();
    asking = false;
  });
  document.body.append(dialog);
  dialog.showModal();
}
