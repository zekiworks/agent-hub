// "Move thread…" in an open thread's ⋯ (Ümit #25684, #25686): laid out as Forward (Ümit #34609: she looked for "new
// thread or existing thread like when I forward", and saw only the rooms). The rooms, projects and groups I am in,
// newest first, under "Rooms", with a search box (nothing written inside it: Ümit #24163) and ✕ to close (no Cancel);
// under them "Where", always there: "Choose room" (a thread of its own there, its title kept), "New thread" (the same,
// under the title in its box) or "Existing thread" (one of the picked room's titled threads, newest first, with a "Find
// a thread" box: it goes in as its sub-thread or its replies; Ümit #34192, this room's too). The Hub moves the thread's
// first message and every reply, numbers kept, and leaves @system's `moved>` note in the room it left (POST
// /api/messages/:seq/move-thread); then the thread (or the one it went into) opens where it is now.
//
// One message, mine or another's, moves in the same window (Ümit #36115: "moving a paragraph in to another room and
// another thread like moving a thread"), from its ⋯ "Move…": "Choose room" puts it in the room as it is, "New thread" makes it a
// thread there under the title in the box, "Existing thread" lists the room's threads and their sub-threads (the
// untitled ones this page loaded too), those begun after it greyed (POST /api/messages/:seq/move). When messages answer
// it, the window asks whether they go too (Ümit #40716): "Only this message", or "With its answers".
import type { Conversation, Message, MoveMessageResponse, MoveThreadResponse, MoveThreadSummary, ThreadsResponse } from "@agent-bus/protocol";
import { api, ApiError, postJson } from "./api";
import { dictated } from "./dictate";
import { PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { hooks } from "./hooks";
import { loadEarlierUntil, loadMessages } from "./loading";
import { nestedThreads } from "./nestedthreads";
import { threadHash, viewHash } from "./routing";
import { pushAddress, replaceAddress } from "./nav";
import { conversationAddress, conversationTitle, state, type View } from "./state";
import { threadsOf } from "./threads";
import { titleButton, titleRow } from "./titles";

interface Place {
  conv: Conversation;
  label: string;
  hint: string;
}

/**
 * The rooms, projects and groups I am in, `here` first (only into one of its threads), then the most recently active.
 * One message's own conversation is listed whatever it is, a DM or @all too, for its threads alone; and a task's is
 * the only one: it stays in its room (Codex #36217).
 */
function places(here: Conversation, one?: Message): Place[] {
  return Array.from(state.conversations.values())
    .filter((c) =>
      one && c.id === here.id
        ? true
        : !one?.task && (c.kind === "group" || c.kind === "project") && c.members.includes(state.me) && !c.archived && !c.preview
    )
    .sort((a, b) => (a.id === here.id ? -1 : b.id === here.id ? 1 : b.lastMessageAt - a.lastMessageAt))
    .map((c) => {
      const label = conversationTitle(c);
      const address = conversationAddress(c);
      const kind =
        c.kind === "dm" ? "direct message" : c.kind === "all" ? "conversation" : c.kind === "project" && !c.room ? "project" : c.kind === "group" ? "group" : "room";
      return { conv: c, label, hint: c.id === here.id ? `this ${kind}` : address && label !== address ? address : kind };
    });
}

/**
 * Opens thread `root` in conversation `id`, where it has just moved: loaded afresh, back to its first message. With
 * `inRoom`, `root` is a message that went into the room as it is (Ümit #36115): the room opens at it.
 */
async function openMoved(id: string, root: number, inRoom = false): Promise<void> {
  state.caches.delete(id);
  await loadMessages(id);
  const view: View = { kind: "conversation", id };
  pushAddress(viewHash(view));
  hooks.applyView(view);
  await loadEarlierUntil(id, root);
  if (inRoom) return hooks.showMessage(root);
  replaceAddress(threadHash(id, root));
  hooks.applyView(view);
}

/** Why an untitled thread cannot go into a newer one (its messages would answer messages written after them). */
const UNTITLED_NEWER = "Give this thread a title to move it into a newer thread";
/** Why a message cannot go into a newer thread (Ümit #24785: it would answer a message written after it). */
const MESSAGE_NEWER = "A message goes only into a thread begun before it";

/** One of Existing thread's threads: its first message, its name, and its thread when it is a sub-thread. */
interface Into {
  seq: number;
  label: string;
  parent?: number;
}

/**
 * The threads `message` may go into in room `id` (Ümit #24785, #36115), newest activity first: the room's titled
 * threads and sub-threads (`titled`, from the Hub, those begun before it first: GET …/threads?before=) and its untitled
 * ones as far as this page loaded them (Can #29928: a thread's replies load when opened); not the thread it is in, nor
 * one whose first message was deleted.
 */
function messageThreads(id: string, titled: ThreadsResponse["threads"], message: Message): Into[] {
  const all = new Map<number, Into & { lastSeq: number }>(titled.map((t) => [t.seq, { seq: t.seq, label: t.title, lastSeq: t.lastSeq, parent: t.parent }]));
  const messages = state.caches.get(id)?.messages ?? [];
  const loaded = threadsOf(messages);
  for (const root of new Set([...loaded.replies.keys(), ...loaded.info.keys()])) {
    const first = messages.find((m) => m.seq === root);
    if (all.has(root) || first?.deletedAt) continue;
    const replies = loaded.replies.get(root) ?? [];
    const info = loaded.info.get(root);
    const since = info ? replies.filter((m) => m.seq > info.lastSeq) : replies;
    const words = (first?.text ?? "").replace(/\s+/g, " ").trim();
    const label = first?.threadTitle ?? `Thread of @${first?.from ?? "?"}: ${words.length > 60 ? `${words.slice(0, 59)}…` : words || "(file)"}`;
    all.set(root, { seq: root, label, lastSeq: since.at(-1)?.seq ?? info?.lastSeq ?? root, parent: loaded.parentOf.get(root) ?? info?.parent });
  }
  const current = threadsOf(state.caches.get(message.conversationId)?.messages ?? []).rootOf.get(message.seq) ?? message.seq;
  return [...all.values()].filter((t) => t.seq !== current && t.seq !== message.seq).sort((a, b) => b.lastSeq - a.lastSeq);
}

/** The move window for thread `root` of `conv`. */
export function moveThread(conv: Conversation, root: number): void {
  moveWindow(conv, root);
}

/** Each thread's latest asking of the Hub by a ⋯ opening (offerMoveThread); dropped once answered. */
const offers = new Map<number, number>();
let offered = 0;

/**
 * Move thread… for thread `root` in a ⋯ (the room's, or its first message's), as the Hub would move it for me now (GET
 * …/move-thread `refused`; Can #36411), asked at each opening: one it refuses, an agent's thread carrying another
 * person's message, @system's or an agent's task, is disabled with why, instead of failing once a room is picked; one
 * it moves (again: the message that kept it moved out since) is enabled, its tooltip its own (`data-title`, else none;
 * Codex #37430). Only the latest opening's answer counts. `button`: that item as it is when the Hub answers (a
 * message's ⋯ may have been drawn again meanwhile). Until the Hub answers (or when it cannot) it stays as it is: its
 * window asks the Hub too, and says why there. On a phone, which shows no tooltip, that window is always the one to say
 * it, so the item stays enabled (Codex #40719).
 */
export function offerMoveThread(root: number, button: () => HTMLButtonElement | null): void {
  const asked = ++offered;
  offers.set(root, asked);
  api<MoveThreadSummary>(`/api/messages/${root}/move-thread`).then(
    ({ refused }) => {
      if (offers.get(root) !== asked) return;
      offers.delete(root);
      const item = button();
      if (!item) return;
      item.disabled = !!refused && !PHONE.matches;
      const title = refused ?? item.dataset.title;
      if (title) item.title = title;
      else item.removeAttribute("title");
    },
    () => undefined
  );
}

/** The move window for `message` of `conv` (move.ts movable; Ümit #36115). */
export function moveMessage(conv: Conversation, message: Message): void {
  moveWindow(conv, message.seq, message);
}

/** The move window for thread `root` of `conv`, or, with `one`, for that message (`root` its number). */
function moveWindow(conv: Conversation, root: number, one?: Message): void {
  if (!state.me) return;
  const title = one ? undefined : state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadTitle;
  const all = places(conv, one);
  let shown = all;
  let picked: Place | undefined;
  const dialog = h("dialog", "dialog forward-dialog move-thread-dialog");
  dialog.setAttribute("aria-label", one ? "Move message" : "Move thread");
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const head = h("div", "group-head");
  head.append(h("h2", "", one ? `Move #${root}` : title ? `Move "${title}"` : `Move thread #${root}`), close);
  const hint = h(
    "p",
    "dialog-hint",
    one?.task
      ? "A task stays in its room: it moves only into one of the room's threads."
      : one
        ? "The message moves to the room you pick; only that room's members will see it."
        : "The thread, its replies and its sub-threads move to the room you pick; only that room's members will see it."
  );
  // Which message, as "Move into a thread…" showed it (Ümit #24785).
  const words = one ? (one.text || one.forwarded?.text || "").replace(/\s+/g, " ").trim() : "";
  const preview = one ? [h("p", "dialog-hint forward-preview", `@${one.from}: ${words.length > 120 ? `${words.slice(0, 119)}…` : words || "(no text)"}`)] : [];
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
  const radio = (name: string, text: string, pick: () => void): { row: HTMLLabelElement; input: HTMLInputElement; label: HTMLSpanElement } => {
    const row = h("label", "forward-where-choice");
    const input = h("input");
    input.type = "radio";
    input.name = name;
    input.addEventListener("change", () => {
      error.hidden = true;
      pick();
    });
    const label = h("span", "", text);
    row.append(input, " ", label);
    return { row, input, label };
  };
  const whereRow = h("fieldset", "forward-where");
  whereRow.append(h("legend", "forward-thread", "Where"));
  const whereChoice = (value: Where, text: string) =>
    radio("move-thread-where", text, () => {
      where = whereChosen = value;
      drawWhere();
      if (value === "new") threadTitle.focus();
    });
  const inRoom = whereChoice("room", "Choose room");
  const asNew = whereChoice("new", "New thread");
  const intoOld = whereChoice("existing", "Existing thread");
  const hereHint = h("div", "forward-where-box");
  hereHint.append(h("p", "dialog-hint", "It is in this room already"));
  // New thread: the thread under the title in this box, its own to begin with, with Forward's 🎤 and ↻ (from its
  // messages, as Rename thread…; a message's from it, as "Name a thread here…").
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
  // An untitled thread's messages become replies there, so it goes only into an older thread (Ümit #34609), and so does
  // a message (Ümit #24785): the newer ones are listed, not to be picked, and this says why.
  const newerReason = one ? MESSAGE_NEWER : UNTITLED_NEWER;
  const newer = (t: Into): boolean => t.seq > root && (!!one || !title);
  const newerHint = h("p", "dialog-hint", newerReason);
  const oldBox = h("div", "forward-where-box");
  oldBox.append(threadFilter, newerHint, threadList);
  whereRow.append(inRoom.row, asNew.row, newBox, hereHint, intoOld.row, oldBox);
  // The room whose threads Existing thread lists, and which load that is: an older load answering late is ignored
  // (Codex #34321).
  let threadsFor = "";
  let threadsLoad = 0;
  let threadsLoading = false;
  let threads: Into[] | undefined;
  /** Existing thread's pick: a thread's first message, or nothing yet. */
  let into: number | undefined;
  // A sub-thread is under this thread already: going "into" it again would only move it.
  const parentOf = one ? undefined : state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadParent;
  const sendText = one ? "Move" : "Move thread";
  const send = h("button", "btn btn-primary", sendText);
  send.type = "button";
  const actions = h("div", "dialog-actions");
  actions.append(send);
  // Before Move thread is pressed: that the whole thread goes, how many messages, and where (Codex #36876), as the Hub
  // counts it (GET …/move-thread), whether or not this page has its messages (Codex #36947); Move thread waits for that
  // count and holds the Hub to exactly those messages (`revision`): one in it since, written or moved in, and it refuses,
  // saying the thread as it is now, to be confirmed again (Codex #36905). A thread the Hub would not move for me says
  // why instead, and Move thread stays disabled (Can #36411).
  const summary = one ? undefined : h("p", "dialog-hint move-thread-summary");
  summary?.setAttribute("aria-live", "polite");
  let counted: MoveThreadSummary | undefined;
  let countError = "";
  // An answered message (Ümit #40716): whether its answers go too, how many messages that is by the Hub's count (GET
  // …/move), or why they may not (Codex #40719). Shown once the Hub said that anything answers it.
  let withAnswers = false;
  const answersRow = h("fieldset", "forward-where");
  const answersChoice = (value: boolean, text: string) =>
    radio("move-answers", text, () => {
      withAnswers = value;
      drawAnswers();
    });
  const alone = answersChoice(false, "Only this message");
  const along = answersChoice(true, "With its answers");
  const answersNote = h("p", "dialog-hint");
  answersNote.setAttribute("aria-live", "polite");
  answersRow.append(h("legend", "forward-thread", "What"), alone.row, along.row, answersNote);
  const drawAnswers = (): void => {
    if (!one || !counted) return;
    const size = counted.messages;
    if (counted.refused || size === 1) withAnswers = false;
    if (size === 1) answersRow.remove();
    else if (!answersRow.isConnected) hint.before(answersRow);
    alone.input.checked = !withAnswers;
    along.input.checked = withAnswers;
    along.input.disabled = !!counted.refused;
    along.label.textContent = `With its answers (${size} messages)`;
    answersNote.textContent = counted.refused
      ? `Its answers stay: ${counted.refused}`
      : withAnswers
        ? `Moves #${root} and the ${size === 2 ? "message" : `${size - 1} messages`} under it, as the Hub counts them now.`
        : "Its answers stay where they are and say that the message they answer was moved.";
  };
  /** Moving waits for the picked room's threads, and for the Hub's count of what goes. */
  const ready = (): boolean => !threadsLoading && counted !== undefined && (!!one || !counted.refused);
  send.disabled = !ready();
  const summarize = (): void => {
    drawAnswers();
    if (!summary) return;
    if (!counted) {
      summary.textContent = countError ? `Could not count the thread's messages: ${countError}` : "Counting the thread's messages…";
      return;
    }
    if (counted.refused) {
      summary.textContent = `Not movable: ${counted.refused}`;
      return;
    }
    const size = counted.messages;
    const replies = size === 1 ? `1 message (#${root}, no replies yet)` : `${size} messages (#${root} and ${size - 1} repl${size === 2 ? "y" : "ies"})`;
    const thread = into === undefined ? undefined : threads?.find((t) => t.seq === into)?.label;
    const to = !picked ? ": pick the room to move it to" : thread !== undefined && where === "existing" ? ` into "${thread}" in ${picked.label}` : ` to ${picked.label}`;
    summary.textContent = `Moves the whole ${parentOf === undefined ? "thread" : "sub-thread"}, ${replies}${to}.`;
  };
  dialog.append(head, ...preview, hint, toRow, list, whereRow, ...(summary ? [summary] : []), error, actions);

  /** One of Existing thread's threads: picked with ✓, as Forward's thread list; a sub-thread indented under its thread. */
  const choice = (value: number, label: string, meta: string, disabled: boolean, sub: boolean): HTMLButtonElement => {
    const on = value === into;
    const b = h("button", `threads-item${sub ? " threads-item-sub" : ""}${on ? " picked" : ""}`);
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(on));
    b.disabled = disabled;
    if (disabled) b.title = newerReason;
    b.append(h("span", "threads-title", `${on ? "✓ " : ""}${sub ? "↳ " : ""}${label}`), h("span", "threads-meta", meta));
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
      summarize();
      return;
    }
    const q = threadFilter.value.trim().toLowerCase();
    const listed = (threads ?? []).filter((t) => t.seq !== parentOf);
    const kept = listed.filter((t) => !q || t.label.toLowerCase().includes(q));
    // A pick the search hides is no pick (Codex #34735): Move would send the thread into one no longer in sight.
    if (into !== undefined && !kept.some((t) => t.seq === into)) into = undefined;
    // Said after that: a thread the search hid is no longer named (Codex #36905).
    summarize();
    newerHint.hidden = !kept.some(newer);
    if (threadsLoading) threadList.replaceChildren(h("p", "dialog-hint", "Loading threads…"));
    else if (!threads) threadList.replaceChildren(h("p", "dialog-hint", "Its threads did not load."));
    else if (kept.length === 0) {
      threadList.replaceChildren(h("p", "dialog-hint", listed.length > 0 ? "No thread by that name." : one ? "No other thread there yet." : "No other titled thread there yet."));
    } else threadList.replaceChildren(...nestedThreads(kept).map(({ thread: t, sub }) => choice(t.seq, t.label, `#${t.seq}`, newer(t), sub)));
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

  /**
   * The picked room's threads it may go into (a thread's: see GET …/threads?movable=; a message's: messageThreads).
   * Moving waits until they are there.
   */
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
    let loaded: Into[] | undefined;
    try {
      // A message's: those begun before it first, sub-threads too (Codex #36217: a room's many newer ones hid them).
      const path = `/api/conversations/${encodeURIComponent(place.conv.id)}/threads?${one ? "before" : "movable"}=${root}`;
      const found = (await api<ThreadsResponse>(path)).threads;
      loaded = one ? messageThreads(place.conv.id, found, one) : found.map((t) => ({ seq: t.seq, label: t.title }));
    } catch (err) {
      if (load !== threadsLoad) return;
      error.textContent = `Could not load its threads: ${errorText(err)}`;
      error.hidden = false;
    }
    if (load !== threadsLoad) return;
    threadsLoading = false;
    threads = loaded;
    send.disabled = !ready();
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
      send.disabled = !ready();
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
    summarize();
  };

  let moving = false;
  const move = async (): Promise<void> => {
    // Not while the room's threads are loading: the move would go without the thread being picked (Codex #34321); nor
    // before the Hub counted what goes: it moves only what the window said (Codex #36947).
    if (moving || !ready()) return;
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
    // A message is a thread there only under a title (a thread keeps its own).
    if (one && where === "new" && !threadTitle.value.trim()) {
      error.textContent = "Name the new thread.";
      error.hidden = false;
      threadTitle.focus();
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
      const body = { from: state.me, toConversationId: picked.conv.id, ...(intoThread === undefined ? {} : { intoThread }) };
      const res = one
        ? await postJson<MoveMessageResponse>(`/api/messages/${root}/move`, { ...body, withAnswers, ...(withAnswers ? { expectedRevision: counted!.revision } : {}) })
        : await postJson<MoveThreadResponse>(`/api/messages/${root}/move-thread`, {
            ...body,
            expectedConversationId: conv.id,
            ...(counted ? { expectedRevision: counted.revision } : {}),
          });
      state.conversations.set(res.conversation.id, res.conversation);
      dialog.close();
      let titleError = "";
      if (retitle) await postJson(`/api/messages/${root}/title`, { from: state.me, title: retitle }).catch((err) => (titleError = errorText(err)));
      await openMoved(res.conversation.id, intoThread ?? root, !!one && where === "room");
      // Moved all the same: it opens there, and says the title did not change, as Rename thread… does.
      if (titleError) alert(`Moved, but not ${one ? "made a thread" : "renamed"}: ${titleError}`);
    } catch (err) {
      // Changed since it was counted: the thread as it is now, to be confirmed again (Codex #36905, #36947).
      const now = err instanceof ApiError && err.status === 409 ? err.body : {};
      const changed = typeof now.messages === "number" && typeof now.revision === "string" ? { messages: now.messages, revision: now.revision } : undefined;
      if (changed) counted = changed;
      summarize();
      error.textContent = `Not moved: ${errorText(err)}${changed ? ` Press ${sendText} again to move it all.` : ""}`;
      error.hidden = false;
      send.disabled = !ready();
      send.textContent = sendText;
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
  api<MoveThreadSummary>(`/api/messages/${root}/${one ? "move" : "move-thread"}`)
    .then((now) => (counted = now))
    .catch((err) => {
      countError = errorText(err);
      if (!one) return;
      error.textContent = `Could not ask the Hub what answers it: ${countError}`;
      error.hidden = false;
    })
    .finally(() => {
      summarize();
      send.disabled = !ready();
    });
  // Phones: no keyboard over the list until the person taps the search (they mostly pick from the list).
  if (!PHONE.matches) search.focus();
}
