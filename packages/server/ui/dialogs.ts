// "Close window" at the bottom of every dialog (Can, 15 Nov), besides ✕ and Esc. Dialogs drawn once get it here;
// those drawn afresh each time they open (settings.ts, convmenu.ts) add it in their render. A settings window's says
// "Save" (Ümit #28000): its choices are saved as they are made, and Save also applies text typed but not yet set.
import { dom } from "./dom";
import { h } from "./html";
import { dictated } from "./dictate";
import { titleButton, titleRow, type TitleSource } from "./titles";

/**
 * The row at the bottom of `dialog`: "Close window", or with `save` a "Save" that runs it first and closes only when
 * it returns true (false: something was not saved, and the window says what).
 */
export function closeWindowButton(dialog: HTMLDialogElement, save?: () => Promise<boolean> | boolean): HTMLDivElement {
  const row = h("div", "dialog-actions close-window-row");
  const button = h("button", save ? "btn btn-primary close-window" : "btn close-window", save ? "Save" : "Close window");
  button.type = "button";
  button.addEventListener("click", async () => {
    if (save) {
      button.disabled = true;
      const saved = await save();
      button.disabled = false;
      if (!saved) return;
    }
    dialog.close();
  });
  row.append(button);
  return row;
}

// A <select>'s own picker left open while the app goes to the background (a screenshot, switching apps) left Ümit's
// iPhone Home Screen app frozen on return, in New room's "Part of a project" list (#18825). Leaving the page drops the
// focus, which closes the picker; the choice made so far stays.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && document.activeElement instanceof HTMLSelectElement) document.activeElement.blur();
});

/**
 * Asks for one line of text in the page's own dialog, not the browser's prompt() (which some phones' Home Screen apps
 * lack, and which looks like the browser rather than Agent Hub): the text, or null when cancelled.
 */
export function askText(heading: string, hint: string, initial = "", action = "Save", title?: () => TitleSource): Promise<string | null> {
  const dialog = h("dialog", "dialog ask-dialog");
  const form = h("form");
  form.method = "dialog";
  const input = h("input");
  input.type = "text";
  input.value = initial;
  input.autocomplete = "off";
  input.maxLength = 80;
  const label = h("label", "", hint);
  // A title's ↻ (Ümit #33544): the Hub's title model writes one from what it names.
  const note = h("p", "bug-note");
  const generate = title ? titleButton(input, note, title, "Nothing to write a title from yet.") : undefined;
  label.append(titleRow(dictated(input), generate));
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  const ok = h("button", "btn btn-primary", action);
  ok.type = "submit";
  const actions = h("div", "dialog-actions");
  actions.append(cancel, ok);
  form.append(h("h2", "", heading), label, ...(generate ? [note] : []), actions);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    let answer: string | null = null;
    form.addEventListener("submit", () => (answer = input.value));
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    dialog.showModal();
    input.focus();
    input.select();
  });
}

/**
 * Asks which of `choices` to take, in the page's own dialog as askText asks (confirm() has only OK and Cancel): the
 * choice, or null when cancelled; `chosen` is called in the press itself, for what a browser allows only there. Cancel has the focus, so an Enter meant for the box chooses nothing.
 */
export function askChoice(heading: string, lines: readonly string[], choices: readonly string[], chosen?: (choice: string) => void): Promise<string | null> {
  const dialog = h("dialog", "dialog ask-dialog");
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => dialog.close());
  let answer: string | null = null;
  const buttons = choices.map((choice, i) => {
    const button = h("button", i === 0 ? "btn btn-primary" : "btn", choice);
    button.type = "button";
    button.addEventListener("click", () => {
      answer = choice;
      dialog.close();
      chosen?.(choice);
    });
    return button;
  });
  const actions = h("div", "dialog-actions");
  actions.append(cancel, ...buttons);
  dialog.append(h("h2", "", heading), ...lines.map((line) => h("p", "", line)), actions);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    dialog.showModal();
    cancel.focus();
  });
}

for (const dialog of [dom.statsDialog, dom.profileDialog]) dialog.append(closeWindowButton(dialog));

// The image viewer closes on any click already; the button says so where people look for it.
const lightboxClose = h("button", "link-btn", "Close window");
lightboxClose.type = "button";
dom.lightboxDownload.after(lightboxClose);

// New group's Cancel already closes it: it gets the same name.
dom.groupCancel.textContent = "Close window";
