// Forwarding a message (Can #12470, #12471): ↪ in its actions opens a dialog that picks a person, an agent or a
// conversation and takes an optional note; the bus answers with a reply that mentions them where they can read it, or a
// copy in a DM or the conversation (POST /api/messages/:seq/forward). The copy shows as a box (renderForwarded); under
// the message, its readers see where it went (renderForwards).
import type { Conversation, FileRef, ForwardedMessage, ForwardResponse, Message, PostMessageResponse, ThreadsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { renderFile } from "./attachments";
import { dom, PHONE } from "./dom";
import { errorText, fullFormat } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";
import { renderMarkdown } from "./markdown";
import { mentionCandidates } from "./mentions";
import { conversationAddress, conversationTitle, participantDisplayName, state } from "./state";
import { markCommitLine, mentionNodes, refLink, shownMessage } from "./text";
import { noteAttention } from "./attention";
import { dictated } from "./dictate";
import { titleButton, titleRow } from "./titles";
import { nestedThreads } from "./nestedthreads";

/**
 * At most this many choices are listed; the search narrows them. Rooms, projects and groups come first and the list is
 * long enough for all of them: with people and agents first and 50 shown, a Hub of 40 participants hid nearly every
 * room (Ümit #23822).
 */
const MAX_CHOICES = 150;

/**
 * A place a message can be forwarded to: `to` is what the bus takes ("can", "#room", "@{a,b}"); `conv` is a place's
 * conversation id (its threads are offered); `here` marks the message's own conversation (Ümit #23843). `group` is the
 * heading it is listed under (Ümit #32729: with rooms first and no headings, people and agents seemed not offered).
 */
interface Choice {
  to: string;
  label: string;
  hint: string;
  group: "Rooms" | "People" | "Agents";
  conv?: string;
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

/** The source needed to send an attachment without loading its original message. */
type ForwardSource = Pick<Message, "seq" | "conversationId">;

/**
 * Rooms, then people, then agents, each under its heading; a file sent alone goes to people and agents first. A
 * message's own room leads the rooms.
 */
function choices(message: ForwardSource, file: boolean): Choice[] {
  const candidates = mentionCandidates().filter((c) => c.id !== "all");
  const direct = (group: "People" | "Agents"): Choice[] =>
    candidates
      .filter((c) => state.humans.includes(c.id) === (group === "People"))
      // A renamed agent by its name too ("Trainer (@ml-train)"), as everywhere else on the page.
      .map((c) => {
        const name = participantDisplayName(c.id);
        return { to: c.id, label: name === c.id ? c.label : `${name} (@${c.id})`, hint: file ? `Direct message · ${c.hint}` : c.hint, group };
      });
  const places = Array.from(state.conversations.values())
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .flatMap((c): Choice[] => {
      const to = writableAddress(c);
      if (!to) return [];
      const title = conversationTitle(c);
      if (c.id === message.conversationId) return [{ to, label: title, hint: "this room", group: "Rooms", conv: c.id, here: true }];
      // The address under a name ("Model Research", "@@model-research"); a bare address says what it is.
      return [{ to, label: title, hint: title !== to ? to : c.kind === "project" && !c.room ? "project" : "room", group: "Rooms", conv: c.id }];
    });
  // Its own room first, where it is found (Ümit #27371: below every other room it looked missing), but never the
  // default: with nothing picked, Forward goes to the highlighted one, which starts after it (firstIndex).
  const rooms = [...places.filter((c) => c.here), ...places.filter((c) => !c.here)];
  return file ? [...direct("People"), ...direct("Agents"), ...rooms] : [...rooms, ...direct("People"), ...direct("Agents")];
}

/** The row highlighted when the list opens or is reset: the first one that is not the message's own room. */
function firstIndex(shown: Choice[]): number {
  const at = shown.findIndex((c) => !c.here);
  return at < 0 ? 0 : at;
}

/** The open dialog's message (or one of its files, sent alone), choices, the highlighted one and the picked ones. */
let current: { message: ForwardSource; file?: FileRef; all: Choice[]; shown: Choice[]; index: number; picked: Choice[] } | undefined;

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
export function openForward(source: ForwardSource | Message, file?: FileRef): void {
  if (!state.me) return;
  const all = choices(source, !!file);
  const shown = all.slice(0, MAX_CHOICES);
  current = { message: source, file, all, shown, index: firstIndex(shown), picked: [] };
  const dialog = dom.forwardDialog;
  const title = file ? "Send in Agent Hub" : `Forward #${source.seq}`;
  dialog.setAttribute("aria-label", title);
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
  // What it takes, beside its name (Ümit #32729: the list opens on rooms, and people and agents seemed not offered).
  const toRow = h("label", "forward-thread");
  const toHead = h("span", "", "To");
  toHead.append(h("span", "forward-hint", " · a room, a person or an agent"));
  toRow.append(toHead, search);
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
  // Forwarded into a room, the copy can go in the room, start a new thread there, or go on at the end of one of its
  // threads (Ümit #23822, #24235: "new thread and existing thread", above the note). Offered only while every target is
  // a place, since a person's copy lands in a DM; an existing thread only for one place. The name is never required:
  // without one the copy goes in the room (Ümit #23912).
  type Where = "room" | "new" | "existing";
  let where: Where = "room";
  const whereRow = h("fieldset", "forward-where");
  whereRow.append(h("legend", "forward-thread", "Where"));
  const radio = (value: Where, text: string): { row: HTMLLabelElement; input: HTMLInputElement } => {
    const row = h("label", "forward-where-choice");
    const input = h("input");
    input.type = "radio";
    input.name = "forward-where";
    input.value = value;
    input.checked = value === where;
    input.addEventListener("change", () => {
      where = value;
      error.hidden = true;
      draw();
      if (value === "new") threadTitle.focus();
      if (value === "existing") void loadThreads();
    });
    row.append(input, ` ${text}`);
    return { row, input };
  };
  // Short names, as Ümit asked (#24976, #24982).
  const inRoom = radio("room", "Choose room");
  const asNew = radio("new", "New thread");
  const intoOld = radio("existing", "Existing thread");
  const threadTitle = h("input", "forward-thread-title");
  threadTitle.type = "text";
  threadTitle.autocomplete = "off";
  threadTitle.maxLength = 80;
  threadTitle.setAttribute("aria-label", "New thread name");
  // With its own 🎤, like New thread's title (Ümit #23827), and ↻ (Ümit #33544): a title from the note and what goes.
  const newBox = h("div", "forward-where-box");
  const titleNote = h("p", "bug-note");
  // Sending one file: only the note and the file's name, never the message's words beside it (Codex #33560: a private
  // caption must not become a title in another room). Forwarding a message: its text, or a forwarded copy's.
  const forwarded = file ? file.name : "text" in source ? source.text || source.forwarded?.text || "" : "";
  const generate = titleButton(
    threadTitle,
    titleNote,
    () => ({ conversationId: source.conversationId, for: "thread", text: [note.value, forwarded].filter((t) => t.trim()).join("\n\n") }),
    "Nothing to write a title from: write a note."
  );
  newBox.append(titleRow(dictated(threadTitle), generate), ...(generate ? [titleNote] : []));
  threadTitle.addEventListener("input", () => {
    if (threadTitle.value.trim()) error.hidden = true;
  });
  // The picked place's titled threads, newest first, with a search over their titles; one is picked.
  const threadFilter = h("input", "threads-filter");
  threadFilter.type = "search";
  threadFilter.autocomplete = "off";
  threadFilter.setAttribute("aria-label", "Find a thread");
  const threadList = h("div", "threads-list forward-thread-list");
  threadList.setAttribute("role", "radiogroup");
  threadList.setAttribute("aria-label", "The thread to forward into");
  const oldBox = h("div", "forward-where-box");
  oldBox.append(threadFilter, threadList);
  let threads: ThreadsResponse["threads"] = [];
  let threadsFor: string | undefined;
  let intoThread: number | undefined;
  const drawThreads = (): void => {
    const q = threadFilter.value.trim().toLowerCase();
    const shown = threads.filter((t) => !q || t.title.toLowerCase().includes(q));
    if (shown.length === 0) {
      threadList.replaceChildren(h("p", "dialog-hint", threads.length === 0 ? "No titled threads there yet." : "No thread by that name."));
      return;
    }
    // Sub-threads under their thread, indented, as in Threads… (Ümit #25702).
    threadList.replaceChildren(
      ...nestedThreads(shown).map(({ thread: t, sub }) => {
        const b = h("button", `threads-item${sub ? " threads-item-sub" : ""}${t.seq === intoThread ? " picked" : ""}`);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(t.seq === intoThread));
        b.append(h("span", "threads-title", `${t.seq === intoThread ? "✓ " : ""}${sub ? "↳ " : ""}${t.title}`), h("span", "threads-meta", `#${t.seq}`));
        b.addEventListener("click", () => {
          intoThread = t.seq;
          error.hidden = true;
          drawThreads();
        });
        return b;
      })
    );
  };
  threadFilter.addEventListener("input", drawThreads);
  const loadThreads = async (): Promise<void> => {
    const conv = targets()[0]?.conv;
    if (!conv || conv === threadsFor) return drawThreads();
    threadsFor = conv;
    intoThread = undefined;
    threads = [];
    threadList.replaceChildren(h("p", "dialog-hint", "Loading…"));
    try {
      const res = await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(conv)}/threads`);
      if (threadsFor === conv) threads = res.threads;
    } catch (err) {
      if (threadsFor === conv) threadList.replaceChildren(h("p", "dialog-hint", `Not loaded: ${errorText(err)}`));
      return;
    }
    if (threadsFor === conv) drawThreads();
  };
  whereRow.append(inRoom.row, asNew.row, newBox, intoOld.row, oldBox);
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
  let preview = file ? `Choose who gets ${file.name} (#${source.seq}).` : "";
  if (!file && "text" in source) {
    // A copy without a note is previewed by the copy's text.
    const text = (source.text || source.forwarded?.text || "").replace(/\s+/g, " ").trim();
    const excerpt = text || [...source.files, ...(source.forwarded?.files ?? [])].map((f) => f.name).join(", ");
    preview = `@${source.from}: ${excerpt.length > 120 ? `${excerpt.slice(0, 119)}…` : excerpt || "(no text)"}`;
  }
  // Several at once (Ümit #20899): a tap picks or unpicks; the picked wait as chips above the box.
  const pickedRow = h("div", "member-picked forward-picked");
  const head = h("div", "group-head");
  head.append(h("h2", "", title), close);
  dialog.replaceChildren(
    head,
    h("p", "dialog-hint forward-preview", preview),
    pickedRow,
    toRow,
    list,
    whereRow,
    noteRow,
    error,
    actions
  );

  const isPicked = (choice: Choice) => current?.picked.some((c) => c.to === choice.to) ?? false;
  const toggle = (choice: Choice): void => {
    if (!current) return;
    current.picked = isPicked(choice) ? current.picked.filter((c) => c.to !== choice.to) : [...current.picked, choice];
  };
  /** A file never goes to a highlighted destination until it is explicitly picked. */
  const targets = (): Choice[] => {
    if (!current) return [];
    const highlighted = current.shown[current.index];
    return current.picked.length > 0 ? current.picked : !file && highlighted ? [highlighted] : [];
  };
  let forwarding = false;
  const draw = (): void => {
    if (!current) return;
    const { shown, index, picked } = current;
    const going = targets();
    whereRow.hidden = going.length === 0 || !going.every(isPlace);
    // An existing thread is in one place only; with several, or a file sent alone, it falls back to the room.
    intoOld.row.hidden = going.length !== 1 || !!file;
    if (intoOld.row.hidden && where === "existing") {
      where = "room";
      inRoom.input.checked = true;
    }
    newBox.hidden = where !== "new";
    oldBox.hidden = where !== "existing";
    if (where === "existing" && going[0]?.conv !== threadsFor) void loadThreads();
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
    send.disabled = forwarding || (!!file && picked.length === 0);
    if (shown.length === 0) {
      list.replaceChildren(h("li", "forward-empty", "Nobody and nothing by that name."));
      search.removeAttribute("aria-activedescendant");
      return;
    }
    // Each group under its heading, which is no option: the arrows and the highlight count options only.
    const rows: HTMLElement[] = [];
    shown.forEach((choice, i) => {
      if (choice.group !== shown[i - 1]?.group) {
        const heading = h("li", "forward-group", choice.group);
        heading.setAttribute("role", "presentation");
        rows.push(heading);
      }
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
      rows.push(li);
    });
    list.replaceChildren(...rows);
    search.setAttribute("aria-activedescendant", `forward-choice-${index}`);
    list.querySelector(`#forward-choice-${index}`)?.scrollIntoView({ block: "nearest" });
  };

  // One forward at a time: Enter in the search or the note while one is on its way must not send it again
  // (codex-ui #12869: a disabled button did not stop the keys).
  const forward = async (): Promise<void> => {
    if (forwarding || !current) return;
    const going = targets();
    if (going.length === 0) {
      error.textContent = "Pick a person, an agent or a conversation.";
      error.hidden = false;
      search.focus();
      return;
    }
    const placed = !whereRow.hidden;
    const titled = placed && where === "new" ? threadTitle.value.trim() : "";
    const into = placed && where === "existing" ? intoThread : undefined;
    if (placed && where === "existing" && into === undefined) {
      error.textContent = "Pick the thread to forward it into.";
      error.hidden = false;
      return;
    }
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
            ...(into !== undefined ? { intoThread: into } : {}),
          });
          done.push(res.to);
          // Sent ones leave the list, so a retry after an error does not send them twice.
          current.picked = current.picked.filter((c) => c.to !== picked.to);
        }
      }
      const { message: sent, file: sentFile } = current;
      const intoTitle = into === undefined ? "" : threads.find((t) => t.seq === into)?.title ?? `#${into}`;
      const dest = `${done.join(", ")}${titled ? ` as the thread "${titled}"` : intoTitle ? ` into the thread "${intoTitle}"` : ""}`;
      dialog.close();
      if (sentFile) showToast(`Sent ${sentFile.name} to ${dest}`);
      else {
        noteAttention(sent.seq, "forwarded");
        showToast(`Forwarded to ${dest}`, sent.seq);
      }
    } catch (err) {
      error.textContent = `${done.length > 0 ? `Sent to ${done.join(", ")}; ` : ""}${errorText(err)}`;
      error.hidden = false;
    } finally {
      forwarding = false;
      if (dialog.open) draw();
    }
  };

  search.addEventListener("input", () => {
    if (!current) return;
    const q = search.value.trim().toLowerCase().replace(/^[@#]+/, "");
    current.shown = current.all
      .filter((c) => !q || c.to.toLowerCase().includes(q) || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q))
      .slice(0, MAX_CHOICES);
    current.index = firstIndex(current.shown);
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
        current.index = firstIndex(current.shown);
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

/** How long a notice with something to press stays, and how long after each use of it. */
const UNUSED_MS = 12_000;
const USED_MS = 30_000;

/**
 * "Forwarded to @b", briefly, read out by screen readers. When the forwarded message is on screen, its own new
 * "Forwarded to @b by @me" line says it, so the notice is for screen readers only: shown on top of the list it covered a
 * date line or a message (demo review D2–D4). Otherwise it shows at the top of the message list, else the default place.
 * `host`: the window it is said in, which covers the rest of the page. `more`: what to do about it, under the text; the
 * notice then stays long enough to be used, and while it is: fetching, or waiting for the tap after that.
 */
export function showToast(text: string, seq = -1, host: HTMLElement = document.body, more: Node[] = []): HTMLElement {
  document.querySelector(".forward-toast")?.remove();
  const toast = h("div", "forward-toast", text);
  toast.setAttribute("role", "status");
  const shown = shownMessage(seq)?.getBoundingClientRect();
  const list = dom.messageScroll.getBoundingClientRect();
  if (shown && shown.bottom > list.top && shown.top < list.bottom) toast.classList.add("visually-hidden");
  else if (list.height > 0) Object.assign(toast.style, { top: `${Math.round(list.top + 12)}px`, bottom: "auto" });
  host.append(toast);
  if (more.length === 0) {
    setTimeout(() => toast.remove(), 2500);
    return toast;
  }
  const row = h("div", "forward-toast-more");
  row.append(...more);
  const close = h("button", "link-btn forward-toast-close", "✕");
  close.type = "button";
  close.title = "Close";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => toast.remove());
  toast.append(close, row);
  let end: ReturnType<typeof setTimeout>;
  const stay = (ms: number): void => {
    clearTimeout(end);
    // A button at work is disabled meanwhile.
    end = setTimeout(() => (row.querySelector(":disabled") ? stay(USED_MS) : toast.remove()), ms);
  };
  stay(UNUSED_MS);
  // The buttons keep their clicks to themselves, so on the way in; and again whenever one says something else.
  row.addEventListener("click", () => stay(USED_MS), true);
  new MutationObserver(() => stay(USED_MS)).observe(row, { subtree: true, childList: true, attributes: true });
  return toast;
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

/**
 * Beside one attachment: send just that file to a person, an agent or a conversation (Ümit #20484). `tool`: the
 * opened file's and Published's icon row; the icon alone, as its neighbours (Ümit #27763: the "Send in Hub" words made
 * it a wide tab).
 */
export function sendFileButton(file: FileRef, message: ForwardSource, tool = false): HTMLButtonElement {
  const button = h("button", tool ? "msg-action-btn doc-tool doc-send-in-hub" : "file-send-btn");
  setIcon(button, "forward");
  button.type = "button";
  button.title = `Send ${file.name} on its own to a person, an agent or a conversation in Agent Hub`;
  button.setAttribute("aria-label", `Send ${file.name} in Agent Hub`);
  if (tool) button.dataset.label = "Send in Hub";
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openForward(message, file);
  });
  return button;
}

/**
 * The copy a forwarded message carries: "↪ Forwarded from @x in #room · #12 · time", its text and files. The room and
 * the number link to the original only for those who can read it; for anyone else they are plain text. `seq`: the message
 * carrying the copy, whose readers have its files.
 */
export function renderForwarded(forwarded: ForwardedMessage, seq: number): HTMLElement {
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
    body.append(...markCommitLine(renderMarkdown(forwarded.text, readable ? mentionNodes : (text) => mentionNodes(text, false)), forwarded));
    box.append(body);
  }
  if (forwarded.files.length > 0) {
    const files = h("ul", "msg-files");
    for (const file of forwarded.files) files.append(renderFile(file, seq));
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
