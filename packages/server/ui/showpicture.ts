// "Show this to zeki": agents in a call only hear, so one picture of my camera or screen goes into the call's thread for
// those listening, after I have seen it (Ümit #42990).
import type { MyCall } from "@agent-bus/protocol";
import { postJson } from "./api";
import { still } from "./cameras";
import { errorText } from "./format";
import { h } from "./html";
import { uploadFile } from "./send";
import { participantDisplayName, state } from "./state";

const named = (ids: readonly string[]): string => ids.map(participantDisplayName).join(", ").replace(/, ([^,]*)$/, " and $1");

/** What is being shown, from the press on, one at a time: for those `agents` in that call only. */
interface Showing {
  call: string;
  room: string;
  thread: number;
  agents: readonly string[];
  /** One of them listens no more, or the call is over: it is not sent any more, whoever comes back (Codex #43019). */
  over?: true;
  /** Says so in its window. */
  tell?: () => void;
}
let current: Showing | undefined;

/** The button for it in the line of the call `at`, while agents listen to it. */
export function showPictureButton(at: MyCall): HTMLButtonElement | undefined {
  const { id: call, room, thread, listening: agents } = at;
  if (!room || thread === undefined || !agents?.length) return undefined;
  const button = h("button", "link-btn", `Show this to ${named(agents)}`);
  button.type = "button";
  button.addEventListener("click", () => {
    if (current) return;
    const mine: Showing = { call, room: room.id, thread, agents };
    current = mine;
    void showPicture(mine).catch(() => (current = undefined));
  });
  return button;
}

/** My call is now `at`. */
export function pictureCall(at: MyCall | undefined): void {
  if (!current || current.over) return;
  if (at?.id === current.call && at.thread === current.thread && current.agents.every((agent) => at.listening?.includes(agent))) return;
  current.over = true;
  current.tell?.();
}

async function showPicture(mine: Showing): Promise<void> {
  const { agents, room, thread } = mine;
  const taken = await still();
  if (mine.over) return void (current = undefined);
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
    mine.tell = () => {
      send.disabled = true;
      send.textContent = "Send to the call thread";
      note.textContent = `${named(agents)} ${agents.length === 1 ? "no longer listens" : "no longer all listen"}, so this picture is not sent.`;
    };
    form.append(picture, h("p", "dialog-hint", "Everyone in the room can see it there."), question, note, actions);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (send.disabled || mine.over) return;
      send.disabled = true;
      send.textContent = "Sending…";
      note.textContent = "";
      try {
        const { id } = await uploadFile(taken.file);
        // Cancelled, or for nobody, meanwhile.
        if (!dialog.open || mine.over) return;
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
        if (mine.over) return;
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
    current = undefined;
  });
  document.body.append(dialog);
  dialog.showModal();
}
