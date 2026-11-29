// The website's keyboard shortcuts in one window (Can #19297): ⌘/Ctrl+? opens it, as does ? outside a text field and
// Tools → Keyboard shortcuts. On a Mac, ⌘? may open the system's Help menu first, so Ctrl+/ works there too.
// Kept in step with the handlers it lists (send.ts, suggest.ts, mentions.ts, edit.ts, voice.ts, threads.ts, pane.ts,
// attachments.ts, hoveractions.ts).
import { closeWindowButton } from "./dialogs";
import { dom } from "./dom";
import { h } from "./html";

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = MAC ? "⌘" : "Ctrl";

const GROUPS: Array<[string, Array<[string, string]>]> = [
  [
    "Writing",
    [
      ["Enter", "Send"],
      ["Shift+Enter", "New line"],
      ["↑ / ↓ on the first line", "Go through what you sent here, to send again or change"],
      ["@", "Mention someone; ↑ ↓ choose, Enter or Tab inserts, Esc closes"],
      ["Tab", "Take the typing suggestion"],
      ["→ or Ctrl+→", "Take the suggestion one word at a time"],
      ["Esc", "Drop the suggestion; cancel a reply"],
      [`${MOD}+V`, "Paste a screenshot or files as attachments"],
    ],
  ],
  [
    "Editing your message",
    [
      [`${MOD}+Enter`, "Save the edit"],
      ["Esc", "Cancel the edit"],
    ],
  ],
  [
    "Voice",
    [
      [
        MAC ? "Option+Space (hold)" : "Ctrl+Space (hold)",
        `Talk; let go to send. A short press starts a recording that Send (or the keys again) sends${MAC ? ". Ctrl+Space and ⌘Space work too where the Mac does not keep them for itself" : ". Alt+Space works too"}`,
      ],
      ["Esc", "Delete the recording (or stop the microphone opening)"],
    ],
  ],
  [
    "Reading",
    [
      ["Esc", "Step out of the selected message; leave an open thread; hide the Workspace; close a menu or window"],
      ["Option/Alt (hold)", "Keep a message's buttons away, to read or click what is under them"],
      ["← / →", "Previous / next picture in a picture viewer"],
      [`${MOD}+click a file`, "Download it instead of opening it"],
    ],
  ],
  [
    "Workspace",
    [
      ["← / → on its tabs", "Previous / next tab (Home, End: first, last)"],
      ["Delete on a tab", "Close that tab"],
      ["← / → on its edge", "Make it wider or narrower (Home: default)"],
    ],
  ],
  [
    "This list",
    [[`${MOD}+? or Ctrl+/`, "Show these shortcuts (also ? outside a text field)"]],
  ],
];

let open: HTMLDialogElement | undefined;

export function showShortcuts(): void {
  if (open) return;
  const dialog = h("dialog", "dialog shortcuts-dialog");
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const head = h("div", "group-head");
  head.append(h("h2", undefined, "Keyboard shortcuts"), close);
  dialog.append(head);
  for (const [title, rows] of GROUPS) {
    dialog.append(h("h3", "shortcuts-group", title));
    const table = h("table", "shortcuts-table");
    for (const [keys, what] of rows) {
      const tr = h("tr");
      const k = h("td", "shortcuts-keys");
      k.append(h("kbd", undefined, keys));
      tr.append(k, h("td", undefined, what));
      table.append(tr);
    }
    dialog.append(table);
  }
  dialog.append(closeWindowButton(dialog));
  dialog.addEventListener("close", () => {
    dialog.remove();
    open = undefined;
  });
  document.body.append(dialog);
  open = dialog;
  dialog.showModal();
}

document.addEventListener("keydown", (event) => {
  const inField = !!(event.target as Element | null)?.closest("input, textarea, select, [contenteditable]");
  const modQuestion = (event.metaKey || event.ctrlKey) && (event.key === "?" || (event.key === "/" && event.shiftKey));
  const ctrlSlash = event.ctrlKey && !event.metaKey && event.key === "/";
  const bare = !inField && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === "?";
  if (!modQuestion && !ctrlSlash && !bare) return;
  event.preventDefault();
  showShortcuts();
});

dom.shortcutsBtn.addEventListener("click", () => showShortcuts());
