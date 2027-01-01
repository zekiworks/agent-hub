// The conversations page's elements (index.html), looked up once at load, and the message list's scrolling.
import { el } from "./html";

export const dom = {
  linkStatus: el<HTMLSpanElement>("link-status"),
  newGroupBtn: el<HTMLButtonElement>("new-group-btn"),
  unreadBtn: el<HTMLButtonElement>("unread-btn"),
  unreadOn: el<HTMLButtonElement>("unread-on"),
  minimalBtn: el<HTMLButtonElement>("minimal-btn"),
  offlineBtn: el<HTMLButtonElement>("offline-btn"),
  conversationList: el<HTMLUListElement>("conversation-list"),
  groupList: el<HTMLUListElement>("group-list"),
  peopleSection: el<HTMLElement>("people-section"),
  peopleToggle: el<HTMLButtonElement>("people-toggle"),
  callHangup: el<HTMLButtonElement>("call-hangup"),
  callMute: el<HTMLButtonElement>("call-mute"),
  callCamera: el<HTMLButtonElement>("call-camera"),
  callLine: el<HTMLElement>("call-line"),
  shortcutsBtn: el<HTMLButtonElement>("shortcuts-btn"),
  peopleList: el<HTMLUListElement>("people-list"),
  roomList: el<HTMLUListElement>("room-list"),
  otherRoomsBtn: el<HTMLButtonElement>("other-rooms-btn"),
  otherRoomsList: el<HTMLUListElement>("other-rooms-list"),
  groupFolds: el<HTMLDivElement>("group-folds"),
  newProjectBtn: el<HTMLButtonElement>("new-project-btn"),
  browseBtn: el<HTMLButtonElement>("browse-btn"),
  browseList: el<HTMLUListElement>("browse-list"),
  mentionSection: el<HTMLElement>("mention-section"),
  mentionsToggle: el<HTMLButtonElement>("mentions-toggle"),
  roomsSection: el<HTMLElement>("rooms-section"),
  roomsToggle: el<HTMLButtonElement>("rooms-toggle"),
  mentionList: el<HTMLUListElement>("mention-list"),
  mentionCount: el<HTMLSpanElement>("mention-count"),
  agentList: el<HTMLUListElement>("agent-list"),
  agentsToggle: el<HTMLButtonElement>("agents-toggle"),
  projectsSection: el<HTMLElement>("projects-section"),
  projectsToggle: el<HTMLButtonElement>("projects-toggle"),
  groupsSection: el<HTMLElement>("groups-section"),
  groupsToggle: el<HTMLButtonElement>("groups-toggle"),
  agentCount: el<HTMLSpanElement>("agent-count"),
  main: el<HTMLElement>("main"),
  convTitle: el<HTMLSpanElement>("conv-title"),
  convSubtitle: el<HTMLDivElement>("conv-subtitle"),
  convPresence: el<HTMLSpanElement>("conv-presence"),
  convParent: el<HTMLSpanElement>("conv-parent"),
  convInCall: el<HTMLSpanElement>("conv-in-call"),
  convCall: el<HTMLSpanElement>("conv-call"),
  convCallBtn: el<HTMLButtonElement>("conv-call-btn"),
  convCallWho: el<HTMLButtonElement>("conv-call-who"),
  callAway: el<HTMLDivElement>("call-away"),
  callFeed: el<HTMLElement>("call-feed"),
  callStrip: el<HTMLDivElement>("call-strip"),
  callGrip: el<HTMLDivElement>("call-grip"),
  callUp: el<HTMLButtonElement>("call-up"),
  callDown: el<HTMLButtonElement>("call-down"),
  subgroupsPanel: el<HTMLDetailsElement>("subgroups-panel"),
  subgroupsSummary: el<HTMLElement>("subgroups-summary"),
  subgroupsList: el<HTMLUListElement>("subgroups-list"),
  chat: el<HTMLDivElement>("chat"),
  chatResize: el<HTMLDivElement>("chat-resize"),
  messageScroll: el<HTMLDivElement>("message-scroll"),
  threadCrumb: el<HTMLElement>("thread-crumb"),
  convHeader: el<HTMLDivElement>("conv-header"),
  barThread: el<HTMLSpanElement>("bar-thread"),
  barGrip: el<HTMLDivElement>("bar-grip"),
  jumpBtn: el<HTMLButtonElement>("jump-btn"),
  loadEarlier: el<HTMLDivElement>("load-earlier"),
  loadEarlierBtn: el<HTMLButtonElement>("load-earlier-btn"),
  messageList: el<HTMLOListElement>("message-list"),
  messageEmpty: el<HTMLDivElement>("message-empty"),
  workingLine: el<HTMLDivElement>("working-line"),
  composer: el<HTMLFormElement>("composer"),
  composerError: el<HTMLDivElement>("composer-error"),
  commandProposal: el<HTMLDivElement>("command-proposal"),
  commandProposalText: el<HTMLSpanElement>("command-proposal-text"),
  commandProposalCancel: el<HTMLButtonElement>("command-proposal-cancel"),
  stagedFiles: el<HTMLUListElement>("staged-files"),
  attachBtn: el<HTMLButtonElement>("attach-btn"),
  backBtn: el<HTMLButtonElement>("back-btn"),
  backBadge: el<HTMLSpanElement>("back-badge"),
  navBackBtn: el<HTMLButtonElement>("nav-back-btn"),
  navForwardBtn: el<HTMLButtonElement>("nav-forward-btn"),
  detailsBtn: el<HTMLButtonElement>("details-btn"),
  fileInput: el<HTMLInputElement>("file-input"),
  mentionMenu: el<HTMLUListElement>("mention-menu"),
  input: el<HTMLTextAreaElement>("composer-input"),
  composerGrip: el<HTMLDivElement>("composer-grip"),
  sendBtn: el<HTMLButtonElement>("send-btn"),
  dropOverlay: el<HTMLDivElement>("drop-overlay"),
  profileDialog: el<HTMLDialogElement>("profile-dialog"),
  profileChoices: el<HTMLDivElement>("profile-choices"),
  groupDialog: el<HTMLDialogElement>("group-dialog"),
  groupForm: el<HTMLFormElement>("group-form"),
  groupChoices: el<HTMLUListElement>("group-choices"),
  groupError: el<HTMLDivElement>("group-error"),
  groupCancel: el<HTMLButtonElement>("group-cancel"),
  groupClose: el<HTMLButtonElement>("group-close"),
  groupHeading: el<HTMLHeadingElement>("group-heading"),
  groupOpen: el<HTMLButtonElement>("group-open"),
  newRoomBtn: el<HTMLButtonElement>("new-room-btn"),
  newAgentBtn: el<HTMLButtonElement>("new-agent-btn"),
  roomFields: el<HTMLDivElement>("room-fields"),
  roomName: el<HTMLInputElement>("room-name"),
  roomAddress: el<HTMLParagraphElement>("room-address"),
  roomParent: el<HTMLSelectElement>("room-parent"),
  roomFirst: el<HTMLTextAreaElement>("room-first"),
  notifyBtn: el<HTMLButtonElement>("notify-btn"),
  authLink: el<HTMLAnchorElement>("auth-link"),
  convFilter: el<HTMLDivElement>("conv-filter"),
  lightbox: el<HTMLDialogElement>("lightbox"),
  lightboxImg: el<HTMLImageElement>("lightbox-img"),
  lightboxName: el<HTMLSpanElement>("lightbox-name"),
  lightboxDownload: el<HTMLAnchorElement>("lightbox-download"),
  lightboxCopy: el<HTMLButtonElement>("lightbox-copy"),
  lightboxHint: el<HTMLSpanElement>("lightbox-hint"),
  lightboxPrev: el<HTMLButtonElement>("lightbox-prev"),
  lightboxNext: el<HTMLButtonElement>("lightbox-next"),
  app: el<HTMLDivElement>("app"),
  pane: el<HTMLElement>("pane"),
  paneTabs: el<HTMLDivElement>("pane-tabs"),
  paneClose: el<HTMLButtonElement>("pane-close"),
  paneBody: el<HTMLDivElement>("pane-body"),
  paneBtn: el<HTMLButtonElement>("pane-btn"),
  checklistBtn: el<HTMLButtonElement>("checklist-btn"),
  checklistCount: el<HTMLSpanElement>("checklist-count"),
  wsResize: el<HTMLDivElement>("ws-resize"),
  wsReset: el<HTMLButtonElement>("ws-reset"),
  replyBar: el<HTMLDivElement>("reply-bar"),
  replyBarText: el<HTMLSpanElement>("reply-bar-text"),
  replyToggle: el<HTMLButtonElement>("reply-toggle"),
  replyCancel: el<HTMLButtonElement>("reply-cancel"),
  nobodyBar: el<HTMLDivElement>("nobody-bar"),
  holdBar: el<HTMLDivElement>("hold-bar"),
  holdBarText: el<HTMLSpanElement>("hold-bar-text"),
  holdSelect: el<HTMLSelectElement>("hold-select"),
  voiceBtn: el<HTMLButtonElement>("voice-btn"),
  voiceBar: el<HTMLDivElement>("voice-bar"),
  voiceRec: el<HTMLDivElement>("voice-rec"),
  voiceDelete: el<HTMLButtonElement>("voice-delete"),
  voiceTime: el<HTMLSpanElement>("voice-time"),
  voiceWave: el<HTMLCanvasElement>("voice-wave"),
  voiceHint: el<HTMLSpanElement>("voice-hint"),
  voiceWords: el<HTMLDivElement>("voice-words"),
  voicePause: el<HTMLButtonElement>("voice-pause"),
  inputWrap: el<HTMLDivElement>("composer-input-wrap"),
  settingsBtn: el<HTMLButtonElement>("settings-btn"),
  sidebarBtn: el<HTMLButtonElement>("sidebar-btn"),
  settingsDialog: el<HTMLDialogElement>("settings-dialog"),
  convMenuBtn: el<HTMLButtonElement>("conv-menu-btn"),
  convDialog: el<HTMLDialogElement>("conv-dialog"),
  forwardDialog: el<HTMLDialogElement>("forward-dialog"),
  statsBtn: el<HTMLButtonElement>("stats-btn"),
  statsDialog: el<HTMLDialogElement>("stats-dialog"),
  statsDays: el<HTMLSelectElement>("stats-days"),
  statsClose: el<HTMLButtonElement>("stats-close"),
  statsHead: el<HTMLTableSectionElement>("stats-head"),
  statsBody: el<HTMLTableSectionElement>("stats-body"),
  statsDaily: el<HTMLUListElement>("stats-daily"),
  wsRail: el<HTMLElement>("ws-rail"),
  inboxReturn: el<HTMLButtonElement>("inbox-return"),
  bookmarksReturn: el<HTMLButtonElement>("bookmarks-return"),
  convSearchBtn: el<HTMLButtonElement>("conv-search-btn"),
  convMoreBtn: el<HTMLButtonElement>("conv-more-btn"),
  searchReturn: el<HTMLButtonElement>("search-return"),
  tabRow: el<HTMLElement>("tab-row"),
  toolsBtn: el<HTMLButtonElement>("tools-btn"),
  toolsMenu: el<HTMLDivElement>("tools-menu"),
  gotoBtn: el<HTMLButtonElement>("goto-btn"),
  reportBtn: el<HTMLButtonElement>("report-btn"),
};

/** The phone layout of styles.css (one screen at a time: the conversation list or a conversation). */
export const PHONE = window.matchMedia("(max-width: 640px)");
/**
 * Phones: what is in front of the open conversation since I left it: the list of conversations, or the Workspace opened
 * from that list (phones.ts, setPhoneList). Undefined when it is in view, or behind a Workspace opened from it.
 */
export function roomBehind(): "list" | "workspace" | undefined {
  if (dom.app.classList.contains("phone-list")) return "list";
  return dom.app.classList.contains("room-left") && !dom.pane.hidden ? "workspace" : undefined;
}
/** The room's bar is one thin line, the open thread's name in it (bar.ts). */
export const barSmall = (): boolean => dom.app.classList.contains("bar-small");
/** The Workspace is in front of the conversation: always on a phone, and in a low window once opened there (pane.ts fitStack). */
export const overChat = (): boolean => dom.app.classList.contains("ws-over");
export const paneCovers = (): boolean => PHONE.matches || overChat();
/** A low window that is no phone's: the bar and the message box are one line each there (styles.css; Ümit #43760). */
export const LOW = window.matchMedia("(min-width: 641px) and (max-height: 450px)");
/** The room's bar has no second line: what that says is in the name's tooltip and in ⋯ (render.ts, convmenu.ts). */
export const barOneLine = (): boolean => barSmall() || LOW.matches;
/** During a call its pictures have the messages' place (callfeed.ts; Ümit #43605): what comes meanwhile is not seen. */
export const chatClosed = (): boolean => dom.chat.classList.contains("chat-closed");
/**
 * A desktop window under 1100 px: the Workspace sits under the conversation instead of beside it (styles.css, pane.ts;
 * Can #14926).
 */
export const STACKED = window.matchMedia("(min-width: 641px) and (max-width: 1100px)");

let head = 0;
/** The height of the Workspace's head, whole, its border on top included. */
export function headHeight(): number {
  if (!dom.app.classList.contains("ws-thin")) head = dom.pane.querySelector<HTMLElement>(".ws-head")!.offsetHeight + 1;
  return head;
}

/** Whether this page runs as an app added to the Home Screen (or the Dock): no browser bar, so no Back button. */
export function homeScreenApp(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** An iPhone, iPad or iPod (an iPad says it is a Mac). */
export const APPLE_TOUCH = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
/** A phone or a tablet, whatever the window's width (PHONE is a layout: a narrow window on a computer has it too). */
export const HANDHELD = APPLE_TOUCH || /Android/.test(navigator.userAgent);

/**
 * Whether a file opened or downloaded here takes the app's place, with no way back (Ümit #20475, #28898): the app on a
 * phone's or tablet's Home Screen. One in a Mac's Dock, or a window of its own on a computer, downloads as the browser does.
 */
export function fileReplacesApp(): boolean {
  return homeScreenApp() && HANDHELD;
}

/**
 * A message I was just taken to (a link, a banner, search): for a few seconds the view keeps it in the middle instead
 * of following the bottom. Pictures loading under it, and the first load of the conversation, pulled the view back
 * down (Ümit #11931: a #/m/ link landed at the bottom). My own scrolling ends the hold.
 */
let held: { seq: number; until: number } | undefined;

/** Scrolls message `el` into the middle of the view, or to its top when it is taller than the view (so it starts on screen). */
export function showInView(el: HTMLElement, behavior: ScrollBehavior = "auto"): void {
  el.scrollIntoView({ block: el.offsetHeight > dom.messageScroll.clientHeight - 16 ? "start" : "center", behavior });
}

export function holdInView(seq: number): void {
  held = { seq, until: performance.now() + 3000 };
  following = false;
}

function heldMessage(): HTMLElement | undefined {
  if (held && performance.now() < held.until) {
    const el = dom.messageList.querySelector<HTMLElement>(`.msg[data-seq="${held.seq}"]`);
    if (el) return el;
  }
  held = undefined;
  return undefined;
}

// A press too: the scroll bar, "Load earlier messages".
for (const kind of ["wheel", "pointerdown", "touchstart", "keydown"] as const) {
  dom.messageScroll.addEventListener(kind, () => ((held = undefined), (ownMoves += 1)), { passive: true });
}
/** How often I took hold of the messages myself: unchanged, whoever takes me to a message late may still do so. */
export let ownMoves = 0;

export function nearBottom(): boolean {
  if (heldMessage()) return false;
  const s = dom.messageScroll;
  return s.scrollHeight - s.scrollTop - s.clientHeight < 80;
}

// A finger moves the messages, or they glide on after it (Ümit #40923: with agents writing, scrolling on her iPhone was
// a fight). Setting the scroll position ends a glide there, and so did every message drawn meanwhile: what would move
// the messages waits until they are still.
let movingUntil = 0;
let moved = false;
const waiting = new Set<() => void>();
let checking: ReturnType<typeof setTimeout> | undefined;
/** With no touch or scroll for this long, a finger's scrolling is over: a finger resting, one let go. */
const RESTING_MS = 1000;
const GLIDING_MS = 150;

/** Whether a finger is scrolling the messages now. */
export const swiping = (): boolean => performance.now() < movingUntil;

/** Does `work` now, or once the messages are still (the same work put off twice is done once). */
export function whenStill(work: () => void): void {
  if (!swiping()) return work();
  waiting.add(work);
  checking ??= setTimeout(checkStill, movingUntil - performance.now() + 1);
}

function checkStill(): void {
  checking = undefined;
  if (swiping()) checking = setTimeout(checkStill, movingUntil - performance.now() + 1);
  else stopSwipe();
}

/** The messages are still, or go somewhere else now: what waited is done, but for `done`, which the caller does itself. */
export function stopSwipe(...done: (() => void)[]): void {
  movingUntil = 0;
  clearTimeout(checking);
  checking = undefined;
  const works = [...waiting].filter((work) => !done.includes(work));
  waiting.clear();
  for (const work of works) work();
}

dom.messageScroll.addEventListener("touchstart", () => ((moved = false), (movingUntil = performance.now() + RESTING_MS)), { passive: true });
dom.messageScroll.addEventListener("touchmove", () => ((moved = true), (movingUntil = performance.now() + RESTING_MS)), { passive: true });
for (const kind of ["touchend", "touchcancel"] as const) {
  dom.messageScroll.addEventListener(
    kind,
    () => {
      movingUntil = moved ? performance.now() + GLIDING_MS : 0;
      if (checking === undefined) return;
      // Not the whole rest of a second. Nor at once after a tap, whose click would miss a message drawn anew before it.
      clearTimeout(checking);
      checking = setTimeout(checkStill, GLIDING_MS + 1);
    },
    { passive: true }
  );
}

/**
 * `change` makes `el`, among the messages, appear or grow, once they are still. When it is above what is being read,
 * the messages in view stay where they are: other browsers do that by themselves, Safari does not.
 */
export function growInPlace(el: HTMLElement, change: () => void): void {
  whenStill(() => {
    const s = dom.messageScroll;
    const before = s.scrollHeight;
    change();
    if (following || !s.contains(el) || CSS.supports("overflow-anchor", "auto")) return;
    if (el.getBoundingClientRect().top < s.getBoundingClientRect().top) s.scrollTop += s.scrollHeight - before;
  });
}

export function scrollToBottom(): void {
  if (swiping()) return whenStill(followOn);
  const el = heldMessage();
  if (el) showInView(el);
  else {
    const s = dom.messageScroll;
    followedHeight = s.scrollHeight;
    followedViewport = s.clientHeight;
    s.scrollTop = followedHeight;
  }
}

// Following the newest message: true while the view is at the bottom, false once I scroll away. Whatever makes the
// list taller afterwards (pictures and /inline images loading, an inlined file, the "Seen by" line, text rewrapping
// when the Workspace opens) or the view shorter (the message box growing) keeps it there; before, the view stayed
// where those left it, a couple of messages above the newest (Can #14268). A message jumped to stays centred.
let following = true;
let followedHeight = 0;
let followedViewport = 0;

/** Deliberately leave an older message and follow the newest one. */
export function jumpToLatest(): void {
  held = undefined;
  following = true;
  stopSwipe();
  scrollToBottom();
}

/** Browser history and thread Back deliberately leave the latest position. */
export function restoreReadingPosition(at: number): void {
  held = undefined;
  following = false;
  dom.messageScroll.scrollTop = at;
}

dom.messageScroll.addEventListener(
  "scroll",
  () => {
    const s = dom.messageScroll;
    if (swiping()) movingUntil = Math.max(movingUntil, performance.now() + GLIDING_MS);
    if (heldMessage()) return;
    const height = s.scrollHeight;
    const viewport = s.clientHeight;
    // Layout can itself move scrollTop before the resize observer runs. Don't mistake that for scrolling up.
    if (following && !swiping() && (height !== followedHeight || viewport !== followedViewport)) return;
    following = height - s.scrollTop - viewport < 80;
    if (following) {
      followedHeight = height;
      followedViewport = viewport;
    }
  },
  { passive: true }
);
/** Keeps to the newest message, when that is what is followed. */
export function followOn(): void {
  if (following || heldMessage()) scrollToBottom();
}
const keepFollowing = new ResizeObserver(followOn);
keepFollowing.observe(dom.messageList);
keepFollowing.observe(dom.messageScroll);
