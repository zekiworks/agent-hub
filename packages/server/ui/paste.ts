// Paste beside 🎤 in the New bug form on a phone (Ümit #44162): holding a finger in a box until the iPhone offers its own
// Paste was hard. One tap fills in both the title and the description from a text of several lines.
import { h, tapOnTouchEnd } from "./html";
import { setIcon } from "./icons";
import { TOUCH } from "./send";

/** The first line of a text as a title: without a heading's "#", a list's dash or "Title:". */
const titleOf = (line: string): string =>
  line
    .trim()
    .replace(/^(?:(?:#+|[-–—*•])\s+)*/, "")
    .replace(/^(\*\*)?title(?::\1|\1:)\s*/i, "")
    .trim();

const changed = (field: HTMLTextAreaElement): void => void field.dispatchEvent(new Event("input", { bubbles: true }));

/** Puts `text` where the cursor is, in place of what is selected. */
function insert(field: HTMLTextAreaElement, text: string): void {
  field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
  changed(field);
}

/** Puts `text` after what is there, a blank line between. */
function addAfter(field: HTMLTextAreaElement, text: string): void {
  const before = field.value;
  field.value = before.trim() ? `${before}${before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n"}${text}` : text;
  changed(field);
}

/**
 * `pasted` through the button of `into`, one of the two boxes. Nothing written there goes, and nothing pasted is cut:
 * what does not fit the title is in the description. Gives what there is to say about it.
 */
function take(pasted: string, into: HTMLTextAreaElement, title: HTMLTextAreaElement, description: HTMLTextAreaElement): string {
  const text = pasted.replace(/\r\n?/g, "\n").replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
  if (!text) return "There is no text to paste.";
  // Dictation or the title model writes into one of them.
  if (title.readOnly || title.disabled || description.readOnly) return "Something is still being written here. Paste again after it.";
  const [first = "", ...more] = text.split("\n");
  const untitled = !title.value.trim();
  if (untitled && more.length > 0) {
    const line = titleOf(first);
    if (!line || line.length > title.maxLength) {
      addAfter(description, text);
      return line ? "The first line is too long for a title: all of it is in the description." : "";
    }
    title.value = line;
    changed(title);
    addAfter(description, more.join("\n").replace(/^(?:[^\S\n]*\n)+/, ""));
    return "";
  }
  if (into === description) {
    insert(description, pasted.replace(/\r\n?/g, "\n"));
    return "";
  }
  const line = (untitled && titleOf(text)) || text.replace(/\s+/g, " ").trim();
  const kept = untitled ? 0 : title.value.length - (title.selectionEnd - title.selectionStart);
  if (kept + line.length > title.maxLength) {
    addAfter(description, text);
    return "Too long for the title: it is in the description.";
  }
  if (untitled) title.value = "";
  insert(title, line);
  return "";
}

/** Adds Paste beside the 🎤 of `title` and of `description` (dictate.ts), where the browser lets a page read the clipboard. */
export function pasteButtons(title: HTMLTextAreaElement, description: HTMLTextAreaElement): void {
  if (!TOUCH.matches || typeof navigator.clipboard?.readText !== "function") return;
  let asked = 0;
  for (const field of [title, description]) {
    const note = field.parentElement!.querySelector<HTMLElement>(".dictate-note")!;
    const button = h("button", "dictate-btn paste-btn");
    button.type = "button";
    setIcon(button, "clipboard-paste");
    button.title = "Paste";
    button.setAttribute("aria-label", button.title);
    let said = "";
    const say = (what: string): void => void (note.textContent = said = what);
    field.addEventListener("input", () => {
      if (said && note.textContent === said) say("");
    });
    tapOnTouchEnd(button);
    button.addEventListener("click", () => {
      const mine = ++asked;
      // First of all: an iPhone lets a page read only inside the tap, and asks with a "Paste" of its own.
      const reading = navigator.clipboard.readText();
      if (said) say("");
      reading.then(
        (text) => {
          // Pressed again meanwhile, or the bug is on its way.
          if (mine === asked && button.isConnected && !button.closest("[inert]")) say(take(text, field, title, description));
        },
        () => {
          if (mine === asked) say("Nothing was pasted. Try Paste again.");
        }
      );
    });
    field.parentElement!.append(button);
  }
}
