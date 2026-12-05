// "Threads" in a conversation's name menu (Ümit #18992: she wanted the thread about the demo scripts and had only
// search): its titled threads, most recently active first; a click opens the thread's first message (with threads on,
// the thread itself). Read from the Hub, so threads older than the loaded pages are listed too. The box above the list
// searches the threads' titles and messages (Ümit #19056), with no sample text in it (Ümit #18820).
import { SYSTEM_AGENT_ID, THREAD_TITLE_CHARS, type Conversation, type FileRef, type PostMessageResponse, type ThreadsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { askText, closeWindowButton } from "./dialogs";
import { agentDetail, errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { loadEarlierUntil } from "./loading";
import { agents, conversationTitle, state } from "./state";
import { navigate, threadHash } from "./routing";
import { threadsOn } from "./threads";
import { dictated } from "./dictate";
import { isBookmarked } from "./bookmarks";
import { icon, setIcon, type IconName } from "./icons";
import { pastedName } from "./composer";
import { TOUCH, uploadFile } from "./send";
import { suggestions } from "./suggest";
import { createRoom } from "./group";

/**
 * A person renames a thread (Ümit #19745), from ⋯ "Rename thread…" or by tapping its name above the open thread (Ümit
 * #25049: she could not find how to name one); the Hub sends the new title to every open page.
 */
export async function renameThread(conv: Conversation, root: number): Promise<void> {
  const current = state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadTitle ?? "";
  const value = await askText("Rename this thread", "A few words that say what it is about (at most 80 characters).", current);
  if (value === null || value.trim() === "" || value.trim() === current) return;
  try {
    await postJson(`/api/messages/${root}/title`, { from: state.me, title: value.trim() });
  } catch (error) {
    alert(errorText(error));
  }
}

/**
 * "New thread…" in the name's menu (Ümit #19506, #19573): a title and, if wanted, a first message (Ümit #20827: not
 * required; without one the title is the first message). Sending posts it to the conversation, titles it (a person's
 * title makes it a thread at once, no reply needed), and opens the thread. Two icons beside the heading look for an
 * existing thread first (Ümit #20827): 🔍 searches the threads, ★ lists the starred ones. In a root project, "Where" at
 * the top (Ümit #23986) offers a new thread here (as before) or a sub-group: a new room under it; elsewhere there is no
 * choice and no Where.
 */
export function newThread(conv: Conversation): void {
  const dialog = h("dialog", "dialog ask-dialog new-thread-dialog");
  const form = h("form");
  const here = conversationTitle(conv);
  // A sub-group (a room under this project) only from a root project: rooms go under root projects (phase 1: not under rooms).
  const groupable = conv.kind === "project" && !conv.room && !conv.parentId;
  // Where: radio rows, only with more than one choice; the members show only with theirs.
  type Where = "thread" | "group";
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
  if (groupable) {
    choice("thread", `A new thread in ${here}`).checked = true;
    choice("group", `A sub-group: a new room in ${here}`);
  }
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
  titleLabel.append(dictated(title));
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
        if (item.file?.type.startsWith("image/")) {
          const url = URL.createObjectURL(item.file);
          previews.push(url);
          const img = h("img", "staged-preview");
          img.src = url;
          img.alt = item.name;
          li.append(img);
        }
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
  for (const box of [title, text] as HTMLElement[]) {
    box.addEventListener("paste", (event: ClipboardEvent) => {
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
    if (note.textContent === "Give the thread a title.") note.textContent = "";
  });
  const start = h("button", "btn btn-primary", "Start thread");
  start.type = "submit";
  const actions = h("div", "dialog-actions");
  actions.append(start);
  const chosen = (): Where => (where.querySelector<HTMLInputElement>("input[name=where]:checked")?.value as Where | undefined) ?? "thread";
  const showWhere = (): void => {
    const now = chosen();
    members.hidden = now !== "group";
    titleText.textContent = now === "group" ? "Name of the new room" : "Title: what it is about, in a few words";
    start.textContent = now === "group" ? "Create room" : "Start thread";
  };
  where.addEventListener("change", showWhere);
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
  form.append(head, ...(groupable ? [where] : []), titleLabel, members, textLabel, files, note, actions);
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
      note.textContent = now === "group" ? "Give the room a name." : "Give the thread a title.";
      return;
    }
    // Checked here: words said into the box are not held to its length as typed ones are.
    if (name.length > THREAD_TITLE_CHARS) {
      note.textContent = `The ${now === "group" ? "name" : "title"} is ${name.length} characters; at most ${THREAD_TITLE_CHARS}. Shorten it to a few words.`;
      return;
    }
    const body = text.value.trim() || name;
    start.disabled = true;
    // "Starting…" goes on the button, not the red line below (Ümit #24999: no red text, not even for a moment).
    note.textContent = "";
    start.textContent = now === "group" ? "Creating…" : "Starting…";
    void (async () => {
      try {
        const fileIds: string[] = [];
        for (const item of attached) fileIds.push(item.ref?.id ?? (await uploadFile(item.file!)).id);
        const voiced = attached.some((item) => item.voice) && !body.startsWith("🎤");
        const first = voiced ? `🎤 ${body}` : body;
        if (now === "group") {
          const picks = Array.from(memberList.querySelectorAll<HTMLInputElement>("input:checked"), (box) => box.value);
          const id = await createRoom(name, first, picks, conv.id, fileIds);
          dialog.close();
          navigate({ kind: "conversation", id });
          return;
        }
        sent ??= await postJson<PostMessageResponse>("/api/messages", { from: state.me, conversationId: conv.id, text: first, fileIds });
        await postJson(`/api/messages/${sent.message.seq}/title`, { from: state.me, title: name });
        dialog.close();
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
    let threads: ThreadsResponse["threads"];
    try {
      const query = q ? `?q=${encodeURIComponent(q)}` : "";
      threads = (await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(conv.id)}/threads${query}`)).threads;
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
    list.replaceChildren(
      ...threads.map((t) => {
        const b = h("button", "threads-item");
        b.type = "button";
        const replies = t.replies === 1 ? "1 reply" : `${t.replies} replies`;
        b.append(h("span", "threads-title", t.title), h("span", "threads-meta", `#${t.seq} · ${replies} · ${relativeTime(t.lastAt)}`));
        // With threads on, the thread itself (Opus review S17: it only flashed the first message in the room, so the
        // thread was a second click away), after loading earlier pages back to its first message: an older thread's
        // address with its first message not loaded falls back to the room (Astra review S18). With threads off, the
        // first message in the room.
        b.addEventListener("click", () => {
          picked = true;
          dialog.close();
          if (!threadsOn()) return void hooks.showMessage(t.seq);
          void loadEarlierUntil(conv.id, t.seq).then(() => {
            location.hash = threadHash(conv.id, t.seq);
          });
        });
        return b;
      })
    );
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  filter.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 250);
  });
  onlyStarred.addEventListener("change", () => void load());
  void load();
}
