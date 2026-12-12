// Loading state and messages from the server, and recording each new message (socket or POST response).
import { registerAgentPages } from "./agentpages";
import { answersMe, showAnswer } from "./toast";
import { FILE_SYSTEM_SOURCE, PUBLISHED_SYSTEM_SOURCE, type Conversation, type Message, type MessagesResponse, type StateResponse } from "@agent-bus/protocol";
import { api } from "./api";
import { showError } from "./composer";
import { dom, nearBottom, scrollToBottom } from "./dom";
import { errorText } from "./format";
import { notify } from "./notify";
import { appendMessage, applyEarlyReceipts, renderHeader, renderMessages, showEmpty } from "./render";
import { navigate } from "./routing";
import { sharedFilesChanged, sharedFilesLoaded } from "./files";
import { publishedChanged } from "./published";
import { renderSidebar } from "./sidebar";
import { draftConversation, isCurrent, mergeMessages, PAGE_SIZE, state } from "./state";
import { shownMessage } from "./text";
import { noteThreads, threadsOn } from "./threads";
import { isForMe, isUrgent, markRead, viewingNow } from "./unread";
import { noteUiVersion } from "./update";

/**
 * With threads on, a page goes back far enough for ROOM_ITEMS things the room shows, a thread counting as one (Can
 * #29900: #demos' newest 100 messages were all one thread); still fetched PAGE_SIZE messages at a time.
 */
const ROOM_ITEMS = 30;
const fold = (): string => (threadsOn() ? `&items=${ROOM_ITEMS}` : "");

export async function loadState(): Promise<void> {
  const res = await api<StateResponse>("/api/state");
  state.humans = res.humans;
  state.participants = res.participants;
  state.conversations = new Map(res.conversations.map((c) => [c.id, c]));
  state.bookmarks = res.bookmarks ?? [];
  state.roles = res.roles ?? [];
  state.ownTasks = res.ownTasks ?? [];
  state.tabs = res.tabs ?? [];
  state.boxes = res.boxes ?? {};
  state.commands = res.commands ?? [];
  registerAgentPages(res.extensions ?? [], res.launchers ?? {}, res.agentTabs ?? {});
  noteUiVersion(res.uiVersion);
}

/**
 * When the newest message this page knows of was written (live or loaded). After a pause (a phone stops a background
 * page, the screenshot editor, another app) the page reloads what it missed without going through `receive`, so the
 * answers to me in that gap got no banner (Ümit #19579: toolbench's reply came while she was away from the page).
 * `resync` keeps this time and `missedBanners` shows them.
 */
let knownAt = 0;
export function knownUntil(): number {
  return knownAt;
}
function noteKnown(messages: readonly Message[]): void {
  for (const m of messages) if (m.createdAt > knownAt) knownAt = m.createdAt;
}

/** At most this many banners for what came while the page was away; more would bury the screen. */
const MISSED_BANNERS = 5;

/**
 * Banners for the answers to me in a freshly loaded page of `conv` that came after `after` (a time from `knownUntil`)
 * and are not on screen; `shown` counts across conversations, toward MISSED_BANNERS.
 */
export function missedBanners(conv: Conversation, messages: readonly Message[], after: number, shown: { n: number }): void {
  if (after <= 0) return;
  messages.forEach((m, i) => {
    if (shown.n >= MISSED_BANNERS || m.createdAt <= after || m.from === state.me || viewingNow(conv.id)) return;
    if (!answersMe(m, conv, messages[i - 1])) return;
    shown.n += 1;
    showAnswer(m, conv);
  });
}

/** A room's first page that has not come in by then is given up, so "Loading…" cannot stay forever and opening the
 *  room again tries afresh (Ümit #21572: #science-bench stuck on "Loading…" on her iPhone while the Hub answered in
 *  5 ms; a request the phone left hanging kept the room marked as loading, which blocked every retry). */
const LOAD_TIMEOUT_MS = 20_000;

/** How far back a refresh after a reconnect fetches to join its newest page to the list still on screen. */
const MAX_GAP_PAGES = 10;
/** A failed refresh tries again this often, after this long each time, while the list stays on screen. */
const REFRESH_TRIES = 3;
const REFRESH_RETRY_MS = 5_000;

/**
 * The newest page of `conversationId`, merged with what is cached and with live frames. With `refresh` (after a
 * reconnect, Ümit #27598) the list stays on screen meanwhile, so a playing video goes on, and the page is joined to it:
 * the missed messages in between are fetched (up to MAX_GAP_PAGES pages; Codex #27603: a video further up vanished
 * with the older messages). Only a gap still open after that drops the older part. A refresh that fails keeps the
 * list and tries again, instead of emptying the room.
 */
export async function loadMessages(conversationId: string, refresh = false, tries = REFRESH_TRIES): Promise<void> {
  if (state.loading.has(conversationId)) return;
  // This load's own list of live frames: a reconnect drops it (resync), and a load that ends after that is ignored.
  const pending: Message[] = [];
  state.loading.set(conversationId, pending);
  const mine = () => state.loading.get(conversationId) === pending;
  const page = (before?: number) =>
    api<MessagesResponse>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages?${before === undefined ? "" : `beforeSeq=${before}&`}limit=${PAGE_SIZE}${fold()}`,
      { signal: AbortSignal.timeout(LOAD_TIMEOUT_MS) }
    ).then((res) => {
      noteThreads(res.threads);
      return res;
    });
  const keptUntil = refresh ? state.caches.get(conversationId)?.messages.at(-1)?.seq : undefined;
  try {
    let fetched = (await page()).messages;
    let earlier = fetched.length >= PAGE_SIZE;
    // Back to the newest message still on screen; `joined` once nothing between is missing.
    let joined = keptUntil === undefined || !earlier || fetched[0]!.seq <= keptUntil;
    for (let n = 0; !joined && n < MAX_GAP_PAGES && mine(); n++) {
      const older = (await page(fetched[0]!.seq)).messages;
      fetched = mergeMessages(older, fetched);
      earlier = older.length >= PAGE_SIZE;
      joined = !earlier || older.length === 0 || fetched[0]!.seq <= keptUntil!;
    }
    if (!mine()) return;
    const cache = state.caches.get(conversationId);
    // Live frames that arrived while loading are kept alongside the page: those in `pending`, and, during a refresh,
    // those added to the list on screen (Codex #27603: a message delivered meanwhile vanished when the page came).
    const kept = !cache ? [] : !refresh || joined ? cache.messages : cache.messages.filter((m) => m.seq > keptUntil!);
    state.caches.set(conversationId, {
      messages: mergeMessages(fetched, [...pending, ...kept]),
      // Joined to the kept list, what lies before it is as unknown as it was.
      hasEarlier: refresh && joined && cache ? cache.hasEarlier : earlier,
    });
    sharedFilesLoaded(conversationId, fetched);
    noteKnown(fetched);
    if (isCurrent(conversationId)) {
      // Reading further up (a video, Ümit #27598) stays where it is when the page only refreshes.
      const follow = !refresh || nearBottom();
      renderMessages();
      if (follow) scrollToBottom();
    }
  } catch (err) {
    if (!mine()) return;
    if (refresh && state.caches.has(conversationId)) {
      // The list stays as it was; the newest messages come with the next try.
      if (isCurrent(conversationId)) {
        showError(`Could not refresh the messages: ${errorText(err)}.${tries > 1 ? " Trying again…" : " Open the room again to retry."}`);
      }
      if (tries > 1) {
        setTimeout(() => {
          if (!state.loading.has(conversationId)) void loadMessages(conversationId, true, tries - 1);
        }, REFRESH_RETRY_MS);
      }
    } else if (isCurrent(conversationId)) {
      showEmpty(`Could not load messages: ${errorText(err)}. Open the room again to retry.`);
    }
  } finally {
    if (mine()) state.loading.delete(conversationId);
  }
}

export async function loadEarlier(): Promise<void> {
  if (state.view.kind !== "conversation") return;
  const id = state.view.id;
  const cache = state.caches.get(id);
  const first = cache?.messages[0];
  if (!cache || !first) return;
  dom.loadEarlierBtn.disabled = true;
  try {
    const res = await api<MessagesResponse>(
      `/api/conversations/${encodeURIComponent(id)}/messages?beforeSeq=${first.seq}&limit=${PAGE_SIZE}${fold()}`
    );
    const previousHeight = dom.messageScroll.scrollHeight;
    noteThreads(res.threads);
    cache.messages = mergeMessages(res.messages, cache.messages);
    cache.hasEarlier = res.messages.length >= PAGE_SIZE;
    if (isCurrent(id)) {
      renderMessages();
      dom.messageScroll.scrollTop += dom.messageScroll.scrollHeight - previousHeight;
    }
  } catch (err) {
    showError(`Could not load earlier messages: ${errorText(err)}`);
  } finally {
    dom.loadEarlierBtn.disabled = false;
  }
}

/**
 * Earlier pages of conversation `id` until message `seq` is among them (or there are none), then one render. Jumping to
 * an old message used to re-render the whole room after every page: eight pages of a busy room froze a phone for many
 * seconds (Ümit #16715).
 */
export async function loadEarlierUntil(id: string, seq: number): Promise<void> {
  const cache = state.caches.get(id);
  if (!cache) return;
  dom.loadEarlierBtn.disabled = true;
  let fetched = false;
  try {
    for (;;) {
      const first = cache.messages[0];
      if (!first || first.seq <= seq || !cache.hasEarlier || !isCurrent(id)) break;
      const res = await api<MessagesResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages?beforeSeq=${first.seq}&limit=${PAGE_SIZE}`
      );
      noteThreads(res.threads);
      cache.messages = mergeMessages(res.messages, cache.messages);
      cache.hasEarlier = res.messages.length >= PAGE_SIZE;
      fetched = true;
      if (res.messages.length === 0) break;
    }
  } catch (err) {
    showError(`Could not load earlier messages: ${errorText(err)}`);
  } finally {
    dom.loadEarlierBtn.disabled = false;
    if (fetched && isCurrent(id)) renderMessages();
  }
}

/** Loads earlier pages back to `seq`, once at a time per message: the start of an open thread (render.ts). */
const threadStarts = new Set<string>();
export function loadThreadStart(id: string, seq: number): void {
  const key = `${id}:${seq}`;
  if (threadStarts.has(key)) return;
  threadStarts.add(key);
  void loadEarlierUntil(id, seq).finally(() => threadStarts.delete(key));
}

dom.loadEarlierBtn.addEventListener("click", () => void loadEarlier());

/** Records a message (from the viewer socket or a POST response). */
export function receive(message: Message, conversation: Conversation): void {
  state.conversations.set(conversation.id, conversation);
  noteKnown([message]);
  const cache = state.caches.get(conversation.id);
  const pending = state.loading.get(conversation.id);
  const known = (cache?.messages ?? pending ?? []).some((m) => m.seq === message.seq);
  // The message before it here, for "it answers me" (it follows my own last message).
  const previous = (cache?.messages ?? pending ?? []).filter((m) => m.seq < message.seq).at(-1);
  if (!known) {
    applyEarlyReceipts(message);
    if (message.files.length > 0) sharedFilesChanged(conversation.id);
    // A comment on a published file (@system's published> notice): the Published view shows it.
    if (message.systemSource === PUBLISHED_SYSTEM_SOURCE) publishedChanged(conversation.id);
    // A comment on a shared file (@system's file> notice; Ümit #25020): Shared files shows it.
    if (message.systemSource === FILE_SYSTEM_SOURCE) sharedFilesChanged(conversation.id);
    if (cache) cache.messages = mergeMessages(cache.messages, [message]);
    else pending?.push(message);
  }

  if (!known && message.from !== state.me) {
    if (viewingNow(conversation.id)) {
      markRead(conversation.id);
    } else {
      if (answersMe(message, conversation, previous)) showAnswer(message, conversation);
      state.unread.set(conversation.id, (state.unread.get(conversation.id) ?? 0) + 1);
      if (isForMe(message, conversation)) {
        state.attention.set(conversation.id, (state.attention.get(conversation.id) ?? 0) + 1);
      }
      if (isUrgent(message, conversation)) {
        state.urgent.set(conversation.id, (state.urgent.get(conversation.id) ?? 0) + 1);
      }
    }
    // A browser notification only for the two-red-dot messages: they mention me, or it is a conversation of two.
    if (isUrgent(message, conversation)) notify(message, conversation);
  } else if (message.from === state.me && isCurrent(conversation.id)) {
    markRead(conversation.id);
  }
  const current = isCurrent(conversation.id);
  // A draft for this group just came into existence (someone else wrote first, or we did).
  if (state.view.kind === "draft" && draftConversation(state.view)?.id === conversation.id) {
    navigate({ kind: "conversation", id: conversation.id });
    return;
  }
  renderSidebar();
  if (current) {
    const stick = nearBottom() || message.from === state.me;
    renderHeader();
    if (known || !appendMessage(message)) renderMessages();
    if (stick) scrollToBottom();
    // An answer to me in the open conversation that is not on screen (folded into a thread, or another thread is
    // open) gets its banner too (Ümit #19174: a reply in her thread of #agent hub came with no banner, while she read
    // the room).
    if (!known && viewingNow(conversation.id) && !shownMessage(message.seq) && answersMe(message, conversation, previous)) {
      showAnswer(message, conversation);
    }
  }
}
