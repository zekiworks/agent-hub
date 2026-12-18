// ↻ beside a title box (Can #32051, Ümit #33544): the Hub's title model writes a title from what the box is about: a
// bug's description, a new thread's first message, or an existing thread's messages. Only where the Hub has a title
// model; the person can always type or dictate one instead.
import type { BoxTitleResponse, TitleFor } from "@agent-bus/protocol";
import { postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { state } from "./state";

/** What a title is written from: `text`, or the messages of thread `thread`; undefined when there is nothing yet. */
export interface TitleSource {
  conversationId: string;
  for: TitleFor;
  text?: string;
  thread?: number;
}

export function hasTitleModel(): boolean {
  return Object.values(state.boxes).includes("title");
}

/**
 * The ↻ button for `box`, or undefined where the Hub has no title model. `source` says what to write it from; `missing`
 * is what to ask for when there is nothing yet ("Write the description first"). The title fills the box; `note` says
 * what happened when none came, and the box keeps what it had.
 */
export function titleButton(
  box: HTMLInputElement | HTMLTextAreaElement,
  note: HTMLElement,
  source: () => TitleSource | undefined,
  missing: string,
  done?: (title: string) => void
): HTMLButtonElement | undefined {
  if (!hasTitleModel()) return undefined;
  const button = h("button", "msg-action-btn title-generate") as HTMLButtonElement;
  button.type = "button";
  button.title = "Write a title";
  button.setAttribute("aria-label", button.title);
  setIcon(button, "refresh");
  button.addEventListener("click", () => void suggestTitle(box, note, button, source, missing, done));
  return button;
}

/** Asks the Hub's title model and fills `box`, unless the box or its source changed meanwhile; whether a title came. */
export async function suggestTitle(
  box: HTMLInputElement | HTMLTextAreaElement,
  note: HTMLElement,
  button: HTMLButtonElement | undefined,
  source: () => TitleSource | undefined,
  missing: string,
  done?: (title: string) => void
): Promise<boolean> {
  const from = source();
  if (!from || (from.thread === undefined && !from.text?.trim())) {
    note.textContent = missing;
    return false;
  }
  if (button) button.disabled = true;
  note.textContent = "Writing a title…";
  // An answer for what has changed since (a title typed meanwhile, another choice in the form) is not used (Codex #33560).
  const typed = box.value;
  const asked = JSON.stringify(from);
  try {
    const { title } = await postJson<BoxTitleResponse>("/api/titles", { from: state.me, ...from });
    if (box.value !== typed || JSON.stringify(source()) !== asked) {
      note.textContent = "";
      return false;
    }
    box.value = title;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    note.textContent = "";
    done?.(title);
    return true;
  } catch (error) {
    note.textContent = `No title came: ${errorText(error)}. Type one.`;
    box.focus();
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

/** `box` with its ↻ (if any) on one line. */
export function titleRow(box: HTMLElement, button: HTMLButtonElement | undefined): HTMLElement {
  const row = h("div", "title-row");
  row.append(box, ...(button ? [button] : []));
  return row;
}
