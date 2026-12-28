// Workspace tab "Bugs" (Can #31580; design with Ali, #31580–#31610): the bugs of the project or room on the left (with
// what is under a project), or every bug the person can read. A list with filters and multi-select for bulk changes; a
// bug's own page with its state, description and comments; and the form that files one (+). A bug is a task message
// of type "bug" (docs/bugs.md): every change goes through the Hub's task routes, and the list follows live updates.
import { SYSTEM_AGENT_ID, type BugFields, type BugLinkKind, type BugPriority, type BugsResponse, type BulkBugsResponse, type Conversation, type InstructionsResponse, type Message, type MessagesResponse, type MoveThreadSummary, type PostMessageResponse } from "@agent-bus/protocol";
import { api, ApiError, isGone, postJson } from "./api";
import { destinationText, pastedName, stagedPicture, type Answer } from "./composer";
import { pasteFileLink } from "./file-link";
import { dateTime, errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { showActionsOnHover } from "./hoveractions";
import { h, tapOnTouchEnd } from "./html";
import { setIcon } from "./icons";
import { renderMarkdown } from "./markdown";
import { dictated } from "./dictate";
import { isEditing, startEditing } from "./edit";
import { askChoice } from "./dialogs";
import { closePaneDialog, onWorkspaceChange, openPane, openPaneDialog, paneDialogShows, paneView, refreshPane, registerExtension, savedState, saveState, tabShown, whenStateRestored, type ClosedTab, type PanePlace } from "./pane";
import { placeConfirmed } from "./misplaced";
import { keepInUse, renderOnPage, type OwnPage } from "./render";
import { fileIdOf, TOUCH } from "./send";
import { renderSpeaking } from "./speak";
import { conversationTitle, hasProjectColor, projectColor, state, type Staged, type View } from "./state";
import { mentionNodes } from "./text";
import { refetchMessage, replyExpected } from "./threads";
import { hasTitleModel, suggestTitle, titleButton } from "./titles";

/**
 * Files for a new bug or a comment (Can #31855): 📎 picks them, and a picture pasted or dropped into `box` is added, as
 * in the message box (text pastes as text, a copied file as that file). Each shows in the list, a picture as a small
 * preview, with ✕. `upload()` sends them to the Hub and gives their ids for the message; `note` says why one is not added.
 */
function attachments(box: HTMLTextAreaElement, note: (text: string) => void): { button: HTMLButtonElement; list: HTMLUListElement; upload(): Promise<string[]> } {
  const files: Staged[] = [];
  let previews: string[] = [];
  const list = h("ul", "new-thread-files");
  const input = h("input") as HTMLInputElement;
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  const draw = (): void => {
    for (const url of previews) URL.revokeObjectURL(url);
    previews = [];
    list.hidden = files.length === 0;
    list.replaceChildren(
      ...files.map((file, i) => {
        const li = h("li");
        const picture = stagedPicture(file, previews);
        if (picture) li.append(picture);
        li.append(`📎 ${file.name} `);
        const remove = h("button", "link-btn", "✕");
        remove.type = "button";
        remove.title = `Do not attach ${file.name}`;
        remove.setAttribute("aria-label", remove.title);
        remove.addEventListener("click", () => {
          files.splice(i, 1);
          draw();
        });
        li.append(remove);
        return li;
      })
    );
  };
  const add = (more: Staged[]): void => {
    // A box frozen while its comment is checked and sent takes no files either (Codex #35184).
    if (box.readOnly) return;
    files.push(...more);
    draw();
    // On a phone with its keyboard up it came under the bar with Create, unseen (Ümit #45325).
    list.lastElementChild?.scrollIntoView({ block: "nearest" });
  };
  const button = h("button", "msg-action-btn bug-attach");
  button.type = "button";
  setIcon(button, "paperclip");
  button.title = "Attach files or pictures (or paste or drop a picture into the box)";
  button.setAttribute("aria-label", "Attach files");
  button.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    add(Array.from(input.files ?? []));
    input.value = "";
  });
  box.addEventListener("paste", (event) => {
    if (pasteFileLink(event, box, (file) => add([file]), note)) return;
    const data = event.clipboardData;
    const pasted = Array.from(data?.files ?? []);
    if (pasted.length === 0 || (data?.getData("text/plain") ?? "").trim() !== "") return;
    event.preventDefault();
    add(pasted.map(pastedName));
  });
  box.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  box.addEventListener("drop", (event) => {
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length === 0) return;
    event.preventDefault();
    add(dropped);
  });
  draw();
  list.after(input);
  return {
    button,
    list,
    upload: () => Promise.all(files.map(fileIdOf)),
  };
}

const PRIORITIES: BugPriority[] = ["P0", "P1", "P2", "P3"];
/** What each priority means, beside its name wherever one is picked (Ümit #32189: nobody knew whether P0 or P1 came first). */
const PRIORITY_MEANING: Record<BugPriority, string> = { P0: "Urgent", P1: "High", P2: "Normal", P3: "Low" };
const priorityOptions = (): Array<[string, string]> => PRIORITIES.map((p): [string, string] => [p, `${p} · ${PRIORITY_MEANING[p]}`]);
/** The ETAs a bug's page offers, in hours (Can #34883): up to 30 days, the longest the Hub takes. */
const ETA_CHOICES: Array<[string, string]> = [["1", "1 h"], ["6", "6 h"], ["24", "1 day"], ["72", "3 days"], ["168", "1 week"], ["720", "30 days"]];
/** "40 min", "5 h", "3 days": a stretch of time, roughly. */
function span(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} days`;
}
/** "ETA in 5 h (12/20/2026 at 4:00pm)", or once it passed "ETA 2 h ago (…) · overdue". */
function etaText(eta: number): string {
  const left = eta - Date.now();
  return left > 0 ? `ETA in ${span(left)} (${dateTime(eta)})` : `ETA ${span(-left)} ago (${dateTime(eta)}) · overdue`;
}
/**
 * Why a bug won't be fixed: as the Won't fix row offers it, and the words its state shows after "Won't fix" (Ümit
 * #32527: "Working as intended" beside Won't fix did not say what it was).
 */
const REASONS: Array<[string, string, string]> = [
  ["wai", "Not a bug: it works as intended", "works as intended"],
  ["obsolete", "No longer relevant", "obsolete"],
  ["not-reproducible", "Can't make it happen", "not reproducible"],
  ["duplicate", "Same as another bug…", "duplicate"],
];

type Screen = { kind: "list" } | { kind: "bug"; seq: number } | { kind: "new"; draft?: string; from?: From };
/** The bug whose "Create bug…" opened the New bug form, and what that bug is to the new one (Can #38531). */
type From = { bug: Message; kind: BugLinkKind };

/** What each place shows: the Workspace's tab, and the dialog a message's ⋯ opens (Can #32103). */
const screens: Record<PanePlace, Screen> = { pane: { kind: "list" }, dialog: { kind: "list" } };
/**
 * The New bug form drawn for each opening of it: drawn once, never again while it shows, so nothing typed into it is
 * lost when a bug changes somewhere and the pane is drawn again (Ümit #32444, #32446).
 */
const forms = new WeakMap<Screen, Element>();
/** The list's filters as a room's Bugs starts with: the open ones, any priority and assignee, in the room, not searched. */
const FILTERS = { status: "open", priority: "", assignee: "", q: "", everywhere: false };
type Filters = typeof FILTERS;
/**
 * Each place's list filters: the Workspace's are its room's (kept per room), the dialog's its own, starting as Bugs
 * starts each time it opens (Codex #35528: a search typed in a dialog's list went into the room's on the left, and
 * its list never followed it).
 */
const filters: Record<PanePlace, Filters> = { pane: { ...FILTERS }, dialog: { ...FILTERS } };
/**
 * Each place's list (Codex #35528: the Workspace's and the dialog's, sharing one, each loaded its own over the other's
 * without end, and the dialog showed none): as last loaded, and for which query; `stale`: a bug changed since, so it is
 * loaded again. `loading` is the query being fetched; `error`, why the list for its query could not be loaded. The
 * bugs ticked in it, the one ticked last, and what its last bulk change could not do (`bulkNote`), shown above it
 * until the next one.
 */
type Listing = {
  list?: { query: string; data: BugsResponse; stale?: boolean };
  loading?: string;
  error?: { query: string; text: string };
  selected: Set<number>;
  lastClicked?: number;
  bulkNote?: string;
};
const listings: Record<PanePlace, Listing> = { pane: { selected: new Set() }, dialog: { selected: new Set() } };
/**
 * Bugs' pages, as last loaded, by number: the Workspace's and the dialog's (Can #32103) may show different bugs.
 * `passing`: not loaded for a reason that may pass (no connection, the Hub restarting; Codex #34757), so Try again.
 */
type Page = { seq: number; root?: Message; replies: Message[]; error?: string; passing?: boolean; instructions?: string };
const pages = new Map<number, Page>();
/** "✓ Saved: …" under a bug's controls after a change made there, until the next one (Ümit #32528). */
const savedNotes = new Map<number, string>();
/**
 * Bugs just filed here, until when their page says "✓ Created" (Can #32715: after Create the window showed the new
 * bug's page with nothing saying it was filed, as if the form had opened again).
 */
const created = new Map<number, number>();
const CREATED_MS = 6000;
/** Links picked in the New bug form that were not made, each with why, on the new bug's page until a change there (Can #38494). */
const unlinked = new Map<number, string[]>();

/**
 * What the Workspace's Bugs shows is kept over a refresh (Can #34667): its list or a bug's page, and the list's
 * filters. Not the dialog's: it is opened over the conversation for one message, and is where the New bug form shows
 * (whose half-written text has no draft to keep it). Kept per project or room (Ümit #35420: Bugs, left on #agent hub's
 * bug #35414, still showed it under another room): each one's own screen and filters, and one for every conversation
 * outside them (EVERYWHERE), the ROOMS_KEPT used last.
 */
type Kept = { screen: { kind: "list" } | { kind: "bug"; seq: number }; filters: Filters };
const STATUSES = ["open", "fixed", "verified", "wontfix", "closed", "all"];
const EVERYWHERE = "everywhere";
/** Enough for a day's rooms, and well within what the Workspace keeps per extension (pane.ts). */
const ROOMS_KEPT = 12;
/** Each room's Bugs screen, by the room's id, the one left last at the end. */
const rooms = new Map<string, Kept>();
/** The room whose screen the Workspace's Bugs (screens.pane and filters) is now; undefined until it is first drawn. */
let here: string | undefined;

function isKept(value: unknown): value is Kept {
  if (!value || typeof value !== "object") return false;
  const { screen, filters: f } = value as Partial<Kept>;
  const shows = screen?.kind === "list" || (screen?.kind === "bug" && Number.isSafeInteger(screen.seq) && screen.seq > 0);
  return shows && !!f && STATUSES.includes(f.status) && (f.priority === "" || PRIORITIES.includes(f.priority as BugPriority)) &&
    ["", "me", "none"].includes(f.assignee) && typeof f.q === "string" && typeof f.everywhere === "boolean";
}

const isKeptRooms = (value: unknown): value is { rooms: Array<[string, Kept]> } => {
  const kept = (value as { rooms?: unknown } | null)?.rooms;
  return Array.isArray(kept) && kept.every((entry) => Array.isArray(entry) && typeof entry[0] === "string" && isKept(entry[1]));
};

function remember(): void {
  if (here === undefined) return;
  const screen = screens.pane;
  rooms.delete(here);
  rooms.set(here, { screen: screen.kind === "bug" ? { kind: "bug", seq: screen.seq } : { kind: "list" }, filters: { ...filters.pane } });
  for (const room of rooms.keys()) if (rooms.size > ROOMS_KEPT) rooms.delete(room);
  saveState("bugs", { rooms: [...rooms] });
}

/**
 * A Workspace Bugs tab closed (Ümit #36857: bug #36854's page, closed with ✕, was still there when she opened Bugs
 * again): the bug pages it was on are forgotten, so Bugs opens there next on the room's list, after a refresh too; the
 * filters stay. The passing tab closed takes every room's page but those where Bugs is still open, each room having its
 * own (Ümit #43759). A pinned one was on its own room's only. Either way the rooms of the other Bugs tabs still open keep
 * theirs, with the comment being written (Codex #36897, antigravity #36958); with the Workspace hidden, not a tab that showed as the closed one
 * (pane.ts; Codex #36938, #36939). A page still loading then is no longer shown, so its late answer is dropped
 * (loadPage; Codex #36876). A bug's page left open, not closed, still comes back after a refresh (Can #34667).
 */
function forgetPages({ view, pinned, others }: ClosedTab): void {
  const roomOf = (v: View) => projectOf(v)?.id ?? EVERYWHERE;
  const open = new Set(others.map(roomOf));
  const forget = (room: string) => !open.has(room) && (!pinned || room === roomOf(view));
  for (const [room, kept] of rooms) if (kept.screen.kind === "bug" && forget(room)) rooms.set(room, { ...kept, screen: { kind: "list" } });
  if (here !== undefined && forget(here)) {
    restoring = undefined;
    if (screens.pane.kind === "bug") screens.pane = { kind: "list" };
    remember();
    // Still shown, by the passing Bugs tab a closed pinned one stood for (pane.ts, Can #13093): its list now.
    if (tabShown("bugs")) refreshPane("bugs");
  } else saveState("bugs", { rooms: [...rooms] });
  shownBugs();
}

/**
 * The bug whose page entering a room gave back (a refresh, or coming back to it), until it has loaded: gone, no longer
 * readable, or not in that room (moved since, or opened there from Everywhere or a link), the room's list shows instead.
 */
let restoring: number | undefined;
whenStateRestored(() => {
  for (const [room, kept] of savedState("bugs", isKeptRooms)?.rooms ?? []) rooms.set(room, kept);
  here = undefined; // the room on the left is entered afresh, from what was kept
});

const projectOf = (view: View): Conversation | undefined => {
  if (view.kind !== "conversation") return undefined;
  const conversation = state.conversations.get(view.id);
  return conversation?.kind === "project" ? conversation : undefined;
};

/**
 * The Workspace's Bugs is about `view`'s project or room now (Ümit #35420): its screen and filters as left there come
 * back, or the first time, its own list, unsearched (Codex #35482). Its bug page is checked once loaded (`restoring`).
 * Gives the room's id (EVERYWHERE outside projects and rooms).
 */
function enter(view: View): string {
  const room = projectOf(view)?.id ?? EVERYWHERE;
  if (room === here) return room;
  // The room left keeps its screen and filters as they are now, for coming back (a search typed there; Codex #35482).
  remember();
  here = room;
  const kept = rooms.get(room);
  // A room not seen yet shows its own bugs, with every filter as Bugs starts (Codex #35482: it took the last room's
  // Everywhere and search text, so its first list was other rooms' bugs; Codex #35493: a status, priority or assignee
  // chosen in another room could hide every bug of this one).
  Object.assign(filters.pane, kept?.filters ?? FILTERS);
  screens.pane = kept?.screen ?? { kind: "list" };
  // Another room's selection, and what its last bulk change could not do, are not this room's.
  listings.pane.selected.clear();
  listings.pane.bulkNote = undefined;
  restoring = screens.pane.kind === "bug" ? screens.pane.seq : undefined;
  if (restoring !== undefined) {
    if (!pages.has(restoring)) pages.set(restoring, { seq: restoring, replies: [] });
    void loadPage(restoring);
  }
  return room;
}

/** Whether `message` is in `room`'s Bugs: in that project or room, or a room under it (as the Hub's list has it). */
const inRoom = (message: Message, room: string): boolean =>
  room === EVERYWHERE || message.conversationId === room || conversationOf(message)?.parentId === room;

/**
 * The part of the Workspace's Bugs for `room` (Ümit #35420): each kept room left on a bug's page stays drawn, hidden,
 * while another's shows, so a comment being written on a room's bug is still there on coming back (placePage keeps
 * it). A room left on its list is drawn afresh on coming back (drawList), so its part goes.
 */
function roomPart(body: HTMLElement, room: string): HTMLElement {
  let part: HTMLElement | undefined;
  for (const child of [...body.children]) {
    const kept = child instanceof HTMLElement ? child.dataset.room : undefined;
    if (kept === room) part = child as HTMLElement;
    else if (kept !== undefined && rooms.get(kept)?.screen.kind === "bug") (child as HTMLElement).hidden = true;
    else child.remove();
  }
  if (!part) {
    part = h("div", "bug-room");
    part.dataset.room = room;
    body.append(part);
  }
  part.hidden = false;
  return part;
}

// Another Bugs tab shown (one pinned to a room, or the one following the conversation): its room's screen, before
// anything is pressed in it (each tab keeps what it drew, so it may not be drawn again).
onWorkspaceChange(() => {
  const view = tabShown("bugs") ? paneView() : undefined;
  if (view) enter(view);
});

/** The query `place`'s list shows for `view`: its project or room unless "everywhere" was chosen, and the filters. */
function queryFor(view: View, place: PanePlace): string {
  const f = filters[place];
  const qs = new URLSearchParams();
  const project = projectOf(view);
  if (project && !f.everywhere) qs.set("conversation", project.id);
  if (f.status !== "all") qs.set("status", f.status);
  if (f.priority) qs.set("priority", f.priority);
  if (f.assignee) qs.set("assignee", f.assignee);
  if (f.q.trim()) qs.set("q", f.q.trim());
  return qs.toString();
}

async function load(query: string, place: PanePlace): Promise<void> {
  const listing = listings[place];
  listing.loading = query;
  try {
    const data = await api<BugsResponse>(`/api/bugs?${query}`);
    if (listing.loading !== query) return;
    listing.list = { query, data };
    listing.error = undefined;
  } catch (error) {
    if (listing.loading !== query) return;
    listing.error = { query, text: errorText(error) };
  }
  listing.loading = undefined;
  refreshPane("bugs");
}

/**
 * The newest load of each bug's page (Codex #35482): an older one answering after it (a room left and come back to
 * while it loaded) is dropped, so it never draws what the newer one replaced.
 */
const pageLoads = new Map<number, number>();
let lastPageLoad = 0;

async function loadPage(seq: number): Promise<void> {
  const load = ++lastPageLoad;
  pageLoads.set(seq, load);
  const known = listed((messages) => messages.find((message) => message.seq === seq));
  // Its page's root first: it follows a move (bugsChanged), the list's copy may not yet.
  const conversationId = pages.get(seq)?.root?.conversationId ?? known?.conversationId;
  let page: Page;
  try {
    const where = conversationId ?? (await api<{ message: Message }>(`/api/messages/${seq}`)).message.conversationId;
    const [answer, kinds] = await Promise.all([
      api<MessagesResponse>(`/api/conversations/${encodeURIComponent(where)}/threads/${seq}/messages`),
      api<InstructionsResponse>("/api/instructions").catch(() => undefined),
    ]);
    const root = answer.messages.find((message) => message.seq === seq);
    // What agents are told with this bug (Can #31593): bugs' instructions, with its number, and its own.
    const forBugs = kinds?.kinds.find((kind) => kind.kind === "bug")?.text.replaceAll("{n}", String(seq));
    const instructions = [forBugs, root?.instructions].filter(Boolean).join("\n\n");
    page = { seq, ...(root ? { root } : {}), replies: answer.messages.filter((message) => message.seq !== seq), ...(instructions ? { instructions } : {}) };
  } catch (error) {
    page = { seq, replies: [], error: errorText(error), ...(isGone(error) ? {} : { passing: true }) };
  }
  if (pageLoads.get(seq) !== load) return;
  pageLoads.delete(seq);
  // No longer shown (the room on the left changed while it loaded; Ümit #35420): the late answer is dropped, so it never
  // decides what another room's Bugs shows. Coming back to that room loads the page again.
  if (!shownBugs().includes(seq)) return;
  pages.set(seq, page);
  // The page entering a room gave back (a refresh, Can #34667; coming back to it, Ümit #35420), deleted, no longer a bug,
  // not readable now, or not in that room (moved away, or opened there from Everywhere or a link): the room's list, and
  // forgotten, so the next refresh does not try it again. Not loaded for a reason that may pass (Codex #34757), it
  // stays: its page says so with Try again, and the next refresh tries it again.
  if (seq === restoring && !page.passing) {
    restoring = undefined;
    const root = page.root;
    const gone = !root || root.deletedAt || !root.task?.bug || (here !== undefined && !inRoom(root, here));
    if (gone && screens.pane.kind === "bug" && screens.pane.seq === seq) {
      screens.pane = { kind: "list" };
      remember();
    }
  }
  refreshPane("bugs");
}

/**
 * The bugs whose pages show now, in the Workspace or the dialog. Only theirs are kept, and those of the pages other
 * rooms' Bugs were left on (Ümit #35420): coming back draws the page over itself, keeping a comment being written.
 */
function shownBugs(): number[] {
  const places: PanePlace[] = paneDialogShows("bugs") ? ["pane", "dialog"] : ["pane"];
  const shown = places.flatMap((place) => {
    const screen = screens[place];
    return screen.kind === "bug" ? [screen.seq] : [];
  });
  const left = [...rooms.values()].flatMap(({ screen }) => (screen.kind === "bug" ? [screen.seq] : []));
  for (const seq of pages.keys()) if (!shown.includes(seq) && !left.includes(seq)) pages.delete(seq);
  return shown;
}

/** Draws the bug pages showing again: something a message's buttons show there changed (a bookmark, a pin, an edit). */
export function bugPageStale(): void {
  if (shownBugs().length > 0) refreshPane("bugs");
}

/** Draws a bug page in the Workspace, or in the window over the room: two places, so an edit is open in one of them. */
const pageRedraws: Record<PanePlace, () => void> = { pane: () => bugPageStale(), dialog: () => bugPageStale() };

/** What a message's buttons do in the comment box of its bug's page (Ümit #39533), by the box. */
const commentBoxes = new WeakMap<Element, { answer: Answer; mark: () => void }>();

/** A bug (or something said in a bug's thread) changed: the list and the bug pages showing follow. */
export function bugsChanged(message: Message): void {
  const bug = message.task?.type === "bug";
  // A bug linked from a page shown (Ümit #35344): its line there follows, and a fetch of it on its way, which may be
  // older, is not taken (Codex #35409).
  if (bug && (linkedBugs.has(message.seq) || fetchingLinked.has(message.seq))) {
    fetchingLinked.delete(message.seq);
    linkedBugs.set(message.seq, message);
  }
  const about = shownBugs().filter(
    (seq) =>
      message.seq === seq || message.threadId === seq || message.quote?.seq === seq ||
      // A comment moved to another thread: its page still shows it.
      !!pages.get(seq)?.replies.some((reply) => reply.seq === message.seq)
  );
  if (!bug && about.length === 0) return;
  // The next draw loads them again, showing them meanwhile.
  if (bug) for (const { list } of Object.values(listings)) if (list) list.stale = true;
  for (const seq of about) {
    // Its thread moved to another room (Codex #35197): the page loads from there, so the comment being written stays
    // (a load from the old room failed, and the page drawn then had no comment box).
    const page = pages.get(seq);
    if (page?.root && (message.seq === seq || message.threadId === seq) && page.root.conversationId !== message.conversationId) {
      pages.set(seq, { ...page, root: { ...page.root, conversationId: message.conversationId } });
    }
    void loadPage(seq);
  }
  if (about.length === 0) refreshPane("bugs");
}

function show(next: Screen, place: PanePlace): void {
  if (place === "pane") {
    // Kept as the screen of the room whose Bugs tab shows now, whatever was drawn before (Ümit #35448: ← Bugs on a bug
    // page must give that room's list, for good); a check still pending on the page left (`restoring`) has no say.
    const view = paneView();
    if (view) enter(view);
    restoring = undefined;
  }
  screens[place] = next;
  if (place === "pane") remember();
  if (next.kind === "bug") {
    if (!pages.has(next.seq)) pages.set(next.seq, { seq: next.seq, replies: [] });
    void loadPage(next.seq);
  }
  shownBugs();
  refreshPane("bugs");
}

/**
 * The form for a new bug in a window over the room, as the room's settings open (Ümit #32186: "like our other
 * windows"); in that window already, it turns to the form. `from`: another bug's Create bug….
 */
function newBug(place: PanePlace, view: View, from?: From): void {
  const screen: Screen = { kind: "new", ...(from ? { from } : {}) };
  if (place === "dialog") return show(screen, "dialog");
  screens.dialog = screen;
  openDialog(view);
}

/** Bugs in a window over the conversation about `view`, its list as Bugs starts (Codex #35528). */
function openDialog(view: View): void {
  Object.assign(filters.dialog, FILTERS);
  listings.dialog.selected.clear();
  listings.dialog.bulkNote = undefined;
  openPaneDialog("bugs", view);
}

/** A new bug's description about `message` (Can #32109): its number, then what was selected in it, quoted. */
function contextOf(message: Message, selected: string): string {
  const quote = selected ? `\n\n${selected.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n")}` : "";
  return `#${message.seq}${quote}\n\n`;
}

/** What `find` finds in the Workspace's list, or else in the dialog's. */
const listed = <T>(find: (messages: Message[], conversations: Conversation[]) => T | undefined): T | undefined => {
  for (const { list } of Object.values(listings)) {
    const found = list && find(list.data.messages, list.data.conversations);
    if (found !== undefined) return found;
  }
  return undefined;
};

const conversationOf = (message: Message): Conversation | undefined =>
  state.conversations.get(message.conversationId) ?? listed((_, conversations) => conversations.find((c) => c.id === message.conversationId));

/** What I may do to `message`: its `allowed` for me, and for every person who is a member of its conversation. */
function mayDo(message: Message): Set<string> {
  const annotation = message.ext?.task;
  if (!annotation) return new Set();
  const member = conversationOf(message)?.members.includes(state.me) ?? false;
  return new Set([...(annotation.allowed[state.me] ?? []), ...(member ? (annotation.allowed["*people"] ?? []) : [])]);
}

function statusText(message: Message): string {
  const bug = message.task?.bug;
  if (!bug) return "";
  // How many of the sign-offs wanted are given (Can #38410); nothing waits for them.
  const signed = bug.signoffs.length > 0 ? ` · ${bug.signoffs.filter(({ at }) => at !== undefined).length} of ${bug.signoffs.length} signed off` : "";
  if (bug.status === "fixed") return `Fixed${signed}${bug.verifier ? ` · @${bug.verifier} checks it` : ""}`;
  if (bug.status === "verified") return `Verified${bug.verifiedBy ? ` by @${bug.verifiedBy}` : ""}${signed}`;
  if (bug.status === "open") return message.task?.assignees[0]?.state === "accepted" ? "Open · on it" : "Open";
  const reason = bug.resolution === "duplicate" ? `duplicate of #${bug.duplicateOf}` : REASONS.find(([key]) => key === bug.resolution)?.[2];
  return `Won't fix (${reason})`;
}

const titleOf = (message: Message): string => message.threadTitle ?? message.text.split("\n")[0] ?? `#${message.seq}`;

function button(label: string, onClick: () => void, className = "link-btn"): HTMLButtonElement {
  const b = h("button", className, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function select(label: string, options: Array<[string, string]>, value: string, onChange: (value: string) => void): HTMLSelectElement {
  const s = h("select", "bug-select");
  s.setAttribute("aria-label", label);
  for (const [key, text] of options) {
    const option = h("option", undefined, text);
    option.value = key;
    s.append(option);
  }
  s.value = value;
  s.addEventListener("change", () => onChange(s.value));
  return s;
}

/** A list under a box: the row (`down`) being pressed, and whether the last one was taken as the finger lifted. */
interface RowPress {
  down?: string | number;
  took: boolean;
}

/**
 * `li`, the row for `id` of the list under `box` (memberBox, bugBox), calls `take` when it is pressed, by a mouse or not.
 * A press that ends otherwise calls `left` when the box has lost the focus meanwhile: its blur left that to the press.
 */
function pressRow(li: HTMLElement, id: string | number, press: RowPress, box: HTMLElement, take: (mouse: boolean) => void, left: () => void): void {
  const lost = (): void => {
    if (press.down === undefined) return;
    press.down = undefined;
    if (document.activeElement !== box) left();
  };
  // A press must not take the focus from the box (the list would close under the finger, and the keyboard
  // drop). Safari then sends no click, so the row is taken when the finger lifts; a finger that scrolls the
  // list instead gets pointercancel and takes nothing (Ümit #35332, as suggest.ts's chip).
  // Only the main button of the first finger or mouse picks: a right or middle click does not (Codex #35383).
  li.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    if (!event.isPrimary || event.button !== 0) return;
    press.down = id;
    press.took = false;
  });
  li.addEventListener("mousedown", (event) => event.preventDefault());
  li.addEventListener("pointercancel", lost);
  li.addEventListener("pointerup", (event) => {
    if (press.down !== id || !event.isPrimary || event.button !== 0) return;
    press.down = undefined;
    press.took = true;
    take(event.pointerType === "mouse");
  });
  // The list is closed by then: Android's Chrome would click what lay under it, the box (open again) or a button.
  li.addEventListener("touchend", (event) => {
    if (press.took && event.cancelable) event.preventDefault();
  });
  // Dragged off the row, the press takes nothing, and leaving the box closes the list again.
  li.addEventListener("pointerleave", lost);
  // Not passed on to the label around the field, which would focus the box again and reopen the list.
  li.addEventListener("click", (event) => {
    event.preventDefault();
    if (press.took) press.took = false;
    else take(false);
  });
}

/**
 * The list under `box` closes on a tap (Ümit #40620: "I opened the verifier and couldnt close it"): on the box again, or
 * anywhere outside it. An iPhone leaves the focus, and so the list, where it is when nothing that takes focus is tapped.
 * A finger that scrolls closes nothing. `field` holds the box and its list; `again` closes the list, the box kept.
 */
function closeOnTap(field: HTMLElement, box: HTMLInputElement, isOpen: () => boolean, again: () => void): void {
  let was = false;
  box.addEventListener("pointerdown", () => (was = isOpen()));
  box.addEventListener("click", () => {
    if (was && isOpen() && TOUCH.matches) again();
    was = false;
  });
  const outside = (event: PointerEvent): void => {
    if (!box.isConnected) return stop();
    const at = event.target;
    if (!isOpen() || event.pointerType === "mouse" || !(at instanceof Element) || field.contains(at)) return;
    // Its own label's name would give the box the focus again, and open the list.
    const label = box.closest("label");
    if (label?.contains(at)) {
      const keep = (click: Event): void => click.preventDefault();
      label.addEventListener("click", keep, { once: true });
      setTimeout(() => label.removeEventListener("click", keep), 500);
    }
    box.blur();
  };
  const stop = (): void => document.removeEventListener("pointerup", outside, true);
  box.addEventListener("focus", () => document.addEventListener("pointerup", outside, true));
  box.addEventListener("blur", stop);
}

/**
 * A member chosen by typing (completed from the members) or from the drop-down under the box (Can #34365: an
 * auto-complete box with a drop-down for Assignee and for Verifier). Its value is always a member's id, or "" for
 * nobody: anything else typed is refused, saying so, and the box goes back to what it held (Codex #34370). `onPick`
 * runs once per change to another member (or to nobody).
 *
 * The drop-down is our own list, not a `<datalist>` (Ümit #35332): iPhone Safari opened none, and with a name in the
 * box a datalist offered only that name. Focused, the box shows every member A–Z after "nobody", whatever it holds;
 * typing narrows the list (names starting with it first, then names containing it). Only a pick, a member's whole name
 * typed or a box emptied by deleting its name changes the value: other text typed and left is never saved (Codex
 * #35339), nor is a box left empty after only an @ or a filter was typed (Codex #35383).
 *
 * `someone` (Reporter, Can #35929: a bug always has one): no "nobody" in the list, an emptied box goes back to what it
 * held, and it shows its value even when that one is no longer a member.
 *
 * `taken` (a peopleBox's, Can #38410): the box adds one member after another and holds none itself, so it is empty again
 * after each. It says of a member who cannot be added why not; the list leaves those out. No "nobody", and no row lit
 * until something is typed or an arrow pressed, so Enter in the empty box adds nobody.
 */
let memberLists = 0;
function memberBox(members: readonly string[], value: string, onPick: (id: string) => void = () => {}, someone = false, taken?: (id: string) => string | undefined): { field: HTMLElement; box: HTMLInputElement; set(members: readonly string[], value: string): void } {
  const box = h("input", "bug-select bug-member") as HTMLInputElement;
  box.type = "text";
  box.autocomplete = "off";
  box.setAttribute("autocorrect", "off");
  box.autocapitalize = "off";
  box.spellcheck = false;
  if (!someone) box.placeholder = "nobody";
  const list = h("ul", "forward-choices member-combo bug-member-choices");
  list.id = `bug-members-${++memberLists}`;
  box.id = `${list.id}-box`;
  list.setAttribute("role", "listbox");
  list.hidden = true;
  box.setAttribute("role", "combobox");
  box.setAttribute("aria-autocomplete", "list");
  box.setAttribute("aria-controls", list.id);
  box.setAttribute("aria-expanded", "false");
  const note = h("span", "bug-note bug-member-note");
  let known: readonly string[] = [];
  let held = "";
  let open = false;
  /** The rows shown: "" is nobody. */
  let shown: string[] = [];
  let active = 0;
  /** The row a finger or the mouse is pressing: the box keeps its focus, and the list stays, until it is let go. */
  const press: RowPress = { took: false };
  /**
   * Text was typed (an @, a filter) since the box showed its value: left empty then, the box was browsing the list,
   * and keeps its value; only a name deleted without typing empties it to nobody (Codex #35383).
   */
  let typed = false;
  const rows = (text: string): string[] => {
    const q = text.trim().replace(/^@+/, "").toLowerCase();
    const sorted = known.filter((m) => taken?.(m) === undefined).sort();
    if (!q) return someone || taken ? sorted : ["", ...sorted];
    return [...sorted.filter((m) => m.startsWith(q)), ...sorted.filter((m) => !m.startsWith(q) && m.includes(q))];
  };
  const draw = (): void => {
    list.hidden = !open;
    box.setAttribute("aria-expanded", String(open));
    list.replaceChildren(
      ...(shown.length === 0
        ? [h("li", "forward-empty", taken && !box.value.trim() ? "Nobody else here." : "Nobody by that name.")]
        : shown.map((id, i) => {
            const li = h("li", i === active ? "forward-choice active" : "forward-choice");
            li.id = `${list.id}-${i}`;
            li.setAttribute("role", "option");
            li.setAttribute("aria-selected", String(i === active));
            // Each member once, as a name without @ (Can #34623: a label beside the value listed both "uma" and "@uma").
            li.append(h("span", id ? "forward-label" : "forward-label bug-member-nobody", id || "nobody"));
            // With a mouse a box that takes several keeps the focus, ready for the next one.
            pressRow(li, id, press, box, (mouse) => pick(id, !!taken && mouse), settle);
            return li;
          }))
    );
    if (open && shown[active] !== undefined) box.setAttribute("aria-activedescendant", `${list.id}-${active}`);
    else box.removeAttribute("aria-activedescendant");
  };
  // Under the box in the page, the list scrolls with it into what the phone's keyboard leaves visible.
  const reveal = (): void => {
    if (open) list.scrollIntoView({ block: "nearest" });
  };
  // A list wider than its box (a long name) stays inside the page or window: Verifier's moves left rather than past
  // the right edge, where a phone would cut it off.
  const fit = (): void => {
    list.style.left = "";
    const edge = (box.closest(".bugs") ?? document.documentElement).getBoundingClientRect().right;
    const over = list.getBoundingClientRect().right - edge;
    if (over > 0) list.style.left = `${-over}px`;
  };
  /** The lit row in sight inside the list, without scrolling the page. */
  const keepActive = (): void => {
    const row = list.children[active] as HTMLElement | undefined;
    if (!row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
  };
  /** `none`: no row lit, as after the box's name was deleted, so that Enter means nobody (Codex #35383). */
  const show = (text: string, none = false): void => {
    shown = rows(text);
    active = none || (taken && !text) ? -1 : Math.max(0, text ? 0 : shown.indexOf(held));
    const opening = !open;
    if (opening) {
      open = true;
      window.visualViewport?.addEventListener("resize", reveal);
    }
    draw();
    if (opening) fit();
    keepActive();
    reveal();
  };
  const close = (): void => {
    if (!open) return;
    open = false;
    press.down = undefined;
    window.visualViewport?.removeEventListener("resize", reveal);
    draw();
  };
  const choose = (id: string): void => {
    note.textContent = "";
    box.value = taken ? "" : id;
    typed = false;
    if (id === held) return;
    if (!taken) held = id;
    onPick(id);
  };
  // A tap puts the keyboard away; from the keyboard the box keeps the focus.
  const pick = (id: string, stay: boolean): void => {
    close();
    choose(id);
    if (!stay) box.blur();
  };
  /**
   * What was typed and left: a member's whole name is taken, an emptied box is nobody (Can #34365), and anything else
   * is refused, the box showing what it held.
   */
  const settle = (): void => {
    close();
    const text = box.value.trim().replace(/^@+/, "").toLowerCase();
    if (text === "" && (typed || someone)) return choose(held);
    if (text === "" || text === held || (known.includes(text) && taken?.(text) === undefined)) return choose(text);
    note.textContent = taken?.(text) ?? `@${text} is not a member here: pick one from the list.`;
    box.value = held;
    typed = false;
  };
  const set = (now: readonly string[], id: string): void => {
    known = now;
    // What is being typed for the next one stays, and the row lit with the arrows.
    if (taken) {
      const lit = shown[active];
      if (!open) return draw();
      show(box.value);
      if (lit !== undefined && shown.includes(lit)) active = shown.indexOf(lit);
      return draw();
    }
    held = now.includes(id) || someone ? id : "";
    box.value = held;
    if (open) show("");
    else draw();
  };
  set(members, value);
  // Every member on focus, whatever the box holds, its text selected so typing replaces it (Ümit #35332).
  box.addEventListener("focus", () => {
    typed = false;
    show("");
    box.select();
    // iOS drops a selection made as the box takes focus from a tap: made again once the tap is over, unless typing
    // started.
    const was = box.value;
    setTimeout(() => document.activeElement === box && box.value === was && box.select(), 0);
  });
  box.addEventListener("click", () => {
    if (!open) show("");
  });
  box.addEventListener("blur", () => {
    if (press.down === undefined) settle();
  });
  // An @ typed first is dropped as it is typed, so the list goes on completing the name (Can #34623).
  box.addEventListener("input", (event) => {
    if (!(event as InputEvent).inputType?.startsWith("delete")) typed = true;
    if (box.value.startsWith("@")) {
      const at = box.selectionStart ?? box.value.length;
      const before = box.value.length;
      box.value = box.value.replace(/^@+/, "");
      const caret = Math.max(0, at - (before - box.value.length));
      box.setSelectionRange(caret, caret);
    }
    show(box.value, box.value === "" && !typed);
  });
  box.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return show("");
      if (shown.length > 0) active = active < 0 ? (event.key === "ArrowDown" ? 0 : shown.length - 1) : (active + (event.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
      draw();
      keepActive();
    } else if (event.key === "Enter") {
      // Enter takes the row lit in the list; it does not send the New bug form (Codex #35339). With the list closed it
      // goes to the form. With no row lit (the name deleted) it settles the box as Tab does: nobody (Codex #35383).
      if (!open) return settle();
      event.preventDefault();
      const id = shown[active];
      if (id === undefined) settle();
      else pick(id, true);
    } else if (event.key === "Escape" && open) {
      // Closes the list, not the window, and the box shows what it held.
      event.preventDefault();
      event.stopPropagation();
      close();
      box.value = held;
      typed = false;
    }
  });
  const field = h("span", "bug-member-field");
  field.append(box, list, note);
  closeOnTap(field, box, () => open, settle);
  return { field, box, set };
}

/** A member in a peopleBox; `given`: their sign-off is given, and what says so when it is pointed at. */
interface Person {
  id: string;
  given?: string;
}

interface PeopleBox {
  field: HTMLElement;
  box: HTMLInputElement;
  ids(): string[];
  /** Who can be added, who is in it, and the one who cannot be, with why. */
  set(members: readonly string[], people: readonly Person[], barred?: { id: string; why: string }): void;
}

/**
 * Several members (Can #38410: a bug's collaborators and sign-offs): each a tag with ✕, as in a room's settings
 * (convmenu.ts), then a memberBox that adds the next. `onChange` runs once per member added or taken off by hand.
 * `backspace`: in the empty box it takes off the last one. Not where a change is saved at once: one Backspace too many
 * would take someone off the bug.
 */
function peopleBox(onChange: (id: string, added: boolean) => void = () => {}, backspace = false): PeopleBox {
  let members: readonly string[] = [];
  let people: readonly Person[] = [];
  let barred: { id: string; why: string } | undefined;
  const taken = (id: string): string | undefined => (people.some((p) => p.id === id) ? `@${id} is here already.` : id === barred?.id ? barred.why : undefined);
  const next = memberBox([], "", (id) => change(id, true), false, taken);
  const tags = h("span", "bug-people-tags");
  const draw = (): void => {
    next.box.placeholder = people.length === 0 ? "nobody" : "";
    tags.replaceChildren(
      ...people.map(({ id, given }) => {
        const tag = h("span", "member-chip");
        const name = h("span", given ? "bug-people-name bug-people-given" : "bug-people-name", `${given ? "✓ " : ""}${id}`);
        name.title = given ?? id;
        const remove = h("button", "member-remove", "✕");
        remove.type = "button";
        remove.title = `Remove ${id}`;
        remove.setAttribute("aria-label", remove.title);
        remove.addEventListener("click", (event) => {
          change(id, false);
          // Pressed from the keyboard, the focus goes on to the box rather than away with the button.
          if (event.detail === 0) next.box.focus();
        });
        tag.append(name, remove);
        return tag;
      })
    );
    next.set(members, "");
  };
  const change = (id: string, added: boolean): void => {
    people = added ? [...people, { id }] : people.filter((p) => p.id !== id);
    draw();
    onChange(id, added);
  };
  if (backspace) {
    next.box.addEventListener("keydown", (event) => {
      const last = people.at(-1);
      // Not while it is held down to delete what was typed.
      if (event.key === "Backspace" && !event.repeat && !event.isComposing && next.box.value === "" && last) change(last.id, false);
    });
  }
  const field = h("span", "bug-people");
  field.append(tags, next.field);
  draw();
  return {
    field,
    box: next.box,
    ids: () => people.map(({ id }) => id),
    set(nowMembers, nowPeople, nowBarred) {
      // Most redraws of a page change none of it.
      if (JSON.stringify([members, people, barred]) === JSON.stringify([nowMembers, nowPeople, nowBarred])) return;
      [members, people, barred] = [nowMembers, nowPeople, nowBarred];
      draw();
    },
  };
}

/** The peopleBox in each such field of a bug's page, by its label: one kept over a redraw gets what the bug says now. */
const peopleFields = new WeakMap<Element, PeopleBox>();

/** One change on one bug; the page and list follow from the Hub's live update. */
async function act(seq: number, action: string, body: Record<string, unknown> = {}): Promise<void> {
  await postJson(`/api/tasks/${seq}/${action}`, { from: state.me, ...body });
}

/**
 * "Won't fix…": a button, and the chooser it opens under it: why (and the duplicated bug's number), then "Close as
 * won't fix" or Cancel. Ümit #32554: a row always there, "Close it without a fix, because: [reason] Won't fix", read as
 * a menu she had to fill in. Calls `onApply` with the request's fields.
 */
function wontFixForm(onApply: (fields: { reason: string; duplicate_of?: number }) => Promise<void>): { open: HTMLButtonElement; form: HTMLElement } {
  const form = h("form", "bug-wontfix");
  form.hidden = true;
  const reason = select("Why it won't be fixed", REASONS.map(([key, offered]): [string, string] => [key, offered]), "wai", () => {
    number.hidden = reason.value !== "duplicate";
  });
  const number = h("input", "bug-dup") as HTMLInputElement;
  number.type = "number";
  number.min = "1";
  number.placeholder = "Bug #";
  number.setAttribute("aria-label", "The bug this one duplicates");
  number.hidden = true;
  const note = h("span", "bug-note");
  const apply = h("button", "bug-new", "Close as won't fix") as HTMLButtonElement;
  apply.type = "submit";
  const shut = (): void => {
    form.hidden = true;
    delete form.dataset.editing;
  };
  const cancel = button("Cancel", shut);
  const open = button("Won't fix…", () => {
    form.hidden = false;
    form.dataset.editing = "1"; // open, it stays open when the page is drawn again
    reason.focus();
  });
  form.append(labelled("Why it won't be fixed", reason), number, apply, cancel, note);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const duplicate = reason.value === "duplicate" ? Number(number.value) : undefined;
    if (reason.value === "duplicate" && !(duplicate && duplicate > 0)) {
      note.textContent = "Which bug does it duplicate?";
      return;
    }
    apply.disabled = true;
    try {
      await onApply({ reason: reason.value, ...(duplicate ? { duplicate_of: duplicate } : {}) });
      shut();
    } catch (error) {
      note.textContent = errorText(error);
      apply.disabled = false;
    }
  });
  return { open, form };
}

// ---- The list ----

/**
 * The list's head, as Threads… has it (Ümit #32254): the heading with + New bug, one search over titles and
 * descriptions, and under it the filters in one row, none folded away (Can #39700).
 */
function toolbar(view: View, place: PanePlace): HTMLElement {
  const f = filters[place];
  // The Workspace's room this list is drawn for: a search typed here is that room's (Codex #35482). The dialog's list
  // has its own filters, no room's (Codex #35528).
  const room = place === "pane" ? here : undefined;
  const bar = h("div", "bug-toolbar");
  const reload = (): void => {
    if (place === "pane") remember();
    refreshPane("bugs");
  };
  const project = projectOf(view);
  const head = h("div", "group-head");
  const heading = h("h2", "", "Bugs ");
  if (project && !f.everywhere) heading.append(h("span", "threads-room", conversationTitle(project)));
  const add = button("+ New bug", () => newBug(place, view), "bug-new");
  add.title = "File a bug in a project or room";
  head.append(heading, add);
  const search = h("input", "threads-filter") as HTMLInputElement;
  search.type = "search";
  search.autocomplete = "off";
  search.value = f.q;
  const label = h("label", "threads-filter-label", "Search the bugs: their titles and descriptions");
  label.append(search);
  // As Threads…: the list follows the typing, a moment after it stops. Only the list under it is drawn again
  // (drawList), never the box: replacing the box being typed in closed an iPhone's keyboard and opened it again at
  // every pause (Ümit #32434). What is typed is the room's search at once, only the list waits (Codex #35493: kept
  // only when the list followed, a search typed just before leaving the room and coming back within that moment was
  // lost from its new box, and the old box's wait then searched the room with text no box showed).
  let timer: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener("input", () => {
    // Another room shown since this box was drawn (Codex #35482: the search went into that room's list, and was kept
    // as its own): it is the room typed in that keeps it, applied on coming back there.
    if (place === "pane" && room !== here) {
      const kept = room === undefined ? undefined : rooms.get(room);
      if (!kept) return;
      kept.filters.q = search.value;
      saveState("bugs", { rooms: [...rooms] });
      return;
    }
    f.q = search.value;
    if (place === "pane") remember();
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Only while this box's list is the one drawn, in the Workspace in the room it was typed in: the list then shows
      // that search as it is now (a box drawn since has its own).
      if (listHeads.get(place)?.root !== bar.parentElement || (place === "pane" && room !== here)) return;
      refreshPane("bugs");
    }, 250);
  });
  const row = h("div", "bug-filters");
  // The three stay on one line, also on a phone, each under its name: named only by its first choice, "Assignee" stood
  // for all of them (Can #42583).
  const selects = h("div", "bug-filter-selects");
  const filter = (text: string, box: HTMLSelectElement): HTMLElement => {
    const field = h("label", "bug-filter");
    field.append(h("span", "bug-label", text), box);
    return field;
  };
  selects.append(
    filter("Status", select("Filter by status", [["all", "All"], ["open", "Open"], ["fixed", "Fixed"], ["verified", "Verified"], ["wontfix", "Won't fix"], ["closed", "Closed"]], f.status, (v) => {
      f.status = v;
      reload();
    })),
    filter("Priority", select("Filter by priority", [["", "All"], ...priorityOptions()], f.priority, (v) => {
      f.priority = v;
      reload();
    })),
    filter("Assignee", select("Filter by assignee", [["", "All"], ["me", "Me"], ["none", "Unassigned"]], f.assignee, (v) => {
      f.assignee = v;
      reload();
    }))
  );
  row.append(selects);
  if (project) {
    const box = h("input") as HTMLInputElement;
    box.type = "checkbox";
    box.checked = f.everywhere;
    box.addEventListener("change", () => {
      f.everywhere = box.checked;
      reload();
    });
    const everywhere = h("label", "settings-check bug-everywhere");
    everywhere.append(box, ` Everywhere, not only ${conversationTitle(project)}`);
    row.append(everywhere);
  }
  bar.append(head, label, row);
  return bar;
}
/**
 * Each place's list head as last drawn, and for which filters (all but the search text) and view: drawn again only
 * when those change, so the search box keeps its focus and its keyboard while the list under it follows the typing.
 */
const listHeads = new Map<PanePlace, { root: HTMLElement; results: HTMLElement; key: string }>();

function bulkBar(messages: Message[], place: PanePlace): HTMLElement | undefined {
  const listing = listings[place];
  const { selected } = listing;
  const seqs = messages.filter((message) => selected.has(message.seq)).map((message) => message.seq);
  if (seqs.length === 0) return listing.bulkNote ? h("p", "bug-note", listing.bulkNote) : undefined;
  const bar = h("div", "bug-bulk");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Change the selected bugs");
  const run = async (action: string, fields: Record<string, unknown> = {}): Promise<void> => {
    const answer = await postJson<BulkBugsResponse>("/api/bugs/bulk", { from: state.me, seqs, action, ...fields });
    const failed = answer.results.filter((result): result is { seq: number; ok: false; error: string } => !result.ok);
    for (const result of answer.results) if (result.ok) selected.delete(result.seq);
    listing.bulkNote = failed.length > 0 ? `${failed.length} of ${seqs.length} not changed: ${failed[0]!.error}` : undefined;
    refreshPane("bugs");
  };
  const safely = (action: string, fields?: Record<string, unknown>) => () => {
    void run(action, fields).catch((error) => {
      listing.bulkNote = errorText(error);
      refreshPane("bugs");
    });
  };
  const assignees = [...new Set(messages.filter((m) => selected.has(m.seq)).flatMap((m) => conversationOf(m)?.members ?? []))].sort();
  bar.append(
    h("span", "bug-count", `${seqs.length} selected`),
    button("Fixed", safely("fixed")),
    button("Reopen", safely("reopen")),
    select("Priority of the selected bugs", [["", "Priority…"], ...priorityOptions()], "", (v) => {
      if (v) safely("priority", { priority: v })();
    }),
    select("Assign the selected bugs", [["", "Assign…"], ["-", "Unassigned"], ...assignees.map((id): [string, string] => [id, `@${id}`])], "", (v) => {
      if (v) safely("assign", { to: v === "-" ? "" : v })();
    }),
    ...Object.values(wontFixForm((fields) => run("wontfix", fields))),
    button("Clear", () => {
      selected.clear();
      refreshPane("bugs");
    })
  );
  return bar;
}

function row(message: Message, index: number, messages: Message[], place: PanePlace): HTMLElement {
  const conversation = conversationOf(message);
  const bug = message.task!.bug!;
  const item = h("li", `bug-row bug-${bug.status}`);
  if (conversation && hasProjectColor(conversation)) item.style.setProperty("--bug-color", projectColor(conversation));
  const listing = listings[place];
  const box = h("input", "bug-pick") as HTMLInputElement;
  box.type = "checkbox";
  box.checked = listing.selected.has(message.seq);
  box.setAttribute("aria-label", `Select bug #${message.seq}`);
  box.addEventListener("click", (event) => {
    // Shift+click selects the range from the last one clicked.
    const from = listing.lastClicked === undefined ? -1 : messages.findIndex((m) => m.seq === listing.lastClicked);
    const range = event.shiftKey && from >= 0 ? messages.slice(Math.min(from, index), Math.max(from, index) + 1) : [message];
    for (const m of range) {
      if (box.checked) listing.selected.add(m.seq);
      else listing.selected.delete(m.seq);
    }
    listing.lastClicked = message.seq;
    refreshPane("bugs");
  });
  // A row of Threads…: the title over a grey line with the rest (Ümit #32254).
  const open = h("button", "threads-item bug-open");
  open.type = "button";
  // Whom it is assigned to, highlighted, and who filed it (Ümit #36360, #36400: a bare "@message-bus" did not say it was
  // the assignee, and did not stand out).
  const assignee = message.task!.assignees[0]?.id;
  const who = assignee ? h("span", "bug-row-assignee", `@${assignee}`) : h("span", "bug-row-assignee bug-unassigned", "unassigned");
  who.title = assignee ? `Assigned to @${assignee}` : "Assigned to nobody yet";
  // Who filed it: its writer (the Reporter can be changed to someone else, Codex #36441).
  const by = `by @${message.from}`;
  const where = conversation ? conversationTitle(conversation) : "";
  const meta = h("span", "threads-meta");
  // How many other bugs it is linked with, its parent aside (Ümit #35344, #35348; blocking too, Can #35720).
  const linked = bug.related.length + bug.parts.length + bug.blocks.length + bug.blockedBy.length;
  meta.append(
    `#${message.seq} · `,
    h("span", `bug-pri bug-${bug.priority.toLowerCase()}`, `${bug.priority} ${PRIORITY_MEANING[bug.priority]}`),
    ` · `,
    h("span", "bug-status", statusText(message)),
    // Its links to other bugs, in brief (Ümit #35344, #35348).
    ...(bug.partOf !== undefined ? [" · ", h("span", "bug-link-count", `part of #${bug.partOf}`)] : []),
    ...(linked > 0 ? [" · ", h("span", "bug-link-count", `↔ ${linked}`)] : []),
    // Its ETA, or that it passed (Can #34883).
    ...(bug.status === "open" && bug.eta !== undefined
      ? [" · ", bug.eta > Date.now() ? h("span", "bug-eta", `ETA in ${span(bug.eta - Date.now())}`) : h("span", "bug-eta bug-overdue", "overdue")]
      : []),
    " · ",
    who,
    ` · ${by}${where ? ` · ${where}` : ""} · ${relativeTime(message.createdAt)}`
  );
  open.append(h("span", "threads-title bug-title", titleOf(message)), meta);
  open.addEventListener("click", () => show({ kind: "bug", seq: message.seq }, place));
  item.append(box, open);
  return item;
}

function drawList(body: HTMLElement, view: View, place: PanePlace): void {
  const query = queryFor(view, place);
  const listing = listings[place];
  const { list, selected } = listing;
  // Not loaded again at every draw once it failed: Try again does (the failure is drawn, which drew it again).
  const failed = listing.error?.query === query ? listing.error.text : undefined;
  if ((list?.query !== query || list.stale) && listing.loading !== query && failed === undefined) void load(query, place);
  const f = filters[place];
  const key = JSON.stringify([view, f.status, f.priority, f.assignee, f.everywhere]);
  let shown = listHeads.get(place);
  if (!shown || shown.key !== key || body.firstElementChild !== shown.root) {
    const fresh = h("div", "bugs pane-pad");
    const results = h("div", "bug-results");
    fresh.append(toolbar(view, place), results);
    body.replaceChildren(fresh);
    shown = { root: fresh, results, key };
    listHeads.set(place, shown);
  }
  const root = shown.results;
  // This list's rows, or while it loads, those of the list it replaces over the same project or room (a filter changed,
  // the search typed on): never another room's, nor their selection, while its own loads or after it failed (Codex
  // #35424).
  const scope = (q: string): string | null => new URLSearchParams(q).get("conversation");
  const rows = list && (list.query === query || (listing.loading === query && scope(list.query) === scope(query))) ? list : undefined;
  const messages = rows?.data.messages ?? [];
  for (const seq of [...selected]) if (!messages.some((message) => message.seq === seq)) selected.delete(seq);
  const parts: HTMLElement[] = [];
  const bulk = bulkBar(messages, place);
  if (bulk) parts.push(bulk);
  if (failed !== undefined) {
    const note = h("p", "bug-note", `The bugs could not be loaded: ${failed} `);
    note.append(
      button("Try again", () => {
        listing.error = undefined;
        refreshPane("bugs");
      })
    );
    parts.push(note);
  } else if (!rows) parts.push(h("p", "bug-note", "Loading…"));
  else if (messages.length === 0) parts.push(h("p", "bug-note", "No bugs here."));
  else {
    const all = h("input", "bug-pick") as HTMLInputElement;
    all.type = "checkbox";
    all.checked = messages.every((message) => selected.has(message.seq));
    all.setAttribute("aria-label", "Select every bug shown");
    all.addEventListener("change", () => {
      for (const message of messages) {
        if (all.checked) selected.add(message.seq);
        else selected.delete(message.seq);
      }
      refreshPane("bugs");
    });
    const head = h("label", "bug-all");
    head.append(all, document.createTextNode(` ${messages.length} bug${messages.length === 1 ? "" : "s"}`));
    const ul = h("ul", "bug-list");
    messages.forEach((message, index) => ul.append(row(message, index, messages, place)));
    parts.push(head, ul);
  }
  root.replaceChildren(...parts);
}

// ---- One bug ----

/** The bug whose title is being changed on its page. */
let retitling: number | undefined;

/** The box for bug `message`'s title in place of its heading; kept over a redraw while it is open. */
function titleForm(message: Message): HTMLFormElement {
  const form = h("form", "bug-title-form");
  form.dataset.keep = "title";
  form.dataset.editing = "1";
  const box = h("textarea", "bug-edit bug-title-input");
  box.rows = 2;
  box.maxLength = 200;
  box.value = titleOf(message);
  box.setAttribute("aria-label", "Title");
  const note = h("p", "bug-note");
  const save = h("button", "bug-new", "Save title");
  save.type = "submit";
  const close = (): void => {
    delete form.dataset.editing;
    retitling = undefined;
    refreshPane("bugs");
  };
  const row = h("div", "bug-form-row");
  row.append(save, button("Cancel", close));
  form.append(dictated(box), row, note);
  box.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    // One line: Enter saves it. Esc closes the box, not the window.
    if (event.key === "Enter") form.requestSubmit();
    else if (event.key === "Escape") {
      event.stopPropagation();
      close();
    } else return;
    event.preventDefault();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = box.value.replace(/\s+/g, " ").trim();
    if (!title) {
      note.textContent = "A bug needs a title.";
      return box.focus();
    }
    save.disabled = box.readOnly = true;
    try {
      const { seq } = message;
      if (title !== titleOf(message)) await postJson(`/api/messages/${seq}/title`, { from: state.me, title });
      savedNotes.set(seq, "✓ Saved: title");
      close();
      await loadPage(seq);
    } catch (error) {
      note.textContent = `Not saved: ${errorText(error)}`;
      save.disabled = box.readOnly = false;
    }
  });
  return form;
}

/**
 * Bug `seq`'s page into `body`. Drawn again over itself (a reply came, the bug changed), it keeps what the person is in
 * the middle of: a comment being written, the description being edited, a Won't fix reason (Ümit #32444, #32446: every
 * reply in the thread redrew the page and erased the typing). Those parts (`data-keep`) stay where they are, never
 * moved, so focus and an iPhone's keyboard stay with them; the rest of the page is replaced around them. In a row of
 * fields (`data-fields`) that goes for each field: the next collaborator being typed stays (Can #38410).
 *
 * `hold`: the page is loading, or could not be loaded for a reason that may pass (Codex #35493: a 503 on coming back to
 * a room dropped the comment being written there, and its files). Those parts stay, hidden and doing nothing, until
 * the page is drawn again loaded; a page that is gone (deleted, not readable) drops them.
 */
function placePage(body: HTMLElement, root: HTMLElement, seq: number, hold = false): void {
  root.dataset.bug = String(seq);
  let shown = root;
  const old = body.firstElementChild;
  if (!(old instanceof HTMLElement) || old.dataset.bug !== root.dataset.bug) body.replaceChildren(root);
  else {
    const next = keepUsed(old, [...root.children]);
    // Held while the page could not be loaded: out of sight and out of reach, not lost.
    const held = hold ? [...old.children].filter((part): part is HTMLElement => part instanceof HTMLElement && !!part.dataset.keep && inUse(part)) : [];
    for (const part of held) {
      part.hidden = true;
      part.inert = true;
      part.dataset.held = "1";
    }
    // Loaded again: back in sight.
    for (const part of next) {
      if (!(part instanceof HTMLElement) || !part.dataset.held) continue;
      part.hidden = false;
      delete part.dataset.held;
    }
    next.push(...held);
    replaceParts(old, next);
    old.className = root.className;
    old.style.cssText = root.style.cssText;
    shown = old;
  }
  // Being checked (drawBug): nothing on it does anything but ← Bugs and + New bug, a part kept from before (a comment
  // being written) included, until it has loaded.
  const busy = root.getAttribute("aria-busy") === "true";
  if (busy) shown.setAttribute("aria-busy", "true");
  else shown.removeAttribute("aria-busy");
  for (const part of shown.children) if (part instanceof HTMLElement && !part.classList.contains("bug-nav") && !part.dataset.held) part.inert = busy;
}

/** `parts` as they go into `old`: for each one marked `data-keep` that is in use there, the one in use. */
function keepUsed(old: Element, parts: Element[]): Element[] {
  const same = (part: Element, mark: "keep" | "fields"): HTMLElement | undefined => {
    const key = part instanceof HTMLElement ? part.dataset[mark] : undefined;
    return key ? [...old.children].find((o): o is HTMLElement => o instanceof HTMLElement && o.dataset[mark] === key) : undefined;
  };
  return parts.map((part) => {
    const row = same(part, "fields");
    if (row) {
      replaceParts(row, keepUsed(row, [...part.children]));
      return row;
    }
    const kept = same(part, "keep");
    return kept && inUse(kept) ? kept : part;
  });
}

/** `next` instead of `old`'s children; those in both stay where they are, never moved. */
function replaceParts(old: Element, next: Element[]): void {
  for (const part of [...old.children]) if (!next.includes(part)) part.remove();
  let after: Element | undefined;
  for (const part of next) {
    if (part.parentElement !== old) {
      if (after) after.after(part);
      else old.prepend(part);
    }
    after = part;
  }
}

/** Whether a part of a bug's page holds something the person is doing: focus, typed text, files to attach, an edit. */
function inUse(part: HTMLElement): boolean {
  if (part.dataset.sent) return false;
  if (part.dataset.editing || part.contains(document.activeElement)) return true;
  // Its microphone opening, recording or writing out words, before any are in the box.
  if (part.querySelector(".dictate-note:not(:empty), .dictate-bar:not([hidden])")) return true;
  const fields = part.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("textarea, input:not([type=checkbox]):not([type=hidden]):not([type=file])");
  return [...fields].some((field) => field.value.trim() !== "") || !!part.querySelector(".new-thread-files li");
}

function drawBug(body: HTMLElement, seq: number, place: PanePlace, view: View): void {
  const page = pages.get(seq);
  const root = h("div", "bugs bug-page pane-pad");
  // Back to the list, or straight to another new bug (Ümit #32191: after filing one there was no way back to the form),
  // in the room of this Bugs tab, as the list's + New bug (Codex #35482: a tab pinned to a room gave the left one's).
  const nav = h("div", "bug-nav");
  nav.append(button("← Bugs", () => show({ kind: "list" }, place), "link-btn bug-back"), button("+ New bug", () => newBug(place, view), "link-btn bug-back"));
  root.append(nav);
  const message = page?.root;
  if (!message) {
    const note = h("p", "bug-note", page?.error ? `Bug #${seq} could not be loaded: ${page.error}` : "Loading…");
    // A reason that may pass (no connection, the Hub restarting; Codex #34757): tried again on request.
    if (page?.passing) {
      note.append(
        " ",
        button("Try again", () => {
          pages.set(seq, { seq, replies: [] });
          void loadPage(seq);
          refreshPane("bugs");
        })
      );
    }
    root.append(note);
    // Loading, or not loaded for a reason that may pass: a comment being written stays, held (Codex #35493).
    placePage(body, root, seq, !page?.error || !!page.passing);
    return;
  }
  if (message.deletedAt || !message.task?.bug) {
    root.append(h("p", "bug-note", `#${seq} is no longer a bug: its message was deleted.`));
    placePage(body, root, seq);
    return;
  }
  const bug = message.task.bug;
  const conversation = conversationOf(message);
  const allowed = mayDo(message);
  // Its title, changed as any thread's is (Ümit #40776), by those in its room; not that of a bug said inside a thread,
  // whose title is the thread's.
  const renames = mayFileIn(message) && (message.threadTitle !== undefined || (message.threadId ?? seq) === seq);
  const title = renames && retitling === seq ? titleForm(message) : h("h3", "bug-heading", titleOf(message));
  const heading = h("div", "bug-title-line");
  if (renames && retitling !== seq) {
    const pencil = button("", () => {
      retitling = seq;
      refreshPane("bugs");
      setTimeout(() => body.querySelector<HTMLTextAreaElement>(".bug-title-form textarea")?.focus(), 0);
    }, "link-btn bug-title-edit");
    setIcon(pencil, "pencil");
    pencil.title = "Change the title";
    pencil.setAttribute("aria-label", pencil.title);
    heading.append(title, pencil);
  }
  if (conversation && hasProjectColor(conversation)) root.style.setProperty("--bug-color", projectColor(conversation));
  if ((created.get(seq) ?? 0) > Date.now()) {
    const who = message.task.assignees[0]?.id;
    root.append(h("p", "bug-created", `✓ Created${who ? ` and assigned to @${who}` : ""}`));
  }
  for (const said of unlinked.get(seq) ?? []) root.append(h("p", "bug-note bug-unlinked", said));
  const meta = h("p", "bug-meta");
  meta.append(
    `#${seq} in ${conversation ? conversationTitle(conversation) : message.conversationId} · filed by @${message.from} ${relativeTime(message.createdAt)} · `,
    button("Open in conversation", () => {
      closePaneDialog("bugs");
      void hooks.showMessage(seq);
    })
  );
  root.append(heading.childElementCount > 0 ? heading : title, meta);
  if (mayFileIn(message)) root.append(createFrom(message, (kind) => newBug(place, view, { bug: message, kind })));

  const controls = h("div", "bug-controls");
  controls.dataset.fields = "controls";
  const note = h("span", "bug-note", savedNotes.get(seq) ?? "");
  // A change here is saved at once; the page says so (Ümit #32528: after changing the priority she looked for a way
  // to send it, and found only Comment).
  const attempt = (work: () => Promise<void>, saved?: string) => () => {
    note.textContent = "";
    savedNotes.delete(seq);
    unlinked.delete(seq);
    void work()
      .then(() => {
        if (!saved) return;
        savedNotes.set(seq, saved);
        refreshPane("bugs");
      })
      .catch((error) => (note.textContent = errorText(error)));
  };
  controls.append(h("span", `bug-status bug-${bug.status}`, statusText(message)));
  if (allowed.has("fixed")) controls.append(button("Fixed", attempt(() => act(seq, "fixed"))));
  const wontfix = allowed.has("wontfix") ? wontFixForm((fields) => act(seq, "wontfix", fields)) : undefined;
  if (wontfix) controls.append(wontfix.open);
  if (allowed.has("reopen")) controls.append(button("Reopen", attempt(() => act(seq, "reopen"))));
  if (allowed.has("accept")) controls.append(button("On it", attempt(() => act(seq, "accept"))));
  // Its verifier checks the fix (Can #34365): Verified, or Reopen above. For the fix this page shows (Codex #38403):
  // fixed again meanwhile, it does not count for the new one, nor does a sign-off.
  const fix = { fixed_at: bug.fixedAt ?? 0 };
  if (allowed.has("verify")) controls.append(button("Verified", attempt(() => act(seq, "verify", fix), "✓ Saved: verified")));
  // One asked for a sign-off gives it, or presses Reopen above (Can #38424).
  if (allowed.has("signoff") && bug.signoffs.some(({ id, at }) => id === state.me && at === undefined)) {
    controls.append(button("Sign off", attempt(() => act(seq, "signoff", fix), "✓ Saved: signed off")));
  }
  /** What the Hub says Collaborators and Sign-offs hold, given below to the boxes that show: new ones, or those in use. */
  const holds: Array<{ action: string; to: Parameters<PeopleBox["set"]> }> = [];
  /** One of the two: each member added or taken off is saved at once, as a change to the list as it is then. */
  const several = (label: string, action: "collaborators" | "signoffs", saved: (id: string, added: boolean) => string, to: Parameters<PeopleBox["set"]>): void => {
    let saving = 0;
    const people = peopleBox((id, added) => {
      saving++;
      field.dataset.editing = "1"; // as it is shown, not as the Hub had it before, until the last change is saved
      void act(seq, action, added ? { add: [id] } : { remove: [id] })
        .then(() => saved(id, added), errorText)
        .then((said) => {
          savedNotes.set(seq, said);
          if (--saving === 0) delete field.dataset.editing;
          return loadPage(seq);
        });
    });
    const field = labelled(label, people.field, people.box);
    field.dataset.keep = action;
    peopleFields.set(field, people);
    controls.append(field);
    holds.push({ action, to });
  };
  // Its room, as in New bug (Ümit #40609), above all else as there (Can #40762, Ümit #40921). Another one chosen stays
  // unpicked until the bug has moved there.
  const rooms = places(view);
  if (mayFileIn(message) && conversation && rooms.length > 1) {
    if (!rooms.includes(conversation)) rooms.unshift(conversation);
    const room = select("Room", rooms.map((c) => [c.id, conversationTitle(c)]), conversation.id, (id) => {
      room.value = conversation.id;
      const to = rooms.find((c) => c.id === id)!;
      attempt(async () => {
        if (!(await moveBug(message, bug, to))) return;
        savedNotes.set(seq, `✓ Saved: moved to ${conversationTitle(to)}`);
        refreshPane("bugs");
      })();
    });
    const field = labelled("Room", room);
    field.classList.add("bug-room");
    nav.after(field);
  }
  const assignee = message.task.assignees[0]?.id ?? "";
  if (allowed.has("assign") && conversation) {
    const who = memberBox(conversation.members, assignee, (v) => attempt(() => act(seq, "assign", { to: v }), v ? `✓ Saved: assigned to @${v}` : "✓ Saved: unassigned")());
    controls.append(labelled("Assignee", who.field, who.box));
  } else controls.append(h("span", "bug-who", assignee ? `@${assignee}` : "unassigned"));
  // Who helps the assignee (Can #38410).
  if (allowed.has("collaborators") && conversation) {
    several(
      "Collaborators",
      "collaborators",
      (id, added) => (added ? `✓ Saved: @${id} is a collaborator` : `✓ Saved: @${id} is no longer a collaborator`),
      [conversation.members, bug.collaborators.map((id) => ({ id })), assignee ? { id: assignee, why: `@${assignee} is the assignee.` } : undefined]
    );
  } else if (bug.collaborators.length > 0) controls.append(h("span", "bug-who", `collaborators ${bug.collaborators.map((id) => `@${id}`).join(", ")}`));
  const verifier = bug.verifier ?? "";
  if (allowed.has("verifier") && conversation) {
    const checker = memberBox(conversation.members, verifier, (v) => attempt(() => act(seq, "verifier", { to: v }), v ? `✓ Saved: @${v} verifies the fix` : "✓ Saved: no verifier")());
    controls.append(labelled("Verifier", checker.field, checker.box));
  } else if (verifier) controls.append(h("span", "bug-who", `verifier @${verifier}`));
  // Whose OK on the fix is wanted too, ✓ once given (Can #38410).
  if (allowed.has("signoffs") && conversation) {
    const signoffs = bug.signoffs.map(({ id, at }) => ({ id, ...(at === undefined ? {} : { given: `Signed off by @${id} ${relativeTime(at)}` }) }));
    several(
      "Sign-offs",
      "signoffs",
      (id, added) => (added ? `✓ Saved: @${id} is asked to sign off` : `✓ Saved: no sign-off by @${id}`),
      [conversation.members, signoffs, verifier ? { id: verifier, why: `@${verifier} is the verifier.` } : undefined]
    );
  } else if (bug.signoffs.length > 0) controls.append(h("span", "bug-who", `sign-offs ${bug.signoffs.map(({ id, at }) => `@${id}${at === undefined ? "" : " ✓"}`).join(", ")}`));
  if (allowed.has("priority")) {
    const priority = select("Priority", priorityOptions(), bug.priority, (v) =>
      attempt(() => act(seq, "priority", { priority: v }), `✓ Saved: priority ${v} · ${PRIORITY_MEANING[v as BugPriority]}`)()
    );
    controls.append(labelled("Priority", priority));
  } else controls.append(h("span", "bug-pri", bug.priority));
  // When it is expected fixed (Can #34883): until then @system does not ask whether it can be marked fixed.
  if (bug.status === "open") {
    if (allowed.has("eta")) {
      const choices: Array<[string, string]> = [["", bug.eta === undefined ? "none" : "change…"], ...ETA_CHOICES, ...(bug.eta === undefined ? [] : [["clear", "Clear"] as [string, string]])];
      const eta = select("ETA", choices, "", (v) =>
        attempt(() => act(seq, "eta", { hours: v === "clear" ? null : Number(v) }), v === "clear" ? "✓ Saved: no ETA" : `✓ Saved: ETA in ${ETA_CHOICES.find(([hours]) => hours === v)?.[1]}`)()
      );
      controls.append(labelled("ETA", eta));
    }
    if (bug.eta !== undefined) controls.append(h("span", `bug-eta${bug.eta > Date.now() ? "" : " bug-overdue"}`, etaText(bug.eta)));
  }
  // Who is told of its assignee's comments (Can #35929): changed as Verifier is, by people, to another member only.
  const reporter = bug.reporter ?? message.from;
  if (allowed.has("reporter") && conversation) {
    const told = memberBox(conversation.members, reporter, (v) => attempt(() => act(seq, "reporter", { to: v }), `✓ Saved: @${v} reports it`)(), true);
    controls.append(labelled("Reporter", told.field, told.box));
  } else controls.append(h("span", "bug-who", `reporter @${reporter}`));
  root.append(controls);
  const links = linksPart(seq, bug, place, allowed.has("related"), attempt);
  if (links) root.append(...links);
  // Ümit #32528, #32553: after changing the priority she looked for a way to save it and found only Comment.
  if (allowed.has("priority") || allowed.has("assign") || allowed.has("verifier") || allowed.has("reporter") || allowed.has("eta")) root.append(h("p", "bug-hint", "Changes here are saved as soon as you make them."));
  if (wontfix) {
    wontfix.form.dataset.keep = "wontfix";
    root.append(wontfix.form);
  }
  root.append(note);

  // The messages of this page answer into its comment box, wherever a redraw left it.
  const own: OwnPage = {
    seq,
    redraw: pageRedraws[place],
    answer: (...to) => {
      const box = body.querySelector(".bug-reply");
      if (box) commentBoxes.get(box)?.answer(...to);
    },
  };
  const messageList = (messages: readonly Message[]): HTMLOListElement => {
    const list = h("ol", "message-list");
    list.append(...messages.map((m, i) => {
      const li = renderOnPage(m, own, messages[i - 1]?.seq);
      if (m.from === SYSTEM_AGENT_ID) li.classList.add("bug-notice");
      return li;
    }));
    showActionsOnHover(list);
    return list;
  };

  // The description: the bug's message, edited and deleted by its writer as any message is.
  const description = h("div", "bug-text");
  // Filed with a title alone (Can #32317), its text is the title: not shown twice.
  const untold = (message.titleOnly || message.text.trim() === titleOf(message)) && message.files.length === 0;
  // Said in a plain grey line, not in the description's frame (Ümit #32645: the framed line read as an empty box).
  if (untold && !isEditing(seq, own.redraw)) {
    description.classList.add("bug-text-none");
    description.append(h("p", "bug-note", "No description."));
  } else description.append(messageList([message]));
  // Under the title, before the other fields, as in New bug (Ümit #40610, #40776).
  meta.after(description);
  if (message.from === state.me) {
    const edit = button(untold ? "Add a description" : "Edit", () => {
      if (!isEditing(seq, own.redraw)) startEditing(message, own.redraw, untold ? "" : message.text);
    });
    const remove = button("Delete", attempt(async () => {
      if (!confirm(`Delete bug #${seq}? Its message is deleted; the replies stay.`)) return;
      await postJson(`/api/messages/${seq}/delete`, { from: state.me });
      show({ kind: "list" }, place);
    }));
    const buttons = h("div", "bug-own");
    buttons.append(edit, remove);
    description.after(buttons);
  }

  // What agents are told with it, folded: kept out of the conversation, never out of sight (Can #31593).
  if (page?.instructions) {
    const fold = h("details", "bug-more");
    const told = h("div", "bug-text");
    told.append(...renderMarkdown(page.instructions, mentionNodes));
    fold.append(h("summary", undefined, "Agent instructions"), told);
    root.append(fold);
  }

  // Comments: the thread's replies, notices from @system among them, as the room draws them, with every button they have
  // there (Ümit #39533).
  const comments = messageList((page?.replies ?? []).filter((reply) => !reply.deletedAt));
  comments.classList.add("bug-comments");
  comments.setAttribute("aria-label", "Comments");
  root.append(h("h4", "bug-sub", `Comments (${comments.childElementCount})`), comments);
  const form = h("form", "bug-reply");
  form.dataset.keep = "reply";
  const area = h("textarea", "bug-edit") as HTMLTextAreaElement;
  area.rows = 2;
  area.setAttribute("aria-label", "Comment on this bug");
  // "Send comment", not "Comment": it sends what is in the box, nothing else (Ümit #32558: after setting P0 she pressed
  // Comment to save it). Pressed with nothing written, it says the changes above are already saved.
  const send = h("button", "bug-new", "Send comment");
  send.type = "submit";
  const files = attachments(area, (text) => (empty.textContent = text));
  const row = h("div", "bug-form-row");
  const empty = h("span", "bug-note");
  // The bug as this box shows it; after a refusal (409: it moved), as the Hub has it now, so Send posts it there.
  let target = message;
  // Where the comment goes now that the bug moved: apart from `empty`, which typing clears, so the only line naming
  // where Send posts stays until it is sent (Codex #35379: the next keystroke cleared it).
  const moved = h("div", "bug-note bug-moved");
  moved.setAttribute("role", "alert");
  row.append(send, files.button, empty);
  // What the comment answers, picked with ↩ on a message, a part of one or a file; without it, the bug.
  let answered: { message: Message; part?: string } | undefined;
  const replying = h("div", "reply-bar");
  const replyingText = h("span", "reply-bar-text");
  // Send pressed, also while the last words are still being written out, settles what the comment answers (Codex #39581).
  const settled = (): boolean => send.disabled || voiced.dataset.sending !== undefined;
  const cancel = button("✕", () => {
    if (!settled()) setAnswered(undefined);
  });
  cancel.title = "Do not reply to this message; comment on the bug";
  cancel.setAttribute("aria-label", cancel.title);
  replying.append(replyingText, cancel);
  replying.hidden = true;
  const mark = (): void => {
    for (const li of form.closest(".bug-page")?.querySelectorAll<HTMLElement>(".msg") ?? []) li.classList.toggle("msg-replying", li.dataset.seq === String(answered?.message.seq));
  };
  const setAnswered = (to: typeof answered): void => {
    answered = to;
    replying.hidden = !to;
    if (to) {
      const said = to.part ?? (to.message.text || to.message.forwarded?.text || "(file)");
      replyingText.textContent = `Replying to ${to.part ? "part of " : ""}@${to.message.from}: ${said.trim()}`;
      form.dataset.editing = "1"; // kept as it is while the page is drawn again (inUse)
    } else delete form.dataset.editing;
    mark();
  };
  const voiced = dictated(area);
  const mic = voiced.querySelector<HTMLButtonElement>(".dictate-btn")!;
  commentBoxes.set(form, {
    mark,
    answer: (to, part, voice) => {
      if (settled()) return;
      // Pressed again on the same message, ↩ takes it back, as in the room.
      const again = !voice && answered?.message.seq === to.seq && answered.part === part;
      setAnswered(again ? undefined : { message: to, ...(part ? { part } : {}) });
      if (voice) {
        if (!mic.matches(".recording, .writing")) mic.click();
      } else area.focus();
    },
  });
  form.append(moved, replying, labelled("Comment on this bug", voiced, area), files.list, row);
  area.addEventListener("input", () => (empty.textContent = ""));
  form.addEventListener("keydown", (event) => {
    // Esc takes back what is answered. While the words of a comment already sent are written out it does nothing: it
    // closed the page under them, and the comment was lost (Codex #39616).
    if (event.key !== "Escape" || (!answered && !settled())) return;
    // This only: not the Workspace or the window the page is in.
    event.preventDefault();
    event.stopPropagation();
    if (!settled()) setAnswered(undefined);
  });
  // Enter sends the comment, as in the message box (Can #34910: answering bug #34378 here, Enter only made a new line);
  // Shift+Enter is a new line, and so is Return on a touch screen's keyboard, as there (send.ts). The Enter that ends an
  // input method's word is the input method's: Safari gives it keyCode 229 with isComposing already false.
  area.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229 || TOUCH.matches) return;
    event.preventDefault();
    form.requestSubmit(send);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // Still sending: a second Enter must not post it again (requestSubmit goes ahead with the button disabled).
    if (send.disabled) return;
    if (!area.value.trim() && files.list.childElementCount === 0) {
      empty.textContent = "Nothing written yet. Status, priority and assignee are already saved.";
      return;
    }
    // Frozen while the Hub is asked, so what goes is what was checked (Codex #35184: an edit meanwhile was posted
    // unchecked); Cancel, or a refusal, gives the box back as it is.
    const text = area.value;
    const reply = answered;
    const to = reply?.message ?? target;
    send.disabled = true;
    area.readOnly = true;
    mic.disabled = true;
    files.button.disabled = true;
    files.list.inert = true;
    // Taken when Send is pressed, before the place is confirmed and the files upload (Codex #35197): the bug moved
    // meanwhile, nothing is sent.
    const expected = replyExpected(to.conversationId, to);
    attempt(async () => {
      try {
        // Asked first when it seems meant for another room or thread (Ümit #35075); Cancel keeps the comment in its box.
        if (!(await placeConfirmed(text, { replyToSeq: to.seq }))) return;
        const fileIds = await files.upload();
        await postJson("/api/messages", { from: state.me, replyToSeq: to.seq, ...(reply?.part ? { quoteText: reply.part } : {}), text, fileIds, ...expected });
        form.dataset.sent = "1"; // sent: the page drawn next has an empty box
        await loadPage(seq);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409)) throw error;
        // The text and files stay in the box, and Send posts them where the bug is now; with no To: line under the box
        // (Ümit #35351), the warning above it names that place (Codex #35354).
        const now = await refetchMessage(to.seq);
        const is = replyExpected(now.conversation.id, now.message, now.where);
        // Another 409 moved nothing: its own reason says why.
        if (is.expectedConversationId === expected.expectedConversationId && is.expectedThreadRoot === expected.expectedThreadRoot) {
          empty.textContent = `${errorText(error)} Your comment and files are still here.`;
          return;
        }
        // The comment answered went elsewhere, alone or with the bug: Send then posts on the bug, or says where that is.
        if (reply) {
          setAnswered(undefined);
          empty.textContent = `#${to.seq} moved while you were writing. Your comment and files are still here; Send posts it on the bug.`;
          return;
        }
        target = now.message;
        const path = destinationText(now.conversation, [{ root: seq, ...(now.message.threadTitle ? { title: now.message.threadTitle } : {}) }]);
        moved.textContent = `#${seq} moved to ${path} while you were writing. Your comment and files are still here; Send posts it there.`;
      } finally {
        send.disabled = false;
        area.readOnly = false;
        mic.disabled = false;
        files.button.disabled = false;
        files.list.inert = false;
      }
    })();
  });
  root.append(form);
  // Given back on coming to its room (Ümit #35420), as it was left: checked before anything on it can be done (Codex
  // #35482: its controls acted at once, on a bug that may have moved away or become unreadable meanwhile).
  if (place === "pane" && restoring === seq) root.setAttribute("aria-busy", "true");
  const shown = body.firstElementChild;
  if (shown instanceof HTMLElement && shown.dataset.bug === String(seq)) keepInUse(shown, [...root.querySelectorAll<HTMLElement>(".msg")]);
  placePage(body, root, seq);
  const box = body.querySelector(".bug-reply");
  if (box) commentBoxes.get(box)?.mark();
  renderSpeaking();
  for (const { action, to } of holds) {
    const field = body.querySelector<HTMLElement>(`.bug-controls > [data-keep="${action}"]`);
    if (field && !field.dataset.editing) peopleFields.get(field)?.set(...to);
  }
}

// ---- Links to other bugs ----

/**
 * Bugs linked from a page shown (Ümit #35344), as last fetched or as a live update brought them: null for one the viewer
 * may not read (or that is gone); absent until fetched, shown as "#M …". Never as the list has them: it may be older
 * (Codex #35409).
 */
const linkedBugs = new Map<number, Message | null>();
/** Each linked bug's fetch on its way: only the newest asked is taken, never one a live update overtook (Codex #35409). */
const fetchingLinked = new Map<number, symbol>();

function linkedBug(seq: number): Message | null | undefined {
  if (!linkedBugs.has(seq) && !fetchingLinked.has(seq)) {
    const ask = Symbol();
    fetchingLinked.set(seq, ask);
    void api<{ message: Message }>(`/api/messages/${seq}`)
      .then(
        (answer) => fetchingLinked.get(seq) === ask && linkedBugs.set(seq, answer.message),
        // Not readable, or gone, for good; a reason that may pass (no connection) leaves it to be fetched again when drawn.
        (error) => fetchingLinked.get(seq) === ask && isGone(error) && linkedBugs.set(seq, null)
      )
      .finally(() => {
        if (fetchingLinked.get(seq) !== ask) return;
        fetchingLinked.delete(seq);
        if (linkedBugs.has(seq)) refreshPane("bugs");
      });
  }
  return linkedBugs.get(seq);
}

/**
 * Who may read what changed (members, a project's visibility), or live updates were missed (a reconnect): every linked
 * bug, known or on its way, is shown as "#M …" at once, never with a title the viewer may no longer read, and fetched
 * again; answers already on their way are not taken (Codex #35409). One on its way with none known was left at "#M"
 * for good (Codex #35452): its answer was dropped and nothing drew it again.
 */
export function linkedBugsStale(): void {
  for (const field of document.querySelectorAll(".bug-box")) bugBoxes.get(field)?.forget();
  if (linkedBugs.size === 0 && fetchingLinked.size === 0) return;
  linkedBugs.clear();
  fetchingLinked.clear();
  refreshPane("bugs");
}

// "That bug is …": each choice says what the other bug is to this one, so no direction reads backwards (Can #35720;
// "blocked", not "blocking": that bug is the one this bug blocks). The words alone said nothing to whoever does not know
// them (Ümit #42904).
const LINK_KINDS: Array<[BugLinkKind, string]> = [
  ["related", "Related"],
  ["part-of", "Bigger bug (parent)"],
  ["has-part", "Part of this (child)"],
  ["blocked-by", "Fix first (blocker)"],
  ["blocks", "Waits for this (blocked)"],
];

/** How many bugs a bugBox finds, how many it lists before anything is typed, and how long it waits for the typing to stop. */
const BUGS_OFFERED = 8;
const BUGS_RECENT = 20;
const BUGS_WAIT_MS = 200;
const PICK_A_BUG = "Pick a bug from the list, or clear the box.";

const bareNumber = (text: string): number | undefined => {
  const digits = /^\s*#?(\d+)\s*$/.exec(text)?.[1];
  return digits ? Number(digits) : undefined;
};

interface BugBox {
  field: HTMLElement;
  box: HTMLInputElement;
  /** The bug picked from the list, or whose number is typed; undefined for words, or nothing. */
  chosen(): number | undefined;
  /** Emptied, its list closed. */
  clear(): void;
  /** Who may read what changed: no title found before stays. */
  forget(): void;
}

/** Each bugBox by its field, for linkedBugsStale. */
const bugBoxes = new WeakMap<Element, BugBox>();

/**
 * Another bug, from a drop-down (Can #38494: found without leaving the form): empty, the box lists the bugs of `room`,
 * the most recently changed first (Ümit #38525); words typed, every bug the viewer may read that holds them all in its
 * title or description; a number, that bug. Open ones first, and never those in `except` (this bug and those linked
 * already). A row picked is put in the box as "#n title", then `onPick` runs.
 * Enter takes the lit row; with a bug in the box already (a number typed, a row picked) it runs `onEnter`.
 */
function bugBox(room: () => string, except: () => number[], onEnter: () => void, onPick: () => void = () => {}): BugBox {
  const box = h("input", "bug-select bug-link-find") as HTMLInputElement;
  box.type = "text";
  box.autocomplete = "off";
  box.autocapitalize = "off";
  box.spellcheck = false;
  const list = h("ul", "forward-choices member-combo bug-member-choices bug-link-choices");
  list.id = `bug-links-${++memberLists}`;
  box.id = `${list.id}-box`;
  list.setAttribute("role", "listbox");
  box.setAttribute("role", "combobox");
  box.setAttribute("aria-autocomplete", "list");
  box.setAttribute("aria-controls", list.id);
  let open = false;
  let shown: Array<{ message: Message; where?: Conversation }> = [];
  /** What the list says instead of rows. */
  let empty = "";
  let active = -1;
  const press: RowPress = { took: false };
  let picked: { seq: number; text: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The newest search: an older one's late answer is dropped. */
  let asked = 0;
  const chosen = (): number | undefined => (picked && box.value === picked.text ? picked.seq : bareNumber(box.value));
  const draw = (): void => {
    list.hidden = !open;
    box.setAttribute("aria-expanded", String(open));
    list.replaceChildren(
      ...shown.map(({ message, where }, i) => {
        const li = h("li", i === active ? "forward-choice active" : "forward-choice");
        li.id = `${list.id}-${i}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(i === active));
        li.append(h("span", "forward-label", `#${message.seq} ${titleOf(message)}`), h("span", "forward-hint", `${statusText(message)}${where ? ` · ${conversationTitle(where)}` : ""}`));
        pressRow(li, message.seq, press, box, (mouse) => pick(message, mouse), close);
        return li;
      }),
      ...(shown.length === 0 ? [h("li", "forward-empty", empty)] : [])
    );
    if (open && active >= 0) box.setAttribute("aria-activedescendant", `${list.id}-${active}`);
    else box.removeAttribute("aria-activedescendant");
  };
  /** Closed, with no search left that would open it again. */
  const close = (): void => {
    clearTimeout(timer);
    asked++;
    open = false;
    press.down = undefined;
    shown = [];
    active = -1;
    draw();
  };
  /** Nothing to search for yet: the room's bugs. */
  const browsing = (): boolean => bareNumber(box.value) === undefined && box.value.trim().length < 2;
  const search = async (): Promise<void> => {
    const ask = ++asked;
    const browse = browsing();
    const number = bareNumber(box.value);
    const skip = except();
    let found: typeof shown = [];
    let none = browse ? "No other bugs here." : "No bug matches.";
    try {
      if (number !== undefined && skip.includes(number)) none = `#${number} is here already.`;
      else if (number !== undefined) {
        const { message, conversation } = await api<{ message: Message; conversation: Conversation }>(`/api/messages/${number}`);
        if (!message.deletedAt && message.task?.bug) found = [{ message, where: conversation }];
      } else {
        const most = browse ? BUGS_RECENT : BUGS_OFFERED;
        // As many more as may be left out of them.
        const query = new URLSearchParams({ sort: "recent", limit: String(most + skip.length), ...(browse ? { conversation: room() } : { q: box.value.trim() }) });
        const { messages, conversations } = await api<BugsResponse>(`/api/bugs?${query}`);
        found = messages
          .filter((message) => !skip.includes(message.seq))
          .slice(0, most)
          .map((message) => ({ message, where: conversations.find((c) => c.id === message.conversationId && c.id !== (browse ? room() : "")) }));
      }
    } catch (error) {
      if (!isGone(error)) none = errorText(error);
    }
    if (ask !== asked) return;
    // Before anything is typed no row is lit, so Enter in the empty box picks nothing.
    [shown, empty, open, active] = [found, none, true, found.length > 0 && !browse ? 0 : -1];
    draw();
    // A long title is cut at the page's edge (its padding kept clear), so nothing scrolls sideways.
    const edge = (box.closest(".bugs") ?? document.documentElement).getBoundingClientRect().right;
    list.style.maxWidth = `min(32em, ${edge - 22 - box.getBoundingClientRect().left}px)`;
    list.scrollIntoView({ block: "nearest" });
  };
  /** The list follows what the box holds, a moment after the typing stops; until then there is none to pick from. */
  const follow = (): void => {
    close();
    if (picked && box.value === picked.text) return;
    timer = setTimeout(() => void search(), browsing() ? 0 : BUGS_WAIT_MS);
  };
  // A tap puts the keyboard away; with the mouse or the keyboard the box keeps the focus.
  const pick = (message: Message, stay: boolean): void => {
    close();
    picked = { seq: message.seq, text: `#${message.seq} ${titleOf(message)}` };
    box.value = picked.text;
    onPick();
    if (!stay) box.blur();
  };
  box.addEventListener("input", follow);
  box.addEventListener("focus", follow);
  box.addEventListener("click", () => {
    if (!open) follow();
  });
  box.addEventListener("blur", () => {
    if (press.down === undefined) close();
  });
  box.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return follow();
      if (shown.length === 0) return;
      const down = event.key === "ArrowDown";
      active = active < 0 ? (down ? 0 : shown.length - 1) : (active + (down ? 1 : shown.length - 1)) % shown.length;
      draw();
      list.children[active]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      // Never sends the form around it by itself, as an Enter too many would file the bug.
      event.preventDefault();
      const row = shown[active];
      if (chosen() !== undefined) {
        close();
        onEnter();
      } else if (row) pick(row.message, true);
    } else if (event.key === "Escape" && open) {
      // Closes the list, not the window.
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  const field = h("span", "bug-member-field bug-box");
  field.append(box, list);
  closeOnTap(field, box, () => open, close);
  draw();
  const made: BugBox = {
    field,
    box,
    chosen,
    clear() {
      close();
      box.value = "";
    },
    forget() {
      close();
      if (picked && box.value === picked.text) box.value = `#${picked.seq}`;
      picked = undefined;
    },
  };
  bugBoxes.set(field, made);
  return made;
}

/**
 * Bug `seq`'s links to other bugs, under its fields (Ümit #35344, #35348, Can #35720): its parent (the bigger bug it is
 * a part of), its children (its parts), the bugs blocking it, those it blocks, and the bugs related to it, each "#M
 * title · status" opening that bug ("#M (no access)" alone for one the viewer may not read, "#M …" until it is known),
 * with × to unlink; then a box to add one, and what that bug is to this one: Related, Parent, Child, Blocker or
 * Blocked. The headings say parent and children as the choice does (Can #35720). `may`: the viewer may change the
 * links. Nothing when there are none and the viewer may not add one.
 */
function linksPart(seq: number, bug: BugFields, place: PanePlace, may: boolean, attempt: (work: () => Promise<void>, saved?: string) => () => void): HTMLElement[] | undefined {
  if (!may && bug.partOf === undefined && bug.related.length + bug.parts.length + bug.blocks.length + bug.blockedBy.length === 0) return undefined;
  const item = (other: number, unlink: Record<string, unknown>, saved: string): HTMLElement => {
    const li = h("li", "bug-link");
    const linked = linkedBug(other);
    if (linked === undefined) li.append(h("span", "bug-hint", `#${other} …`));
    else if (linked === null || linked.deletedAt || !linked.task?.bug) li.append(h("span", "bug-hint", `#${other} (no access)`));
    else li.append(button(`#${other} ${titleOf(linked)} · ${statusText(linked)}`, () => show({ kind: "bug", seq: other }, place), "link-btn bug-link-open"));
    if (may) {
      const remove = button("×", attempt(() => act(seq, "related", unlink), saved), "link-btn bug-link-remove");
      remove.setAttribute("aria-label", `Unlink bug #${other}`);
      remove.title = `Unlink bug #${other}`;
      li.append(remove);
    }
    return li;
  };
  const group = (label: string, items: HTMLElement[]): HTMLElement => {
    const row = h("div", "bug-links");
    const ul = h("ul", "bug-link-list");
    ul.setAttribute("aria-label", label);
    ul.append(...items);
    row.append(h("span", "bug-label", label), items.length > 0 ? ul : h("span", "bug-hint", "none"));
    return row;
  };
  const parts: HTMLElement[] = [];
  if (bug.partOf !== undefined) parts.push(group("Part of (parent)", [item(bug.partOf, { remove: bug.partOf, kind: "part-of" }, `✓ Saved: no longer part of #${bug.partOf}`)]));
  if (bug.parts.length > 0) parts.push(group("Its parts (children)", bug.parts.map((n) => item(n, { remove: n, kind: "has-part" }, `✓ Saved: #${n} is no longer a part of it`))));
  if (bug.blockedBy.length > 0) parts.push(group("Blocked by", bug.blockedBy.map((n) => item(n, { remove: n, kind: "blocked-by" }, `✓ Saved: no longer blocked by #${n}`))));
  if (bug.blocks.length > 0) parts.push(group("Blocks", bug.blocks.map((n) => item(n, { remove: n, kind: "blocks" }, `✓ Saved: no longer blocks #${n}`))));
  if (bug.related.length > 0 || may) parts.push(group("Related bugs", bug.related.map((n) => item(n, { remove: n }, `✓ Saved: no longer related to #${n}`))));
  if (!may) return parts;
  // A bug, by number or words (Can #38494), and what it is to this one (Can #35720); Enter adds it as Add does.
  const form = h("form", "bug-links bug-link-add");
  form.dataset.keep = "links";
  // The form is kept while it is used, so what is linked by now is asked of the page as last loaded.
  const linked = (): number[] => {
    const now = pages.get(seq)?.root?.task?.bug ?? bug;
    return [seq, ...now.related, ...now.parts, ...now.blocks, ...now.blockedBy, ...(now.partOf === undefined ? [] : [now.partOf])];
  };
  const find = bugBox(() => pages.get(seq)?.root?.conversationId ?? "", linked, () => form.requestSubmit());
  const kind = select("That bug is", LINK_KINDS, "related", () => {});
  const add = h("button", "link-btn", "Add");
  add.type = "submit";
  const note = h("span", "bug-note");
  // The choice under its name as the box is under its own, so the two and Add line up (Can #35720).
  form.append(labelled("Add a related bug: number or words", find.field, find.box), labelled("That bug is", kind), add, note);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const other = find.chosen();
    if (other === undefined) {
      note.textContent = find.box.value.trim() ? PICK_A_BUG : "A bug's number, like 12345, or words to find it by.";
      return;
    }
    note.textContent = "";
    const chosen = kind.value as BugLinkKind;
    const saved: Record<BugLinkKind, string> = {
      related: `related to #${other}`,
      "part-of": `part of #${other}`,
      "has-part": `#${other} is a part of it`,
      "blocked-by": `blocked by #${other}`,
      blocks: `blocks #${other}`,
    };
    attempt(async () => {
      await act(seq, "related", { add: other, ...(chosen === "related" ? {} : { kind: chosen }) });
      find.clear();
    }, `✓ Saved: ${saved[chosen]}`)();
  });
  return [...parts, form];
}

// ---- Filing a bug ----

/**
 * Where I can file a bug: the active projects and rooms I am a member of, in one list by name (Ümit #33348: grouped by
 * project, with "(no room)" entries and idle ones, the list was messy), and the one open on the left even if archived.
 */
function places(view: View): Conversation[] {
  const open = projectOf(view)?.id;
  const name = (c: Conversation): string => conversationTitle(c).replace(/^[#@]+/, "");
  return [...state.conversations.values()]
    .filter((c) => c.kind === "project" && c.members.includes(state.me) && (!c.archived || c.id === open))
    .sort((a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: "base" }));
}

/** Whether I can file a bug in the project or room of bug `message`. */
const mayFileIn = (message: Message): boolean => {
  const where = state.conversations.get(message.conversationId);
  return where?.kind === "project" && where.members.includes(state.me);
};

/**
 * Moves bug `message` with its thread to `to`, as Move thread… does, once confirmed: others read it from then on. False
 * when it is left where it is.
 */
async function moveBug(message: Message, bug: BugFields, to: Conversation): Promise<boolean> {
  const { messages, revision, refused } = await api<MoveThreadSummary>(`/api/messages/${message.seq}/move-thread`);
  if (refused) throw new Error(`Not movable: ${refused}`);
  const name = conversationTitle(to);
  const on = [message.from, ...(message.task?.assignees ?? []).map(({ id }) => id), ...bug.collaborators, bug.verifier, ...bug.signoffs.map(({ id }) => id), bug.reporter];
  const out = [...new Set(on)].filter((id): id is string => !!id && !to.members.includes(id)).map((id) => `@${id}`);
  const answer = await askChoice(
    `Move this bug to ${name}?`,
    [
      `It goes there with ${messages === 1 ? "no comments yet" : messages === 2 ? "its 1 comment or notice" : `its ${messages - 1} comments and notices`}. Only that room's members will see it.`,
      ...(out.length > 0 ? [`Not in ${name}: ${out.join(", ")}.`] : []),
    ],
    ["Move"]
  );
  if (answer === null) return false;
  await postJson(`/api/messages/${message.seq}/move-thread`, { from: state.me, toConversationId: to.id, expectedConversationId: message.conversationId, expectedRevision: revision });
  return true;
}

/**
 * "Create bug…" at the top of a bug's page (Can #38531, Ümit #38516: another version of the same bug, without looking
 * this one up): a menu of what the new bug is to this one, open or closed. `create` gets what this one is to the new.
 */
function createFrom(message: Message, create: (kind: BugLinkKind) => void): HTMLElement {
  const parent = message.task?.bug?.partOf;
  const entries: Array<[BugLinkKind, string, string?]> = [
    ["related", "Similar to this"],
    ["part-of", "Part of this (child)"],
    ["has-part", "Bigger bug (parent)", parent === undefined ? undefined : `replaces #${parent} as its parent`],
    ["blocks", "Blocks this"],
    ["blocked-by", "Blocked by this"],
  ];
  const open = button("Create bug…", () => {
    // In the window the page is in, if any: over it, and gone with it.
    const menu = h("div", "entry-menu name-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "The new bug is");
    const listening = new AbortController();
    const close = (): void => {
      listening.abort();
      menu.remove();
      open.setAttribute("aria-expanded", "false");
    };
    const items = entries.map(([kind, label, hint]) => {
      const item = h("button", "entry-menu-item", label);
      item.type = "button";
      item.setAttribute("role", "menuitem");
      if (hint) item.append(h("span", "bug-hint", ` · ${hint}`));
      item.addEventListener("click", () => {
        close();
        create(kind);
      });
      return item;
    });
    menu.append(...items);
    // Before the window's own keys, so Escape closes only the menu.
    document.addEventListener("keydown", (event) => {
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[event.key];
      if (to !== undefined) items.at(to % items.length)?.focus();
      else if (event.key === "Escape") {
        close();
        open.focus();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    }, { capture: true, signal: listening.signal });
    // A press elsewhere closes it, one on the button too; another room opened as well.
    document.addEventListener("click", (event) => {
      if (menu.contains(event.target as Node)) return;
      close();
      if (open.contains(event.target as Node)) event.stopPropagation();
    }, { capture: true, signal: listening.signal });
    window.addEventListener("hashchange", close, { signal: listening.signal });
    (open.closest("dialog") ?? document.body).append(menu);
    const at = open.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(at.left, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(at.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
    open.setAttribute("aria-expanded", "true");
    items[0]!.focus();
  });
  open.setAttribute("aria-haspopup", "menu");
  open.setAttribute("aria-expanded", "false");
  const row = h("div", "bug-own");
  row.append(open);
  return row;
}

/** Draws a New bug form's picked links again, by the form's root: their titles follow what the viewer may read. */
const redrawLinks = new WeakMap<Element, () => void>();

/**
 * The form that files a bug, its description starting with `draft` (a message's context, Can #32109). `from`: a
 * bug it is created from (Can #38531): in that bug's room, set up as that one, and linked with it; with its title too
 * when they are similar (another version of the same bug), as any other is a different bug.
 */
function drawForm(body: HTMLElement, view: View, place: PanePlace, draft = "", from?: From): HTMLElement {
  const like = from?.bug;
  if (like) view = { kind: "conversation", id: like.conversationId };
  const root = h("div", "bugs pane-pad");
  // In its window ✕ closes it, as in the other windows; in the Workspace ← goes back to the list.
  if (place === "pane") root.append(button("← Bugs", () => show({ kind: "list" }, place), "link-btn bug-back"));
  root.append(h("h3", "bug-heading", "New bug"));
  const list = places(view);
  if (list.length === 0) {
    root.append(h("p", "bug-note", "Bugs go in a project or room, and you are a member of none yet."));
    body.replaceChildren(root);
    return root;
  }
  const remembered = state.participants.find((p) => p.id === state.me)?.settings.bugForm;
  // The project or room on the left first (Can #31852), else where the last bug went.
  const start = [projectOf(view), state.conversations.get(remembered?.conversationId ?? "")].find((c): c is Conversation => !!c && list.includes(c));

  const form = h("form", "bug-form");
  // Every place a bug can go in one drop-down, by name (Ümit #33372: a drop-down of the rooms in alphabetical order,
  // no search over it, and it closes once one is chosen; the list Ümit #33341 led to stayed open). Named "Room": "Room
  // or project" meant nothing to her.
  const whereBox = h("select", "bug-select") as HTMLSelectElement;
  whereBox.append(...list.map((c) => option(c.id, conversationTitle(c))));
  whereBox.value = start?.id ?? list[0]!.id;
  const whereField = labelled("Room", whereBox);
  // The members by @name, typed (completed) or picked from the list under the box (Ümit #32186, Can #34365).
  const assignee = memberBox([], "", () => apart());
  // Who helps the assignee (Can #38410).
  const collaborators = peopleBox(undefined, true);
  // Who checks the fix once it is fixed (Can #34365), and whose OK on it is wanted too (Can #38410).
  const verifier = memberBox([], "", () => apart());
  const signoffs = peopleBox(undefined, true);
  const text = h("textarea", "bug-edit") as HTMLTextAreaElement;
  text.rows = 6;
  // The title (Can #32051): a model writes it from the description, with ↻ or on Create when it is empty; the person
  // may type or dictate one instead (Ümit #32186: the closed box read as broken). Two lines, as a title can run long.
  // Agents filing through the `task` tool still get the first line.
  const hasModel = hasTitleModel();
  const title = h("textarea", "bug-edit bug-title-input") as HTMLTextAreaElement;
  title.rows = 2;
  title.maxLength = 200;
  // One line: Enter does not break it.
  title.addEventListener("keydown", (event) => {
    if (event.key === "Enter") event.preventDefault();
  });
  const titleNote = h("p", "bug-note");
  // Unchanged, the model's title goes as a draft: the bug's assignee is asked whether it fits (Can #32056).
  const source = () => {
    const where = target();
    return where ? { conversationId: where.id, for: "bug" as const, text: text.value } : undefined;
  };
  const generated = (made: string): void => void (title.dataset.generated = made);
  const generate = titleButton(title, titleNote, source, "Write the description first, then ↻.", generated);
  if (generate) {
    generate.title = "Write a title from the description";
    generate.setAttribute("aria-label", generate.title);
  }
  const titleRow = h("div", "bug-title-row");
  titleRow.append(dictated(title), ...(generate ? [generate] : []));
  const priority = select("Priority", priorityOptions(), "P2", () => {});
  // No "More" (Can #33331): instructions for this one bug belong in its description.
  const setupRow = h("div", "bug-pair");
  setupRow.append(
    labelled("Assignee", assignee.field, assignee.box),
    labelled("Collaborators", collaborators.field, collaborators.box),
    labelled("Verifier", verifier.field, verifier.box),
    labelled("Sign-offs", signoffs.field, signoffs.box),
    labelled("Priority", priority)
  );
  const note = h("p", "bug-note");
  const create = h("button", "bug-new", "Create");
  create.type = "submit";
  tapOnTouchEnd(create);
  /** Being filed: nothing can be changed or sent twice, and the button says so from the press on (Ümit #42984). */
  const filing = (on: boolean): void => {
    form.inert = create.disabled = on;
    create.textContent = on ? "Creating…" : "Create";
  };

  const target = (): Conversation | undefined => state.conversations.get(whereBox.value);
  /** The owner of where the bug goes: the room's, else its project's (Can #31609). */
  const owner = (): string | undefined => {
    const where = target();
    const fallback = where?.owner ?? (where?.parentId ? state.conversations.get(where.parentId)?.owner : undefined);
    return fallback && where?.members.includes(fallback) ? fallback : undefined;
  };
  /** The assignee is not also a collaborator, nor the verifier a sign-off (Can #38410): chosen, they leave that list. */
  const apart = (): void => {
    const members = target()?.members ?? [];
    for (const [several, id, role] of [[collaborators, assignee.box.value, "assignee"], [signoffs, verifier.box.value, "verifier"]] as const) {
      const people = several.ids().flatMap((one) => (one !== id && members.includes(one) ? [{ id: one }] : []));
      several.set(members, people, id ? { id, why: `@${id} is the ${role}.` } : undefined);
    }
  };
  /** The setup of the bug this one is like, its assignee only while still a member. */
  const likeSetup = (members: readonly string[]) => {
    const [bug, who] = [like?.task?.bug, like?.task?.assignees[0]?.id];
    if (!bug) return undefined;
    return { assignee: who && members.includes(who) ? who : undefined, verifier: bug.verifier, collaborators: bug.collaborators, signoffs: bug.signoffs.map(({ id }) => id), priority: bug.priority };
  };
  const fill = (): void => {
    const where = target();
    create.disabled = !where;
    // The last bug filed here, as it was set up (Can #33012): its assignee (or none) and priority. Elsewhere a
    // remembered or chosen assignee who is no member here gives way to the owner, else nobody.
    const members = where?.members ?? [];
    const last = where && where.id === like?.conversationId ? likeSetup(members) : where ? remembered?.rooms?.[where.id] : undefined;
    const who = last ? (last.assignee ?? "") : assignee.box.value || remembered?.assignee || "";
    assignee.set(members, members.includes(who) ? who : last && !who ? "" : (owner() ?? ""));
    // The verifier of the last bug filed here (else the last one anywhere), while still a member; never the owner in
    // its place (Codex #34370).
    const checks = last ? (last.verifier ?? "") : verifier.box.value || remembered?.verifier || "";
    verifier.set(members, checks);
    // The collaborators and sign-offs of the last bug as its verifier (Can #38410).
    for (const [several, key] of [[collaborators, "collaborators"], [signoffs, "signoffs"]] as const) {
      const ids = last ? last[key] : several.ids().length > 0 ? several.ids() : remembered?.[key];
      several.set(members, (ids ?? []).map((id) => ({ id })));
    }
    apart();
    if (last?.priority) priority.value = last.priority;
  };
  fill();
  whereBox.addEventListener("change", fill);

  // Bugs it is linked with once it is filed (Can #38494): the bug's page's box and choice, and those picked under them.
  let links: Array<{ seq: number; kind: BugLinkKind }> = from ? [{ seq: from.bug.seq, kind: from.kind }] : [];
  const pickedList = h("ul", "bug-picked");
  pickedList.setAttribute("aria-label", "Bugs it will be linked with");
  const linkNote = h("p", "bug-note");
  linkNote.setAttribute("role", "alert");
  /** A bug has one parent: the one chosen last, as on its page. */
  const oneParent = (parent: number): void => void (links = links.filter((link) => link.seq === parent || link.kind !== "part-of"));
  let drawn = "";
  const drawLinks = (): void => {
    const texts = links.map(({ seq }) => {
      const linked = linkedBug(seq);
      if (linked === undefined) return `#${seq} …`;
      return linked === null || linked.deletedAt || !linked.task?.bug ? `#${seq} (no access)` : `#${seq} ${titleOf(linked)} · ${statusText(linked)}`;
    });
    // Most redraws of the pane change none of it: a choice open in a row stays open.
    if (texts.join("\n") === drawn) return;
    drawn = texts.join("\n");
    pickedList.replaceChildren(
      ...links.map((link, i) => {
        const li = h("li", "bug-link");
        const kind = select(`What #${link.seq} is to this bug`, LINK_KINDS, link.kind, (value) => {
          link.kind = value as BugLinkKind;
          if (link.kind === "part-of") oneParent(link.seq);
          drawLinks();
        });
        const remove = button("×", () => {
          links = links.filter((other) => other !== link);
          drawLinks();
        }, "link-btn bug-link-remove");
        remove.setAttribute("aria-label", `Do not link bug #${link.seq}`);
        remove.title = `Do not link bug #${link.seq}`;
        li.append(kind, h("span", "bug-picked-title", texts[i]), remove);
        return li;
      })
    );
  };
  const takeLink = (): void => {
    const seq = find.chosen();
    if (seq === undefined) return;
    const kind = relation.value as BugLinkKind;
    if (!links.some((link) => link.seq === seq)) {
      links.push({ seq, kind });
      if (kind === "part-of") {
        oneParent(seq);
        relation.value = "related"; // the next one is not its parent too
      }
    }
    find.clear();
    linkNote.textContent = "";
    drawLinks();
  };
  const find = bugBox(() => whereBox.value, () => links.map(({ seq }) => seq), takeLink, takeLink);
  find.box.addEventListener("input", () => (linkNote.textContent = ""));
  const relation = select("That bug is", LINK_KINDS, "related", () => {});
  const linkRow = h("div", "bug-form-links");
  linkRow.append(labelled("Related bugs", find.field, find.box, "optional: number or words"), labelled("That bug is", relation));
  redrawLinks.set(root, drawLinks);
  drawLinks();

  const files = attachments(text, (why) => (note.textContent = why));
  const row = h("div", "bug-form-row");
  row.append(create, files.button, note);
  const writeTitle = (): Promise<boolean> => suggestTitle(title, titleNote, generate, source, "Write the description first, then ↻.", generated);
  title.addEventListener("input", () => (title.dataset.generated = ""));
  const titleField = labelled("Title", titleRow, title, hasModel ? "a few words, or ↻ to write them from the description" : "a few words on what goes wrong");
  titleField.append(titleNote);
  // Where it goes, what it is, then who has it (Can #40762, Ümit #40773).
  form.append(whereField, titleField, labelled("Description", dictated(text), text, "optional: what goes wrong, and how to see it"), files.list, setupRow, linkRow, pickedList, linkNote, row);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const where = target();
    const [who, checks] = [assignee.box.value, verifier.box.value];
    const lists = { ...(collaborators.ids().length > 0 ? { collaborators: collaborators.ids() } : {}), ...(signoffs.ids().length > 0 ? { signoffs: signoffs.ids() } : {}) };
    if (!where) return;
    // A title alone is a bug (Can #32317): its message then reads as the title. With neither, there is nothing to file;
    // with only a description, the model writes the title from it.
    if (!title.value.trim()) {
      if (!hasModel || !text.value.trim()) {
        titleNote.textContent = text.value.trim() ? "Give the bug a title." : "Give the bug a title, or describe it and ↻.";
        title.focus();
        return;
      }
    }
    // A number left in the box is a bug picked; words are not dropped in silence (Can #38494).
    takeLink();
    if (find.box.value.trim()) {
      linkNote.textContent = PICK_A_BUG;
      return;
    }
    // Frozen until it is filed and linked, or refused: a room changed meanwhile would offer Create again, for a second
    // bug, and a link or its kind changed would be only half made (Codex #38603).
    filing(true);
    try {
      if (!title.value.trim() && !(await writeTitle())) {
        filing(false);
        title.focus(); // to type one: frozen, it could not take the focus
        return;
      }
      const titleText = title.value.replace(/\s+/g, " ").trim();
      const described = text.value.trim() !== "";
      const posted = await postJson<PostMessageResponse>("/api/messages", {
        from: state.me,
        conversationId: where.id,
        text: described ? text.value : titleText,
        fileIds: await files.upload(),
        task: {
          type: "bug",
          assignees: who ? [who] : [],
          ...(checks ? { verifier: checks } : {}),
          ...lists,
          priority: priority.value,
          title: titleText,
          ...(title.dataset.generated && title.dataset.generated === title.value ? { titleBy: "model" } : {}),
          ...(described ? {} : { titleOnly: true }),
        },
      });
      const seq = posted.message.seq;
      // The bug is filed, so a link refused (no access any more, a circle) is told on its page, never by this form,
      // whose Create would file it again (Can #38494).
      const refused: string[] = [];
      for (const { seq: other, kind } of links) {
        const label = LINK_KINDS.find(([key]) => key === kind)![1];
        await act(seq, "related", { add: other, kind }).catch((error) => refused.push(`Not linked with #${other} (${label}): ${errorText(error)}`));
      }
      if (refused.length > 0) unlinked.set(seq, refused);
      // Where it went and how it was set up, that place's setup moved to the newest (the Hub keeps the newest 200).
      // Kept here at once too: the next form may open before the Hub's word on it arrives.
      const { [where.id]: _, ...rooms } = remembered?.rooms ?? {};
      const named = { ...(who ? { assignee: who } : {}), ...(checks ? { verifier: checks } : {}), ...lists };
      const bugForm = { conversationId: where.id, ...named, rooms: { ...rooms, [where.id]: { ...named, priority: priority.value as BugPriority } } };
      const me = state.participants.find((p) => p.id === state.me);
      if (me) me.settings = { ...me.settings, bugForm };
      // Nor does keeping the setup on the Hub, or failing to, hold up the bug's page.
      void postJson("/api/settings", { from: state.me, key: "bugForm", value: bugForm }).catch(() => undefined);
      created.set(seq, Date.now() + CREATED_MS);
      setTimeout(() => {
        created.delete(seq);
        refreshPane("bugs");
      }, CREATED_MS);
      show({ kind: "bug", seq }, place);
    } catch (error) {
      note.textContent = errorText(error);
      filing(false);
    }
  });
  root.append(form);
  body.replaceChildren(root);
  text.value = draft;
  if (from?.kind === "related") {
    title.value = titleOf(from.bug).slice(0, title.maxLength);
    // All of it selected on coming to it, so typing replaces it; after the press that puts the caret in it.
    title.addEventListener("focus", () => setTimeout(() => title.select(), 0), { once: true });
  }
  // On a phone the keyboard would cover what was filled in; elsewhere a window opening gives its focus to `autofocus`.
  if (from) text.autofocus = !TOUCH.matches;
  if (!from || !TOUCH.matches) text.focus();
  return root;
}

function option(value: string, text: string): HTMLOptionElement {
  const o = h("option", undefined, text);
  o.value = value;
  return o;
}

/**
 * A form field: its name above the control, and the control named by it alone (not by the options it holds); `named`
 * gets the name instead when the control is a row around it.
 */
/**
 * `control` under its label `text`, with `hint` beside the label: no explanation goes inside a box (Ümit #32521,
 * #32531: grey text in the boxes read as text already there).
 */
function labelled(text: string, control: HTMLElement, named: HTMLElement = control, hint?: string): HTMLLabelElement {
  const label = h("label", "bug-field");
  named.setAttribute("aria-label", text);
  // A press on the label goes to the box, not to the first ✕ of the tags before it (peopleBox).
  if (named.id) label.htmlFor = named.id;
  const head = h("span", "bug-label", text);
  if (hint) head.append(h("span", "bug-hint", ` · ${hint}`));
  label.append(head, control);
  return label;
}

/** Whether the Hub has bugs: it runs the task extension. */
const hasBugs = (): boolean => !!state.me && state.commands.some((command) => command.extension === "task");

/**
 * A project's or room's bugs in its ⋯ menu, on the phone too, where they were only behind a message's ⋯ (Ümit #44161):
 * New bug… for its members, and Bugs, its tab in the Workspace.
 */
export function bugMenuItems(conv: Conversation): Array<{ label: string; choose: () => void }> {
  if (conv.kind !== "project" || !hasBugs()) return [];
  const mine = conv.members.includes(state.me);
  return [
    ...(mine ? [{ label: "New bug…", choose: () => newBug("pane", { kind: "conversation", id: conv.id }) }] : []),
    { label: "Bugs", choose: () => openPane("bugs") },
  ];
}

registerExtension({
  id: "bugs",
  // After Inbox, Bookmarks and Search in the rail (Can #31860).
  order: 43,
  title: () => "Bugs",
  // Wherever the Hub has its task extension: a project's or room's bugs there, every bug elsewhere.
  applies: hasBugs,
  rail: { icon: "bug", label: () => "Bugs", title: () => "Bugs: of the project or room on the left, or everywhere" },
  render: (body, view, place = "pane") => {
    // The Workspace's tab draws the screen of the room on the left, or of its pinned one (Ümit #35420).
    if (place === "pane") body = roomPart(body, enter(view));
    const screen = screens[place];
    if (screen.kind === "bug") drawBug(body, screen.seq, place, view);
    else if (screen.kind === "new") {
      const drawn = forms.get(screen);
      if (drawn && body.firstElementChild === drawn) return redrawLinks.get(drawn)?.();
      forms.set(screen, drawForm(body, view, place, screen.draft, screen.from));
    }
    else drawList(body, view, place);
  },
  closed: forgetPages,
  // The tab names where what it shows is from: a bug's page, the bug's own room (Ümit #35420, #35423), which may be
  // another than the one on the left when opened from Everywhere or a link; the list of every bug, Everywhere (Can #41219).
  label: (view) => {
    const room = projectOf(view)?.id ?? EVERYWHERE;
    const kept = room === here ? { screen: screens.pane, filters: filters.pane } : rooms.get(room);
    const root = kept?.screen.kind === "bug" ? pages.get(kept.screen.seq)?.root : undefined;
    if (root) {
      const where = conversationOf(root);
      return where ? `Bugs · ${conversationTitle(where)}` : "Bugs";
    }
    return room === EVERYWHERE || kept?.filters.everywhere ? "Bugs · Everywhere" : undefined;
  },
  // From any message's ⋯ (Can #32103, #32109): a new bug about it, starting with its number and what is selected in
  // it, or a bug message's own page and a new bug similar to it (Ümit #38516); each in a dialog over the conversation.
  messageActions: [{
    icon: "bug",
    applies: hasBugs,
    title: (message) => (message.task?.type === "bug" ? `Open bug #${message.seq}'s page` : "File a bug about this message"),
    run: (message, selected) => {
      screens.dialog = message.task?.type === "bug" ? { kind: "bug", seq: message.seq } : { kind: "new", draft: contextOf(message, selected) };
      if (message.task?.type === "bug" && !pages.has(message.seq)) pages.set(message.seq, { seq: message.seq, replies: [] });
      openDialog({ kind: "conversation", id: message.conversationId });
      if (message.task?.type === "bug") void loadPage(message.seq);
    },
  }, {
    icon: "copy-plus",
    applies: (message) => !!message.task?.bug && mayFileIn(message) && hasBugs(),
    title: (message) => `New bug similar to #${message.seq}`,
    run: (message) => newBug("pane", { kind: "conversation", id: message.conversationId }, { bug: message, kind: "related" }),
  }],
  subject: (view) => projectOf(view)?.id ?? EVERYWHERE,
});

