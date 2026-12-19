// "Move thread…" in an open thread's ⋯ (Ümit #25684, #25686): laid out as Forward (Ümit #34609: she looked for "new
// thread or existing thread like when I forward", and saw only the rooms). The rooms, projects and groups I am in,
// newest first, under "Rooms", with a search box (nothing written inside it: Ümit #24163) and ✕ to close (no Cancel);
// under them "Where", always there: "Choose room" (a thread of its own there, its title kept), "New thread" (the same,
// under the title in its box) or "Existing thread" (one of the picked room's titled threads, newest first, with a "Find
// a thread" box: it goes in as its sub-thread or its replies; Ümit #34192, this room's too). The Hub moves the thread's
// first message and every reply, numbers kept, and leaves @system's `moved>` note in the room it left (POST
// /api/messages/:seq/move-thread); then the thread (or the one it went into) opens where it is now.
import type { Conversation, MoveThreadResponse, ThreadsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { dictated } from "./dictate";
import { PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { hooks } from "./hooks";
import { loadEarlierUntil, loadMessages } from "./loading";
import { threadHash, viewHash } from "./routing";
import { pushAddress, replaceAddress } from "./nav";
import { conversationAddress, conversationTitle, state, type View } from "./state";
import { titleButton, titleRow } from "./titles";

interface Place {
  conv: Conversation;
  label: string;
  hint: string;
}

/** The rooms, projects and groups I am in, `here` first (only into one of its threads), then the most recently active. */
function places(here: string): Place[] {
  return Array.from(state.conversations.values())
    .filter((c) => (c.kind === "group" || c.kind === "project") && c.members.includes(state.me) && !c.archived && !c.preview)
    .sort((a, b) => (a.id === here ? -1 : b.id === here ? 1 : b.lastMessageAt - a.lastMessageAt))
    .map((c) => {
      const label = conversationTitle(c);
      const address = conversationAddress(c);
      const kind = c.kind === "project" && !c.room ? "project" : c.kind === "group" ? "group" : "room";
      return { conv: c, label, hint: c.id === here ? `this ${kind}` : address && label !== address ? address : kind };
    });
}

/** Opens thread `root` in conversation `id`, where it has just moved: loaded afresh, back to its first message. */
async function openMoved(id: string, root: number): Promise<void> {
  state.caches.delete(id);
  await loadMessages(id);
  const view: View = { kind: "conversation", id };
  pushAddress(viewHash(view));
  hooks.applyView(view);
  await loadEarlierUntil(id, root);
  replaceAddress(threadHash(id, root));
  hooks.applyView(view);
}

/** Why an untitled thread cannot go into a newer one (its messages would answer messages written after them). */
const UNTITLED_NEWER = "Give this thread a title to move it into a newer thread";

/** The move window for thread `root` of `conv`. */
export function moveThread(conv: Conversation, root: number): void {
  if (!state.me) return;
  const title = state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadTitle;
  const all = places(conv.id);
  let shown = all;
  let picked: Place | undefined;
  const dialog = h("dialog", "dialog forward-dialog move-thread-dialog");
  dialog.setAttribute("aria-label", "Move thread");
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const head = h("div", "group-head");
  head.append(h("h2", "", title ? `Move "${title}"` : `Move thread #${root}`), close);
  const hint = h("p", "dialog-hint", "The thread, its replies and its sub-threads move to the room you pick; only that room's members will see it.");
  const search = h("input", "forward-search");
  search.type = "search";
  search.setAttribute("aria-label", "Move to");
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-controls", "move-thread-choices");
  search.setAttribute("aria-expanded", "true");
  search.autocomplete = "off";
  search.setAttribute("autocorrect", "off");
  search.autocapitalize = "off";
  search.spellcheck = false;
  const toRow = h("label", "forward-thread", "To");
  toRow.append(search);
  const list = h("ul", "forward-choices");
  list.id = "move-thread-choices";
  list.setAttribute("role", "listbox");
  const error = h("div", "composer-error");
  error.hidden = true;
  error.setAttribute("role", "alert");
  // Where, Forward's, in its words and always there under the rooms (Ümit #34609). "Choose room" and "New thread" are
  // for another room only: in this one the thread is one already. What the person picked stays through another room;
  // else another room's is "Choose room", as before, and this room's "Existing thread".
  type Where = "room" | "new" | "existing";
  let where: Where = "room";
  let whereChosen: Where | undefined;
  const whereRow = h("fieldset", "forward-where");
  whereRow.append(h("legend", "forward-thread", "Where"));
  const radio = (value: Where, text: string): { row: HTMLLabelElement; input: HTMLInputElement } => {
    const row = h("label", "forward-where-choice");
    const input = h("input");
    input.type = "radio";
    input.name = "move-thread-where";
    input.value = value;
    input.checked = value === where;
    input.addEventListener("change", () => {
      where = whereChosen = value;
      error.hidden = true;
      drawWhere();
      if (value === "new") threadTitle.focus();
    });
    row.append(input, ` ${text}`);
    return { row, input };
  };
  const inRoom = radio("room", "Choose room");
  const asNew = radio("new", "New thread");
  const intoOld = radio("existing", "Existing thread");
  const hereHint = h("div", "forward-where-box");
  hereHint.append(h("p", "dialog-hint", "It is in this room already"));
  // New thread: the thread under the title in this box, its own to begin with, with Forward's 🎤 and ↻ (from its
  // messages, as Rename thread…).
  const threadTitle = h("input", "forward-thread-title");
  threadTitle.type = "text";
  threadTitle.autocomplete = "off";
  threadTitle.maxLength = 80;
  threadTitle.value = title ?? "";
  threadTitle.setAttribute("aria-label", "New thread name");
  threadTitle.addEventListener("input", () => {
    if (threadTitle.value.trim()) error.hidden = true;
  });
  const titleNote = h("p", "bug-note");
  const generate = titleButton(threadTitle, titleNote, () => ({ conversationId: conv.id, for: "thread", thread: root }), "Nothing to write a title from.");
  const newBox = h("div", "forward-where-box");
  newBox.append(titleRow(dictated(threadTitle), generate), ...(generate ? [titleNote] : []));
  const threadFilter = h("input", "threads-filter");
  threadFilter.type = "search";
  threadFilter.autocomplete = "off";
  threadFilter.setAttribute("aria-label", "Find a thread");
  const threadList = h("div", "threads-list forward-thread-list");
  threadList.setAttribute("role", "radiogroup");
  threadList.setAttribute("aria-label", "The thread to move it into");
  // An untitled thread's messages become replies there, so it goes only into an older thread (Ümit #34609): the newer
  // ones are listed, not to be picked, and this says why.
  const newerHint = h("p", "dialog-hint", UNTITLED_NEWER);
  const oldBox = h("div", "forward-where-box");
  oldBox.append(threadFilter, newerHint, threadList);
  whereRow.append(inRoom.row, asNew.row, newBox, hereHint, intoOld.row, oldBox);
  // The room whose threads Existing thread lists, and which load that is: an older load answering late is ignored
  // (Codex #34321).
  let threadsFor = "";
  let threadsLoad = 0;
  let threadsLoading = false;
  let threads: ThreadsResponse["threads"] | undefined;
  /** Existing thread's pick: a thread's first message, or nothing yet. */
  let into: number | undefined;
  // A sub-thread is under this thread already: going "into" it again would only move it.
  const parentOf = state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadParent;
  const send = h("button", "btn btn-primary", "Move thread");
  send.type = "button";
  const actions = h("div", "dialog-actions");
  actions.append(send);
  dialog.append(head, hint, toRow, list, whereRow, error, actions);

  /** One of Existing thread's threads: picked with ✓, as Forward's thread list. */
  const choice = (value: number, label: string, meta: string, disabled = false): HTMLButtonElement => {
    const on = value === into;
    const b = h("button", `threads-item${on ? " picked" : ""}`);
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(on));
    b.disabled = disabled;
    if (disabled) b.title = UNTITLED_NEWER;
    b.append(h("span", "threads-title", `${on ? "✓ " : ""}${label}`), h("span", "threads-meta", meta));
    b.addEventListener("click", () => {
      into = value;
      // Picking a thread is choosing Existing thread: another room then keeps it, with no thread picked (Codex #34857).
      whereChosen = "existing";
      error.hidden = true;
      drawThreads();
    });
    return b;
  };

  /** Existing thread for the picked room: its threads the search keeps. */
  const drawThreads = (): void => {
    threadFilter.hidden = !picked;
    if (!picked) {
      newerHint.hidden = true;
      threadList.replaceChildren(h("p", "dialog-hint", "Pick a room first."));
      return;
    }
    const q = threadFilter.value.trim().toLowerCase();
    const listed = (threads ?? []).filter((t) => t.seq !== parentOf);
    const kept = listed.filter((t) => !q || t.title.toLowerCase().includes(q));
    // A pick the search hides is no pick (Codex #34735): Move would send the thread into one no longer in sight.
    if (into !== undefined && !kept.some((t) => t.seq === into)) into = undefined;
    // An untitled thread's newer ones (begun after its first message) are listed, not to be picked.
    newerHint.hidden = !!title || !kept.some((t) => t.seq > root);
    if (threadsLoading) threadList.replaceChildren(h("p", "dialog-hint", "Loading threads…"));
    else if (!threads) threadList.replaceChildren(h("p", "dialog-hint", "Its threads did not load."));
    else if (kept.length === 0) threadList.replaceChildren(h("p", "dialog-hint", listed.length === 0 ? "No other titled thread there yet." : "No thread by that name."));
    else threadList.replaceChildren(...kept.map((t) => choice(t.seq, t.title, `#${t.seq}`, !title && t.seq > root)));
  };

  /** Where as picked: this room only into one of its threads, and each choice's box only while it is picked. */
  const drawWhere = (): void => {
    const here = picked?.conv.id === conv.id;
    inRoom.input.disabled = here;
    asNew.input.disabled = here;
    hereHint.hidden = !here;
    inRoom.input.checked = where === "room";
    asNew.input.checked = where === "new";
    intoOld.input.checked = where === "existing";
    newBox.hidden = where !== "new";
    oldBox.hidden = where !== "existing";
    drawThreads();
  };

  /** The picked room's threads it may go into (see GET …/threads?movable=). Moving waits until they are there. */
  const loadThreads = async (place: Place): Promise<void> => {
    const load = ++threadsLoad;
    threadsFor = place.conv.id;
    // Another room, another search: its threads all listed again (Codex #34735).
    threadFilter.value = "";
    threadsLoading = true;
    threads = undefined;
    into = undefined;
    where = place.conv.id === conv.id ? "existing" : (whereChosen ?? "room");
    send.disabled = true;
    drawWhere();
    let loaded: ThreadsResponse["threads"] | undefined;
    try {
      loaded = (await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(place.conv.id)}/threads?movable=${root}`)).threads;
    } catch (err) {
      if (load !== threadsLoad) return;
      error.textContent = `Could not load its threads: ${errorText(err)}`;
      error.hidden = false;
    }
    if (load !== threadsLoad) return;
    threadsLoading = false;
    threads = loaded;
    send.disabled = false;
    drawThreads();
  };

  /** Where follows the room picked: its threads, or none while no room is (a search that hides it too). */
  const syncInto = (): void => {
    if (picked && threadsFor !== picked.conv.id) void loadThreads(picked);
    else if (!picked) {
      threadsFor = "";
      threadsLoad++;
      threadsLoading = false;
      threads = undefined;
      into = undefined;
      send.disabled = false;
      drawWhere();
    }
  };

  const draw = (): void => {
    if (shown.length === 0) {
      list.replaceChildren(h("li", "forward-empty", all.length === 0 ? "You are in no other room." : "No room by that name."));
      search.removeAttribute("aria-activedescendant");
      syncInto();
      return;
    }
    // Under Forward's heading, which is no option: the arrows and the highlight count the rooms only.
    const heading = h("li", "forward-group", "Rooms");
    heading.setAttribute("role", "presentation");
    list.replaceChildren(
      heading,
      ...shown.map((place, i) => {
        const on = place === picked;
        const li = h("li", `forward-choice${on ? " selected picked" : ""}`);
        li.id = `move-thread-choice-${i}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(on));
        li.append(h("span", "forward-label", `${on ? "✓ " : ""}${place.label}`), h("span", "forward-hint", place.hint));
        li.addEventListener("click", () => {
          picked = place;
          error.hidden = true;
          draw();
        });
        return li;
      })
    );
    const at = picked ? shown.indexOf(picked) : -1;
    if (at >= 0) {
      search.setAttribute("aria-activedescendant", `move-thread-choice-${at}`);
      list.querySelector(`#move-thread-choice-${at}`)?.scrollIntoView({ block: "nearest" });
    } else search.removeAttribute("aria-activedescendant");
    syncInto();
  };

  let moving = false;
  const move = async (): Promise<void> => {
    // Not while the room's threads are loading: the move would go without the thread being picked (Codex #34321).
    if (moving || threadsLoading) return;
    if (!picked) {
      error.textContent = "Pick the room to move it to.";
      error.hidden = false;
      return;
    }
    if (where === "existing" && into === undefined) {
      error.textContent =
        picked.conv.id === conv.id ? "It is in this room already: pick one of its threads, or another room." : "Pick the thread to move it into.";
      error.hidden = false;
      return;
    }
    const intoThread = where === "existing" ? into : undefined;
    // New thread's title, when it is not the one it has: given once it is there, as Forward titles a file it sends.
    const retitle = where === "new" && threadTitle.value.trim() && threadTitle.value.trim() !== title ? threadTitle.value.trim() : "";
    moving = true;
    send.disabled = true;
    send.textContent = "Moving…";
    error.hidden = true;
    try {
      const res = await postJson<MoveThreadResponse>(`/api/messages/${root}/move-thread`, {
        from: state.me,
        toConversationId: picked.conv.id,
        ...(intoThread === undefined ? {} : { intoThread }),
      });
      state.conversations.set(res.conversation.id, res.conversation);
      dialog.close();
      let titleError = "";
      if (retitle) await postJson(`/api/messages/${root}/title`, { from: state.me, title: retitle }).catch((err) => (titleError = errorText(err)));
      await openMoved(res.conversation.id, intoThread ?? root);
      // Moved all the same: it opens there, and says the title did not change, as Rename thread… does.
      if (titleError) alert(`Moved, but not renamed: ${titleError}`);
    } catch (err) {
      error.textContent = `Not moved: ${errorText(err)}`;
      error.hidden = false;
      send.disabled = false;
      send.textContent = "Move thread";
    } finally {
      moving = false;
    }
  };

  threadFilter.addEventListener("input", drawThreads);
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase().replace(/^[@#]+/, "");
    shown = all.filter((p) => !q || p.label.toLowerCase().includes(q) || p.hint.toLowerCase().includes(q));
    if (picked && !shown.includes(picked)) picked = undefined;
    draw();
  });
  // ↑ ↓ pick among the rooms shown; Enter picks the first while none is, and moves once one is.
  search.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const n = shown.length;
    const at = picked ? shown.indexOf(picked) : -1;
    if (event.key === "ArrowDown" && n > 0) picked = shown[(at + 1) % n];
    else if (event.key === "ArrowUp" && n > 0) picked = shown[at <= 0 ? n - 1 : at - 1];
    else if (event.key === "Enter") {
      if (!picked && shown[0]) picked = shown[0];
      else void move();
    } else return;
    event.preventDefault();
    draw();
  });
  // Enter in New thread's box moves, as Enter in the search does once a room is picked.
  threadTitle.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    void move();
  });
  send.addEventListener("click", () => void move());
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  draw();
  dialog.showModal();
  // Phones: no keyboard over the list until the person taps the search (they mostly pick from the list).
  if (!PHONE.matches) search.focus();
}
