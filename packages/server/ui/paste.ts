// Paste beside 🎤 in the New bug form on a phone (Ümit #44162): holding a finger in a box until the iPhone offers its own
// Paste was hard. One tap fills in both the title and the description from a text of several lines.
import { insertText } from "./file-link";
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

/** Puts `text` in place of `from`–`to`, or of what is selected, as if typed there: Undo takes it back (Codex #44234). */
function put(field: HTMLTextAreaElement, text: string, from = field.selectionStart, to = field.selectionEnd): void {
  const had = document.activeElement;
  field.focus({ preventScroll: true });
  field.setSelectionRange(from, to);
  insertText(field, text);
  // No keyboard comes up for a box that had none.
  if (had === field) return;
  field.blur();
  if (had instanceof HTMLElement) had.focus({ preventScroll: true });
}

/** Puts `text` after what is there, a blank line between. */
function addAfter(field: HTMLTextAreaElement, text: string): void {
  const before = field.value;
  if (!before.trim()) return put(field, text, 0, before.length);
  put(field, `${before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n"}${text}`, before.length, before.length);
}

/**
 * `pasted` through the button of `into`, one of the two boxes. Nothing written there goes, and nothing pasted is cut:
 * what does not fit the title is in the description. Gives what there is to say about it.
 */
function take(pasted: string, into: HTMLTextAreaElement, title: HTMLTextAreaElement, description: HTMLTextAreaElement): string {
  const whole = pasted.replace(/\r\n?/g, "\n");
  const text = whole.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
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
    put(title, line, 0, title.value.length);
    addAfter(description, more.join("\n").replace(/^(?:[^\S\n]*\n)+/, ""));
    return "";
  }
  if (into === description) {
    put(description, whole);
    return "";
  }
  // Within a title its spaces count: "green " before "blue" (Codex #44234).
  const line = untitled ? titleOf(text) || text.trim() : whole.replace(/^\n+|\n+$/g, "").replace(/\s*\n\s*/g, " ");
  const kept = untitled ? 0 : title.value.length - (title.selectionEnd - title.selectionStart);
  if (kept + line.length > title.maxLength) {
    addAfter(description, text);
    return "Too long for the title: it is in the description.";
  }
  if (untitled) put(title, line, 0, title.value.length);
  else put(title, line);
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
