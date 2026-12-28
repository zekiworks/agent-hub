// Loading state and messages from the server, and recording each new message (socket or POST response).
import { registerAgentPages } from "./agentpages";
import { answersMe, showAnswer } from "./toast";
import { FILE_SYSTEM_SOURCE, mayAlert, PUBLISHED_SYSTEM_SOURCE, type Conversation, type DeliveryWhere, type Message, type MessagesResponse, type StateResponse } from "@agent-bus/protocol";
import { api, isGone } from "./api";
import { showError } from "./composer";
import { dom, nearBottom, scrollToBottom } from "./dom";
import { errorText } from "./format";
import { notify } from "./notify";
import { notifyFromChanged } from "./notifyfrom";
import { onScreen } from "./seen";
import { sendViewer } from "./socket";
import { appendMessage, applyEarlyReceipts, drawEarlier, renderHeader, renderMessages, showEmpty } from "./render";
import { navigate } from "./routing";
import { sharedFilesChanged, sharedFilesLoaded } from "./files";
import { publishedChanged } from "./published";
import { renderSidebar } from "./sidebar";
import { draftConversation, isCurrent, type MessageCache, mergeMessages, PAGE_SIZE, state } from "./state";
import { shownMessage } from "./text";
import { askThreads, noteThreads, threadsOn } from "./threads";
import { countUnread, isUrgent, markRead, notSeenYet, recountUnread, viewingNow } from "./unread";
import { noteUiVersion } from "./update";

/**
 * With threads on, a page holds this many things the room shows (Can #29928): messages in no thread, and each thread as
 * its first message with the summary its bar needs; a thread's replies load when it is opened (loadChain).
 */
const ROOM_ITEMS = 30;

interface Page {
  messages: Message[];
  /** More lies before it. */
  earlier: boolean;
  /** What to ask for the page before it: a message number, or with threads on the Hub's `before`. */
  cursor?: number;
}

/** The page of conversation `id` before `cursor` (the newest without one): by what the room shows with threads on. */
async function fetchPage(id: string, cursor?: number, signal?: AbortSignal): Promise<Page> {
  const folded = threadsOn();
  const at = cursor === undefined ? "" : folded ? `&before=${cursor}` : `&beforeSeq=${cursor}`;
  const ask = askThreads();
  const res = await api<MessagesResponse>(
    `/api/conversations/${encodeURIComponent(id)}/messages?${folded ? `items=${ROOM_ITEMS}` : `limit=${PAGE_SIZE}`}${at}`,
    signal ? { signal } : {}
  );
  // Folded, a page names each thread among its items: one it does not name is no thread (Codex #37430).
  noteThreads(res.threads, ask, folded ? res.messages : undefined);
  if (folded) return { messages: res.messages, earlier: res.before !== undefined, ...(res.before === undefined ? {} : { cursor: res.before }) };
  const first = res.messages[0]?.seq;
  return { messages: res.messages, earlier: res.messages.length >= PAGE_SIZE, ...(first === undefined ? {} : { cursor: first }) };
}

/** Where the page before conversation `id`'s loaded ones starts, or undefined at its start. */
function earlierCursor(id: string): number | undefined {
  const cache = state.caches.get(id);
  if (!cache?.hasEarlier) return undefined;
  return cache.folded ? cache.before : cache.messages[0]?.seq;
}

/** The Hub's newest message when the state was last loaded (#39740), whoever may read it. */
export let newestLoaded: number | undefined;

/** The newest message that came live in each conversation since the last state loaded. */
const heard = new Map<string, number>();
let statesAsked = 0;
let stateShown = 0;

export async function loadState(): Promise<void> {
  const asked = ++statesAsked;
  const res = await api<StateResponse>("/api/state");
  // One asked for later came first: this one is older (a room I was taken out of since would come back).
  if (asked < stateShown) return;
  stateShown = asked;
  state.humans = res.humans;
  state.participants = res.participants;
  // A conversation a message came in after the Hub read this state stays as that message brought it: a new DM is not in
  // the answer yet (Codex #39751). Up to `newest` the answer knows more, also that I am in one no longer.
  const before = state.conversations;
  state.conversations = new Map(res.conversations.map((c) => [c.id, c]));
  for (const [id, seq] of heard) {
    const conversation = before.get(id);
    if (conversation && res.newest !== undefined && seq > res.newest) state.conversations.set(id, conversation);
    else heard.delete(id);
  }
  state.bookmarks = res.bookmarks ?? [];
  state.roles = res.roles ?? [];
  state.liveAgents = res.liveAgents ?? [];
  state.ownTasks = res.ownTasks ?? [];
  state.readMarks = res.readMarks ?? { conversations: {}, threads: {} };
  state.tabs = res.tabs ?? [];
  if (res.notifyFrom) notifyFromChanged(res.notifyFrom);
  state.boxes = res.boxes ?? {};
  state.commands = res.commands ?? [];
  state.speechToText = res.speechToText === true;
  state.textToSpeech = res.textToSpeech === true;
  registerAgentPages(res.extensions ?? [], res.launchers ?? {}, res.agentTabs ?? {}, res.railIcons ?? {});
  newestLoaded = res.newest;
  noteUiVersion(res.uiVersion);
}

/**
 * The newest message this page knows of (live or loaded); undefined before any. After a pause (a phone stops a background
 * page, the screenshot editor, another app) the page reloads what it missed without going through `receive`, so the
 * answers to me in that gap got no banner (Ümit #19579: toolbench's reply came while she was away from the page).
 * `resync` keeps this number and `missedBanners` shows them. By number, not time: two messages may be of one millisecond
 * (antigravity #39749).
 */
let newestKnown: number | undefined;
export function knownUntil(): number | undefined {
  return newestKnown;
}
function noteKnown(messages: readonly Message[]): void {
  for (const m of messages) if (newestKnown === undefined || m.seq > newestKnown) newestKnown = m.seq;
}

/** At most this many banners for what came while the page was away; more would bury the screen. */
const MISSED_BANNERS = 5;

/**
 * Banners for the answers to me in a freshly loaded page of `conv` that came after message `after` (`knownUntil`;
 * undefined: none) and are not on screen; `following`: those of them in threads I follow, as the Hub said
 * (MessagesResponse.following); `shown` counts across conversations, toward MISSED_BANNERS.
 */
export function missedBanners(conv: Conversation, messages: readonly Message[], following: readonly number[], after: number | undefined, shown: { n: number }): void {
  if (after === undefined) return;
  messages.forEach((m, i) => {
    if (shown.n >= MISSED_BANNERS || m.seq <= after || m.from === state.me || m.deletedAt || viewingNow(conv.id)) return;
    if (!answersMe(m, conv, messages[i - 1], following.includes(m.seq))) return;
    if (showAnswer(m, conv)) shown.n += 1;
  });
}

/** A room's first page that has not come in by then is given up, so "Loading…" cannot stay forever and opening the
 *  room again tries afresh (Ümit #21572: #science-bench stuck on "Loading…" on her iPhone while the Hub answered in
 *  5 ms; a request the phone left hanging kept the room marked as loading, which blocked every retry). */
const LOAD_TIMEOUT_MS = 20_000;

/** How far back a refresh after a reconnect fetches to cover the list still on screen. */
const MAX_GAP_PAGES = 10;
/** A failed refresh tries again this often, after this long each time, while the list stays on screen. */
const REFRESH_TRIES = 3;
const REFRESH_RETRY_MS = 5_000;

/**
 * The newest page of `conversationId`, merged with what is cached and with live frames. With `refresh` (after a
 * reconnect, Ümit #27598) the list stays on screen meanwhile, so a playing video goes on, and is fetched again back to
 * its oldest message (up to MAX_GAP_PAGES pages; Codex #27603: a video further up vanished with the older messages):
 * what it shows then is the room as it is now, with the messages missed meanwhile and without those deleted or moved
 * away (Codex #33921, #33926). Only an older part still out of reach after that is dropped. A refresh that fails keeps
 * the list and tries again, instead of emptying the room.
 */
export function loadMessages(conversationId: string, refresh = false, tries = REFRESH_TRIES): Promise<void> {
  // One load of a room at a time; asked again meanwhile, the answer is that load's (a jump to a message waits for it).
  if (state.loading.has(conversationId)) return inFlight.get(conversationId) ?? Promise.resolve();
  const load = loadOnce(conversationId, refresh, tries);
  inFlight.set(conversationId, load);
  void load.finally(() => {
    if (inFlight.get(conversationId) === load) inFlight.delete(conversationId);
  });
  return load;
}

/** The load of each room under way (loadMessages). */
const inFlight = new Map<string, Promise<void>>();

/** Each room's fetches of messages under way → for each, the messages moved out of the room since it began. */
const watching = new Map<string, Set<Set<number>>>();

/** Records the messages moved out of room `id` while a fetch of it is under way; `stop` once it is merged. */
function watchMoves(id: string): { gone: Set<number>; stop: () => void } {
  const gone = new Set<number>();
  let fetches = watching.get(id);
  if (!fetches) watching.set(id, (fetches = new Set()));
  fetches.add(gone);
  return {
    gone,
    stop: () => {
      fetches.delete(gone);
      if (fetches.size === 0 && watching.get(id) === fetches) watching.delete(id);
    },
  };
}

/**
 * Message `seq` moved out of room `conversationId` (`away`) or into it, as a live frame said. A page fetched before the
 * move must not bring it back once the frame took it out (Codex #33931, #33934).
 */
export function movedDuringLoad(conversationId: string, seq: number, away: boolean): void {
  for (const gone of watching.get(conversationId) ?? []) {
    if (away) gone.add(seq);
    else gone.delete(seq);
  }
}

/** Rooms whose threads are counted again after a move (threadsMoved): waiting for the move's frames, or counting, or
 *  counting with another move come in meanwhile (counted once more after). */
const recounts = new Map<string, "waiting" | "counting" | "again">();
/** How long a recount waits for the rest of a move's frames (one per message moved), to ask the Hub once. */
const RECOUNT_WAIT_MS = 100;

/**
 * A move put a message of room `id` in another thread or room (a "changed" frame with `moved`): the threads it left
 * and joined have other sizes now. Their bars count what the Hub said as the room loaded and the replies loaded since,
 * so they kept the old sizes until a reload (a reply moved in older than a thread's newest, or out of a thread whose
 * replies are not loaded). The Hub counts them again, back to the oldest message held as a refresh does; the list
 * itself stays as the frames left it, so an open thread is not loaded again under the reader. Answers count in the
 * order they were asked (noteThreads; Codex #37430): a load begun before the move and answered after this count changes
 * nothing it said, and a count begun before another move is followed by one more, whose answer stands.
 */
export function threadsMoved(id: string): void {
  // A room still loading is counted too: its load may have been asked before the move (Codex #37430).
  const cache = state.caches.get(id);
  if (cache ? !cache.folded : !(state.loading.has(id) && threadsOn())) return;
  const now = recounts.get(id);
  if (now === "counting") recounts.set(id, "again");
  if (now) return;
  recounts.set(id, "waiting");
  setTimeout(() => void recount(id), RECOUNT_WAIT_MS);
}

async function recount(id: string): Promise<void> {
  recounts.set(id, "counting");
  const from = state.caches.get(id)?.messages[0]?.seq;
  try {
    // fetchPage notes what each page says of its threads; the messages are the frames' already.
    let page = await fetchPage(id, undefined, AbortSignal.timeout(LOAD_TIMEOUT_MS));
    for (let n = 0; from !== undefined && page.earlier && page.cursor! > from && n < MAX_GAP_PAGES; n++) {
      page = await fetchPage(id, page.cursor, AbortSignal.timeout(LOAD_TIMEOUT_MS));
    }
  } catch {
    // The bars keep the sizes they had, as before; the room's next load counts them.
  }
  const again = recounts.get(id) === "again";
  recounts.delete(id);
  if (again) threadsMoved(id);
  else if (isCurrent(id)) renderMessages();
}

const without = (gone: Set<number>, list: Message[]) => (gone.size === 0 ? list : list.filter((m) => !gone.has(m.seq)));

async function loadOnce(conversationId: string, refresh: boolean, tries: number): Promise<void> {
  // This load's own list of live frames: a reconnect drops it (resync), and a load that ends after that is ignored.
  const pending: Message[] = [];
  state.loading.set(conversationId, pending);
  const mine = () => state.loading.get(conversationId) === pending;
  const { gone, stop } = watchMoves(conversationId);
  const folded = threadsOn();
  // Back to the oldest message the list holds: nothing of it stays unchecked (a missed message, an edit, a deletion,
  // a thread moved away). Taken now: live messages that come meanwhile are newer.
  const held = state.caches.get(conversationId);
  const heldFrom = refresh && held?.folded === folded ? held.messages[0]?.seq : undefined;
  // What the list held as this load began: an entry replaced or added since came live meanwhile and wins over the page.
  const before = new Set(held?.messages ?? []);
  // The chains it held whole then (the cache's own set grows as threads open meanwhile).
  const heldChains = new Set(held?.chains);
  try {
    let page = await fetchPage(conversationId, undefined, AbortSignal.timeout(LOAD_TIMEOUT_MS));
    let fetched = page.messages;
    let covered = heldFrom === undefined || !page.earlier || page.cursor! <= heldFrom;
    for (let n = 0; !covered && n < MAX_GAP_PAGES && mine(); n++) {
      page = await fetchPage(conversationId, page.cursor, AbortSignal.timeout(LOAD_TIMEOUT_MS));
      fetched = mergeMessages(page.messages, fetched);
      covered = !page.earlier || page.messages.length === 0 || page.cursor! <= heldFrom!;
    }
    // The open thread stays on screen through a refresh (Can #37484): its whole chain comes with the room's pages. The
    // room came back holding only the thread's first message, so the pane emptied to "Loading the thread…", loaded the
    // thread again and showed it from its newest reply, the place read lost. A thread opened while this was asked is
    // fetched too, unless its chain loaded meanwhile, which is kept (Codex #37543). One moved away or no longer allowed is
    // left to the render, which asks for it as for any thread opened (loadChain); any other failure fails the refresh,
    // which keeps the list on screen and tries again.
    const open = () => (refresh && folded && mine() && isCurrent(conversationId) ? state.thread : undefined);
    const since = () => {
      const now = state.caches.get(conversationId);
      return now?.folded === folded ? [...(now.chains ?? [])].filter((root) => !heldChains.has(root)) : [];
    };
    const chains = new Set<number>();
    const asked = new Set<number>();
    for (let seq = open(); seq !== undefined && !asked.has(seq) && !chains.has(seq) && !since().includes(seq); seq = open()) {
      asked.add(seq);
      try {
        const chain = await fetchChain(conversationId, seq);
        fetched = mergeMessages(fetched, chain.messages);
        chains.add(chain.root);
      } catch (err) {
        if (!isGone(err)) throw err;
      }
    }
    if (!mine()) return;
    const cache = state.caches.get(conversationId);
    // Live frames that arrived while loading are kept over the page: those in `pending`, and, during a refresh, those
    // added to the list on screen (Codex #27603: a message delivered meanwhile vanished when the page came). A refresh
    // keeps nothing else of the list: the pages fetched are the room now. Other threads opened load afresh.
    const kept = !cache || cache.folded !== folded ? [] : refresh ? cache.messages.filter((m) => !before.has(m)) : cache.messages;
    // Chains loaded meanwhile came with their messages, which are among those kept.
    if (refresh) for (const root of since()) chains.add(root);
    state.caches.set(conversationId, {
      messages: mergeMessages(without(gone, fetched), [...without(gone, pending), ...kept]),
      hasEarlier: page.earlier,
      folded,
      ...(page.cursor === undefined ? {} : { before: page.cursor }),
      ...(chains.size > 0 ? { chains } : {}),
    });
    state.stale.delete(conversationId);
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
    stop();
  }
}

export async function loadEarlier(): Promise<void> {
  if (state.view.kind !== "conversation" || drawEarlier()) return;
  const id = state.view.id;
  const cache = state.caches.get(id);
  const cursor = earlierCursor(id);
  if (!cache || cursor === undefined) return;
  dom.loadEarlierBtn.disabled = true;
  const at = state.reconnects;
  const { gone, stop } = watchMoves(id);
  try {
    const page = await fetchPage(id, cursor, AbortSignal.timeout(LOAD_TIMEOUT_MS));
    // A page from before a reconnect, or for a list loaded afresh since, is out of date (Codex #33934).
    if (state.reconnects !== at || state.caches.get(id) !== cache) return;
    cache.messages = mergeMessages(without(gone, page.messages), cache.messages);
    cache.hasEarlier = page.earlier;
    cache.before = page.cursor;
    // The messages in view stay where they were, the earlier ones above them (renderMessages keeps the place).
    if (isCurrent(id)) renderMessages();
  } catch (err) {
    showError(`Could not load earlier messages: ${errorText(err)}`);
  } finally {
    stop();
    dom.loadEarlierBtn.disabled = false;
  }
}

/**
 * Earlier pages of conversation `id` until message `seq` is among them (or there are none), then one render. Jumping to
 * an old message used to re-render the whole room after every page: eight pages of a busy room froze a phone for many
 * seconds (Ümit #16715). With threads on that loads `seq` if the room shows it (a thread's first message, or a message
 * in none); a reply in a thread comes with its thread (loadChain). `place`: also when `seq` is here already, the pages
 * back to that message, where it stands in the room, so that none is missing below it (Ümit #44873).
 */
export async function loadEarlierUntil(id: string, seq: number, place?: number): Promise<void> {
  const cache = state.caches.get(id);
  if (!cache) return;
  dom.loadEarlierBtn.disabled = true;
  const at = state.reconnects;
  const { gone, stop } = watchMoves(id);
  let fetched = false;
  try {
    for (;;) {
      const cursor = earlierCursor(id);
      if (cursor === undefined || !isCurrent(id)) break;
      if (cache.messages.some((m) => m.seq === seq) ? place === undefined || cursor <= place : cursor <= seq) break;
      const page = await fetchPage(id, cursor, AbortSignal.timeout(LOAD_TIMEOUT_MS));
      if (state.reconnects !== at || state.caches.get(id) !== cache) break;
      cache.messages = mergeMessages(without(gone, page.messages), cache.messages);
      cache.hasEarlier = page.earlier;
      cache.before = page.cursor;
      fetched = true;
      if (page.messages.length === 0) break;
    }
  } catch (err) {
    showError(`Could not load earlier messages: ${errorText(err)}`);
  } finally {
    stop();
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

/** The whole reply chain of message `seq` of room `id` (its thread and sub-threads), and the chain's first message. */
async function fetchChain(id: string, seq: number): Promise<{ messages: Message[]; root: number }> {
  const url = `/api/conversations/${encodeURIComponent(id)}/threads/${seq}/messages`;
  const res = await api<MessagesResponse>(url, { signal: AbortSignal.timeout(LOAD_TIMEOUT_MS) });
  // The chain by its first message: the oldest's own chain, not itself when that is a sub-thread moved in from before
  // the thread began (Ümit #34609).
  const oldest = res.messages[0];
  return { messages: res.messages, root: oldest ? (oldest.threadId ?? oldest.seq) : seq };
}

/**
 * The whole reply chain of message `seq` (its thread and sub-threads), once at a time for a list: a thread opened in a
 * room that loaded only its first message (Can #29928). Then the room is drawn again. A chain that cannot be loaded
 * counts as loaded, so the room falls back to its own view instead of asking again.
 */
const chainLoads = new Map<string, { load: Promise<void>; at: number; asked: MessageCache | undefined }>();
export function loadChain(id: string, seq: number): Promise<void> {
  const key = `${id}:${seq}`;
  // Merged only into the list it was asked for, with nothing moved away meanwhile (Codex #33934); a list loaded afresh
  // since, or after a reconnect, asks again instead of waiting on a request that may never answer (Codex #33937).
  const asked = state.caches.get(id);
  const at = state.reconnects;
  const running = chainLoads.get(key);
  if (running && running.at === at && running.asked === asked) return running.load;
  const { gone, stop } = watchMoves(id);
  const current = () => (state.reconnects === at && state.caches.get(id) === asked ? asked : undefined);
  const load: Promise<void> = fetchChain(id, seq)
    .then((chain) => {
      const cache = current();
      if (!cache) return;
      cache.messages = mergeMessages(cache.messages, without(gone, chain.messages));
      (cache.chains ??= new Set()).add(chain.root);
    })
    .catch((err: unknown) => {
      const cache = current();
      if (!cache) return;
      (cache.chains ??= new Set()).add(seq);
      showError(`Could not load the thread: ${errorText(err)}`);
    })
    .finally(() => {
      stop();
      if (chainLoads.get(key)?.load !== load) return;
      chainLoads.delete(key);
      if (isCurrent(id)) renderMessages();
    });
  chainLoads.set(key, { load, at, asked });
  return load;
}

/** Whether the reply chain of loaded message `message` is loaded whole (threads off: everything loaded counts). */
export function chainLoaded(id: string, message: Message): boolean {
  const cache = state.caches.get(id);
  return !cache?.folded || !!cache.chains?.has(message.threadId ?? message.seq);
}

dom.loadEarlierBtn.addEventListener("click", () => void loadEarlier());

/**
 * An edit of `message`, shown already as it is now, @mentions me: I am alerted as `receive` alerts of a new one (Can
 * #41243), unless it is on screen.
 */
export function namedByEdit(message: Message, conversation: Conversation, where?: DeliveryWhere): void {
  if (!viewingNow(conversation.id)) void recountUnread(conversation);
  if (!(viewingNow(conversation.id) && shownMessage(message.seq)) && answersMe(message, conversation, undefined, false)) showAnswer(message, conversation, where);
  if (onScreen(message.seq)) sendViewer({ type: "seen", seq: message.seq });
  else if (mayAlert(message, conversation, state.me, state.notifyFrom.levels, { needs: isUrgent(message, conversation), follows: false })) notify(message, conversation);
}

/**
 * Records a message (from the viewer socket or a POST response). `actor`: the person whose own step it reports (the Hub
 * says so); for them it is no alert, no banner and no notification, on this page as on their phone (Codex #33737,
 * #33740). It still counts as unread, as it does when the page loads again. `where`: its thread and sub-thread, as the
 * Hub said, for its banner (Ümit #35065). `following`: the Hub says it is in a thread I follow (Can #38948).
 */
export function receive(message: Message, conversation: Conversation, actor?: string, where?: DeliveryWhere, following = false): void {
  state.conversations.set(conversation.id, conversation);
  heard.set(conversation.id, Math.max(message.seq, heard.get(conversation.id) ?? 0));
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
      if (answersMe(message, conversation, previous, following) && actor !== state.me) showAnswer(message, conversation, where);
      countUnread(message, conversation);
    }
  } else if (message.from === state.me && isCurrent(conversation.id) && !notSeenYet(conversation.id)) {
    // Else once it is drawn, with what came before it, and in sight (unread.ts).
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
    if (!known && actor !== state.me && viewingNow(conversation.id) && !shownMessage(message.seq) && answersMe(message, conversation, previous, following)) {
      showAnswer(message, conversation, where);
    }
  }
  if (!known && message.from !== state.me && actor !== state.me) {
    // Once drawn: on screen, the Hub holds its push back (Codex #33383: only the page knows what shows); else the
    // two-red-dot messages (they mention me, are assigned to me, or it is a conversation of two) get a notification, by
    // what I chose for their sender (Can #38941).
    if (onScreen(message.seq)) sendViewer({ type: "seen", seq: message.seq });
    else if (mayAlert(message, conversation, state.me, state.notifyFrom.levels, { needs: isUrgent(message, conversation), follows: following })) notify(message, conversation);
  }
}
