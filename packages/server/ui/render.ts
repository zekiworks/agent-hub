// The main pane: header and messages (with quotes, receipts, attachments), and renderAll.
import { addressedPeople, CALL_SYSTEM_SOURCE, chainParent, mentionedIds, RETIRED_AFTER_DAYS, senderLabel, type Conversation, type FileRef, type Message, type Quote, type ReceiptEvent } from "@agent-bus/protocol";
import { callLine, isCallLine } from "./callline";
import { renderFile } from "./attachments";
import { drawCallHere, fitCall } from "./calls";
import { BRAND } from "./brand";
import { setReplyTo, updateComposerState, type Answer } from "./composer";
import { copyText } from "./copy-text";
import { barOneLine, dom, followOn, LOW, nearBottom, PHONE, restoreReadingPosition, stopSwipe, swiping, whenStill } from "./dom";
import { dateTime, dayFormat, dayKey, errorText, fullFormat, nameList } from "./format";
import { shareAllFilesButton } from "./file-share";
import { changeButtons, deleteQuestion, editBox } from "./edit";
import { h } from "./html";
import { presenceDot, presenceLine } from "./presence";
import { hoverRedrawn } from "./hoveractions";
import { hooks } from "./hooks";
import { icon, setIcon, type IconName } from "./icons";
import { renderMarkdown } from "./markdown";
import { setTitleBase } from "./notify";
import { navigate, threadHash, viewHash } from "./routing";
import { replaceAddress } from "./nav";
import { renderSidebar } from "./sidebar";
import { approvalButtons, ownTaskButton, renderTaskBadge } from "./inbox";
import { hostedUnder } from "./hosted";
import { checkLines } from "./requestcheck";
import { linkPreviewsFor } from "./linkpreview";
import { forwardButton, renderForwarded, renderForwards } from "./forward";
import { draggableMessage, movable, movableThread, moveButton, moveTarget } from "./move";
import { moveMessage, moveThread, offerMoveThread } from "./movethread";
import { updateJump } from "./jump";
import { messageActionsFor, renderPane } from "./pane";
import { isPinned, setMessagePinned } from "./pins";
import { bookmarkButton, isBookmarked } from "./bookmarks";
import { renderSpeaking, speakButton } from "./speak";
import { drawMarks, highlightButton, noteTappedPart, reactButton } from "./marks";
import { offerPartReply } from "./partreply";
import { conversationAddress, conversationTitle, listedMembers, participantDisplayName, projectColor, state } from "./state";
import { conversationLink, flashMessage, markCommitLine, markReadParts, markSelected, mentionNodes, mentionsMe, readButton, selectMessage, shownMessage } from "./text";
import { PULSE_MS } from "./toast";
import { noteAttention } from "./attention";
import { inlinedFiles, markInlined, placeInlined } from "./inline";
import { chainLoaded, loadChain, loadMessages, loadThreadStart } from "./loading";
import { activeAt, displayed, foldsThread, knownSubThreads, markThreadRead, openThread, threadsOn, type Threads, unreadIn } from "./threads";
import { nameThreadHere, renameThread, showThreads, startSubThread } from "./threadlist";
import { notSeenYet } from "./unread";
import { startVoiceReply } from "./voice";
import { missedReviewButton, missedReviewNote, noticeRating } from "./reviewlabels";
import { reminderRow } from "./reminders";
import { wasWhispered } from "./whispered";

export function renderAll(): void {
  renderSidebar();
  renderHeader();
  renderMessages();
  updateComposerState();
  renderPane();
}

/**
 * Sets the header's title and the full name list shown on hover; on phones a tap unfolds a title too long for one
 * line (Ümit, 15 Nov), and a new title starts folded again.
 */
function setConvTitle(title: string, names: string): void {
  if (dom.convTitle.textContent !== title) dom.convTitle.classList.remove("expanded");
  dom.convTitle.textContent = title;
  dom.convTitle.title = names;
}

/** The line under the title; without it (barOneLine) it is in the title's tooltip, and in ⋯ (convmenu.ts). */
function setSubtitle(text: string): void {
  dom.convSubtitle.textContent = text;
  if (barOneLine() && text) dom.convTitle.title += `\n${text}`;
}
LOW.addEventListener("change", () => renderHeader());

/** In a DM with a person, a new one too: their dot before the name, and under it whether they are here, in words. */
function drawPresence(): void {
  const { view } = state;
  const conv = view.kind === "conversation" ? state.conversations.get(view.id) : undefined;
  const others = (view.kind === "draft" ? (view.project === undefined ? view.to : []) : conv?.kind === "dm" && conv.members.includes(state.me) ? conv.members : []).filter((id) => id !== state.me);
  const person = others.length === 1 && state.humans.includes(others[0]!) ? others[0]! : undefined;
  if (dom.convPresence.dataset.of === person) return;
  dom.convMenuBtn.querySelector(":scope > .person-dot")?.remove();
  dom.convPresence.hidden = person === undefined;
  dom.convPresence.replaceChildren();
  if (person === undefined) return void delete dom.convPresence.dataset.of;
  dom.convPresence.dataset.of = person;
  dom.convMenuBtn.prepend(presenceDot(person));
  dom.convPresence.append(presenceLine(person));
}

export function renderHeader(): void {
  const view = state.view;
  drawPresence();
  drawCallHere();
  setNameMenu(undefined);
  dom.subgroupsPanel.hidden = true;
  dom.convParent.hidden = true;
  if (view.kind === "draft") {
    const displayNames = nameList(view.to.map(participantDisplayName));
    const title = view.project !== undefined ? `@@${view.project}` : displayNames;
    setConvTitle(title, view.project !== undefined ? title : `You and ${view.to.map((id) => `@${id}`).join(", ")}`);
    setSubtitle(
      view.project !== undefined
        ? `New project "${view.project}", open: anyone can find and join it — created when you send the first message.`
        : `New conversation between you and ${displayNames} — created when you send the first message.`
    );
    setTitleBase(`${title} · ${BRAND}`);
    fitCall();
    return;
  }
  const conv = state.conversations.get(view.id);
  if (!conv) {
    setConvTitle(view.id, view.id);
    setSubtitle("Unknown conversation.");
    setTitleBase(BRAND);
    return;
  }
  const title = conversationTitle(conv);
  setConvTitle(title, conv.kind === "all" ? "Everyone" : `Members: ${nameList(listedMembers(conv).map(participantDisplayName))}`);
  // The title in the text colour (#10099): a project's colour is its band in the list and the Workspace's shared tint.
  setTitleBase(`${title} · ${BRAND}`);
  setNameMenu("tab");
  // With threads on, the name starts a new thread outside DMs.
  if (conv.kind !== "dm" && threadsOn()) {
    dom.convMenuBtn.setAttribute("aria-haspopup", "dialog");
    dom.convMenuBtn.setAttribute("aria-label", `${dom.convTitle.textContent}: start a new thread`);
  }
  // "Parent: @@reading" beside the name, a link to it (Can #11791), where the conversation is under a project I can see.
  const parent = conv.parentId ? state.conversations.get(conv.parentId) : undefined;
  if (parent) {
    dom.convParent.replaceChildren("Parent: ", conversationLink(parent));
    dom.convParent.hidden = false;
  }
  if (conv.kind === "all") {
    setSubtitle(`Everyone. Every agent seen in the last ${RETIRED_AFTER_DAYS} days receives what is written here.`);
  } else {
    const member = conv.members.includes(state.me);
    const membership = member
      ? ""
      : conv.kind === "dm"
        ? " You are viewing agents' DM."
        : conv.kind === "project" && conv.visibility !== "open"
          ? " Ask a member to add you."
          : " You are viewing; you join when you send a message.";
    // A named room or project shows its address, the way links and agents reach it (#10623). No member list: it read
    // as faded grey names; the people and agents are in its settings (Ümit #19176).
    const parts =
      conv.kind === "project"
        ? [conv.title ? conversationAddress(conv) : "", conv.topic ?? "", `${conv.visibility ?? "open"} ${conv.room ? "room" : "project"}`].filter(Boolean)
        : [];
    const level = conv.notify?.[state.me];
    const notify = level ? ` Your notifications: ${level === "mentions" ? "mentions only" : "none"}.` : "";
    const archived = conv.archived ? " Archived: writing in it brings it back." : "";
    setSubtitle(`${parts.join(" · ")}${parts.length > 0 ? "." : ""}${membership}${notify}${archived}`.trim());
  }
  renderSubgroups(conv);
  fitCall();
}

/**
 * The conversation's menu: ⋯ right of 🔍 (Can #20107), on every conversation but a draft: its tab (Can #11480), and
 * more for rooms, projects and groups (`what` says what). The name opens it where it starts no new thread
 * (DMs or threads off); a draft's name is plain text, and on a phone a tap unfolds a long one (phones.ts).
 */
function setNameMenu(what: string | undefined): void {
  dom.convMenuBtn.classList.toggle("no-menu", !what);
  dom.convMoreBtn.hidden = !what;
  if (what) {
    dom.convMenuBtn.setAttribute("aria-haspopup", "menu");
    dom.convMenuBtn.setAttribute("aria-label", `${dom.convTitle.textContent}: ${what}`);
  } else {
    dom.convMenuBtn.removeAttribute("aria-haspopup");
    dom.convMenuBtn.removeAttribute("aria-label");
  }
}

/**
 * A root project's "Sub-groups": the projects and group DMs under it, each a link with its description (a project's
 * topic, a group's members), open or folded as the reader left it. Only those the reader can see are listed.
 */
function renderSubgroups(conv: Conversation): void {
  const children = conv.kind === "project"
    ? Array.from(state.conversations.values())
        .filter((c) => c.parentId === conv.id)
        .sort((a, b) => Number(a.kind !== "project") - Number(b.kind !== "project") || b.lastMessageAt - a.lastMessageAt)
    : [];
  dom.subgroupsPanel.hidden = children.length === 0;
  if (children.length === 0) return;
  dom.subgroupsPanel.style.setProperty("--project-color", projectColor(conv));
  dom.subgroupsSummary.textContent = `Sub-groups (${children.length})`;
  dom.subgroupsList.replaceChildren(
    ...children.map((child) => {
      const li = h("li");
      const link = h("button", "link-btn subgroup-link", conversationTitle(child));
      link.type = "button";
      link.addEventListener("click", () => navigate({ kind: "conversation", id: child.id }));
      // A group DM's title already names its members.
      const description =
        child.kind === "project" ? (child.topic ?? `${child.visibility ?? "open"} ${child.room ? "room" : "project"}`) : `group DM · ${child.members.length} members`;
      const unread = state.unread.get(child.id) ?? 0;
      li.append(link, h("span", "subgroup-desc", ` — ${description}${unread > 0 ? ` · ${unread} unread` : ""}`));
      if (!child.members.includes(state.me)) li.append(h("span", "subgroup-desc", " · you're not in it"));
      return li;
    })
  );
}

/** The conversation and thread whose messages are drawn. */
let drawnView: string | undefined;

/**
 * A thread comes whole (loadChain), however long, but only its newest messages are drawn: with the 3,200 of a real one the
 * page had 284,000 elements, each letter typed took 0.8 s and nothing answered a click (Ümit #47142).
 */
const DRAWN = 150;
/** So many more with each "Load earlier messages". */
const DRAWN_MORE = 300;
/** Of each thread opened: how many of its first messages are not drawn. */
const undrawn = new Map<string, number>();
const viewKey = (id: string): string => `${id}/${state.thread}`;

/** Draws more of the open thread above; false when all of it is. */
export function drawEarlier(): boolean {
  const count = state.view.kind === "conversation" && drawnView === viewKey(state.view.id) && undrawn.get(drawnView);
  if (!count) return false;
  undrawn.set(drawnView!, Math.max(0, count - DRAWN_MORE));
  // Asked for, so not after a glide only, which draws nothing new (antigravity-benchmark #47234).
  stopSwipe(redraw, followOn);
  renderMessages();
  return true;
}

/** Before going to message `seq`: it is drawn, with a few before it, if it is one of the open thread's. */
export function drawBackTo(seq: number): void {
  if (state.view.kind !== "conversation" || drawnView !== viewKey(state.view.id)) return;
  const count = undrawn.get(drawnView);
  const at = count ? displayed(state.caches.get(state.view.id)?.messages ?? []).shown.findIndex((m) => m.seq === seq) : -1;
  if (at < 0 || at >= count!) return;
  undrawn.set(drawnView, Math.max(0, at - 20));
  stopSwipe(redraw, followOn);
  renderMessages();
}

/** Leaving the open thread at its newest message: next time only the newest are drawn again. */
export function drawnToEnd(): void {
  if (drawnView !== undefined) undrawn.delete(drawnView);
}

export function showEmpty(text: string): void {
  drawnView = undefined;
  dom.messageList.replaceChildren();
  dom.loadEarlier.hidden = true;
  // No thread is shown: the "‹ Back to #room › title" bar of one opened before goes (Can #25053: from a thread to a new
  // DM, the bar stayed under the DM's name).
  clearCrumb();
  dom.messageEmpty.hidden = false;
  dom.messageEmpty.textContent = text;
}

/**
 * `changed`: "messages" when nothing but some messages themselves and what is unread is different since the list was
 * drawn; then only the rows of those messages and the threads folded among them are drawn.
 */
export function renderMessages(changed: "all" | "messages" = "all"): void {
  const view = state.view;
  // The same messages, some changed: not under a finger that scrolls them (Ümit #40923). Another room or thread: at once.
  if (swiping()) {
    if (view.kind === "conversation" && drawnView === viewKey(view.id)) return whenStill(redraw);
    stopSwipe(redraw, followOn);
  }
  if (view.kind === "draft") {
    // A new project with nobody named yet: the first message creates it; people and agents come in with its settings.
    showEmpty(
      view.to.length === 0 && view.project !== undefined
        ? `No messages yet. Your first message creates @@${view.project}; then add people and agents in its ⋯ menu.`
        : `No messages yet. Write below to start the conversation with ${nameList(view.to)}.`
    );
    return;
  }
  const cache = state.caches.get(view.id);
  if (!cache) {
    showEmpty("Loading…");
    return;
  }
  // Loaded with threads the other way round (turned on or off since, here or in another browser): loaded again.
  if (!!cache.folded !== threadsOn() && !state.loading.has(view.id)) {
    state.caches.delete(view.id);
    void loadMessages(view.id);
    showEmpty("Loading…");
    return;
  }
  if (cache.messages.length === 0) {
    showEmpty("No messages yet.");
    return;
  }
  // An open thread whose messages are not loaded (with threads on a room loads only a thread's first message, Can
  // #29928): its whole reply chain first.
  if (cache.folded && state.thread !== undefined && !cache.chains?.has(state.thread)) {
    const opened = cache.messages.find((m) => m.seq === state.thread);
    if (!opened || !chainLoaded(view.id, opened)) {
      void loadChain(view.id, state.thread);
      showEmpty("Loading the thread…");
      return;
    }
  }
  dom.messageEmpty.hidden = true;
  let { shown, threads } = displayed(cache.messages);
  // A message opened as a thread's start can turn out to answer an older one, loaded since (codex #22503: Can's thread
  // began on screen at "Is this ready…", its start loaded only after it): the thread is the whole chain, so its address
  // moves to the chain's first message.
  const chainStart = threads && state.thread !== undefined ? threads.rootOf.get(state.thread) : undefined;
  if (chainStart !== undefined && chainStart !== state.thread) {
    state.thread = chainStart;
    replaceAddress(threadHash(view.id, chainStart));
    ({ shown, threads } = displayed(cache.messages));
  }
  const inThread = threads && state.thread !== undefined && shown[0]?.seq === state.thread;
  // The open thread's first loaded message answers one older than the page holds: fetch back to it (then again, until
  // the chain's real start is here); threads are built from loaded messages only (threads.ts).
  const parentSeq = inThread ? chainParent(shown[0]) : undefined;
  if (parentSeq !== undefined && parentSeq < shown[0]!.seq && cache.hasEarlier && !cache.messages.some((m) => m.seq === parentSeq)) {
    loadThreadStart(view.id, parentSeq);
  }
  // A thread whose start is older than what is loaded (its bar named it, Can #29795): fetched back to it, then shown.
  const first = cache.messages[0]!.seq;
  if (threads && state.thread !== undefined && !inThread && state.thread < first && cache.hasEarlier) {
    loadThreadStart(view.id, state.thread);
    showEmpty("Loading the thread…");
    return;
  }
  // An address naming a thread that is not here (not loaded, or not a thread): the room.
  if (threads && state.thread !== undefined && !inThread) {
    replaceAddress(viewHash(view));
    state.thread = undefined;
  }
  // Reading further up, the messages in view stay where they are (Can #37151): a thread above them going down to its
  // new reply, or older messages a refresh after a reconnect brought, moved them by the height of what changed above.
  // The browser keeps a view in place by a node it showed, which may be drawn anew here. Taken before anything changes.
  const place = nearBottom() ? undefined : readingPlace();
  renderCrumb(view.id, inThread ? shown[0] : undefined, threads, cache.messages);
  const key = viewKey(view.id);
  if (inThread && !undrawn.has(key)) undrawn.set(key, shown.length > DRAWN * 1.5 ? shown.length - DRAWN : 0);
  // Never past the newest ones: a long branch may have left the thread meanwhile.
  let skip = inThread ? Math.min(undrawn.get(key)!, Math.max(0, shown.length - DRAWN)) : 0;
  if (skip > 0 && drawnView === key) {
    // One of those left out was moved or deleted: what is drawn stays drawn (Codex #47233).
    // By the first row still here, as a sub-thread at the bottom goes back up when it loses its replies (#47260).
    for (const row of dom.messageList.querySelectorAll<HTMLElement>(":scope > .msg[data-seq]")) {
      const at = shown.findIndex((m) => m.seq === Number(row.dataset.seq));
      if (at < 0) continue;
      skip = Math.min(skip, at);
      break;
    }
  }
  if (inThread) undrawn.set(key, skip);
  dom.loadEarlier.hidden = inThread ? skip === 0 : !cache.hasEarlier;
  // In a thread (not a sub-thread: one level), each message but its first can start a sub-thread (Ümit #23979), except
  // those a sub-thread already starts below.
  branchFrom = inThread && threads && !threads.parentOf.has(state.thread!) ? state.thread : undefined;
  aboveSubs.clear();
  if (branchFrom !== undefined && threads) {
    const bySeq = new Map(cache.messages.map((m) => [m.seq, m]));
    for (const [start, parent] of threads.parentOf) {
      if (parent !== branchFrom) continue;
      for (let up = chainParent(bySeq.get(start)); up !== undefined && up !== branchFrom && !aboveSubs.has(up); up = chainParent(bySeq.get(up))) aboveSubs.add(up);
    }
  }

  const nodes: HTMLElement[] = [];
  const drawn = changed === "messages" && drawnView === viewKey(view.id) ? rowsDrawn() : undefined;
  let lastDay = "";
  let previous: Message | undefined;
  // A thread folded under its first message (in the room; a sub-thread in its thread) sits at its newest reply: its day
  // is that reply's, and it starts a block of its own.
  const isThread = (m: Message) => foldsThread(m, threads);
  for (const message of skip ? shown.slice(skip) : shown) {
    const at = activeAt(message, threads);
    const day = dayKey(at);
    if (day !== lastDay) {
      nodes.push(h("li", "day-divider", dayFormat.format(at)));
      lastDay = day;
    }
    const continued =
      previous !== undefined &&
      !isThread(message) &&
      !isThread(previous) &&
      dayKey(previous.createdAt) === day &&
      previous.from === message.from &&
      message.createdAt - previous.createdAt < 5 * 60_000;
    // The last one also says who has seen it.
    const old = isThread(message) || message.seq === state.thread || message === shown.at(-1) ? undefined : drawn?.get(String(message.seq));
    const from = old && drawnFrom.get(old);
    if (old && from?.message === message && from.continued === continued && from.previousSeq === previous?.seq) {
      nodes.push(old);
      previous = message;
      continue;
    }
    const li = renderMessage(message, continued, previous?.seq, threads);
    if (threads && (!inThread || threads.parentOf.get(message.seq) === state.thread)) threadBar(li, view.id, message, threads);
    nodes.push(li);
    previous = message;
  }
  // "Seen by" belongs under my newest message; a thread moved to the bottom is not that.
  const last = shown.at(-1);
  seenLine(last && !isThread(last) ? last : undefined, nodes.at(-1));
  putRows(nodes);
  drawnView = key;
  if (place) keepPlace(place);
  markOpenThread(threads);
  renderSpeaking();
  updateJump();
}

/** The open thread is read up to its own newest message (its sub-threads are read when opened), once that can be seen. */
export function markOpenThread(threads?: Threads): void {
  const { view, thread } = state;
  if (view.kind !== "conversation" || thread === undefined || notSeenYet(view.id)) return;
  const known = threads ?? displayed(state.caches.get(view.id)?.messages ?? []).threads;
  if (known?.rootOf.get(thread) === thread) markThreadRead(view.id, thread, known.replies.get(thread)?.at(-1)?.seq ?? thread);
}

const redraw = (): void => renderMessages();

/** What each row was drawn from; its buttons act on that message. */
const drawnFrom = new WeakMap<Element, { message: Message; continued: boolean; previousSeq: number | undefined }>();

/** The rows of the list as they stand: messages by number, days by their text. */
const rowsDrawn = (): Map<string, HTMLElement> => new Map([...dom.messageList.children].map((row) => [rowKey(row as HTMLElement), row as HTMLElement]));
const rowKey = (row: HTMLElement): string => row.dataset.seq ?? `day ${row.textContent}`;

/**
 * Makes `nodes` the list, leaving every row in place that was drawn from the same message and looks the same. All rows
 * taken out and put back were all laid out again: in a thread of 1,500 messages Safari's engine stood still for 2 to 5
 * seconds each time (Ümit #42129).
 */
function putRows(nodes: readonly HTMLElement[]): void {
  const list = dom.messageList;
  const before = rowsDrawn();
  const rows = nodes.map((node) => {
    const old = before.get(rowKey(node));
    return old && drawnFrom.get(old)?.message === drawnFrom.get(node)?.message && old.isEqualNode(node) ? old : node;
  });
  keepInUse(list, rows);
  const stay = new Set<Element>(rows);
  for (const row of [...list.children]) if (!stay.has(row)) row.remove();
  let at = list.firstElementChild;
  for (const row of rows) {
    if (row === at) at = at.nextElementSibling;
    else list.insertBefore(row, at);
  }
}

/** The messages in view, from the top, each with where its top was on the screen. */
function readingPlace(): Array<{ seq: string; top: number }> {
  const view = dom.messageScroll.getBoundingClientRect();
  const place: Array<{ seq: string; top: number }> = [];
  for (const li of dom.messageList.querySelectorAll<HTMLElement>(":scope > .msg")) {
    const box = li.getBoundingClientRect();
    if (box.top >= view.bottom) break;
    if (box.bottom > view.top && li.dataset.seq) place.push({ seq: li.dataset.seq, top: box.top });
  }
  return place;
}

/**
 * Scrolls the list drawn again so that the first of `place` still among the same messages is where it was: one that
 * went elsewhere (a thread gone down to its new reply) is passed over.
 */
function keepPlace(place: Array<{ seq: string; top: number }>): void {
  const drawn = place.map(({ seq }) => dom.messageList.querySelector<HTMLElement>(`:scope > .msg[data-seq="${seq}"]`));
  for (const [i, li] of drawn.entries()) {
    if (!li) continue;
    const next = drawn.slice(i + 1).find((n) => n);
    if (next && !(li.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    dom.messageScroll.scrollTop += li.getBoundingClientRect().top - place[i]!.top;
    return;
  }
}

/**
 * What is in use among the messages shown in `from`, kept as `nodes` replace them: a player someone started, and the
 * buttons of a message whose ⋯ column is open or that is under the mouse (a message arriving, a "conversations" frame;
 * they closed under the pointer as a person reached for Move…, Codex #36217).
 */
export function keepInUse(from: ParentNode, nodes: readonly HTMLElement[]): void {
  for (const [key, file] of playersInUse(from)) {
    const [seq, id] = key.split("/");
    const shown = nodes.find((n) => n.dataset.seq === seq)?.querySelector(`.msg-file[data-file="${CSS.escape(id!)}"]`);
    if (shown !== file) shown?.replaceWith(file);
  }
  for (const old of from.querySelectorAll<HTMLElement>(".msg:is(.msg-hovered, .msg-tapped), .msg:has(> .msg-actions-open)")) {
    const now = nodes.find((n) => n.dataset.seq === old.dataset.seq && n.classList.contains("msg"));
    if (now && now !== old) keepActions(old, now);
  }
}

/** Message `old`'s buttons as they were (⋯ column open, up under the mouse or a finger's tap) on `now`, it drawn again. */
function keepActions(old: HTMLElement, now: HTMLElement): void {
  const actions = now.querySelector<HTMLElement>(":scope > .msg-actions");
  if (actions && old.querySelector(":scope > .msg-actions-open")) {
    actions.classList.add("msg-actions-open");
    actions.querySelector(".msg-overflow-btn")?.setAttribute("aria-expanded", "true");
    // Move thread… the Hub refused as this ⋯ opened stays so (offerMoveThread; Can #36411).
    const refused = old.querySelector<HTMLButtonElement>(".msg-move-thread-btn:disabled");
    const move = actions.querySelector<HTMLButtonElement>(".msg-move-thread-btn");
    if (refused && move) {
      move.disabled = true;
      move.title = refused.title;
    }
  }
  if (old.classList.contains("msg-tapped")) now.classList.add("msg-tapped");
  hoverRedrawn(old, now);
}

/**
 * The attachments whose player someone started (a video, a voice message), by message and file. A redraw moves them
 * into the redrawn list instead of new, stopped ones: a reply moving a thread down redraws the whole room, and stopped
 * the video being watched (Ümit #27450: a demo cut off when another message came). Moved within one task, a playing
 * element never counts as having left the page, so it plays on.
 */
function playersInUse(from: ParentNode): Map<string, HTMLElement> {
  const kept = new Map<string, HTMLElement>();
  for (const media of from.querySelectorAll<HTMLMediaElement>(".msg-file > video, .msg-file > audio")) {
    if (media.paused && media.currentTime === 0) continue;
    const file = media.parentElement!;
    const seq = file.closest<HTMLElement>(".msg")?.dataset.seq;
    if (seq && file.dataset.file) kept.set(`${seq}/${file.dataset.file}`, file);
  }
  return kept;
}

/**
 * A new newest message of the open conversation, added at the end instead of drawing the whole list again: drawing
 * every message and laying the list out anew for each arrival made a busy room slower by the minute, until typing
 * froze (Ümit #14171; Safari's engine on a copy of #agent hub: 0.2 → 0.6 s stalls in 3 minutes). With threads on, a
 * reply into a thread the room shows folded only redraws that thread's bar. False when it is neither (then the caller
 * draws the list).
 */
export function appendMessage(message: Message): boolean {
  const view = state.view;
  if (view.kind !== "conversation") return false;
  const messages = state.caches.get(view.id)?.messages;
  if (!messages || messages.at(-1)?.seq !== message.seq || !dom.messageEmpty.hidden) return false;
  const { shown, threads } = displayed(messages);
  if (shown.at(-1)?.seq !== message.seq) {
    // For another thread than the open one and its sub-threads: nothing here changes (Ümit #42129).
    if (threads && state.thread !== undefined && drawnView === viewKey(view.id)) {
      const its = threads.rootOf.get(message.seq) ?? message.threadId ?? message.seq;
      if (its !== state.thread && message.threadId !== state.thread && threads.parentOf.get(its) !== state.thread) return true;
    }
    // Folded into a thread of the room: only its root's bar changes, when the thread is already the last one shown;
    // otherwise it moves down to the bottom, and the caller draws the list.
    const root = threads?.rootOf.get(message.seq);
    const rootLi = root === undefined ? null : dom.messageList.querySelector<HTMLElement>(`:scope > .msg[data-seq="${root}"]`);
    const rootMessage = messages.find((m) => m.seq === root);
    if (!threads || !rootLi || !rootMessage || state.thread !== undefined) return false;
    if (rootLi !== dom.messageList.querySelector(":scope > .msg:last-of-type")) return false;
    // A person's reply just turned a chain into a thread (Can #14532): its earlier replies, in the room until now, go.
    if (threads.replies.get(root!)?.some((m) => dom.messageList.querySelector(`:scope > .msg[data-seq="${m.seq}"]`))) return false;
    threadBar(rootLi, view.id, rootMessage, threads);
    return true;
  }
  const previous = shown.at(-2);
  const lastLi = dom.messageList.querySelector<HTMLElement>(":scope > .msg:last-of-type");
  if (!previous || !lastLi || Number(lastLi.dataset.seq) !== previous.seq) return false;
  const nodes: HTMLElement[] = [];
  // The message above may be a thread moved down to its newest reply: its day and block are that reply's.
  const previousIsThread = foldsThread(previous, threads);
  const newDay = dayKey(message.createdAt) !== dayKey(activeAt(previous, threads));
  if (newDay) nodes.push(h("li", "day-divider", dayFormat.format(message.createdAt)));
  const continued = !newDay && !previousIsThread && previous.from === message.from && message.createdAt - previous.createdAt < 5 * 60_000;
  const li = renderMessage(message, continued, previous.seq, threads);
  if (threads && state.thread === undefined) threadBar(li, view.id, message, threads);
  nodes.push(li);
  lastLi.querySelector(":scope > .msg-seen")?.remove();
  seenLine(message, li);
  dom.messageList.append(...nodes);
  if (threads && state.thread !== undefined) {
    markOpenThread(threads);
    renderCrumb(view.id, shown[0], threads, messages);
  }
  renderSpeaking();
  updateJump();
  return true;
}

/**
 * A thread root's bar in the room, or a sub-thread's in its thread (Ümit #23979): its title when it has one (Can
 * #17615), how many replies, how many new, who wrote last; a click or Enter opens it. In the room a thread's new replies
 * include those in its sub-threads. A thread with unread replies that mention me gets a thick white-yellow border and
 * the sidebar's two red dots after its title (Can #20744).
 */
function threadBar(li: HTMLElement, conversationId: string, root: Message, threads: Threads): void {
  li.querySelector(":scope > .thread-bar")?.remove();
  const replies = threads.replies.get(root.seq) ?? [];
  // What the Hub said of it: with threads on a room loads only a thread's first message (Can #29928), or a reply stands
  // in for a thread that starts before what is loaded (Can #29795). Replies loaded since add to that.
  const info = threads.info.get(root.seq);
  const start = threads.starts.get(root.seq);
  const title = start ? start.title : (root.threadTitle ?? info?.title);
  const since = info ? replies.filter((m) => m.seq > info.lastSeq) : replies;
  const total = (info?.replies ?? 0) + since.length;
  const opens = info?.seq ?? root.seq;
  // A thread started with "New thread…" has its bar before anyone answers, so it shows in the room (Ümit #19573).
  if (total === 0 && !title && !start) return;
  const sub = threads.parentOf.has(root.seq);
  // Whether any reply is unread, not how many (Can #29935); in the room a thread's sub-threads count too.
  const unread = [unreadIn(conversationId, opens, info, since)];
  const subs = new Set([...threads.parentOf].filter(([, parent]) => parent === root.seq).map(([s]) => s));
  for (const s of knownSubThreads(opens)) subs.add(s.seq);
  for (const s of subs) {
    const subInfo = threads.info.get(s) ?? knownSubThreads(opens).find((k) => k.seq === s);
    const loaded = threads.replies.get(s) ?? [];
    unread.push(unreadIn(conversationId, s, subInfo, subInfo ? loaded.filter((m) => m.seq > subInfo.lastSeq) : loaded));
  }
  const fresh = unread.some((u) => u.any);
  const forMe = unread.some((u) => u.forMe);
  const last = threads.latest.get(root.seq);
  const bar = h("button", `thread-bar${sub ? " thread-bar-sub" : ""}${fresh ? " thread-bar-new" : ""}${forMe ? " thread-bar-mention" : ""}`);
  bar.type = "button";
  const count = total === 0 ? "no replies yet" : `${total} ${total === 1 ? "reply" : "replies"}`;
  const dots: HTMLElement[] = [];
  if (forMe) {
    const pair = h("span", "attention-dots thread-mention-dots");
    pair.append(h("span", "attention-dot"), h("span", "attention-dot"));
    pair.title = "A new reply here mentions you";
    dots.push(pair);
  }
  bar.append(
    ...(title
      ? [h("span", "thread-count", `↳ ${title}`), ...dots, h("span", "thread-last", count)]
      : [h("span", "thread-count", `↳ ${count}`), ...dots]),
    ...(fresh ? [h("span", "thread-new", "new")] : []),
    ...(last ? [h("span", "thread-last", `last @${last.from} ${dateTime(last.createdAt)}`)] : [])
  );
  const what = `${title ? ` "${title}"` : ""}: ${count}${fresh ? ", new replies" : ""}${forMe ? ", one mentioning you" : ""}`;
  const kind = sub ? "sub-thread" : "thread";
  bar.title = `Open the ${kind}${what}`;
  bar.setAttribute("aria-label", `Open the ${kind} of #${opens}${what}`);
  bar.addEventListener("click", (event) => {
    event.stopPropagation();
    location.hash = threadHash(conversationId, opens);
  });
  // A message of mine dragged onto the bar goes into this thread (Ümit #24785).
  moveTarget(bar, opens, title);
  const actions = li.querySelector(":scope > .msg-actions");
  if (actions) actions.before(bar);
  else li.append(bar);
}

/** "Thread of @x: its first words", for a thread with no title. */
function untitledName(root: Message): string {
  const words = root.text.replace(/\s+/g, " ").trim();
  return `Thread of @${root.from}: ${words.length > 60 ? `${words.slice(0, 59)}…` : words || "(file)"}`;
}

function setBackName(name: string): void {
  dom.backBtn.title = name;
  dom.backBtn.setAttribute("aria-label", name);
}

/**
 * No thread's bars, large or small, and a phone's ← leads nowhere a thread shown before did (Codex #46278: while the next
 * one loaded, it still went there). A thread that still loads is left for its room (phones.ts).
 */
function clearCrumb(): void {
  dom.threadCrumb.hidden = dom.barThread.hidden = true;
  dom.threadCrumb.replaceChildren();
  dom.barThread.replaceChildren();
  delete dom.backBtn.dataset.above;
  const conv = openThread() !== undefined && state.view.kind === "conversation" ? state.conversations.get(state.view.id) : undefined;
  setBackName(conv ? `Back to ${conversationTitle(conv)}` : "Conversations");
}

/**
 * Above an open thread: "‹ Back to #room › its title" (Can #17615), else "thread of @x: …"; the room a click (or Enter)
 * away (Can #14203). Above a sub-thread (Ümit #23979): "‹ Back to <its thread's title> › its title", back to the thread.
 */
function renderCrumb(conversationId: string, root: Message | undefined, threads: Threads | undefined, messages: readonly Message[]): void {
  if (!root) return clearCrumb();
  dom.threadCrumb.hidden = dom.barThread.hidden = false;
  const conv = state.conversations.get(conversationId);
  const parentSeq = threads?.parentOf.get(root.seq);
  const parent = parentSeq === undefined ? undefined : messages.find((m) => m.seq === parentSeq);
  // A button that reads as one: "‹ Back to #room" (Ümit #14688, #14705: the lilac name alone was not found); a phone
  // has its ← instead (styles.css).
  const above = parent ? (parent.threadTitle ?? untitledName(parent)) : conv ? conversationTitle(conv) : "the room";
  const hash = parent ? threadHash(conversationId, parent.seq) : viewHash({ kind: "conversation", id: conversationId });
  const goesBack = (back: HTMLButtonElement): HTMLButtonElement => {
    back.type = "button";
    back.title = parent ? "Back to the thread (Esc)" : "Back to the room (Esc)";
    back.addEventListener("click", () => (location.hash = hash));
    return back;
  };
  // A phone's ← is the only way back there, and takes the same step (phones.ts; Ümit #46211).
  dom.backBtn.dataset.above = hash;
  setBackName(`Back to ${above}`);
  const back = goesBack(h("button", "thread-back", "‹ Back"));
  back.append(h("span", "thread-back-to", ` to ${above}`));
  const n = threads?.replies.get(root.seq)?.length ?? 0;
  const start = untitledName(root);
  // The name is a button with ✎: one tap renames the thread, or names it when it has none yet (Ümit #25049: she could
  // not find how to name or rename one; ⋯ "Rename thread…" stays).
  const named = (name: string, as = "thread-title"): HTMLButtonElement => {
    const title = h("button", as);
    title.type = "button";
    title.append(h("span", `${as}-text`, name));
    title.title = root.threadTitle ? `Rename this thread\n${start}` : `Give this thread a name\n${start}`;
    if (conv) title.addEventListener("click", () => void renameThread(conv, root.seq));
    return title;
  };
  const title = named(root.threadTitle ?? "Name this thread");
  title.append(icon("pencil"));
  // The › and "All threads" open the conversation's thread list (Ümit #19009: from an open thread she looked there).
  const sep = h("button", "thread-sep", "›");
  const all = h("button", "link-btn thread-all", "All threads");
  for (const b of [sep, all]) {
    b.type = "button";
    b.title = "All threads in this conversation";
    if (conv) b.addEventListener("click", () => void showThreads(conv));
  }
  const count = n === 0 ? "no replies yet" : `${n} ${n === 1 ? "reply" : "replies"}`;
  dom.threadCrumb.replaceChildren(back, sep, title, h("span", "thread-meta", count), all);
  // In the small bar the room's name is the way back; how many replies there are is in the thread's tooltip.
  const room = goesBack(h("button", "bar-room", above));
  room.title += `\n${above}`;
  room.setAttribute("aria-label", `Back to ${above}`);
  const thread = named(root.threadTitle ?? start, "bar-title");
  thread.title += `\n${count}`;
  const between = h("span", "bar-sep", "›");
  between.setAttribute("aria-hidden", "true");
  dom.barThread.replaceChildren(room, between, thread);
}

/** Someone saw the conversation (Ümit #12323): only the newest message's "Seen by" line changes. */
export function updateSeenLine(): void {
  const view = state.view;
  const cache = view.kind === "conversation" ? state.caches.get(view.id) : undefined;
  const shown = cache ? displayed(cache.messages) : undefined;
  const last = shown?.shown.at(-1);
  const li = last ? dom.messageList.querySelector<HTMLElement>(`:scope > .msg[data-seq="${last.seq}"]`) : null;
  if (!last || !li) return;
  li.querySelector(":scope > .msg-seen")?.remove();
  // A thread moved to the bottom of the room (a sub-thread, of its thread) is not my newest message.
  if (foldsThread(last, shown?.threads)) return;
  seenLine(last, li);
}

/**
 * "Seen by can" under my message when it is the newest (Ümit #12323): the people in the conversation who have seen it
 * (agents have their receipts).
 */
function seenLine(last: Message | undefined, li: HTMLElement | undefined): void {
  if (!last || !li || last.from !== state.me) return;
  const conv = state.conversations.get(last.conversationId);
  const by = (conv?.members ?? []).filter((id) => id !== state.me && state.humans.includes(id) && (conv?.seen?.[id] ?? 0) >= last.createdAt);
  if (by.length === 0) return;
  const line = h("div", "msg-seen", `Seen by ${nameList(by)}`);
  const actions = li.querySelector(":scope > .msg-actions");
  if (actions) actions.before(line);
  else li.append(line);
}

/** The open thread whose messages may start sub-threads (Ümit #23979), set as the list is drawn; undefined elsewhere. */
let branchFrom: number | undefined;
/** Its messages a sub-thread starts below (up its reply chain): none of them starts one (one level). */
const aboveSubs = new Set<number>();

/**
 * A page outside the room with a message box of its own: a bug's (Ümit #39533). Its messages have the room's buttons,
 * and those that act in the room act on the page: replies go into its box (`answer`), edit and delete happen in place,
 * `redraw` drawing it again. `seq` is the message the page is about, whose state and Edit the page shows itself.
 */
export interface OwnPage {
  seq: number;
  answer: Answer;
  redraw: () => void;
}

/**
 * `previousSeq`: the message shown just above it; a reply to that one needs no quote (Can #14203). `threads`: the
 * loaded page's, with threads on (a message can then be moved into another one; Ümit #24785).
 * `elsewhere`: drawn outside its conversation (Bookmarks, Can #30205), with the room's buttons; those that act in the
 * room (reply, edit, delete) open it there first, or act on the page when it is an OwnPage. The ones only the room
 * offers (a sub-thread) are left out.
 */
function renderMessage(message: Message, continued: boolean, previousSeq?: number, threads?: Threads, elsewhere: boolean | OwnPage = false): HTMLLIElement {
  const page = typeof elsewhere === "object" ? elsewhere : undefined;
  const human = message.fromKind === "human";
  const li = h("li", `msg ${human ? "msg-human" : "msg-agent"}`);
  if (message.from === state.me) li.classList.add("msg-mine");
  else if (message.text && mentionsMe(message.text)) li.classList.add("msg-mentions-me");
  if (continued) li.classList.add("msg-continued");
  if (isCallLine(message)) li.classList.add("msg-call");
  li.dataset.seq = String(message.seq);
  drawnFrom.set(li, { message, continued, previousSeq });
  if (state.replyTo?.conversationId === message.conversationId && state.replyTo.seq === message.seq) li.classList.add("msg-replying");

  const head = h("div", "msg-head");
  const address = senderLabel(message);
  const displayName = participantDisplayName(message.from);
  const sender = h("button", "msg-sender", `${displayName}${address.slice(message.from.length)}`);
  sender.type = "button";
  sender.title = `${human ? "Human" : "Agent — click to open a direct conversation"}\nAddress: @${address}`;
  if (!human) sender.addEventListener("click", () => navigate({ kind: "draft", to: [message.from] }));
  head.append(sender, h("span", `kind-tag ${human ? "kind-human" : "kind-agent"}`, human ? "human" : "agent"));
  // Human messages written while the bus checks who humans are: written signed in, or not. A key, not a ✓
  // (Ümit #17935: next to "Sent · not seen yet" a green tick read as "delivered" or "seen").
  if (message.verified === true) {
    const badge = h("span", "verified-tag");
    setIcon(badge, "key-round");
    badge.title = "Signed in with a passkey or password: really them";
    badge.setAttribute("aria-label", "signed in with a passkey or password");
    head.append(badge);
  } else if (message.verified === false) {
    const badge = h("span", "unverified-tag", "not verified");
    badge.title = "Written without signing in: anyone on the LAN could have written this";
    head.append(badge);
  }
  const time = h("time", "msg-time", dateTime(message.createdAt));
  time.dateTime = new Date(message.createdAt).toISOString();
  time.title = fullFormat.format(message.createdAt);
  head.append(messageNumberButton(message), time);
  // Changed by its writer (Ümit #10890): said quietly, the time in the tooltip.
  if (message.editedAt && !message.deletedAt) {
    const edited = h("span", "msg-edited", "edited");
    edited.title = `Edited ${fullFormat.format(message.editedAt)}`;
    head.append(edited);
  }
  li.append(head);
  // Moved by someone else than its writer (Codex #36475): what it answers here is theirs, not its writer's. Outside the head,
  // which a message following its writer's last one hides; who only, never where it was.
  if (message.movedBy && !message.deletedAt) li.append(h("div", "msg-moved", `Moved here by @${message.movedBy}`));
  // Outside the head so grouped messages (whose head is hidden) can be replied to too. Shown on hover, or on phones
  // (no hover) after tapping the message. Clicking Reply again cancels.
  const actions = h("div", "msg-actions");
  const deleted = !!message.deletedAt;
  const speak = message.text && !deleted ? speakButton(message) : undefined;
  // A forwarded copy has no text of its own, only the quoted one (Ümit #24795): it is copied and marked read like any.
  const quoted = message.text || message.forwarded?.text;
  const read = quoted && !deleted ? readButton(message.seq) : undefined;
  const copy = quoted && !deleted ? copyButton(message) : undefined;
  // ↪ shows it to someone else (Can #12470).
  const forward = state.me && !deleted ? forwardButton(message) : undefined;
  // Every file at once to another app, beside Forward (Ümit #37402: seven demo films for WhatsApp, Mail or X).
  const shareAll = deleted ? undefined : shareAllFilesButton(message.seq, [...message.files, ...(message.forwarded?.files ?? [])]);
  // Into another thread of the room (Ümit #24785), or to another room (Ümit #36115): my own messages, agents', and other
  // people's in a room I am in (move.ts mayMove), answered or not (Ümit #40716). A thread's first message moves with its whole thread (Ümit #36864).
  const canMove = movable(message, threads);
  const wholeThread = !canMove && !!threads && movableThread(message, threads);
  const move = canMove ? moveButton(message) : wholeThread ? moveButton(message, threads) : undefined;
  // ☆ saves it in my own bookmarks, ★ drops it (Can #11065); a deleted one keeps its ★ so it can still be dropped here.
  const bookmark = !deleted || isBookmarked(message.seq) ? bookmarkButton(message) : undefined;
  // Take it as a task for myself, into my inbox (Can #12197); people only.
  const ownTask = state.me && (!deleted || state.ownTasks.some((t) => t.seq === message.seq)) ? ownTaskButton(message.seq) : undefined;
  // 📌 for members: pins the message in its conversation, or unpins it (#10757).
  const pin = !deleted && state.conversations.get(message.conversationId)?.members.includes(state.me) ? pinButton(message) : undefined;
  // ✎ 🗑 on my own messages (Ümit #10890), 🗑 alone on an agent's (Can #36411), in the row beside Reply, not at the end
  // of ⋯: the column grew until its last buttons were off screen (Ümit #36114, #36244: "all, desktop phone both").
  const changes = page?.seq === message.seq ? [] : changeButtons(message, page?.redraw);
  const replyBtn = h("button", "msg-action-btn msg-reply-btn");
  setIcon(replyBtn, "reply");
  replyBtn.type = "button";
  replyBtn.title = "Reply to the whole message (quotes it); click again to cancel";
  replyBtn.setAttribute("aria-label", "Reply to whole message");
  replyBtn.addEventListener("click", () => {
    if (page) return page.answer(message);
    const same = state.replyTo?.conversationId === message.conversationId && state.replyTo.seq === message.seq;
    setReplyTo(same ? undefined : message);
  });
  const voiceReply = !deleted && state.me ? h("button", "msg-action-btn msg-voice-reply-btn") : undefined;
  if (voiceReply) {
    setIcon(voiceReply, "mic");
    voiceReply.type = "button";
    voiceReply.title = "Record a voice reply";
    voiceReply.setAttribute("aria-label", `Record a voice reply to message #${message.seq}`);
    voiceReply.addEventListener("click", () =>
      page ? page.answer(message, undefined, true) : startVoiceReply({ kind: "conversation", id: message.conversationId }, message)
    );
  }
  // Starts a sub-thread at this message (Ümit #23979): in an open thread, on its messages but its first, and not on a
  // sub-thread's start. In ⋯ only, its one place (Ümit #25702, #25942: no ⑂ beside paragraphs or in the visible row).
  const branchable =
    !elsewhere && !deleted && !!state.me && branchFrom !== undefined && message.seq !== branchFrom && message.threadParent === undefined && !aboveSubs.has(message.seq);
  const branch = branchable ? h("button", "msg-action-btn msg-branch-btn") : undefined;
  if (branch) {
    setIcon(branch, "git-branch");
    branch.type = "button";
    branch.title = "Start a sub-thread here";
    branch.setAttribute("aria-label", `Start a sub-thread at message #${message.seq}`);
    branch.addEventListener("click", () => {
      const conv = state.conversations.get(message.conversationId);
      if (conv) startSubThread(conv, message);
    });
  }
  // In the room, an untitled message's ⋯ names a thread there (Ümit #25883: she found neither a name nor a ⑂ on a reply
  // in the room): its reply chain becomes that thread, which then opens.
  const nameable = !!threads && state.thread === undefined && !deleted && !!state.me && !message.threadTitle && message.threadParent === undefined && !threads.starts.has(message.seq);
  const nameIt = nameable ? h("button", "msg-action-btn msg-name-thread-btn") : undefined;
  if (nameIt) {
    setIcon(nameIt, "tag");
    nameIt.type = "button";
    nameIt.title = "Name a thread here…";
    nameIt.setAttribute("aria-label", `Name a thread at message #${message.seq}`);
    nameIt.addEventListener("click", () => {
      const conv = state.conversations.get(message.conversationId);
      if (conv) void nameThreadHere(conv, message);
    });
  }
  // Extensions' buttons (Can #32103, #32109): Bugs' "File a bug about this message", with what is selected in it. The
  // selection is taken when ⋯ is pressed too, in case pressing a button lets it go.
  let selectedAtMenu = "";
  const extensionButtons = deleted || !state.me ? [] : messageActionsFor(message).map(({ id, action }) => {
    const b = h("button", `msg-action-btn msg-ext-btn msg-ext-${id}`);
    setIcon(b, action.icon);
    b.type = "button";
    b.title = action.title(message);
    b.setAttribute("aria-label", action.title(message));
    b.addEventListener("click", () => {
      action.run(message, selectedIn(li) || selectedAtMenu);
    });
    return b;
  });
  // Visible row: Copy, Mark read/seen, Reply, and ✎ 🗑 on my own. In More, Forward is first and Task occupies Forward's
  // old position immediately above voice reply (Can #16356). Icons only, here too (Ümit #19759); each says what it does
  // on hover. "Should have been reviewed" (⚑) where Review is set up and the message got no notice (Can #23788).
  const extra = h("div", "msg-actions-extra");
  const extraColumn = h("div", "msg-actions-extra-column");
  const extraButtons = [...extensionButtons, forward, shareAll, move, branch, nameIt, speak, bookmark, pin, ownTask, missedReviewButton(message), voiceReply];
  for (const button of extraButtons) {
    if (button) extraColumn.append(button);
  }
  extra.append(extraColumn);
  // A button pressed among the message's buttons folds ⋯, before the button acts (Ümit #14607: recording or writing, the
  // screen is for the message box). A redraw no longer folds it (Codex #36217: renderMessages keeps it open), so an Edit
  // that draws its box, or a Delete that asks, would have it over them: ✎ and 🗑 in the row too (Codex #36385).
  actions.addEventListener(
    "click",
    (event) => {
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      // Share all files' first tap only fetches: ⋯ stays open for the tap that shares (Ümit #37402).
      if (!button || button === overflow || button.dataset.keepMenu !== undefined) return;
      actions.classList.remove("msg-actions-open");
      overflow.setAttribute("aria-expanded", "false");
    },
    true
  );
  const overflow = h("button", "msg-action-btn msg-overflow-btn", "⋯");
  overflow.type = "button";
  overflow.title = "More message actions";
  overflow.setAttribute("aria-label", `More buttons for message #${message.seq}`);
  overflow.setAttribute("aria-expanded", "false");
  overflow.addEventListener("pointerdown", () => (selectedAtMenu = selectedIn(li)));
  overflow.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = actions.classList.toggle("msg-actions-open");
    overflow.setAttribute("aria-expanded", String(open));
    if (!open) return;
    // Move thread… as the Hub would move it now (Can #36411): in the room only the thread's first message is loaded, so
    // only the Hub sees what the thread carries. Answered after a redraw, it goes on the message drawn now.
    if (wholeThread) {
      offerMoveThread(message.seq, () =>
        li.isConnected ? (move ?? null) : dom.messageList.querySelector<HTMLButtonElement>(`:scope > .msg[data-seq="${message.seq}"] .msg-move-thread-btn`)
      );
    }
    bounceActionColumn(extraColumn);
    const keepVisible = () => {
      if (!actions.classList.contains("msg-actions-open")) return;
      revealActions(actions);
      keepActionsInView(li);
    };
    const afterOpen = (after: TransitionEvent) => {
      if (after.propertyName !== "grid-template-rows") return;
      extra.removeEventListener("transitionend", afterOpen);
      extra.removeEventListener("transitioncancel", afterOpen);
      keepVisible();
    };
    extra.addEventListener("transitionend", afterOpen);
    extra.addEventListener("transitioncancel", afterOpen);
    requestAnimationFrame(keepVisible);
  });
  if (copy) actions.append(copy);
  if (read) actions.append(read);
  // 🙂 and 🖍 for the paragraph tapped (Ümit #27997, #28009: on a phone, selecting words brings the phone's own menu).
  if (!deleted && state.me && message.text) actions.append(reactButton(message), highlightButton(message));
  if (!deleted) actions.append(replyBtn);
  actions.append(...changes);
  if (extraColumn.childElementCount > 0) actions.append(overflow, extra);
  if (elsewhere && !page) inItsRoom(actions, [replyBtn, ...changes], message.seq);
  li.addEventListener("mouseenter", () => {
    if (elsewhere && !page) return;
    pointedMessage = li;
    keepActionsInView(li);
  });
  li.addEventListener("click", (event) => {
    if ((event.target as Element).closest("a, button, audio, img, input, textarea, summary, .msg-edit, .msg-delete-ask")) return;
    noteTappedPart(li, message.seq, event.target);
    // Selecting text inside it is not a click on it.
    if (String(getSelection() ?? "").trim()) return;
    // Outside the room the frame and the room's selection stay as they are; a tap on a phone shows its buttons.
    if (elsewhere) {
      if (PHONE.matches && li.classList.toggle("msg-tapped")) requestAnimationFrame(() => revealActions(actions));
      return;
    }
    // Selection keeps a navigation target visible and, on phones, identifies whose actions are open. The whole-message
    // frame is one toggle: clicking anywhere in the selected message steps out again (Can #15873).
    const again = state.selectedSeq === message.seq;
    selectMessage(again ? undefined : message.seq);
    if (!again) noteAttention(message.seq, "tapped");
    if (!PHONE.matches) return;
    tapOpen(li, message.seq, !again, actions);
  });

  // A reply to the message right above it shows no quote of it (Can #14203); one to a paragraph keeps it, since it
  // says which part (codex-ui #14204).
  // On a bug's page every comment answers the bug: that quote says nothing. Nor does, in a call's thread, over every
  // sentence, that the call was started (Ümit #42912).
  const callBegan = isCallLine(message) || (state.thread !== undefined && message.quote?.seq === state.thread && message.quote.text.startsWith(`${CALL_SYSTEM_SOURCE}> 📞`));
  if (message.quote && !callBegan && (message.quote.part || (message.quote.seq !== previousSeq && message.quote.seq !== page?.seq))) li.append(renderQuote(message.quote));
  const misplaced = deleted ? undefined : misplacedRow(message, canMove, threads);
  if (misplaced) li.append(misplaced);
  if (deleted) {
    li.classList.add("msg-deleted");
    // An agent's message a person deleted says by whom (Can #36411); the writer's own deletion is just "Message deleted".
    const gone = h("div", "msg-text msg-deleted-text", message.deletedBy ? `Message deleted by @${message.deletedBy}` : "Message deleted");
    if (message.deletedAt) gone.title = `Deleted by ${message.deletedBy ?? message.from} ${fullFormat.format(message.deletedAt)}`;
    li.append(gone);
  } else {
    const box = editBox(message, page?.redraw);
    if (box) li.append(box);
    else if (message.text) {
      const text = isCallLine(message) ? renderCallLine(message, previousSeq) : renderText(message);
      li.append(text);
      // The first page link's card (Can #33015), then a still card for each linked video file (Codex #34585).
      if (state.me) li.append(...linkPreviewsFor(text));
    }
  }
  // A forwarded copy, under the forwarder's note (Can #12470).
  if (message.forwarded && !deleted) li.append(renderForwarded(message.forwarded, message.seq));
  if (!deleted && state.me && (!elsewhere || page)) offerPartReply(li, message, page?.answer);
  // ✓ / ✕ under a review notice, or "Should have been reviewed" saved on a message without one (reviewlabels.ts).
  const graded = noticeRating(message) ?? missedReviewNote(message);
  if (graded) li.append(graded);
  // ✕ Cancel under @system's reminder answer, or what became of it (reminders.ts; Can #24370).
  const reminder = reminderRow(message);
  if (reminder) li.append(reminder);
  // Attachments `/inline{#n}` shows in the text are not listed again (Can #14170).
  const inText = deleted || !message.text.includes("/inline") ? new Set<FileRef>() : inlinedFiles(message.text, message.files);
  const listed = message.files.filter((f) => !inText.has(f));
  if (listed.length > 0) {
    const files = h("ul", "msg-files");
    for (const file of listed) files.append(renderFile(file, message.seq, deleted ? undefined : message, page?.answer));
    // Phones: a voice message is mostly its player, which keeps every tap for itself, so its buttons (🗑 among them)
    // were out of reach (Ümit #13297). ⋯ next to it opens them, as a tap on a written message does.
    if (!deleted && message.files.some((f) => f.mimeType.startsWith("audio/"))) {
      const more = h("button", "msg-action-btn msg-more-btn", "⋯");
      more.type = "button";
      more.title = "This message's buttons";
      more.setAttribute("aria-label", `Buttons for message #${message.seq}`);
      more.addEventListener("click", () => {
        if (elsewhere) {
          if (li.classList.toggle("msg-tapped")) requestAnimationFrame(() => revealActions(actions));
          return;
        }
        const open = state.tappedSeq !== message.seq;
        selectMessage(open ? message.seq : undefined);
        tapOpen(li, message.seq, open, actions);
      });
      const item = h("li", "msg-more");
      item.append(more);
      files.append(item);
    }
    li.append(files);
  }
  // Where it was forwarded, for its readers (only they get the message).
  const forwards = renderForwards(message);
  if (forwards) li.append(forwards);
  // A bug's page says its state itself, and who got what is the room's matter: receipts are not followed there.
  const badge = page?.seq === message.seq ? null : renderTaskBadge(message);
  if (badge) li.append(badge);
  // What another agent says of a request for a yes (Ümit #50046), before the buttons that answer it.
  const check = checkLines(message);
  if (check) li.append(check);
  const hosted = hostedUnder(message);
  if (hosted) li.append(hosted);
  // An agent asks me for a yes: ✓ Approve and ✕ Deny right here (Ümit #49552). Only in the room: what is kept for it
  // there must not move to a card (Codex #49709).
  const decide = elsewhere ? undefined : approvalButtons(message);
  if (decide) li.append(decide);
  const receipts = page ? null : renderReceipts(message);
  if (receipts) li.append(receipts);
  if (message.from === state.me && !deleted && wasWhispered(message.seq)) {
    const line = h("div", "msg-whispered");
    setIcon(line, "mic", "Only this room heard you");
    li.append(line);
  }
  const ask = deleteQuestion(message, page?.redraw);
  if (ask) li.append(ask);
  // Last: on phones it is a row under the message (on wider screens it floats top right).
  li.append(actions);
  if (canMove) draggableMessage(li, message);
  drawMarks(li, message);
  markReadParts(li, message.seq);
  if (!elsewhere && state.selectedSeq === message.seq) markSelected(li);
  if (!elsewhere && state.tappedSeq === message.seq) li.classList.add("msg-tapped");
  const pulsed = pulseAt(message);
  if (pulsed !== undefined) {
    li.classList.add("msg-pulse");
    // A redraw mid-pulse carries on where it was instead of starting again.
    li.style.animationDelay = `-${Math.round(pulsed)}ms`;
  }
  return li;
}

/**
 * "⚠ May be in the wrong place: @umit usually sends "v3 room" somewhere else" on a person's message whose first line
 * names a room or thread they send that line elsewhere (Ümit #35075). Where is not said (Codex #35131: everyone who
 * reads the message sees this; the writer was told where before sending). For the writer, Move… where the Hub already
 * moves it: a thread's first message to another room (Move thread…), or a message to another room or thread (Move…,
 * Ümit #36115).
 */
function misplacedRow(message: Message, canMove: boolean, threads: Threads | undefined): HTMLElement | undefined {
  const flag = message.misplaced;
  // Agents' replies carry it for their deliveries only; the person's message shows it.
  if (!flag || flag.seq !== undefined) return undefined;
  const mine = !!state.me && flag.from === state.me;
  const who = mine ? "you usually send" : `@${flag.from} usually sends`;
  const row = h("div", "msg-misplaced", `⚠ May be in the wrong place: ${who} "${flag.header}" somewhere else`);
  const conv = state.conversations.get(message.conversationId);
  const startsThread = !!threads && (threads.replies.has(message.seq) || threads.info.has(message.seq));
  const move = !mine ? undefined : conv && startsThread ? () => moveThread(conv, message.seq) : conv && canMove ? () => moveMessage(conv, message) : undefined;
  if (move) {
    const button = h("button", "link-btn msg-misplaced-move", "Move…");
    button.type = "button";
    button.addEventListener("click", move);
    row.append(" ", button);
  }
  return row;
}

/** The text selected inside message `li`, trimmed; "" when nothing is, or the selection reaches outside it. */
function selectedIn(li: HTMLElement): string {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !li.contains(selection.anchorNode) || !li.contains(selection.focusNode)) return "";
  return selection.toString().trim();
}

/** A message as its room draws it, with its buttons, for a list outside the room: the Bookmarks panel (Can #30205). */
export function renderElsewhere(message: Message): HTMLLIElement {
  return renderMessage(message, false, undefined, undefined, true);
}

/** A message of `page`, as its room draws it, with its buttons acting on the page; `previousSeq`: the one above it. */
export function renderOnPage(message: Message, page: OwnPage, previousSeq?: number): HTMLLIElement {
  return renderMessage(message, false, previousSeq, undefined, page);
}

/**
 * `buttons` of a message drawn outside its room act in the room: until the message is shown there, a click opens it
 * there (its thread too), then does what it does. A reply is then written where it is read, and edit and delete happen
 * in place. Caught on the way down, before the buttons' own handlers.
 */
function inItsRoom(actions: HTMLElement, buttons: readonly HTMLButtonElement[], seq: number): void {
  actions.addEventListener(
    "click",
    (event) => {
      const button = buttons.find((b) => b.contains(event.target as Node));
      if (!button || shownMessage(seq)) return;
      event.stopPropagation();
      void hooks.showMessage(seq).then(() => {
        if (shownMessage(seq)) button.click();
      });
    },
    { capture: true }
  );
}

/** The unread messages of the conversation just opened, and when their pulse began (set at their first drawing). */
let pulse: { conversationId: string; since: number; start?: number } | undefined;

/**
 * Opening a conversation with unread messages: they pulse once, a flash that fades back, while its banners fade out
 * (Can #11976). `since`: what I had read up to.
 */
export function pulseUnread(conversationId: string, since: number): void {
  pulse = { conversationId, since };
}

/** How far into its pulse `message` is, if it is one of the unread ones still pulsing. */
function pulseAt(message: Message): number | undefined {
  if (!pulse || pulse.conversationId !== message.conversationId) return undefined;
  if (message.createdAt <= pulse.since || message.from === state.me) return undefined;
  pulse.start ??= performance.now();
  const elapsed = performance.now() - pulse.start;
  if (elapsed < PULSE_MS) return elapsed;
  pulse = undefined;
  return undefined;
}

/**
 * More opens like one physical drop (Can #16377): every button starts at the first button's row, moves downward at
 * the same constant speed, then returns at half that speed. The bottom button overshoots by three button rows;
 * each button above overshoots half as far as the one below it. Their different distances therefore finish naturally,
 * without a fixed stagger or spring easing. A row is a button plus the gap to the next: measured by the button's own
 * height, 1.5 buttons fell 6 px short of what the eye counts (Can #16762).
 */
function bounceActionColumn(column: HTMLElement): void {
  const buttons = [...column.querySelectorAll<HTMLElement>(":scope > .msg-action-btn")];
  for (const button of buttons) button.getAnimations().forEach((animation) => animation.cancel());
  if (buttons.length === 0 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const firstTop = buttons[0]!.offsetTop;
  const row = buttons.length > 1 ? buttons[1]!.offsetTop - firstTop : buttons[0]!.getBoundingClientRect().height;
  const bottomOvershoot = row * 3;
  const downSpeed = 0.8; // CSS pixels per millisecond; return speed is exactly half.
  const last = buttons.length - 1;
  buttons.forEach((button, index) => {
    const startDistance = Math.max(0, button.offsetTop - firstTop);
    const overshoot = bottomOvershoot / 2 ** (last - index);
    const downMs = (startDistance + overshoot) / downSpeed;
    const backMs = overshoot / (downSpeed / 2);
    const duration = downMs + backMs;
    button.animate(
      [
        { transform: `translateY(${-startDistance}px)`, offset: 0 },
        { transform: `translateY(${overshoot}px)`, offset: downMs / duration },
        { transform: "translateY(0)", offset: 1 },
      ],
      { duration, easing: "linear" }
    );
  });
}

/**
 * Phones: a tapped message's buttons open as a row under it; at the lower edge that row was below the visible
 * messages (Ümit #11869). Scroll the messages just enough to show it, nothing else moves.
 */
function revealActions(actions: HTMLElement): void {
  const { scroller, bottom } = viewOf(actions);
  const below = actions.getBoundingClientRect().bottom - bottom + 8;
  if (below > 0) scroller.scrollBy({ top: below, behavior: "smooth" });
}

/**
 * What scrolls `el`, and the top and bottom of what is seen of it: the room's messages, or a bug's page between the bar
 * at its top and its comment box.
 */
function viewOf(el: HTMLElement): { scroller: HTMLElement; top: number; bottom: number } {
  const page = el.closest(".bug-page");
  const scroller = page?.closest<HTMLElement>(".pane-host, .pane-dialog") ?? dom.messageScroll;
  const box = scroller.getBoundingClientRect();
  return {
    scroller,
    top: page?.querySelector(".bug-nav")?.getBoundingClientRect().bottom ?? box.top,
    bottom: page?.querySelector(".bug-reply")?.getBoundingClientRect().top ?? box.bottom,
  };
}

/** Phones: opens (or closes) message `seq`'s row of buttons; only one message has it open. */
function tapOpen(li: HTMLElement, seq: number, open: boolean, actions: HTMLElement): void {
  for (const other of dom.messageList.querySelectorAll(".msg-tapped")) other.classList.remove("msg-tapped");
  state.tappedSeq = open ? seq : undefined;
  if (!open) return;
  li.classList.add("msg-tapped");
  requestAnimationFrame(() => revealActions(actions));
}

/**
 * Computers: a message's buttons sit at its top right. On a long message read further down that top was out of view,
 * so clicking a paragraph seemed to give no buttons until scrolling back up (Ümit #13234). The buttons of the
 * message under the pointer follow the top of the visible messages, down to the message's end.
 */
function keepActionsInView(li: HTMLElement): void {
  const actions = li.querySelector<HTMLElement>(":scope > .msg-actions");
  if (!actions || PHONE.matches) return;
  const above = viewOf(li).top - li.getBoundingClientRect().top;
  actions.style.top = above > 0 ? `${Math.max(4, Math.min(above + 4, li.offsetHeight - actions.offsetHeight - 4))}px` : "";
}

let pointedMessage: HTMLElement | undefined;
document.addEventListener("scroll", () => pointedMessage?.isConnected && keepActionsInView(pointedMessage), { passive: true, capture: true });

/**
 * "✓" once every agent recipient has it (seen or not: seen is not shown, it took too much room in groups). Otherwise
 * what is still open: "✓ 3 · ○ waiting: @a · ○ held: @b (offline) · ✕ expired: @c". Names and times are in the
 * tooltip. Null when there are no agent recipients, unless an agent wrote it for people. A receipt not delivered yet is
 * "held" while its agent is offline, "waiting" while it is online. A list of more than RECEIPT_NAMES names shows its
 * count only ("○ 24 held (offline)", "for 5 people", "woke 40 agents"); a click on the line shows the names, another
 * hides them (Can #26151: an @all message's line ran to eight rows).
 */
const RECEIPT_NAMES = 3;
/** Messages whose receipt line shows every name (clicked open); kept across redraws. */
const openReceipts = new Set<number>();

function renderReceipts(message: Message): HTMLDivElement | null {
  const { receipts } = message;
  // Agents it names (@mentions; a DM's or group DM's members) that were retired when it was written, not seen for
  // RETIRED_AFTER_DAYS before it and not since, and got no receipt: it was not sent to them (Can #26173: "make clear
  // nobody got it").
  const conv = state.conversations.get(message.conversationId);
  const named = new Set([...mentionedIds(message.text), ...(conv && conv.kind !== "all" && conv.kind !== "project" ? conv.members : [])]);
  const retiredBefore = message.createdAt - RETIRED_AFTER_DAYS * 24 * 3600_000;
  const skipped = state.participants
    .filter((p) => p.retired && p.id !== message.from && named.has(p.id) && p.lastSeenAt < retiredBefore && !receipts.some((r) => r.to === p.id))
    .map((p) => p.id);
  const isHuman = (id: string) => state.humans.includes(id);
  const people = conv ? addressedPeople(message, conv, isHuman).map(participantDisplayName) : [];
  // An agent with only people around it: the line still says whom its message is for (Codex #38998). A person's own
  // message to people needs none.
  const forPeopleOnly = receipts.length === 0 && skipped.length === 0;
  if (forPeopleOnly && (people.length === 0 || message.fromKind !== "agent")) return null;
  // Also those who left since, or whose room it was before it moved: not named, but it did not go to nobody.
  const namesPerson = addressedPeople(message, { kind: "all", members: [] }, isHuman).length > 0;
  const offline = (to: string) => state.participants.find((p) => p.id === to)?.online !== true;
  const delivered = receipts.filter((r) => r.deliveredAt !== null);
  const expired = receipts.filter((r) => r.deliveredAt === null && r.expired === true);
  const held = receipts.filter((r) => r.deliveredAt === null && r.expired !== true && offline(r.to));
  const waiting = receipts.filter((r) => r.deliveredAt === null && r.expired !== true && !offline(r.to));
  const status =
    waiting.length + held.length > 0 ? "receipts-pending" : expired.length > 0 || (receipts.length === 0 && !forPeopleOnly) ? "receipts-expired" : "receipts-delivered";
  const el = h("div", `msg-receipts ${status}`);
  el.dataset.receipts = String(message.seq);
  // A message sent to one session of an agent names it (`alpha-2`).
  const label = (r: (typeof receipts)[number]) => (r.session === undefined ? r.to : `${r.to}-${r.session}`);
  const woken = message.wake?.map(participantDisplayName);
  // Whom it would have woken had the wake budget not held it (Can #36508): they get a delayed turn instead (#36486).
  const wouldWake = message.wouldWake?.map(participantDisplayName);
  const line = (all: boolean): string => {
    const many = (list: readonly string[]) => !all && list.length > RECEIPT_NAMES;
    // `mark` "○"/"✕", `word` "held": "○ held: @a, @b" or, for many, "○ 24 held".
    const part = (list: typeof receipts, mark: string, word: string, after = "") => {
      if (list.length === 0) return "";
      const ids = list.map(label);
      return many(ids) ? `${mark} ${ids.length} ${word}${after}` : `${mark} ${word}: ${ids.join(", ")}${after}`;
    };
    const forPeople = people.length > 0 ? `for ${many(people) ? `${people.length} people` : people.join(", ")}` : "";
    if (forPeopleOnly) return forPeople;
    let text =
      receipts.length === 0
        ? "no agent recipients"
        : delivered.length === receipts.length
          ? "✓"
          : [delivered.length ? `✓ ${delivered.length}` : "", part(waiting, "○", "waiting"), part(held, "○", "held", " (offline)"), part(expired, "✕", "expired")]
              .filter(Boolean)
              .join(" · ");
    if (skipped.length > 0) {
      const ids = skipped.map(participantDisplayName);
      text += `${receipts.length === 0 ? ":" : " ·"} ${many(ids) ? `${ids.length} agents` : ids.join(", ")} not seen for ${RETIRED_AFTER_DAYS} days`;
    }
    // The people it is for, then whom it started a turn for (Can, 15 Nov: wake lists); the other agents take it in at
    // their next turn. "woke nobody" only when it is for no person either (Ümit #38984).
    // Renamed agents show their name here too, as in the sidebar and the title (Opus launch review, 26 Nov).
    if (forPeople) text += ` · ${forPeople}`;
    if (wouldWake && receipts.length > 0) {
      text += many(wouldWake) ? ` · would wake ${wouldWake.length} agents (held by the wake budget)` : ` · would wake: ${wouldWake.map((name) => `@${name}`).join(", ")} (held by the wake budget)`;
    } else if (woken && receipts.length > 0) text += woken.length === 0 ? (namesPerson ? "" : " · woke nobody") : many(woken) ? ` · woke ${woken.length} agents` : ` · woke ${woken.join(", ")}`;
    return text;
  };
  const short = line(false);
  const full = line(true);
  el.textContent = openReceipts.has(message.seq) ? full : short;
  if (short !== full) {
    el.classList.add("msg-receipts-folds");
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    el.setAttribute("aria-expanded", String(openReceipts.has(message.seq)));
    const toggle = () => {
      const open = !openReceipts.has(message.seq);
      if (open) openReceipts.add(message.seq);
      else openReceipts.delete(message.seq);
      el.textContent = open ? full : short;
      el.setAttribute("aria-expanded", String(open));
    };
    el.addEventListener("click", (event) => {
      // Not also a tap on the message (its row of buttons on a phone).
      event.stopPropagation();
      toggle();
    });
    el.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggle();
    });
  }
  el.title = receipts
    .map((r) =>
      r.deliveredAt !== null
        ? `${label(r)}: delivered ${fullFormat.format(r.deliveredAt)}`
        : r.expired
          ? `${label(r)}: expired ${fullFormat.format(message.expiresAt)} (it stayed offline)`
          : `${label(r)}: not delivered yet; held until ${fullFormat.format(message.expiresAt)}`
    )
    .join("\n");
  for (const id of skipped) {
    el.title += `${el.title ? "\n" : ""}${id}: not sent; not seen for ${RETIRED_AFTER_DAYS} days when this was written (nothing is held for it until it connects again)`;
  }
  if (message.wake && receipts.length > 0) el.title += "\nWoken (a turn now): " + (message.wake.join(", ") || "nobody; the agents read it at their next turn");
  return el;
}

/**
 * Receipts for messages this page does not hold yet: an agent can ack a first message before the page has the new
 * conversation (the POST answer, the socket's message frame and the ack race). `receive` applies them.
 */
const earlyReceipts = new Map<number, ReceiptEvent[]>();

/** Copies a receipt (or an expiry) into the message's entry for its recipient. */
function applyTo(entry: Message["receipts"][number], receipt: ReceiptEvent): void {
  if (receipt.type === "expired") {
    entry.expired = true;
    return;
  }
  entry.deliveredAt = receipt.deliveredAt;
  entry.seenAt = receipt.seenAt;
}

/** Applies receipts that arrived before `message` did. */
export function applyEarlyReceipts(message: Message): void {
  for (const receipt of earlyReceipts.get(message.seq) ?? []) {
    const entry = message.receipts.find((r) => r.to === receipt.to);
    if (entry) applyTo(entry, receipt);
  }
  earlyReceipts.delete(message.seq);
}

/** Updates the cached message and, if it is on screen, its receipt line. */
export function applyReceipt(receipt: ReceiptEvent): void {
  const message =
    state.caches.get(receipt.conversationId)?.messages.find((m) => m.seq === receipt.seq) ??
    state.loading.get(receipt.conversationId)?.find((m) => m.seq === receipt.seq);
  const entry = message?.receipts.find((r) => r.to === receipt.to);
  if (!message || !entry) {
    const list = earlyReceipts.get(receipt.seq) ?? [];
    list.push(receipt);
    earlyReceipts.set(receipt.seq, list);
    // Only the last few matter (first messages of new conversations); never let this grow.
    if (earlyReceipts.size > 50) earlyReceipts.delete(earlyReceipts.keys().next().value ?? 0);
    return;
  }
  applyTo(entry, receipt);
  const shown = dom.messageList.querySelector(`[data-receipts="${receipt.seq}"]`);
  const updated = renderReceipts(message);
  if (shown && updated) shown.replaceWith(updated);
}

/**
 * Quote block of a reply; clicking jumps to the original when it is loaded. One that moved away from this reply says so,
 * without its text (Quote.moved; Ümit #40716): a click opens it where it is, for whoever may read it there.
 */
function renderQuote(quote: Quote): HTMLButtonElement {
  const el = h("button", "msg-quote");
  el.type = "button";
  el.title = quote.moved === "room" ? `Reply to #${quote.seq}, moved to another room: click to show it there, if you are in that room` : `Reply to #${quote.seq} — click to show it`;
  const files = quote.files > 0 ? ` · ${quote.files} file${quote.files === 1 ? "" : "s"}` : "";
  // No text and no files: the quoted message moved away, or was deleted (Ümit #10890), by whom when not its writer (Can
  // #36411); every other message has one or the other.
  const quoted = quote.moved ? `(message #${quote.seq}, moved to another ${quote.moved})` : quote.text || (quote.files > 0 ? "(no text)" : quote.deletedBy ? `(message deleted by @${quote.deletedBy})` : "(message deleted)");
  el.append(h("span", "msg-quote-from", quote.from), h("span", "msg-quote-text", `${quoted}${files}`));
  el.addEventListener("click", () => {
    // On a bug's page, the comment there.
    const there = el.closest(".bug-page")?.querySelector<HTMLElement>(`.msg[data-seq="${quote.seq}"]`);
    if (there) {
      there.scrollIntoView({ block: "center", behavior: "smooth" });
      there.classList.remove("msg-flash");
      void there.offsetWidth; // restart the animation
      there.classList.add("msg-flash");
      return;
    }
    drawBackTo(quote.seq);
    const target = shownMessage(quote.seq);
    if (target) flashMessage(target);
    else if (quote.moved) void hooks.showMessage(quote.seq);
  });
  return el;
}

/**
 * ⧉ copies the whole message as shown (without Markdown signs or controls), matching the whole-message frame and Reply.
 * A long message folded to its beginning is copied in full, without "…" and "(more)"/"(less)" (Can #30760).
 */
function copyButton(message: Message): HTMLButtonElement {
  return copier("copy", "Copy the whole message", (button) => {
    const owner = button.closest(".msg");
    const shown = owner?.querySelector<HTMLElement>(".msg-text") ?? owner?.querySelector<HTMLElement>(".msg-forwarded-text");
    if (!shown) return message.text || message.forwarded?.text || "";
    const folded = shown.classList.contains("msg-text") && message.text && shown.querySelector(".msg-text-toggle");
    const clean = folded ? renderText(message, false) : (shown.cloneNode(true) as HTMLElement);
    for (const button of clean.querySelectorAll("button")) button.remove();
    const copied = withLinks(clean, shown.clientWidth);
    return { ...copied, text: copied.text || message.text };
  }, "Copy");
}

/**
 * What a copy of `shown` (a message's text, or part of it, not in the page) puts on the clipboard (Ümit #34455): its
 * rich text and its text as shown. Both only from what was written: formatting, and links written in the message to
 * other sites, which keep their address; the Hub's own links (#123, a room, a file) become their words, and pictures,
 * players, buttons and every other attribute go, so no signed address leaves with it (Codex #34466). In
 * the plain text each such link whose words are not its address is followed by it in brackets ("Busy day
 * (https://…)"), so a place that pastes plain text keeps where it pointed.
 */
function withLinks(shown: HTMLElement, width: number): { text: string; html: string } {
  for (const node of [...shown.querySelectorAll("*")].reverse()) {
    if (DROPPED.has(node.tagName)) node.remove();
    else if (node.tagName === "A" && !outsideLink(node)) node.replaceWith(...node.childNodes);
    else if (!KEPT.has(node.tagName)) node.replaceWith(...node.childNodes);
    else for (const name of node.getAttributeNames()) if (!(name === "href" && node.tagName === "A") && name !== "colspan" && name !== "rowspan") node.removeAttribute(name);
  }
  const html = shown.innerHTML;
  for (const link of shown.querySelectorAll<HTMLAnchorElement>("a[href]")) if (namesOtherThanItsAddress(link)) link.append(` (${link.href})`);
  // `innerText` keeps rendered paragraph/list/code line breaks only while connected: off-screen for that moment.
  shown.setAttribute("aria-hidden", "true");
  Object.assign(shown.style, { position: "fixed", left: "-10000px", top: "0", width: `${width}px`, pointerEvents: "none" });
  document.body.append(shown);
  try {
    return { text: shown.innerText.trim(), html };
  } finally {
    shown.remove();
  }
}

/** What a copied message keeps of its markup: its formatting, lists, quotes, code and tables (and outside links). */
const KEPT = new Set(["A", "DIV", "SPAN", "P", "BR", "HR", "UL", "OL", "LI", "STRONG", "B", "EM", "I", "DEL", "S", "CODE", "PRE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "TABLE", "THEAD", "TBODY", "TR", "TH", "TD"]);
/** What it leaves out, with what is in it: controls, pictures and players (their addresses carry the viewer's key). */
const DROPPED = new Set(["BUTTON", "IMG", "PICTURE", "VIDEO", "AUDIO", "SOURCE", "TRACK", "IFRAME", "OBJECT", "EMBED", "CANVAS", "svg", "SVG", "SCRIPT", "STYLE", "INPUT", "TEXTAREA", "SELECT"]);

/** A link written in a message to another site (Markdown's [words](address) or a written address): http(s) or mail. */
function outsideLink(node: Element): node is HTMLAnchorElement {
  if (!(node instanceof HTMLAnchorElement) || !node.classList.contains("md-link")) return false;
  return node.protocol === "mailto:" || (/^https?:$/.test(node.protocol) && node.origin !== location.origin);
}

/** A link whose words are not its address as written ("https://a.b" for "https://a.b/", "a@b" for mailto:a@b). */
function namesOtherThanItsAddress(link: HTMLAnchorElement): boolean {
  const words = (link.textContent ?? "").trim();
  if (!words) return false;
  const bare = (s: string): string => s.replace(/^mailto:/, "").replace(/\/$/, "");
  return ![link.href, link.getAttribute("href") ?? ""].some((address) => bare(address) === bare(words));
}

/**
 * Text selected in a message and copied with Ctrl/⌘+C keeps its outside links' addresses in plain text too (Ümit
 * #34455): the browser's own copy keeps them only in its rich text. Only a selection within one message's text that
 * holds such a link (or is the whole of one's words), or a picture or player, is copied this way; anything else is left
 * to the browser.
 */
export function keepLinksWhenCopied(root: HTMLElement): void {
  root.addEventListener("copy", (event) => {
    const selection = getSelection();
    if (event.defaultPrevented || !event.clipboardData || !selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const textOf = (node: Node | null): Element | null | undefined =>
      (node instanceof Element ? node : node?.parentElement)?.closest(".msg-text, .msg-forwarded-text");
    const text = textOf(selection.anchorNode);
    if (!text || textOf(selection.focusNode) !== text || text.closest("[contenteditable], textarea, input")) return;
    const part = document.createElement("div");
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      // A link's words selected whole, and nothing more, are copied as that link.
      const link = (range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement)?.closest("a");
      const whole = link && range.toString().trim() === (link.textContent ?? "").trim();
      part.append(whole ? link.cloneNode(true) : range.cloneContents());
    }
    // Also any with a picture or player in it, whose address carries a key for that item (Codex #34480).
    const media = part.querySelector("img, picture, video, audio, source, iframe, object, embed");
    if (!media && ![...part.querySelectorAll("a[href]")].some((a) => outsideLink(a) && namesOtherThanItsAddress(a))) return;
    const copied = withLinks(part, text.clientWidth);
    event.clipboardData.setData("text/plain", copied.text);
    event.clipboardData.setData("text/html", copied.html);
    event.preventDefault();
  });
}

/** The quiet `#10228` in a message header copies itself when clicked (Can #15864). */
function messageNumberButton(message: Message): HTMLButtonElement {
  const value = `#${message.seq}`;
  const title = `Copy the message number ${value}`;
  const button = h("button", "msg-seq msg-seq-copy", value);
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.addEventListener("click", async () => {
    const copied = await copyText(value);
    button.title = copied ? `Copied ${value}` : `${value} was not copied`;
    button.setAttribute("aria-label", button.title);
    announce(copied ? `Copied ${value}` : "Not copied automatically: the message number is selected below");
    if (!copied) manualCopy(button.closest(".msg"), value);
    setTimeout(() => {
      button.title = title;
      button.setAttribute("aria-label", title);
    }, 1500);
  });
  return button;
}

/** 📌 on a message: pinned (filled, "Unpin") or not; the header's pin and the Pinned list follow (#10757). */
export function pinButton(message: Message): HTMLButtonElement {
  const pinned = isPinned(message);
  const button = h("button", `msg-action-btn msg-pin-btn${pinned ? " pinned" : ""}`);
  button.append(icon("pin", pinned));
  button.type = "button";
  button.title = pinned ? "Unpin it from this conversation (the message stays)" : "Pin it to this conversation (the pin at the top right)";
  button.setAttribute("aria-label", pinned ? `Unpin message #${message.seq}` : `Pin message #${message.seq}`);
  button.setAttribute("aria-pressed", pinned ? "true" : "false");
  button.addEventListener("click", () => {
    button.disabled = true;
    setMessagePinned(message, !pinned).catch((error) => {
      button.disabled = false;
      button.title = `Not ${pinned ? "unpinned" : "pinned"}: ${errorText(error)}`;
    });
  });
  return button;
}

/** One polite live region for copy results, so screen readers hear "Copied #12" or why not (#10401). */
let announcer: HTMLElement | undefined;
function announce(text: string): void {
  if (!announcer) {
    announcer = h("div", "visually-hidden");
    announcer.setAttribute("aria-live", "polite");
    document.body.append(announcer);
  }
  announcer.textContent = "";
  setTimeout(() => (announcer ? (announcer.textContent = text) : undefined), 30);
}

/** Copies `text` with its rich text `html` (links, tables), else `text` alone (copyText). Whether it worked. */
async function copyRich(text: string, html: string): Promise<boolean> {
  try {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }), "text/html": new Blob([html], { type: "text/html" }) })]);
    return true;
  } catch {
    return copyText(text);
  }
}

/** Copying was blocked: the text in a selected box under the message, to copy by hand; ✕ or Esc closes it. */
function manualCopy(near: Element | null, value: string): void {
  if (!near) return;
  near.querySelector(".copy-manual")?.remove();
  const row = h("div", "copy-manual");
  const field = h("textarea");
  field.readOnly = true;
  field.value = value;
  field.rows = Math.min(4, Math.max(2, value.split("\n").length));
  field.setAttribute("aria-label", "Text to copy");
  const close = h("button", "link-btn", "✕");
  close.type = "button";
  close.title = "Close";
  close.addEventListener("click", () => row.remove());
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    row.remove();
  });
  row.append(h("span", "copy-manual-hint", "Not copied automatically; copy it from here:"), field, close);
  near.append(row);
  field.focus();
  field.select();
}

/**
 * A message action that copies `text()` (with its rich text, when given): visibly says ✓ Copied only when it was
 * (#10401, Ümit #15385).
 */
function copier(name: IconName, title: string, text: (button: HTMLElement) => string | { text: string; html: string }, visibleLabel?: string): HTMLButtonElement {
  const button = h("button", "msg-action-btn msg-copy-btn");
  const copyLabel = visibleLabel ? h("span", "msg-copy-label", visibleLabel) : undefined;
  setIcon(button, name);
  if (copyLabel) button.append(copyLabel);
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.addEventListener("click", async () => {
    const given = text(button);
    const value = typeof given === "string" ? given : given.text;
    const copied = await (typeof given === "string" ? copyText(value) : copyRich(given.text, given.html));
    const short = value.length > 40 ? `${value.slice(0, 39)}…` : value;
    // A name beside an overflow action (Ümit #14570) and Copy's visible phone label stay through the ✓.
    const extraLabel = button.querySelector(".msg-extra-label");
    setIcon(button, copied ? "check" : "x");
    if (copyLabel) {
      copyLabel.textContent = copied ? "Copied" : "Copy below";
      button.append(copyLabel);
    }
    if (extraLabel) button.append(extraLabel);
    button.classList.toggle("copy-confirmed", copied);
    button.classList.toggle("copy-failed", !copied);
    button.title = copied ? "Copied" : "Not copied";
    button.setAttribute("aria-label", button.title);
    announce(copied ? `Copied ${short}` : "Not copied automatically: the text is selected below the message, copy it from there");
    if (!copied) manualCopy(button.closest(".msg"), value);
    setTimeout(() => {
      setIcon(button, name);
      if (copyLabel) {
        copyLabel.textContent = visibleLabel ?? "";
        button.append(copyLabel);
      }
      if (extraLabel) button.append(extraLabel);
      button.classList.remove("copy-confirmed", "copy-failed");
      button.title = title;
      button.setAttribute("aria-label", title);
    }, 1500);
  });
  return button;
}

function renderCallLine(message: Message, previousSeq: number | undefined): HTMLDivElement {
  const previous = previousSeq === undefined ? undefined : state.caches.get(message.conversationId)?.messages.findLast((m) => m.seq === previousSeq);
  const { who, spoken, text } = callLine(message, previous, state.thread === (message.threadId ?? message.seq));
  const body = renderText({ ...message, text });
  body.classList.toggle("call-spoken", spoken);
  body.title = fullFormat.format(message.createdAt);
  if (who !== undefined) (body.firstElementChild ?? body).prepend(h("strong", "call-speaker", participantDisplayName(who)), " ");
  return body;
}

function renderText(message: Message, fold = true): HTMLDivElement {
  const { text, files, seq } = message;
  const body = h("div", "msg-text");
  const inline = files.length > 0 && text.includes("/inline");
  body.append(...markCommitLine(renderMarkdown(inline ? markInlined(text, files) : text, mentionNodes), message));
  if (inline) placeInlined(body, files, seq);
  if (fold) foldLongText(body, message);
  return body;
}

/**
 * A message whose text, as shown, is longer than LONG_TEXT shows only its first SHORT_TEXT characters (Can #29979).
 * Can #29988: SHORT_TEXT is the length of the message above his (#29985, 773 characters), LONG_TEXT twice that.
 */
const SHORT_TEXT = 773;
const LONG_TEXT = 2 * SHORT_TEXT;
/** Long messages opened with "(more)" while this page is open. */
const openedTexts = new Set<number>();

/**
 * A long message's text cut to its first SHORT_TEXT characters, at a word, with "(more)" after them; opened, "(less)"
 * at its end folds it again (Can #29979). The message keeps its place on screen either way. Blocks hidden meanwhile
 * still count when the message is marked read (`data-blocks`, text.ts).
 */
function foldLongText(body: HTMLElement, message: Message): void {
  const { seq } = message;
  if ((body.textContent ?? "").length <= LONG_TEXT) return;
  body.dataset.blocks = String(body.children.length);
  const open = openedTexts.has(seq);
  const toggle = h("button", "link-btn msg-text-toggle", open ? "(less)" : "(more)");
  toggle.type = "button";
  toggle.title = open ? "Show only the beginning" : "Show the whole message";
  toggle.setAttribute("aria-expanded", String(open));
  // Where the message starts on screen stays put: the view stops following the bottom, which would pull an opened
  // last message up to its end.
  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    if (open) openedTexts.delete(seq);
    else openedTexts.add(seq);
    const li = body.closest<HTMLElement>(".msg");
    // Outside the room (a bug's page, Bookmarks) only this message is drawn anew.
    if (li && !dom.messageList.contains(li)) {
      body.replaceWith(renderText(message));
      drawMarks(li, message);
      markReadParts(li, seq);
      if (open) li.scrollIntoView({ block: "nearest" });
      return;
    }
    const top = li?.getBoundingClientRect().top;
    renderMessages();
    const again = dom.messageList.querySelector<HTMLElement>(`.msg[data-seq="${seq}"]`);
    if (again && top !== undefined) restoreReadingPosition(dom.messageScroll.scrollTop + again.getBoundingClientRect().top - top);
  });
  const cut = open ? null : cutText(body, SHORT_TEXT);
  const block = cut?.parentElement?.closest(".md-p, .md-h, li, td, th, pre, blockquote");
  (block && body.contains(block) ? block : lastBlock(body)).append(" ", toggle);
}

/** Cuts `root`'s text after `limit` characters (back to the end of a word when one is near), "…" after; the rest goes. */
function cutText(root: HTMLElement, limit: number): Text | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let left = limit;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.data.length < left) {
      left -= node.data.length;
      continue;
    }
    let piece = node.data.slice(0, left);
    const space = piece.search(/\s\S*$/);
    if (space > 0 && space > left - 20) piece = piece.slice(0, space);
    node.data = `${piece.trimEnd()}…`;
    for (let n: Node = node; n !== root && n.parentNode; n = n.parentNode) while (n.nextSibling) n.nextSibling.remove();
    return node;
  }
  return null;
}

/** The innermost last paragraph or list item of a message's text (markdown.ts), where "(less)" goes; else the text. */
function lastBlock(body: HTMLElement): Element {
  let target: Element = body;
  for (let last = target.lastElementChild; last?.matches(".md-p, ul, ol, li, blockquote"); last = target.lastElementChild) target = last;
  return target;
}
