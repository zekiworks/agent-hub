// The window that chooses an agent's voice: from its menu, and from the call window beside those that listen.
import { AGENT_VOICES, agentVoice, type AgentVoice, type Participant } from "@agent-bus/protocol";
import { postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { speech } from "./speak";
import { participantDisplayName } from "./state";

/** The voice the agent's messages are read aloud in, for everyone, heard before it is chosen (Ümit #42770). */
export function chooseVoice(agent: Participant): void {
  const dialog = h("dialog", "dialog ask-dialog");
  const select = h("select");
  for (const voice of AGENT_VOICES) {
    const [kind, step] = voice.split("-");
    const option = h("option", "", `${kind === "male" ? "Male" : "Female"} ${step}${step === "1" ? " (lowest)" : step === "4" ? " (highest)" : ""}`);
    option.value = voice;
    select.append(option);
  }
  select.value = agentVoice(agent.id, agent.settings.voice);
  const label = h("label", "", `Everyone hears @${agent.id} in this voice, in calls and when a message is read aloud.`);
  label.append(select);
  const note = h("p", "bug-note");
  const audio = new Audio();
  let heard: string | undefined;
  const release = (): void => {
    audio.pause();
    if (heard) URL.revokeObjectURL(heard);
    heard = undefined;
  };
  const listen = h("button", "btn", "Listen");
  listen.type = "button";
  listen.addEventListener("click", async () => {
    listen.disabled = true;
    note.textContent = "";
    try {
      const url = await speech(`Hello, I am ${participantDisplayName(agent.id)}. The build is green.`, select.value as AgentVoice);
      release();
      heard = url;
      if (!dialog.open) return release();
      audio.src = url;
      await audio.play();
    } catch (error) {
      note.textContent = errorText(error);
    }
    listen.disabled = false;
  });
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => dialog.close());
  const save = h("button", "btn btn-primary", "Save");
  save.type = "button";
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await postJson(`/api/participants/${encodeURIComponent(agent.id)}/voice`, { value: select.value });
      dialog.close();
    } catch (error) {
      note.textContent = errorText(error);
      save.disabled = false;
    }
  });
  const actions = h("div", "dialog-actions");
  actions.append(cancel, listen, save);
  dialog.append(h("h2", "", `Voice of @${agent.id}`), label, note, actions);
  dialog.addEventListener("close", () => {
    release();
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
}
