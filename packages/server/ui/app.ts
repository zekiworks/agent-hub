// The conversations page (index.html): wires the modules together, routes between views and boots.
import { QUOTE_TEXT_CHARS, REQUEST_CHECK, SYSTEM_AGENT_ID, type Conversation, type Message, type ViewerServerFrame } from "@agent-bus/protocol";
import type { LinkSigner } from "../link-keys";
import { messageLink, type MessageLink } from "../message-link";
import { api, PROFILE_KEY, SESSION_KEY, setLinkSigner } from "./api";
import { reportProblem, reportStartRetries, startCrashLog } from "./crashlog";
import { openLinkedFile } from "./attachments";
import { bookmarksChanged } from "./bookmarks";
import { applyCall, callWords, drawCallHere } from "./calls";
import { bugPageStale, bugsChanged, linkedBugsStale } from "./bugs";
import { historyChanged, historyStale } from "./history";
import { tabsChanged } from "./tabs";
import { hideError, moveStaged, resetComposerHeight, setReplyTo, showError, updateComposerState } from "./composer";
import { dom, holdInView, jumpToLatest, nearBottom, ownMoves, paneCovers, PHONE, restoreReadingPosition, roomBehind, showInView } from "./dom";
import { rememberAddress, restoreAddress, takeDraftLink } from "./compose";
import { loadDraft } from "./drafts";
import { linkedFile, setHubAddresses } from "./file-link";
import { errorText } from "./format";
import "./group";
import { hooks } from "./hooks";
import { setIcon } from "./icons";
import { applyActivity, applyLiveDenied, setLiveAgents, syncWatch } from "./live";
import { chainLoaded, knownUntil, loadChain, loadEarlierUntil, loadMessages, loadState, missedBanners, movedDuringLoad, namedByEdit, newestLoaded, receive, threadsMoved } from "./loading";
import { askedByComputer, refreshHosted } from "./hosted";
import { loadAgentRequests } from "./machines";
import { closeMention, refreshMention } from "./mentions";
import { setDetails, setPhoneList, wasBehind } from "./phones";
import { pushOnHere, pushState } from "./push";
import { offerPasskey } from "./passkeyoffer";
import { offerPush } from "./pushoffer";
import { administers, watchUpdates } from "./updates";
import { loadSignUps } from "./signups";
import { askProfile } from "./profile";
import { applyReceipt, drawBackTo, drawnToEnd, keepLinksWhenCopied, markOpenThread, pulseUnread, renderAll, renderMessages, showEmpty, updateSeenLine } from "./render";
import { navigate, parseHash, parseThread, takeLatestEntry, threadHash, viewHash } from "./routing";
import { pushAddress, replaceAddress } from "./nav";
import { threadsOf, threadsOn } from "./threads";
import "./commands";
import { offerRetry } from "./send";
import "./convmenu";
import { checklistChanged } from "./checklist";
import { scheduledChanged, scheduledTaskChanged } from "./scheduled";
import { openTask, ownTasksChanged, refreshEvidence, refreshInbox, refreshWaiting, taskTapOf } from "./inbox";
import { sharedFilesChanged } from "./files";
import { refreshSummary } from "./summary";
import { publishedChanged, publishedMissed } from "./published";
import "./bar";
import "./column";
import { notifyFromChanged } from "./notifyfrom";
import { settingsKnown } from "./settings";
import "./suggest";
import "./stats";
import "./tools";
import "./hoveractions";
import "./shortcuts";
import "./search";
import "./voice";
import "./attention";
import { renderSidebar } from "./sidebar";
import { connectViewer, setLinkStatus } from "./socket";
import { draftConversation, isCurrent, mergeMessages, participantDisplayName, state, type View } from "./state";
import { presenceChanged } from "./presence";
import { flashMessage, fetchMessage, forgetFetched, selectMessage, shownMessage } from "./text";
import { closePane, enterPlace, refreshPane, restoreState, uncoverChat } from "./pane";
import { clearAnswersFor } from "./toast";
import { loadReadMarkers, markRead, markViewed, notSeenYet, readMarksChanged, readSince, refreshUnread } from "./unread";

// Esc outside a text field steps out of the message I am in (Ümit #11622).
// Messages copied by selecting them (the conversation, Bookmarks, History…) keep their links' addresses (Ümit #34455).
keepLinksWhenCopied(document.body);

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || state.selectedSeq === undefined) return;
  if ((event.target as Element | null)?.closest("input, textarea, select, dialog")) return;
  selectMessage(undefined);
});

// ---- Routing (#/c/<id>, #/to/<a,b>) ----

/** Drafts whose group already exists open the conversation instead. */
function resolveView(view: View): View {
  if (view.kind !== "draft") return view;
  const existing = draftConversation(view);
  return existing ? { kind: "conversation", id: existing.id } : view;
}

// Back from a thread or in browser history restores this page's own scroll position. Explicitly picking a conversation
// opens it at the newest message instead. Don't let the browser restore the shared scroll container a second time.
history.scrollRestoration = "manual";
const readingAt = new Map<string, number>();
/** What I saw of the open conversation since I came to it: the room itself, threads of it (placeKey). */
const seenHere = new Set<string>();

/** The place a view is kept under in readingAt: the conversation, or one thread of it. */
const placeKey = (view: View, thread: number | undefined): string => `${viewHash(view)}${thread === undefined ? "" : `/t/${thread}`}`;

/**
 * Out of thread `left`, which I came to from elsewhere (a notification, a link, the inbox), into the room, or the thread
 * above it, that I had not seen: at the message the thread starts from. At the newest one, the page had moved far down
 * from where the thread is (Ümit #44873).
 */
async function showStartOf(left: number, id: string): Promise<void> {
  const place = location.hash;
  const moves = ownMoves;
  /** What stands for the thread here: out of a sub-thread straight into the room, the thread it is in; the thread of a
   *  reply a link named as one. */
  const start = (): number => {
    const { parentOf, rootOf } = threadsOf(state.caches.get(id)?.messages ?? []);
    let seq = rootOf.get(left) ?? left;
    for (let up = parentOf.get(seq); up !== undefined && up !== state.thread; up = parentOf.get(seq)) seq = up;
    return seq;
  };
  const show = (): boolean => {
    drawBackTo(start());
    const at = shownMessage(start());
    if (!at) return false;
    holdInView(Number(at.dataset.seq));
    showInView(at);
    return true;
  };
  if (!show()) jumpToLatest();
  // Only the room loads its older messages by pages.
  if (state.thread !== undefined) return;
  if (!state.caches.has(id)) await loadMessages(id);
  // Left while the thread was still loading: only then is it known which one it is, and where in the room it stands,
  // whichever answer comes first (Codex #45000, #45022).
  if (!state.caches.get(id)?.messages.some((m) => m.seq === left)) await loadChain(id, left);
  const seq = start();
  await loadEarlierUntil(id, seq, threadsOf(state.caches.get(id)?.messages ?? []).latest.get(seq)?.seq ?? seq);
  // Not when I went on, or scrolled, meanwhile.
  if (location.hash === place && ownMoves === moves) show();
}

/** Opens `view`; `behind` what stays in front of it on a phone, so it is not read (#39818; roomBehind). */
function applyView(view: View, behind?: "list" | "workspace"): void {
  const latest = takeLatestEntry();
  const resolved = resolveView(view);
  if (resolved !== view) {
    replaceAddress(viewHash(resolved));
  }
  // A thread of the conversation (threads.ts; Can #14203): its own place, so the room's is kept for coming back.
  const thread = resolved.kind === "conversation" ? parseThread() : undefined;
  const changed = placeKey(resolved, thread) !== placeKey(state.view, state.thread);
  if (changed && state.view.kind === "conversation") {
    const key = placeKey(state.view, state.thread);
    if (nearBottom()) {
      readingAt.delete(key);
      drawnToEnd();
    } else readingAt.set(key, dom.messageScroll.scrollTop);
  }
  const sameConversation = viewHash(resolved) === viewHash(state.view);
  const left = sameConversation && threadsOn() ? state.thread : undefined;
  if (!sameConversation) seenHere.clear();
  const seen = seenHere.has(placeKey(resolved, thread));
  if (!behind || !PHONE.matches) seenHere.add(placeKey(resolved, thread));
  moveStaged(viewHash(state.view), viewHash(resolved));
  state.view = resolved;
  state.thread = thread;
  enterPlace(resolved);
  // First the call's place in this conversation, which may leave its chat closed: then nothing here is seen yet.
  drawCallHere();
  if (resolved.kind === "conversation") {
    // What was unread pulses once as I arrive, and its banners fade with it (Can #11976).
    if (!behind || !PHONE.matches) {
      if (changed && (state.unread.get(resolved.id) ?? 0) > 0) pulseUnread(resolved.id, readSince(resolved.id));
      if (!notSeenYet(resolved.id)) {
        markRead(resolved.id);
        clearAnswersFor(resolved.id);
      }
    }
    if (!state.caches.has(resolved.id)) void loadMessages(resolved.id);
    // Back to a room kept through a reconnect (Ümit #33906): shown as it was, joined to what came meanwhile.
    else if (state.stale.has(resolved.id)) void loadMessages(resolved.id, true);
  }
  if (changed) {
    resetComposerHeight();
    hideError();
    closeMention();
    setReplyTo(undefined);
    setDetails(false);
    // The message I was in belongs to the conversation I left.
    state.selectedSeq = undefined;
    state.tappedSeq = undefined;
  }
  setPhoneList(behind === "list", behind === "workspace");
  // Where I was, for opening Agent Hub again without an address (Ümit #17999: the Home Screen and Dock apps start at
  // "/", so every reopen showed #all).
  if (state.me && resolved.kind === "conversation") localStorage.setItem(`${LAST_PLACE_KEY}.${state.me}`, location.hash || viewHash(resolved));
  renderAll();
  if (changed) {
    loadDraft();
    // Back where a message could not be confirmed: its Retry is offered again (Codex #38254).
    offerRetry();
  }
  if (latest || changed) {
    const key = placeKey(resolved, thread);
    if (latest) readingAt.delete(key);
    if (!latest && !seen && left !== undefined && resolved.kind === "conversation") void showStartOf(left, resolved.id);
    else {
      const at = !latest && resolved.kind === "conversation" && state.caches.has(resolved.id) ? readingAt.get(key) : undefined;
      if (at === undefined) jumpToLatest();
      else restoreReadingPosition(at);
    }
  }
  if (changed) uncoverChat();
  if (resolved.kind === "conversation" && notSeenYet(resolved.id)) roomSeen();
}

const LAST_PLACE_KEY = "agent-bus.lastPlace";

/** Opened without an address (an app's start page, the bare site): back to the conversation or thread I was last in. */
function restoreLastPlace(): void {
  if (location.hash || !state.me) return;
  const last = localStorage.getItem(`${LAST_PLACE_KEY}.${state.me}`);
  if (last && /^#\/c\/[^/]+(\/t\/\d+)?$/.test(last)) replaceAddress(last);
}

/** A task's state changed: the conversation shows the message as it is now, and the inbox refreshes. */
function taskChanged(message: Message, conversation: Conversation): void {
  state.conversations.set(conversation.id, conversation);
  const cache = state.caches.get(conversation.id);
  const i = cache?.messages.findIndex((m) => m.seq === message.seq) ?? -1;
  if (cache && i >= 0) {
    // Keep receipts the page already tracks live; the task is what changed.
    cache.messages[i] = { ...cache.messages[i], ...message, receipts: cache.messages[i]?.receipts ?? message.receipts };
    if (isCurrent(conversation.id)) renderMessages("messages");
  }
  void refreshInbox();
}

/**
 * A message was edited or deleted by its writer (Ümit #10890), or an agent's deleted by a person (Can #36411), or its
 * thread titled (Can #17615): shown as it is now, and the replies quoting it quote the new text (an empty quote with no
 * files reads "message deleted", "by @umit" for a person's deletion of an agent's message). A reply to one
 * paragraph keeps its quote: the bus keeps that part as it was; so does one whose message moved away from it, which
 * shows no text (Quote.moved; Ümit #40716). Its thread moved to another room (Ümit #25686): it
 * leaves the old room's messages and joins the new one's, where it falls among those loaded (older ones come with the
 * earlier pages).
 */
function messageChanged(message: Message, conversation: Conversation): void {
  // A bookmark or #number tooltip of it asks the bus again (it fetched the old text).
  forgetFetched(message.seq);
  if (state.bookmarks.some((b) => b.seq === message.seq)) refreshPane("bookmarks");
  // A load of the room under way: a message moved out must not come back with its page, nor stay out moved back in.
  movedDuringLoad(conversation.id, message.seq, message.conversationId !== conversation.id);
  const cache = state.caches.get(conversation.id);
  if (!cache) return;
  const was = cache.messages.find((m) => m.seq === message.seq);
  const here = was !== undefined;
  if (message.conversationId !== conversation.id) {
    if (!here) return;
    cache.messages = cache.messages.filter((m) => m.seq !== message.seq);
    if (message.files.length > 0) sharedFilesChanged(conversation.id);
    if (isCurrent(conversation.id)) renderMessages();
    return;
  }
  if (!here && (!cache.hasEarlier || (cache.messages[0]?.seq ?? 0) < message.seq)) {
    cache.messages = mergeMessages(cache.messages, [message]);
    if (message.files.length > 0) sharedFilesChanged(conversation.id);
  }
  const quote = message.text.length > QUOTE_TEXT_CHARS ? `${message.text.slice(0, QUOTE_TEXT_CHARS - 1)}…` : message.text;
  cache.messages = cache.messages.map((m) =>
    m.seq === message.seq
      ? message
      : m.quote?.seq === message.seq && !m.quote.part && !m.quote.moved
        ? { ...m, quote: { ...m.quote, text: quote, files: message.files.length, ...(message.deletedBy ? { deletedBy: message.deletedBy } : {}) } }
        : m
  );
  // Which thread it is in, or starts, shows on other messages too.
  const inPlace = was?.threadId === message.threadId && was?.threadParent === message.threadParent && was?.threadTitle === message.threadTitle && !was?.deletedAt === !message.deletedAt;
  if (isCurrent(conversation.id)) renderMessages(here && inPlace ? "messages" : "all");
}

/**
 * An address #/m/<n> (Can, 15 Nov: a message by its number without writing a reference to it): becomes that message's
 * conversation, scrolled to the message. Returns the number, after putting the conversation view in its place, and the
 * file a copied file's link names (#/m/<n>?file=…, file-link.ts), also from an app that wrote the ? as %3F.
 */
function takeMessageLink(): MessageLink | undefined {
  const link = messageLink(location.hash);
  if (link) replaceAddress("#/c/all");
  return link;
}

/** Shows the message an address names, and opens the file of it the address names (Ümit #44209), if it is there for me. */
async function showLinked(link: MessageLink): Promise<void> {
  await showMessage(link.seq);
  if (!link.fileId) return;
  // A message I may not read, or no longer there: showMessage said so.
  const found = await linkedFile(link).catch(() => undefined);
  // Not over another conversation I went to meanwhile.
  if (found?.file && isCurrent(found.message.conversationId)) openLinkedFile(found.file, found.message, found.published);
}

/**
 * The message whose notification opened this page (?n=, push.ts), once: a reload stays where the person went since. Its
 * address names the room, where a reply in a thread is not to be seen (Ümit #42197).
 */
function takeNotified(): number | undefined {
  const url = new URL(location.href);
  const seq = Number(url.searchParams.get("n"));
  if (!seq) return undefined;
  url.searchParams.delete("n");
  history.replaceState(history.state, "", url.href);
  return seq;
}

window.addEventListener("hashchange", () => {
  void askedByComputer();
  const link = takeMessageLink();
  if (link) {
    void showLinked(link);
    return;
  }
  takeDraftLink();
  applyView(parseHash());
});

// "Go to message #…" in Tools: open a message by its number.
dom.gotoBtn.addEventListener("click", () => {
  const answer = prompt("Go to message number:");
  const seq = Number((answer ?? "").trim().replace(/^#/, ""));
  if (Number.isSafeInteger(seq) && seq > 0) void showMessage(seq);
});

// "Report a problem…" in Tools: goes to the agent that maintains this Hub (Ümit #17141).
dom.reportBtn.addEventListener("click", reportProblem);

/** Phones: the open conversation, left for the list or a Workspace opened from it, is in view again: it is read now. */
function roomInView(): void {
  if (!PHONE.matches || !(dom.app.classList.contains("phone-list") || dom.app.classList.contains("room-left"))) return;
  setPhoneList(false);
  seenHere.add(placeKey(state.view, state.thread));
  roomSeen();
}
hooks.roomInView = roomInView;
function roomSeen(): void {
  if (!markViewed() || state.view.kind !== "conversation") return;
  clearAnswersFor(state.view.id);
  markOpenThread();
}
hooks.roomSeen = roomSeen;

/**
 * Opens the conversation of message `seq` (loading earlier pages as needed), scrolls to it and flashes it. On a phone
 * an open Workspace covers the messages, so it closes first: a tapped banner otherwise went to the message out of
 * sight, behind the Workspace, and seemed just to vanish (Ümit #23956).
 */
async function showMessage(seq: number): Promise<void> {
  if (paneCovers()) closePane();
  drawBackTo(seq);
  const here = shownMessage(seq);
  if (here) {
    roomInView();
    return flashMessage(here);
  }
  const at = state.reconnects;
  let found: Awaited<ReturnType<typeof fetchMessage>>;
  try {
    found = await fetchMessage(seq);
  } catch (err) {
    // The error shows at the message box, which the list of conversations covers on a phone.
    roomInView();
    showError(`Message #${seq}: ${errorText(err)}`);
    return;
  }
  const id = found.conversation.id;
  // A room kept through a reconnect first fetches what it missed: the message may be among it (Codex #33922). So does
  // one whose page slept, and has not noticed yet that its connection is gone.
  const kept = state.caches.get(id);
  if (!kept) await loadMessages(id);
  else if (state.stale.has(id) || (found.message.threadId === undefined && (kept.messages.at(-1)?.seq ?? 0) < seq)) await loadMessages(id, true);
  const room = viewHash({ kind: "conversation", id });
  const unseen = !isCurrent(id) || !seenHere.has(room);
  if (!isCurrent(id)) {
    const view: View = { kind: "conversation", id };
    pushAddress(viewHash(view));
    applyView(view);
  } else roomInView();
  await loadEarlierUntil(id, seq);
  // With threads on a room loads only a thread's first message (Can #29928): a reply comes with its whole thread.
  // Also when this reply came by itself while the page was open: its thread is drawn once it is there whole (Codex #47236).
  if (threadsOn() && found.message.threadId !== undefined) {
    const cached = state.caches.get(id)?.messages.find((m) => m.seq === seq);
    if (!cached || !chainLoaded(id, cached)) await loadChain(id, seq);
  }
  // With threads on, a message folded into a thread opens that thread (a sub-thread's, the sub-thread); a room message,
  // the room (Can #14203).
  const cache = state.caches.get(id);
  if (threadsOn() && cache?.messages.some((m) => m.seq === seq)) {
    const threads = threadsOf(cache.messages);
    const root = threads.rootOf.get(seq) ?? seq;
    // A reply is only in its thread; a root is in the room (a sub-thread's start, in its parent thread), and in its own
    // thread when that is open.
    const want = root !== seq ? root : state.thread === seq ? seq : threads.parentOf.get(seq);
    if (want !== state.thread) {
      pushAddress(want === undefined ? viewHash({ kind: "conversation", id }) : threadHash(id, want));
      applyView({ kind: "conversation", id });
      // The room was only on the way to the thread: I have not seen it (Ümit #44873).
      if (unseen) seenHere.delete(room);
    }
  }
  drawBackTo(seq);
  const target = shownMessage(seq);
  if (isCurrent(id)) seenHere.add(placeKey(state.view, state.thread));
  if (target) flashMessage(target);
  // A phone's page, woken by the tap, reconnects meanwhile, which drops what was being loaded: once more.
  else if (state.reconnects !== at && isCurrent(id)) await showMessage(seq);
}

hooks.applyView = applyView;
hooks.showMessage = showMessage;
hooks.roomCalls = renderSidebar;

// Information dialogs close on a click outside them (on the dimmed page), as well as with their ✕ or Esc.
for (const dialog of [dom.settingsDialog, dom.convDialog, dom.statsDialog, dom.groupDialog]) {
  dialog.addEventListener("click", (event) => {
    const r = dialog.getBoundingClientRect();
    const outside = event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
    // Keyboard-made clicks on buttons inside have no position (0, 0): only a real click outside closes.
    if (outside && (event.clientX !== 0 || event.clientY !== 0)) dialog.close();
  });
}

// ---- Viewer socket ----

function handleFrame(frame: ViewerServerFrame): void {
  switch (frame.type) {
    case "participants": {
      const labels = new Map(state.participants.map((participant) => [participant.id, participant.settings.displayName]));
      const namesChanged = frame.participants.some((participant) => labels.get(participant.id) !== participant.settings.displayName);
      state.participants = frame.participants;
      // The agents whose Live I was given, as they are now: a grant, a revoke, a granted machine's new agent.
      setLiveAgents(frame.liveAgents ?? []);
      // A person who just signed up (Can #33343) is one of the people from now on: the @ menu, Add people.
      const people = frame.participants.filter((p) => p.kind === "human" && !state.humans.includes(p.id)).map((p) => p.id);
      if (people.length > 0) state.humans = [...state.humans, ...people];
      if (namesChanged) renderAll();
      else renderSidebar();
      drawAccount();
      refreshMention();
      // Who is offline changes the "kept for" choice under the box.
      updateComposerState();
      break;
    }
    case "message":
      receive(frame.message, frame.conversation, frame.actor, frame.where, frame.following);
      if (frame.message.task) void refreshInbox();
      callWords(frame.message);
      bugsChanged(frame.message);
      historyChanged(frame.message);
      // A commit reported to a bug, or a verdict on one (their commit> and review> notices, replies to the bug):
      // approvals tied to that bug check again.
      if (frame.message.from === SYSTEM_AGENT_ID && /^(commit|review)> /.test(frame.message.text) && frame.message.quote) refreshEvidence(frame.message.quote.seq);
      break;
    case "task":
      taskChanged(frame.message, frame.conversation);
      scheduledTaskChanged(frame.message);
      break;
    case "changed":
      messageChanged(frame.message, frame.conversation);
      callWords(frame.message);
      if (frame.named?.includes(state.me)) namedByEdit(frame.message, frame.conversation, frame.where);
      // Moved: the room's threads it left or joined, counted again by the Hub (the other room gets a frame of its own).
      if (frame.moved) threadsMoved(frame.conversation.id);
      if (frame.message.ext?.task || frame.message.ext?.[REQUEST_CHECK]) void refreshInbox();
      bugsChanged(frame.message);
      historyChanged(frame.message);
      scheduledTaskChanged(frame.message);
      break;
    case "bookmarks":
      bookmarksChanged(frame.bookmarks);
      historyStale();
      bugPageStale();
      break;
    case "read":
      readMarksChanged(frame.marks);
      break;
    case "ownTasks":
      ownTasksChanged(frame.ownTasks);
      break;
    case "needs":
      void refreshWaiting();
      break;
    case "summary":
      void refreshSummary();
      break;
    case "seen": {
      // Someone in it saw a conversation (Ümit #12323): its row and "Seen by" follow.
      const conv = state.conversations.get(frame.conversationId);
      if (!conv) break;
      conv.seen = { ...conv.seen, [frame.participant]: Math.max(frame.at, conv.seen?.[frame.participant] ?? 0) };
      renderSidebar();
      if (isCurrent(conv.id)) updateSeenLine();
      break;
    }
    case "tabs":
      tabsChanged(frame.tabs);
      break;
    case "notifyFrom":
      notifyFromChanged(frame.notifyFrom);
      break;
    case "checklist":
      checklistChanged(frame.conversationId);
      break;
    case "scheduled":
      scheduledChanged(frame.conversationId);
      break;
    case "published":
      publishedChanged(frame.conversationId);
      break;
    case "presence":
      presenceChanged(frame.people, frame.shown);
      break;
    case "conversations":
      // Members, notifications or a project's settings changed somewhere: who reads which linked bug may have too.
      linkedBugsStale();
      void loadState().then(() => {
        historyStale();
        bugPageStale();
        renderSidebar();
        if (state.view.kind === "conversation" && !state.conversations.has(state.view.id)) navigate({ kind: "conversation", id: "all" });
        else renderAll();
      });
      break;
    case "receipt":
    case "expired":
      applyReceipt(frame);
      break;
    case "activity":
      applyActivity(frame);
      break;
    case "live-denied":
      applyLiveDenied(frame.agentId);
      break;
    case "hosted":
      void refreshHosted();
      break;
    case "agent-tokens":
      void loadAgentRequests();
      break;
    case "call":
      applyCall(frame.state, frame.notice);
      break;
    case "newest":
      // A message that came after this page's state was read and before its connection was in place is in neither
      // (#39740). Only at the start: a reconnect loads the state once it is connected.
      if (startChecked) break;
      startChecked = true;
      if (newestLoaded !== undefined && frame.seq > newestLoaded) void resync(newestLoaded);
      break;
    case "sign-ups":
      void loadSignUps();
      break;
    case "error":
      // The session ended (signed out elsewhere, passkey removed): sign in again.
      location.assign("/auth");
      break;
  }
}

/** Whether what came between the page's first state and its connection has been looked for. */
let startChecked = false;

/**
 * After a reconnect: refresh state; banners for what came meanwhile. Every room keeps its list (it may have a gap): the
 * open one fetches what it missed now, the others when they are opened. Emptied to "Loading…", the open room stopped
 * the video being watched each time the Hub restarted for an update (Ümit #27598); the others came back blank and
 * reloaded on a phone over Tailscale, whose connection comes back after every few seconds away (Ümit #33906). Also at
 * the start, when a message came between the state and the connection (#39740); `after`: the newest message known before.
 */
async function resync(after = knownUntil()): Promise<void> {
  // Marked at once, before anything is awaited (Codex #33921); pages still on their way are out of date (Codex #33934).
  state.reconnects++;
  for (const id of state.caches.keys()) state.stale.add(id);
  // A load started before the reconnect may never finish (a phone's request across a Hub restart, Ümit #21572):
  // forget it, so the open room loads afresh now instead of waiting on it.
  state.loading.clear();
  const before = account;
  await loadAuth().catch(() => undefined);
  // Another person signed in meanwhile: this tab starts again as them, as after a sign-in in another tab (Codex
  // #33418), so nothing of the last one's rooms stays, nor what their Workspace showed, already drawn (Codex #34831).
  if (account !== before) {
    location.reload();
    return;
  }
  void loadAgentRequests();
  try {
    await loadState();
    if (administers()) void loadSignUps();
    drawAccount();
  } catch (err) {
    setLinkStatus("offline", `state refresh failed: ${errorText(err)}`);
    return;
  }
  // A room I may no longer read (taken out of it while away) keeps nothing (Codex #33921).
  for (const id of [...state.caches.keys()]) {
    const conversation = state.conversations.get(id);
    if (conversation && !conversation.preview) continue;
    state.caches.delete(id);
    state.stale.delete(id);
  }
  publishedMissed();
  // The open room fetches what it missed through applyView (it is stale now); so do History and bugs' linked bugs.
  historyStale();
  linkedBugsStale();
  // On a phone the list of conversations, or the Workspace opened from it, stays in front.
  applyView(state.view, roomBehind());
  // A summary dismissed on another device meanwhile goes here too (Ümit #33323, i9), and what was answered there leaves
  // the Inbox (Codex #49550).
  void refreshSummary();
  void refreshInbox();
  void refreshHosted();
  // Answers to me that came while the page was stopped or offline get their banners now (Ümit #19579).
  const shown = { n: 0 };
  await refreshUnread((conv, { messages, following }) => missedBanners(conv, messages, following ?? [], after, shown));
}

// ---- Boot ----

/** The signed-in person's account id, once known. */
let account: string | undefined;
const KEY_REFRESH_MS = 30 * 60_000;
let renewAdminAt: number | undefined;

/**
 * The signed-in human (GET /api/auth/state), or undefined; also renews the key file links carry. Everyone on the
 * bus is signed in, so without a session the page goes to the sign-in page.
 */
async function loadAuth(): Promise<string | undefined> {
  const auth = await api<{ me: string | null; linkSigner?: LinkSigner; origins: string[]; publicUrls: string[] }>("/api/auth/state");
  setLinkSigner(auth.linkSigner);
  setHubAddresses([...auth.publicUrls, ...auth.origins]);
  renewAdminAt = auth.linkSigner?.adminKeys ? Date.now() + KEY_REFRESH_MS : undefined;
  if (!auth.me) return undefined;
  account = auth.me;
  drawAccount();
  return auth.me;
}

/**
 * The account, once, at the right of the top bar (Can #11389): the name, a link to passkeys, machines, sign out. The
 * person's display name where one is set, else the account name (Ümit #30576); the account name stays in the tooltip.
 */
function drawAccount(): void {
  if (!account) return;
  const shown = participantDisplayName(account);
  const who = shown === account ? account : `${shown} (${account})`;
  dom.authLink.hidden = false;
  // A key, as on signed-in messages: a ✓ read as "sent" or "seen" (Ümit #17935).
  setIcon(dom.authLink, "key-round", shown);
  dom.authLink.title = `Signed in as ${who}: passkeys, password, machines on the Hub, sign out`;
  dom.authLink.setAttribute("aria-label", `Your account: signed in as ${who} (passkeys, password, machines on the Hub, sign out)`);
}

/** A start request that hasn't answered in this long is given up and tried again. */
const START_TRY_MS = 10_000;

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms))]);
}

/**
 * The wait before start try `attempt + 1`: short at first, then longer (0.5, 1, 2, 4, 8, 15 s), and over at once when
 * the browser says it is online again or the app comes to the front. A Home Screen app waking on an iPhone has no
 * network for a few seconds while its VPN (Tailscale) comes back (Ümit #33112: 5 tries 2, 4, 6 and 8 s apart, 20 s).
 */
function retryPause(attempt: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      window.removeEventListener("online", done);
      document.removeEventListener("visibilitychange", visible);
      resolve();
    };
    const visible = (): void => {
      if (document.visibilityState === "visible") done();
    };
    const timer = setTimeout(done, Math.min(500 * 2 ** (attempt - 1), 15_000));
    window.addEventListener("online", done);
    document.addEventListener("visibilitychange", visible);
  });
}

async function boot(): Promise<void> {
  // The start keeps trying instead of waiting forever or saying "Reload": a Home Screen app has no reload button, and
  // a request that never answered left Ümit's phone on an empty page until she restarted it (#17267, #17433).
  let signedIn: string | undefined;
  const startedAt = Date.now();
  let lastError = "";
  for (let attempt = 1; ; attempt += 1) {
    try {
      signedIn = await within(loadAuth(), START_TRY_MS);
      if (!signedIn) {
        rememberAddress();
        location.replace("/auth");
        return;
      }
      await within(loadState(), START_TRY_MS);
      if (attempt > 1) reportStartRetries(attempt, lastError, Math.round((Date.now() - startedAt) / 1000));
      break;
    } catch (err) {
      lastError = errorText(err);
      setLinkStatus("offline", "server unreachable");
      showEmpty(`Connecting to Agent Hub… (${lastError}; trying again, attempt ${attempt + 1})`);
      startCrashLog();
      await retryPause(attempt);
    }
  }
  // A signed-in browser is that human (the server refuses any other `from`).
  state.me = state.humans.includes(signedIn) ? signedIn : "";
  drawAccount();
  localStorage.setItem(PROFILE_KEY, signedIn);
  // What the Workspace showed in this browser tab comes back only now, and only for the account it was kept for
  // (Codex #34757: after a sign-out, the next person signed in here saw the last one's searches and filters).
  restoreState(signedIn);
  void loadAgentRequests();
  if (administers()) void loadSignUps();
  settingsKnown();
  // Admin page keys rotate hourly. Renew before expiry, even on a page opened just before the hour.
  const refreshKeys = () => void loadAuth().catch(() => undefined);
  setInterval(refreshKeys, KEY_REFRESH_MS);
  // A suspended tab may miss both the timer and a reconnect. Keep unsaved form edits on return (#38137).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && renewAdminAt !== undefined && Date.now() >= renewAdminAt) refreshKeys();
  });
  if (state.me) loadReadMarkers();
  connectViewer({
    onOpen: (reconnected) => {
      if (reconnected) void resync();
      // Only now: a change told before the page listened would be missed.
      else void refreshHosted();
      syncWatch(true);
    },
    onFrame: handleFrame,
  });
  restoreAddress();
  // A task's notification meant for someone else than who is signed in here (Codex #33418): its room is neither opened
  // nor marked read; openTask below says whom it is for.
  const task = taskTapOf(new URL(location.href));
  if (task?.tap.for !== undefined && task.tap.for !== state.me) history.replaceState(history.state, "", location.pathname + location.search);
  // Only a reload goes back to the list it was on (Ümit #11664); a link or an address typed in opens its conversation.
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const reloaded = navigation?.type === "reload";
  void askedByComputer();
  const linked = takeMessageLink();
  const notified = linked || task ? undefined : takeNotified();
  takeDraftLink();
  // Phones opened without a conversation in the address, or reloaded on the list, start on the conversation list;
  // behind it (and on a desktop) is the conversation I was last in.
  const behind = location.hash === "" ? "list" : reloaded ? wasBehind() : undefined;
  restoreLastPlace();
  applyView(parseHash(), behind);
  // Only on the way to the message named: not seen (Ümit #44873).
  if (linked || notified !== undefined) seenHere.clear();
  // The Workspace that was in front did not come back: the conversation is in view.
  if (behind && !roomBehind()) roomInView();
  startCrashLog();
  if (linked) void showLinked(linked);
  else if (notified !== undefined) void showMessage(notified);
  loadDraft();
  if (!state.me) askProfile();
  else {
    // On phones the keyboard should open only when the box is tapped.
    if (!PHONE.matches) dom.input.focus();
    void refreshUnread();
    void refreshInbox();
    // Back after a time away (Ümit #33323, i9): what happened meanwhile, at the top of the list.
    void refreshSummary();
    // A device that just signed in with a password: a passkey for the next time (Can #35625). Then, as on one that just
    // made its passkey: notifications on, in one tap (Ümit #33323, i2).
    // Last, for an administrator: a newer release (Can #39267).
    void offerPasskey().catch(() => undefined).then(offerPush).catch(() => undefined).then(watchUpdates);
    // A device marked as getting this Hub's notifications checks once that it still does (another Hub's key, or a
    // subscription the Hub no longer has; Can #36028): if not, the mark goes, and the page's own notifications come back.
    if (pushOnHere()) void pushState();
    // Opened by a task's notification (?task, push.ts): the task itself, in the Inbox (Ümit #33337); once.
    const opened = new URL(location.href);
    const tapped = taskTapOf(opened);
    if (tapped) {
      for (const key of ["n", "task", "for", "decide"]) opened.searchParams.delete(key);
      history.replaceState(history.state, "", opened.href);
      void openTask(tapped.seq, tapped.tap);
    }
  }
}

void boot();
// Signed out, or in as someone else, in another tab (they share the session): this tab starts again as that person,
// rather than showing one person's conversations while acting as the other (Codex #33418).
window.addEventListener("storage", (event) => {
  if (event.key === SESSION_KEY) location.reload();
});
// Keeps "n min ago" labels in the sidebar current.
setInterval(renderSidebar, 60_000);
