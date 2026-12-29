// "Threads" in a conversation's name menu (Ümit #18992: she wanted the thread about the demo scripts and had only
// search): its titled threads, most recently active first; a click opens the thread's first message (with threads on,
// the thread itself). Read from the Hub, so threads older than the loaded pages are listed too. The box above the list
// searches the threads' titles and messages (Ümit #19056), with no sample text in it (Ümit #18820).
import { SYSTEM_AGENT_ID, THREAD_TITLE_CHARS, type Conversation, type FileRef, type Message, type PostMessageResponse, type ThreadsResponse, type ThreadSummary } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { askText, closeWindowButton } from "./dialogs";
import { agentDetail, errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { loadEarlierUntil } from "./loading";
import { agents, conversationTitle, state } from "./state";
import { navigate, threadHash } from "./routing";
import { nestedThreads } from "./nestedthreads";
import { threadsOn } from "./threads";
import { dictated } from "./dictate";
import { isBookmarked } from "./bookmarks";
import { icon, setIcon, type IconName } from "./icons";
import { pastedName, stagedPicture } from "./composer";
import { pasteFileLink } from "./file-link";
import { TOUCH, uploadFile } from "./send";
import { suggestions } from "./suggest";
import { createRoom } from "./group";
import { titleButton, titleRow } from "./titles";

/** The conversation's titled threads, most recently active first; with `q`, those with all its words (GET …/threads). */
async function titledThreads(conv: Conversation, q = ""): Promise<ThreadSummary[]> {
  const query = q ? `?q=${encodeURIComponent(q)}` : "";
  return (await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(conv.id)}/threads${query}`)).threads;
}

/** "#12 · 3 replies · 2 hours ago": a thread's line under its title. */
function threadMeta(t: ThreadSummary): string {
  return `#${t.seq} · ${t.replies === 1 ? "1 reply" : `${t.replies} replies`} · ${relativeTime(t.lastAt)}`;
}

/**
 * "Start a sub-thread here" in the ⋯ of a message of an open thread (Ümit #23979, #23985; its only place, #25702, #25942): asks
 * only for its name, then makes the message the start of a sub-thread with it. The thread stays open, the message now
 * with its bar; the bar opens the sub-thread.
 */
export function startSubThread(conv: Conversation, message: Message): void {
  const dialog = h("dialog", "dialog ask-dialog new-thread-dialog sub-thread-dialog");
  const form = h("form");
  const name = h("input");
  name.type = "text";
  name.autocomplete = "off";
  name.maxLength = 80;
  const nameLabel = h("label", "", "Name: what the side topic is, in a few words");
  nameLabel.append(dictated(name));
  const note = h("p", "composer-error");
  const start = h("button", "btn btn-primary", "Start sub-thread");
  start.type = "submit";
  const actions = h("div", "dialog-actions");
  actions.append(start);
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const head = h("div", "group-head");
  const heading = h("h2", "new-thread-heading", `Sub-thread at #${message.seq}`);
  head.append(heading, close);
  const words = message.text.replace(/\s+/g, " ").trim();
  const from = h("p", "sub-thread-from", `@${message.from}: ${words.length > 90 ? `${words.slice(0, 89)}…` : words || "(file)"}`);
  form.append(head, from, nameLabel, note, actions);
  dialog.append(form);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  name.addEventListener("input", () => {
    if (note.textContent === "Give the sub-thread a name.") note.textContent = "";
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const title = name.value.trim();
    if (!title) {
      note.textContent = "Give the sub-thread a name.";
      return;
    }
    start.disabled = true;
    // "Starting…" on the button, as in New thread (Ümit #24999: no red text, not even for a moment).
    note.textContent = "";
    start.textContent = "Starting…";
    void postJson(`/api/messages/${message.seq}/title`, { from: state.me, title, sub: true }).then(
      () => dialog.close(),
      (error: unknown) => {
        note.textContent = `Not started: ${errorText(error)}`;
        start.textContent = "Start sub-thread";
        start.disabled = false;
      }
    );
  });
  dialog.showModal();
  name.focus();
}

/**
 * "Make it a thread of its own" in an open sub-thread's ⋯ (Ümit #27583): it leaves its thread and shows in the room as
 * a thread with the same name, numbers and replies (POST /api/messages/:seq/own-thread). It stays open meanwhile.
 */
export async function makeOwnThread(conv: Conversation, start: number): Promise<void> {
  const title = state.caches.get(conv.id)?.messages.find((m) => m.seq === start)?.threadTitle ?? `#${start}`;
  if (!confirm(`Make "${title}" a thread of its own? It leaves its thread and shows in ${conversationTitle(conv)} as a thread with the same name.`)) return;
  try {
    await postJson(`/api/messages/${start}/own-thread`, { from: state.me });
  } catch (error) {
    alert(errorText(error));
  }
}

/**
 * A person renames a thread (Ümit #19745), from ⋯ "Rename thread…" or by tapping its name above the open thread (Ümit
 * #25049: she could not find how to name one); the Hub sends the new title to every open page.
 */
export async function renameThread(conv: Conversation, root: number): Promise<void> {
  const current = state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadTitle ?? "";
  const value = await askText("Rename this thread", "A few words that say what it is about (at most 80 characters).", current, "Save", () => ({
    conversationId: conv.id,
    for: "thread",
    thread: root,
  }));
  if (value === null || value.trim() === "" || value.trim() === current) return;
  try {
    await postJson(`/api/messages/${root}/title`, { from: state.me, title: value.trim() });
  } catch (error) {
    alert(errorText(error));
  }
}

/**
 * "Name a thread here…" in a message's ⋯ in the room (Ümit #25883): names the reply chain the message is in (just the
 * message, if it has none), which makes it a thread at once, then opens it.
 */
export async function nameThreadHere(conv: Conversation, message: Message): Promise<void> {
  const value = await askText(
    "Name a thread here",
    "A few words that say what it is about (at most 80 characters). The message and its replies become that thread.",
    "",
    "Save",
    () => ({ conversationId: conv.id, for: "thread", thread: message.seq })
  );
  if (value === null || value.trim() === "") return;
  try {
    const done = await postJson<{ message: Message }>(`/api/messages/${message.seq}/title`, { from: state.me, title: value.trim() });
    location.hash = threadHash(conv.id, done.message.seq);
  } catch (error) {
    alert(errorText(error));
  }
}

/**
 * "New thread…" in the name's menu (Ümit #19506, #19573): a title and, if wanted, a first message (Ümit #20827: not
 * required; without one the title is the first message). Sending posts it to the conversation, titles it (a person's
 * title makes it a thread at once, no reply needed), and opens the thread. Two icons beside the heading look for an
 * existing thread first (Ümit #20827): 🔍 searches the threads, ★ lists the starred ones. "Where" at the top (Ümit
 * #23984, #23986): a new thread here (as before), a sub-thread of one of its threads (the first message answers that
 * thread's newest and starts the sub-thread), or, in a project, a sub-group: a new room under it.
 */
export function newThread(conv: Conversation): void {
  const dialog = h("dialog", "dialog ask-dialog new-thread-dialog");
  const form = h("form");
  const here = conversationTitle(conv);
  // Where: radio rows; the thread picker and the members show only with their choice.
  type Where = "thread" | "sub" | "group";
  const where = h("fieldset", "new-thread-where");
  where.append(h("legend", "", "Where"));
  const choice = (value: Where, text: string): HTMLInputElement => {
    const row = h("label", "new-thread-where-row");
    const radio = h("input");
    radio.type = "radio";
    radio.name = "where";
    radio.value = value;
    row.append(radio, h("span", "", text));
    where.append(row);
    return radio;
  };
  choice("thread", `A new thread in ${here}`).checked = true;
  choice("sub", "Inside another thread (a sub-thread)");
  // The thread picker (Ümit #23986): the room's titled threads (not sub-threads), newest first, with a search box.
  const picker = h("div", "new-thread-picker");
  const pickFilter = h("input", "threads-filter");
  pickFilter.type = "search";
  pickFilter.autocomplete = "off";
  pickFilter.setAttribute("aria-label", "Search the threads");
  pickFilter.placeholder = "Search the threads";
  const pickList = h("div", "threads-list new-thread-pick-list");
  pickList.setAttribute("role", "radiogroup");
  pickList.setAttribute("aria-label", "The thread to start a sub-thread of");
  picker.append(pickFilter, pickList);
  where.append(picker);
  let picked: ThreadSummary | undefined;
  const PICK = "Which thread should it go into? Pick one from the list above.";
  const NONE = "There is no thread to pick here. Choose \"A new thread\" instead.";
  // A sub-group (a room under this project) only from a root project: rooms go under root projects (phase 1: not under rooms).
  const groupable = conv.kind === "project" && !conv.room && !conv.parentId;
  if (groupable) choice("group", `A sub-group: a new room in ${here}`);
  const members = h("fieldset", "new-thread-members");
  members.append(h("legend", "", "Members"));
  const memberList = h("div", "new-thread-member-list");
  members.append(memberList);
  if (groupable) {
    const choices = [
      ...agents()
        .filter((a) => a.id !== SYSTEM_AGENT_ID)
        .map((a) => ({ id: a.id, detail: agentDetail(a, true) })),
      ...state.humans.filter((id) => id !== state.me).map((id) => ({ id, detail: "human" })),
    ];
    memberList.append(
      ...choices.map((c) => {
        const row = h("label", "new-thread-member");
        const box = h("input");
        box.type = "checkbox";
        box.value = c.id;
        // The project's people and agents are in by default.
        box.checked = conv.members.includes(c.id);
        row.append(box, h("span", "", `@${c.id}`), h("span", "new-thread-member-detail", c.detail));
        return row;
      })
    );
  }
  const title = h("input");
  title.type = "text";
  title.autocomplete = "off";
  title.maxLength = THREAD_TITLE_CHARS;
  const titleLabel = h("label", "");
  const titleText = h("span", "", "Title: what it is about, in a few words");
  titleLabel.append(titleText);
  const text = h("textarea");
  text.rows = 4;
  const textLabel = h("label", "", "First message");
  // Spoken into the first message, the recording goes with it as a voice message, as from the message box (Ümit
  // #21678); its ✕ in the list below drops it and keeps the words.
  textLabel.append(
    dictated(text, (ref) => {
      attached.push({ name: ref.name, ref, voice: true });
      drawFiles();
    })
  );
  const note = h("p", "composer-error");
  // ↻ beside the title (Ümit #33544): written from the first message; a new room's name is the person's to choose.
  // Not for a new room's name: switching to it drops an answer still on its way.
  const generate = titleButton(
    title,
    note,
    () => (chosen() === "group" ? undefined : { conversationId: conv.id, for: "thread", text: text.value }),
    "Write the first message, then ↻."
  );
  titleLabel.append(titleRow(dictated(title), generate));
  // A pasted screenshot (or copied files) goes with the first message, as in the message box (Ümit #21627: pasting
  // into the New thread window did nothing).
  const attached: Array<{ name: string; file?: File; ref?: FileRef; voice?: boolean }> = [];
  const files = h("ul", "new-thread-files");
  // A pasted picture shows as a small preview, as in the message box, so it is plain it was taken (Ümit #23483).
  let previews: string[] = [];
  const drawFiles = (): void => {
    for (const url of previews) URL.revokeObjectURL(url);
    previews = [];
    files.hidden = attached.length === 0;
    files.replaceChildren(
      ...attached.map((item, i) => {
        const li = h("li");
        const picture = stagedPicture((item.file ?? item.ref)!, previews);
        if (picture) li.append(picture);
        li.append(`${item.voice ? "🎤" : "📎"} ${item.name} `);
        const remove = h("button", "link-btn", "✕");
        remove.type = "button";
        remove.title = `Do not attach ${item.name}`;
        remove.setAttribute("aria-label", remove.title);
        remove.addEventListener("click", () => {
          attached.splice(i, 1);
          drawFiles();
        });
        li.append(remove);
        return li;
      })
    );
  };
  drawFiles();
  const attachLinked = (file: FileRef | File): void => {
    attached.push(file instanceof File ? { name: file.name, file } : { name: file.name, ref: file });
    drawFiles();
  };
  for (const box of [title, text] as HTMLElement[]) {
    box.addEventListener("paste", (event: ClipboardEvent) => {
      if (pasteFileLink(event, box as typeof title | typeof text, attachLinked, (why) => (note.textContent = why))) return;
      const data = event.clipboardData;
      const pasted = Array.from(data?.files ?? []);
      // Text pastes as text, as in the message box (Ümit #12591).
      if (pasted.length === 0 || (data?.getData("text/plain") ?? "").trim() !== "") return;
      event.preventDefault();
      attached.push(...pasted.map(pastedName).map((file) => ({ name: file.name, file })));
      drawFiles();
    });
  }
  title.addEventListener("input", () => {
    if (note.textContent!.startsWith("Give the ")) note.textContent = "";
  });
  const start = h("button", "btn btn-primary", "Start thread");
  start.type = "submit";
  const actions = h("div", "dialog-actions");
  actions.append(start);
  const chosen = (): Where => (where.querySelector<HTMLInputElement>("input[name=where]:checked")?.value as Where | undefined) ?? "thread";
  const showWhere = (): void => {
    const now = chosen();
    picker.hidden = now !== "sub";
    members.hidden = now !== "group";
    if (generate) generate.hidden = now === "group";
    titleText.textContent = now === "group" ? "Name of the new room" : now === "sub" ? "Sub-thread title: what it is about, in a few words" : "Title: what it is about, in a few words";
    start.textContent = now === "group" ? "Create room" : now === "sub" ? "Start sub-thread" : "Start thread";
    if (now === "sub" && !loadedPicks) void loadPicks();
  };
  let loadedPicks = false;
  let asked = 0;
  /** The room has none at all: not only none with the words searched for, nor none loaded (Codex #47888). */
  let noThreads = false;
  const clearPick = (): void => {
    if (note.textContent === PICK || note.textContent === NONE) note.textContent = "";
  };
  const drawPicks = (threads: ThreadSummary[]): void => {
    noThreads = threads.length === 0 && !pickFilter.value.trim();
    clearPick();
    if (threads.length === 0) {
      pickList.replaceChildren(h("p", "", pickFilter.value.trim() ? "No thread has all those words." : "No titled threads here yet."));
      return;
    }
    pickList.replaceChildren(
      ...threads.map((t) => {
        const b = h("button", `threads-item new-thread-pick${picked?.seq === t.seq ? " picked" : ""}`);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(picked?.seq === t.seq));
        b.append(h("span", "threads-title", t.title), h("span", "threads-meta", threadMeta(t)));
        b.addEventListener("click", () => {
          picked = t;
          for (const other of pickList.querySelectorAll(".new-thread-pick")) {
            other.classList.toggle("picked", other === b);
            other.setAttribute("aria-checked", String(other === b));
          }
          clearPick();
        });
        return b;
      })
    );
  };
  const loadPicks = async (): Promise<void> => {
    loadedPicks = true;
    const mine = ++asked;
    pickList.textContent = "Loading…";
    try {
      const threads = (await titledThreads(conv, pickFilter.value.trim())).filter((t) => t.parent === undefined);
      if (mine === asked) drawPicks(threads);
    } catch (error) {
      if (mine === asked) pickList.textContent = `Not loaded: ${errorText(error)}`;
    }
  };
  let pickTimer: ReturnType<typeof setTimeout> | undefined;
  pickFilter.addEventListener("input", () => {
    // Other words: what was chosen before goes now, not only once their list is here, or never as it fails (Codex #47899).
    picked = undefined;
    noThreads = false;
    asked++;
    pickList.textContent = "Loading…";
    clearTimeout(pickTimer);
    pickTimer = setTimeout(() => void loadPicks(), 250);
  });
  // Enter in the search box searches; it does not send.
  pickFilter.addEventListener("keydown", (event) => {
    if (event.key === "Enter") event.preventDefault();
  });
  where.addEventListener("change", (event) => {
    // What was missing for the choice before says nothing about this one: "Choose the thread." stood under "A new thread"
    // (Ümit #47869). That the message is posted already stays true.
    if ((event.target as HTMLInputElement).name === "where" && !sent) note.textContent = "";
    showWhere();
  });
  // Typing suggestions in the first message, as in the message box (Ümit #22759), asked in this conversation; on phones
  // the word chip and × sit beside Start thread. Not in the title: one line of a few words, not a message to go on.
  const gone = new AbortController();
  const removeDialog = (): void => {
    for (const url of previews) URL.revokeObjectURL(url);
    dialog.remove();
    gone.abort();
  };
  suggestions(text, { conversation: () => conv.id, placeChip: (chip, dismiss) => start.before(chip, dismiss), signal: gone.signal });
  // Enter in the first message starts the thread, as in the message box; Shift+Enter is a new line, and so is return on
  // a phone's keyboard, as there (Ümit #25180: only the Start thread button started it).
  text.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || TOUCH.matches) return;
    event.preventDefault();
    form.requestSubmit();
  });
  // ✕ at the top right closes, as in Threads… (Ümit #21678: no Cancel button).
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const look = (name: IconName, label: string, starred: boolean): HTMLButtonElement => {
    const b = h("button", "msg-action-btn thread-find-btn");
    setIcon(b, name);
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    // Threads… over this window: its ✕ (or Esc, or Close window) brings New thread back with what was typed; picking a
    // thread goes there (Ümit #21000).
    b.addEventListener("click", () => {
      away = true;
      dialog.close();
      showThreads(conv, starred, (picked) => {
        away = false;
        if (picked) return removeDialog();
        dialog.showModal();
        title.focus();
      });
    });
    return b;
  };
  const head = h("div", "group-head");
  // The heading is the room's name beside 🔍 and ★ (Ümit #23483: the words "New thread in" looked clumsy next to two
  // icons); no ✎ before it (Ümit #24053: it looked like a button and did nothing). The full name stays for screen readers
  // and as a tooltip.
  const heading = h("h2", "new-thread-heading", here);
  heading.title = `New thread in ${here}`;
  heading.setAttribute("aria-label", heading.title);
  head.append(heading, look("search", "Find a thread here", false), look("star", "Starred threads here", true), close);
  form.append(head, where, titleLabel, members, textLabel, files, note, actions);
  showWhere();
  dialog.append(form);
  let away = false;
  // The first message once posted: Start again only titles it, never posts it again (Ümit #24435–#24446: a dictated
  // title too long for the Hub refused, "Not started", and every press posted the same voice message once more).
  let sent: PostMessageResponse | undefined;
  dialog.addEventListener("close", () => {
    if (!away) removeDialog();
  });
  document.body.append(dialog);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const now = chosen();
    const name = title.value.trim();
    if (!name) {
      note.textContent = now === "group" ? "Give the room a name." : now === "sub" ? "Give the sub-thread a title." : "Give the thread a title.";
      return;
    }
    // Checked here: words said into the box are not held to its length as typed ones are.
    if (name.length > THREAD_TITLE_CHARS) {
      note.textContent = `The ${now === "group" ? "name" : "title"} is ${name.length} characters; at most ${THREAD_TITLE_CHARS}. Shorten it to a few words.`;
      return;
    }
    const parent = now === "sub" ? picked : undefined;
    if (now === "sub" && !parent) {
      note.textContent = noThreads ? NONE : PICK;
      picker.scrollIntoView({ block: "nearest" });
      return;
    }
    const body = text.value.trim() || name;
    // Taken with the text: a file that comes in while these upload is not part of what was sent (Codex #38444).
    const going = [...attached];
    start.disabled = true;
    // "Starting…" goes on the button, not the red line below (Ümit #24999: no red text, not even for a moment).
    note.textContent = "";
    start.textContent = now === "group" ? "Creating…" : "Starting…";
    void (async () => {
      try {
        const fileIds: string[] = [];
        for (const item of going) fileIds.push(item.ref?.id ?? (await uploadFile(item.file!)).id);
        const voiced = going.some((item) => item.voice) && !body.startsWith("🎤");
        const first = voiced ? `🎤 ${body}` : body;
        if (now === "group") {
          const picks = Array.from(memberList.querySelectorAll<HTMLInputElement>("input:checked"), (box) => box.value);
          const id = await createRoom(name, first, picks, conv.id, fileIds);
          dialog.close();
          navigate({ kind: "conversation", id });
          return;
        }
        // A sub-thread's first message goes on the chosen thread (answering its newest message) and starts the sub-thread.
        sent ??= await postJson<PostMessageResponse>(
          "/api/messages",
          parent ? { from: state.me, replyToSeq: parent.lastSeq, text: first, fileIds } : { from: state.me, conversationId: conv.id, text: first, fileIds }
        );
        await postJson(`/api/messages/${sent.message.seq}/title`, { from: state.me, title: name, ...(parent ? { sub: true } : {}) });
        dialog.close();
        // The parent thread's first message loaded, so the sub-thread opens under it (its way back leads there).
        if (parent) await loadEarlierUntil(conv.id, parent.seq);
        location.hash = threadHash(conv.id, sent.message.seq);
      } catch (error) {
        note.textContent = sent
          ? `The first message is posted (#${sent.message.seq}), but the title was not set: ${errorText(error)} Start thread again sets it without posting the message twice.`
          : `Not ${now === "group" ? "created" : "started"}: ${errorText(error)}`;
        start.disabled = false;
        showWhere();
      }
    })();
  });
  dialog.showModal();
  title.focus();
}

/**
 * "Threads…": the conversation's titled threads, searchable; with `starred`, only those whose first message has ★. With
 * `back`, it was opened from another window, told on closing whether a thread was picked.
 */
export function showThreads(conv: Conversation, starred = false, back?: (picked: boolean) => void): void {
  const dialog = h("dialog", "dialog threads-dialog");
  const list = h("div", "threads-list", "Loading…");
  // ✕ at the top right, like New room's (Ümit #19054); "Close window" stays at the bottom (Can, 15 Nov).
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = back ? "Back to New thread (Esc)" : "Close (Esc)";
  close.setAttribute("aria-label", back ? "Back to New thread" : "Close");
  close.addEventListener("click", () => dialog.close());
  // ✎ New thread, beside ✕, like 🔍 and ★ in New thread's head (Ümit #21007, Codex #21008): from New thread it goes back
  // to the draft; otherwise it opens New thread.
  const compose = h("button", "msg-action-btn thread-find-btn");
  setIcon(compose, "pencil");
  compose.type = "button";
  compose.title = "New thread";
  compose.setAttribute("aria-label", "New thread");
  compose.addEventListener("click", () => {
    dialog.close();
    if (!back) newThread(conv);
  });
  const head = h("div", "group-head");
  // "Threads" and the room's name, without "in" between (Ümit #24053, #24054).
  const heading = h("h2", "", "Threads ");
  heading.append(h("span", "threads-room", conversationTitle(conv)));
  head.append(heading, compose, close);
  const filter = h("input", "threads-filter");
  filter.type = "search";
  filter.autocomplete = "off";
  const label = h("label", "threads-filter-label", "Search the threads: their titles and messages");
  label.append(filter);
  // Only the starred ones (Ümit #20827): those whose first message has ★ (bookmarks.ts).
  const onlyStarred = h("input");
  onlyStarred.type = "checkbox";
  onlyStarred.checked = starred;
  const starredLabel = h("label", "settings-check threads-starred");
  starredLabel.append(onlyStarred, " Starred only");
  dialog.append(head, label, starredLabel, list, closeWindowButton(dialog));
  let picked = false;
  dialog.addEventListener("close", () => {
    dialog.remove();
    back?.(picked);
  });
  document.body.append(dialog);
  dialog.showModal();
  if (!starred) filter.focus();

  let asked = 0;
  const load = async (): Promise<void> => {
    const q = filter.value.trim();
    const mine = ++asked;
    let threads: ThreadSummary[];
    try {
      threads = await titledThreads(conv, q);
    } catch (error) {
      if (mine === asked) list.textContent = `Not loaded: ${errorText(error)}`;
      return;
    }
    if (mine !== asked) return; // a newer search has started
    if (onlyStarred.checked) threads = threads.filter((t) => isBookmarked(t.seq));
    if (threads.length === 0) {
      list.textContent = onlyStarred.checked
        ? "No starred thread here. ☆ on a thread's first message stars it."
        : q
          ? "No thread has all those words."
          : "No titled threads here yet. A thread gets its title from the agent that first answers in it.";
      return;
    }
    const item = (t: ThreadSummary, sub: boolean): HTMLButtonElement => {
      const b = h("button", `threads-item${sub ? " threads-item-sub" : ""}`);
      b.type = "button";
      b.append(h("span", "threads-title", `${sub ? "↳ " : ""}${t.title}`), h("span", "threads-meta", threadMeta(t)));
      // With threads on, the thread itself (Opus review S17: it only flashed the first message in the room, so the
      // thread was a second click away), after loading earlier pages back to its first message (a sub-thread's, back to
      // its parent thread's): an older thread's address with its first message not loaded falls back to the room
      // (Astra review S18). With threads off, the first message in the room.
      b.addEventListener("click", () => {
        picked = true;
        dialog.close();
        if (!threadsOn()) return void hooks.showMessage(t.seq);
        void loadEarlierUntil(conv.id, t.parent ?? t.seq).then(() => {
          location.hash = threadHash(conv.id, t.seq);
        });
      });
      return b;
    };
    // Sub-threads under their thread (Ümit #23979), indented; one whose thread is not listed stands on its own, marked.
    list.replaceChildren(...nestedThreads(threads).map(({ thread, sub }) => item(thread, sub)));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  filter.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 250);
  });
  onlyStarred.addEventListener("change", () => void load());
  void load();
}
