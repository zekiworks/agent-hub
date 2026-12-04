// Forwarding a message (Can #12470, #12471): ↪ in its actions opens a dialog that picks a person, an agent or a
// conversation and takes an optional note; the bus answers with a reply that mentions them where they can read it, or a
// copy in a DM or the conversation (POST /api/messages/:seq/forward). The copy shows as a box (renderForwarded); under
// the message, its readers see where it went (renderForwards).
import type { Conversation, FileRef, ForwardedMessage, ForwardResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import { postJson } from "./api";
import { renderFile } from "./attachments";
import { dom, PHONE } from "./dom";
import { errorText, fullFormat } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { renderMarkdown } from "./markdown";
import { mentionCandidates } from "./mentions";
import { conversationAddress, conversationTitle, participantDisplayName, state } from "./state";
import { mentionNodes, refLink, shownMessage } from "./text";
import { noteAttention } from "./attention";
import { dictated } from "./dictate";

/**
 * At most this many choices are listed; the search narrows them. Rooms, projects and groups come first and the list is
 * long enough for all of them: with people and agents first and 50 shown, a Hub of 40 participants hid nearly every
 * room (Ümit #23822).
 */
const MAX_CHOICES = 150;

/**
 * A place a message can be forwarded to: `to` is what the bus takes ("can", "#room", "@{a,b}"). `here` marks the
 * message's own conversation, which takes it only as a new thread (Ümit #23843).
 */
interface Choice {
  to: string;
  label: string;
  hint: string;
  here?: true;
}

/** The address I write to `conv` with, if I can write there: #all, my rooms and projects (or open ones), my groups. */
function writableAddress(conv: Conversation): string | undefined {
  if (conv.archived || conv.preview) return undefined;
  if (conv.kind === "all") return "#all";
  const member = conv.members.includes(state.me);
  if (conv.kind === "project") return member || conv.visibility === "open" ? conversationAddress(conv) : undefined;
  if (conv.kind !== "group" || !member) return undefined;
  const others = conv.members.filter((id) => id !== state.me);
  return `@{${[...(conv.parentName ? [`@@${conv.parentName}`] : []), ...others].join(",")}}`;
}

/**
 * The conversations I can write to, the message's own first (as a new thread there: Ümit #23843 moved a message into a
 * new thread of its room), then newest first; then people and agents (the @ autocomplete's, without @all).
 */
function choices(message: Message): Choice[] {
  const people = mentionCandidates()
    .filter((c) => c.id !== "all")
    // A renamed agent by its name too ("Trainer (@ml-train)"), as everywhere else on the page.
    .map((c) => {
      const name = participantDisplayName(c.id);
      return { to: c.id, label: name === c.id ? c.label : `${name} (@${c.id})`, hint: c.hint };
    });
  const places = Array.from(state.conversations.values())
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .flatMap((c): Choice[] => {
      const to = writableAddress(c);
      if (!to) return [];
      const title = conversationTitle(c);
      if (c.id === message.conversationId) return [{ to, label: title, hint: "this room", here: true }];
      // The address under a name ("Model Research", "@@model-research"); a bare address says what it is.
      return [{ to, label: title, hint: title !== to ? to : c.kind === "project" && !c.room ? "project" : "room" }];
    });
  // Its own room after the other places: with nothing picked, Forward goes to the first one in the list, and a copy
  // in the room it came from is never what that means.
  return [...places.filter((c) => !c.here), ...places.filter((c) => c.here), ...people];
}

/** The open dialog's message (or one of its files, sent alone), choices, the highlighted one and the picked ones. */
let current: { message: Message; file?: FileRef; all: Choice[]; shown: Choice[]; index: number; picked: Choice[] } | undefined;

/** The address a new message takes for `choice`: people and agents by @id, places as they are. */
function messageAddress(choice: Choice): string {
  return /^[#@]/.test(choice.to) ? choice.to : `@${choice.to}`;
}

/** A room, project, group or #all, not a person or agent: only there can the copy start a thread of its own. */
function isPlace(choice: Choice): boolean {
  return /^[#@]/.test(choice.to);
}

/**
 * Forwards `message`, or with `file` sends just that attachment as a new message to the chosen place, with the note as
 * its text (Ümit #20484: a message with two videos could only be forwarded whole, text and all).
 */
function openForward(message: Message, file?: FileRef): void {
  if (!state.me) return;
  const all = choices(message);
  current = { message, file, all, shown: all.slice(0, MAX_CHOICES), index: 0, picked: [] };
  const dialog = dom.forwardDialog;
  // Nothing written inside the boxes (Ümit #23845, #23912): each has its name above it. Off as far as the browser
  // allows: the phone's own word suggestions crowded the list (Ümit #23912).
  const search = h("input", "forward-search");
  search.type = "search";
  search.setAttribute("aria-label", file ? "Send to" : "Forward to");
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-controls", "forward-choices");
  search.setAttribute("aria-expanded", "true");
  search.autocomplete = "off";
  search.setAttribute("autocorrect", "off");
  search.autocapitalize = "off";
  search.spellcheck = false;
  const toRow = h("label", "forward-thread", "To");
  toRow.append(search);
  const list = h("ul", "forward-choices");
  list.id = "forward-choices";
  list.setAttribute("role", "listbox");
  const note = h("textarea", "forward-note");
  note.rows = 2;
  const noteRow = h("label", "forward-thread", "Note");
  noteRow.append(dictated(note));
  const error = h("div", "composer-error");
  error.hidden = true;
  error.setAttribute("role", "alert");
  // Forwarded into a room, the copy can start a thread there with a name (Ümit #23822: "forward it to a room and put
  // it under a new thread"; #23845: say plainly that it is the new thread's name, nothing written inside the box).
  // Offered only while every target is a place: a person's copy lands in a DM. Never required (Ümit #23912).
  const threadTitle = h("input", "forward-thread-title");
  threadTitle.type = "text";
  threadTitle.autocomplete = "off";
  threadTitle.maxLength = 80;
  const threadRow = h("label", "forward-thread", "New thread name");
  // With its own 🎤, like New thread's title (Ümit #23827).
  threadRow.append(dictated(threadTitle));
  threadTitle.addEventListener("input", () => {
    if (threadTitle.value.trim()) error.hidden = true;
  });
  // ✕ at the top right closes, as in New thread (Ümit #23822: no Cancel button).
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const send = h("button", "btn btn-primary", file ? "Send" : "Forward");
  send.type = "button";
  const actions = h("div", "dialog-actions");
  actions.append(send);
  // A copy without a note is previewed by the copy's text.
  const text = (message.text || message.forwarded?.text || "").replace(/\s+/g, " ").trim();
  const preview = file ? file.name : text || [...message.files, ...(message.forwarded?.files ?? [])].map((f) => f.name).join(", ");
  // Several at once (Ümit #20899): a tap picks or unpicks; the picked wait as chips above the box.
  const pickedRow = h("div", "member-picked forward-picked");
  const head = h("div", "group-head");
  head.append(h("h2", "", file ? `Send ${file.name}` : `Forward #${message.seq}`), close);
  dialog.replaceChildren(
    head,
    h("p", "dialog-hint forward-preview", file ? `From #${message.seq} @${message.from}: ${file.name}` : `@${message.from}: ${preview.length > 120 ? `${preview.slice(0, 119)}…` : preview || "(no text)"}`),
    pickedRow,
    toRow,
    list,
    noteRow,
    threadRow,
    error,
    actions
  );

  const isPicked = (choice: Choice) => current?.picked.some((c) => c.to === choice.to) ?? false;
  const toggle = (choice: Choice): void => {
    if (!current) return;
    current.picked = isPicked(choice) ? current.picked.filter((c) => c.to !== choice.to) : [...current.picked, choice];
  };
  /** Who it goes to: the picked ones; with none picked, the highlighted one, as before. */
  const targets = (): Choice[] => {
    if (!current) return [];
    const highlighted = current.shown[current.index];
    return current.picked.length > 0 ? [...current.picked] : highlighted ? [highlighted] : [];
  };
  const draw = (): void => {
    if (!current) return;
    const { shown, index, picked } = current;
    const going = targets();
    threadRow.hidden = going.length === 0 || !going.every(isPlace);
    pickedRow.replaceChildren(
      ...picked.map((choice) => {
        const chip = h("span", "member-chip", choice.label);
        const x = h("button", "member-remove", "✕");
        x.type = "button";
        x.title = `Not to ${choice.label}`;
        x.addEventListener("click", () => {
          toggle(choice);
          draw();
        });
        chip.append(x);
        return chip;
      })
    );
    pickedRow.hidden = picked.length === 0;
    send.textContent = `${file ? "Send" : "Forward"}${picked.length > 1 ? ` to ${picked.length}` : ""}`;
    if (shown.length === 0) {
      list.replaceChildren(h("li", "forward-empty", "Nobody and nothing by that name."));
      search.removeAttribute("aria-activedescendant");
      return;
    }
    list.replaceChildren(
      ...shown.map((choice, i) => {
        const on = isPicked(choice);
        const li = h("li", `forward-choice${i === index ? " selected" : ""}${on ? " picked" : ""}`);
        li.id = `forward-choice-${i}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(on));
        li.append(h("span", "forward-label", `${on ? "✓ " : ""}${choice.label}`), h("span", "forward-hint", choice.hint));
        li.addEventListener("click", () => {
          if (current) current.index = i;
          toggle(choice);
          draw();
        });
        return li;
      })
    );
    search.setAttribute("aria-activedescendant", `forward-choice-${index}`);
    list.children[index]?.scrollIntoView({ block: "nearest" });
  };

  // One forward at a time: Enter in the search or the note while one is on its way must not send it again
  // (codex-ui #12869: a disabled button did not stop the keys).
  let forwarding = false;
  const forward = async (): Promise<void> => {
    if (forwarding || !current) return;
    const going = targets();
    if (going.length === 0) {
      error.textContent = "Pick a person, an agent or a conversation.";
      error.hidden = false;
      search.focus();
      return;
    }
    const titled = threadRow.hidden ? "" : threadTitle.value.trim();
    forwarding = true;
    send.disabled = true;
    error.hidden = true;
    const done: string[] = [];
    try {
      for (const picked of going) {
        if (current.file) {
          const to = messageAddress(picked);
          const sent = await postJson<PostMessageResponse>("/api/messages", { from: state.me, to, text: note.value.trim(), fileIds: [current.file.id] });
          done.push(to);
          current.picked = current.picked.filter((c) => c.to !== picked.to);
          // A person's title makes the copy a thread at once, as New thread does.
          if (titled) await postJson(`/api/messages/${sent.message.seq}/title`, { from: state.me, title: titled });
        } else {
          const res = await postJson<ForwardResponse>(`/api/messages/${current.message.seq}/forward`, {
            from: state.me,
            to: picked.to,
            note: note.value.trim(),
            ...(titled ? { threadTitle: titled } : {}),
          });
          done.push(res.to);
          // Sent ones leave the list, so a retry after an error does not send them twice.
          current.picked = current.picked.filter((c) => c.to !== picked.to);
        }
      }
      const { message: sent, file: sentFile } = current;
      const where = `${done.join(", ")}${titled ? ` as the thread "${titled}"` : ""}`;
      dialog.close();
      if (sentFile) showForwarded(`Sent ${sentFile.name} to ${where}`, -1);
      else {
        noteAttention(sent.seq, "forwarded");
        showForwarded(`Forwarded to ${where}`, sent.seq);
      }
    } catch (err) {
      error.textContent = `${done.length > 0 ? `Sent to ${done.join(", ")}; ` : ""}${errorText(err)}`;
      error.hidden = false;
      send.disabled = false;
      draw();
    } finally {
      forwarding = false;
    }
  };

  search.addEventListener("input", () => {
    if (!current) return;
    const q = search.value.trim().toLowerCase().replace(/^[@#]+/, "");
    current.shown = current.all
      .filter((c) => !q || c.to.toLowerCase().includes(q) || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q))
      .slice(0, MAX_CHOICES);
    current.index = 0;
    draw();
  });
  search.addEventListener("keydown", (event) => {
    if (!current || event.isComposing) return;
    const n = current.shown.length;
    if (event.key === "ArrowDown" && n > 0) current.index = (current.index + 1) % n;
    else if (event.key === "ArrowUp" && n > 0) current.index = (current.index - 1 + n) % n;
    else if (event.key === "Enter") {
      // Enter picks the highlighted one while a name is typed; on an empty box it sends to those picked.
      const highlighted = current.shown[current.index];
      if (search.value.trim() && highlighted) {
        toggle(highlighted);
        search.value = "";
        current.shown = current.all.slice(0, MAX_CHOICES);
        current.index = 0;
      } else void forward();
    } else return;
    event.preventDefault();
    draw();
  });
  // Enter forwards from the note and the thread title too; Shift+Enter is a new line in the note.
  for (const box of [note, threadTitle]) {
    box.addEventListener("keydown", (event) => {
      if (!(event instanceof KeyboardEvent) || event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      void forward();
    });
  }
  send.addEventListener("click", () => void forward());
  draw();
  dialog.showModal();
  // Phones: no keyboard over the list until the person taps the search (they mostly pick from the list).
  if (!PHONE.matches) search.focus();
}

dom.forwardDialog.addEventListener("close", () => {
  current = undefined;
  dom.forwardDialog.replaceChildren();
});

/**
 * "Forwarded to @b", briefly, read out by screen readers. When the forwarded message is on screen, its own new
 * "Forwarded to @b by @me" line says it, so the notice is for screen readers only: shown on top of the list it covered a
 * date line or a message (demo review D2–D4). Otherwise it shows at the top of the message list, else the default place.
 */
function showForwarded(text: string, seq: number): void {
  document.querySelector(".forward-toast")?.remove();
  const toast = h("div", "forward-toast", text);
  toast.setAttribute("role", "status");
  const shown = shownMessage(seq)?.getBoundingClientRect();
  const list = dom.messageScroll.getBoundingClientRect();
  if (shown && shown.bottom > list.top && shown.top < list.bottom) toast.classList.add("visually-hidden");
  else if (list.height > 0) Object.assign(toast.style, { top: `${Math.round(list.top + 12)}px`, bottom: "auto" });
  document.body.append(toast);
  setTimeout(() => toast.remove(), 2500);
}

/** ↪ in a message's actions: forward it. */
export function forwardButton(message: Message): HTMLButtonElement {
  const button = h("button", "msg-action-btn msg-forward-btn");
  setIcon(button, "forward");
  button.type = "button";
  button.title = "Forward it to a person, an agent or a conversation";
  button.setAttribute("aria-label", `Forward message #${message.seq}`);
  button.addEventListener("click", () => openForward(message));
  return button;
}

/** Beside one attachment: send just that file to a person, an agent or a conversation (Ümit #20484). */
export function sendFileButton(file: FileRef, message: Message): HTMLButtonElement {
  const button = h("button", "file-send-btn");
  setIcon(button, "forward");
  button.type = "button";
  button.title = `Send ${file.name} on its own to a person, an agent or a conversation`;
  button.setAttribute("aria-label", `Send ${file.name}`);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openForward(message, file);
  });
  return button;
}

/**
 * The copy a forwarded message carries: "↪ Forwarded from @x in #room · #12 · time", its text and files. The room and
 * the number link to the original only for those who can read it; for anyone else they are plain text.
 */
export function renderForwarded(forwarded: ForwardedMessage): HTMLElement {
  const source = state.conversations.get(forwarded.conversationId);
  const readable = source !== undefined && !source.preview;
  const box = h("div", "msg-forwarded");
  const head = h("div", "msg-forwarded-head");
  let where: Node = document.createTextNode(forwarded.conversationTitle);
  if (readable) {
    const link = h("a", "msg-ref", conversationTitle(source));
    link.href = `#/c/${encodeURIComponent(source.id)}`;
    where = link;
  }
  const time = h("time", "msg-forwarded-time", fullFormat.format(forwarded.createdAt));
  time.dateTime = new Date(forwarded.createdAt).toISOString();
  head.append(
    "↪ Forwarded from ",
    h("span", "msg-forwarded-from", `@${forwarded.from}`),
    " in ",
    where,
    " · ",
    readable ? refLink(forwarded.seq) : document.createTextNode(`#${forwarded.seq}`),
    " · ",
    time
  );
  box.append(head);
  if (forwarded.text) {
    const body = h("div", "msg-forwarded-text");
    body.append(...renderMarkdown(forwarded.text, readable ? mentionNodes : (text) => mentionNodes(text, false)));
    box.append(body);
  }
  if (forwarded.files.length > 0) {
    const files = h("ul", "msg-files");
    for (const file of forwarded.files) files.append(renderFile(file));
    box.append(files);
  }
  return box;
}

/** Under a message, for those who read it: "Forwarded to @b by @a; to #room by @c". */
export function renderForwards(message: Message): HTMLElement | null {
  const forwards = message.forwards ?? [];
  if (forwards.length === 0) return null;
  const line = h("div", "msg-forwards", `Forwarded ${forwards.map((f) => `to ${f.to} by @${f.by}`).join("; ")}`);
  line.title = forwards.map((f) => `${f.to} by @${f.by}, ${fullFormat.format(f.at)}`).join("\n");
  return line;
}
