// "While you were away…" (Ümit #33323, i9; #36845): back after 6 h or more away from Agent Hub, a card at the top of the
// conversation list says what happened meanwhile (GET /api/summary). What needs you first and open: approvals waiting
// for you and messages waiting for your answer (the 5 most needing, then "See all"); then agents blocked, tasks done,
// bugs filed, fixed and verified, folded. Each line opens to links to its messages. Counted on the Hub, worded here
// from a template: no model, so nothing is misstated and nothing waits on one. Its title row drags it anywhere on
// screen, each device keeping where it was left; a double click or tap on the row puts it back. × hides it on every
// device; Tools → "While you were away…" shows the last one again.
import type { SummaryItem, SummaryResponse, SummarySection } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { setReplyTo, showError } from "./composer";
import { dateTime, errorText, relativeTime } from "./format";
import { el, h } from "./html";
import { hooks } from "./hooks";
import { showWaiting } from "./inbox";
import { conversationTitle, participantDisplayName, state } from "./state";
import { fetchMessage } from "./text";

const card = el<HTMLElement>("summary-card");
const dialog = el<HTMLDialogElement>("summary-dialog");
const dialogTitle = el<HTMLHeadingElement>("summary-title");
const dialogBody = el<HTMLDivElement>("summary-body");

let summary: SummaryResponse | undefined;
/** Reads and dismisses so far: a read's answer counts only while no later read or dismiss was made. */
let reads = 0;
/**
 * The end of the time away this page dismissed, the dismiss on its way to the Hub or gone through: every answer about
 * that time away keeps it dismissed, whenever the Hub read it (Codex #35036: a read answered before the dismiss
 * arrived, landing after it went through, brought the card back). A later time away ends elsewhere and shows.
 */
let dismissedTo: number | undefined;
/**
 * The end of a time away the Hub said is dismissed (a read's answer: here or on another device): a local dismiss that
 * fails after that leaves it dismissed (Codex #35193).
 */
let confirmedTo: number | undefined;
/** Why the last dismiss did not go through, on the card of that time away only (Codex #35193: it showed on the next). */
let dismissError: { to: number; text: string } | undefined;

/** Why the last read failed: what shows is from before it (Codex #51057). */
let readError: string | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;

const HEADING = "While you were away…";
/** Open on the card: what waits on the person (Ümit #36842); the rest folded. */
const waitsOnYou = (kind: SummarySection["kind"]): boolean => kind === "approvals" || kind === "needs";
/** Messages waiting for an answer shown in the summary (the most needing first); "See all" opens the Inbox. */
const NEEDS_SHOWN = 5;
/** Of those attended to, the latest on the card; the dialog has them all. */
const ATTENDED_SHOWN = 5;
/** After a read that failed, the next one, while the summary is in sight. */
const RETRY_MS = 5_000;

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What waits on the person, and how much of it they have attended to: "1 approval waiting for you, 2 decided". */
function waits({ count: n, attended = 0 }: SummarySection, one: string, many: string, waiting: string, done: string): string {
  if (attended === 0) return `${count(n, one, many)} ${waiting}`;
  return n === 0 ? `${count(attended, one, many)} ${done}` : `${count(n, one, many)} ${waiting}, ${attended} ${done}`;
}

/** A section's line: what happened, how often. */
function line(section: SummarySection): string {
  const n = section.count;
  switch (section.kind) {
    case "done":
      return `${count(n, "task", "tasks")} done`;
    case "bugs":
      return count(n, "new bug", "new bugs");
    case "fixed":
      return `${count(n, "bug", "bugs")} fixed`;
    case "verified":
      return `${count(n, "bug", "bugs")} verified`;
    case "approvals":
      return waits(section, "approval", "approvals", "waiting for you", "decided");
    case "blocked":
      return `${count(section.agents ?? n, "agent", "agents")} blocked`;
    case "needs":
      return waits(section, "message", "messages", "waiting for your answer", "answered");
  }
}

/** Who did what to an item, in its section's words. */
function what(kind: SummarySection["kind"], item: SummaryItem): string {
  const who = participantDisplayName(item.by);
  switch (kind) {
    case "done":
      return `done by ${who}`;
    case "bugs":
      return `filed by ${who}`;
    case "fixed":
      return `fixed by ${who}`;
    case "verified":
      return `verified by ${who}`;
    case "approvals":
      return `asked by ${who}`;
    case "blocked":
      return item.why === "expired" ? `${who} asked to run a tool; nobody answered in time` : `${who} turned it down${item.reason ? `: ${item.reason}` : ""}`;
    case "needs":
      return `from ${who}`;
  }
}

const ATTENDED: Record<NonNullable<SummaryItem["attended"]>, string> = { approved: "✓ You approved this", denied: "✕ You denied this", answered: "✓ You answered this" };

/** Goes to message `seq` with the box ready for a reply to it: also to one decided already (Ümit #51042). */
async function writeReply(seq: number): Promise<void> {
  if (dialog.open) dialog.close();
  try {
    const { message } = await fetchMessage(seq);
    await hooks.showMessage(seq);
    setReplyTo(message);
  } catch (err) {
    showError(`Message #${seq}: ${errorText(err)}`);
  }
}

function itemRow(kind: SummarySection["kind"], item: SummaryItem): HTMLLIElement {
  const li = h("li", "summary-item");
  // The message's own address (#/m/<n>, app.ts): its conversation opens, scrolled to it.
  const link = h("a", "summary-link", `#${item.seq} ${item.title}`);
  link.href = `#/m/${item.seq}`;
  link.addEventListener("click", () => {
    if (dialog.open) dialog.close();
  });
  const conversation = state.conversations.get(item.conversationId);
  const meta = h("div", "summary-meta", `${what(kind, item)}${conversation ? ` · ${conversationTitle(conversation)}` : ""}`);
  li.append(link, meta);
  if (item.attended) {
    li.classList.add("summary-attended");
    meta.prepend(h("strong", `summary-${item.attended}`, ATTENDED[item.attended]), ` · ${relativeTime(item.at)} · `);
  }
  if (waitsOnYou(kind)) {
    const comment = h("button", "link-btn summary-comment", "Comment");
    comment.type = "button";
    comment.title = "Write a reply to it";
    comment.addEventListener("click", () => void writeReply(item.seq));
    meta.append(" · ", comment);
  }
  return li;
}

/**
 * A button to those not shown here: "See all in your Inbox", its "For me", where every message waiting for an answer is
 * (also those from before); or the rest of what the person attended to, in the dialog.
 */
function more(text: string, name: string, open: () => void): HTMLLIElement {
  const li = h("li", "summary-more");
  const button = h("button", `link-btn ${name}`, text);
  button.type = "button";
  button.addEventListener("click", () => {
    if (dialog.open) dialog.close();
    open();
  });
  li.append(button);
  return li;
}

/**
 * The sections, each a line that opens to its items (`all`: every one open, as in the dialog). Drawn again in `box`,
 * each stays open or folded as the person left it there.
 */
function sections(all: boolean, box: HTMLElement): HTMLElement[] {
  const left = new Map([...box.querySelectorAll<HTMLDetailsElement>(".summary-section")].map((details) => [details.dataset.kind, details.open]));
  return (summary?.sections ?? []).map((section) => {
    const details = h("details", "summary-section");
    details.dataset.kind = section.kind;
    details.open = left.get(section.kind) ?? (all || waitsOnYou(section.kind));
    const list = h("ul", "summary-items");
    const waiting = section.items.filter((item) => !item.attended);
    const shown = section.kind === "needs" ? waiting.slice(0, NEEDS_SHOWN) : waiting;
    list.append(...shown.map((item) => itemRow(section.kind, item)));
    if (section.kind === "needs" && section.count > NEEDS_SHOWN) list.append(more("See all in your Inbox", "summary-see-all", showWaiting));
    else if (section.count > shown.length) list.append(h("li", "summary-more", `and ${section.count - shown.length} more`));
    const attended = section.items.filter((item) => item.attended);
    const latest = all ? attended : attended.slice(0, ATTENDED_SHOWN);
    list.append(...latest.map((item) => itemRow(section.kind, item)));
    if (attended.length > latest.length) list.append(more(`${attended.length - latest.length} more ${section.kind === "needs" ? "answered" : "decided"}`, "summary-see-attended", openDialog));
    details.append(h("summary", "summary-line", line(section)), list);
    return details;
  });
}

/** Where the card was left on this device, for this account (Ümit #36845); none: in its place atop the list. */
type Place = { x: number; y: number };
const placeKey = (): string => `agent-bus.summaryCardAt.${state.me}`;

function savedPlace(): Place | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(placeKey()) ?? "null") as Partial<Place> | null;
    return value && Number.isFinite(value.x) && Number.isFinite(value.y) ? { x: value.x!, y: value.y! } : undefined;
  } catch {
    return undefined;
  }
}

function keepPlace(place: Place | undefined): void {
  try {
    if (place) localStorage.setItem(placeKey(), JSON.stringify(place));
    else localStorage.removeItem(placeKey());
  } catch {
    // Storage refused: it is where it is until a reload.
  }
}

/** The card floating at `place`, kept wholly on screen; undefined: back in its place atop the list. Where it ends up. */
function putCard(place: Place | undefined): Place | undefined {
  if (!place) {
    card.classList.remove("summary-floating");
    card.style.left = card.style.top = "";
    return undefined;
  }
  card.classList.add("summary-floating");
  const { width, height } = card.getBoundingClientRect();
  const x = Math.round(Math.min(Math.max(0, place.x), Math.max(0, innerWidth - width)));
  const y = Math.round(Math.min(Math.max(0, place.y), Math.max(0, innerHeight - height)));
  card.style.left = `${x}px`;
  card.style.top = `${y}px`;
  return { x, y };
}

/** When the title row was last tapped without a drag: a second tap soon after puts the card back. */
let lastTap = 0;
/** While a drag moves the card, it alone places it. */
let dragging = false;
const DOUBLE_TAP_MS = 400;
/** How far a press must move before it drags: less is a tap. */
const DRAG_PX = 4;

/**
 * The click a tap makes after the card went back atop the list: it would land on whatever is now under the finger (a
 * conversation in the list), so it is dropped.
 */
function dropNextClick(): void {
  const drop = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  addEventListener("click", drop, { capture: true, once: true });
  setTimeout(() => removeEventListener("click", drop, { capture: true }), DOUBLE_TAP_MS);
}

/**
 * The title row drags the card, with a mouse or a finger (touch-action: none on the row only, so the lists still
 * scroll); the ✕ stays a button. A double click or tap on the row puts the card back and forgets where it was.
 */
function draggable(head: HTMLElement): void {
  head.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    const start = card.getBoundingClientRect();
    const [fromX, fromY] = [event.clientX, event.clientY];
    let at: Place | undefined;
    head.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent): void => {
      if (!at && Math.hypot(e.clientX - fromX, e.clientY - fromY) < DRAG_PX) return;
      dragging = true;
      at = putCard({ x: start.left + e.clientX - fromX, y: start.top + e.clientY - fromY });
    };
    const end = (e: PointerEvent): void => {
      dragging = false;
      head.removeEventListener("pointermove", move);
      head.removeEventListener("pointerup", end);
      head.removeEventListener("pointercancel", end);
      if (at) {
        keepPlace(at);
        lastTap = 0;
      } else if (e.type === "pointerup") {
        if (e.timeStamp - lastTap < DOUBLE_TAP_MS) {
          lastTap = 0;
          keepPlace(undefined);
          putCard(undefined);
          dropNextClick();
        } else lastTap = e.timeStamp;
      }
    };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", end);
    head.addEventListener("pointercancel", end);
  });
}

/**
 * A floating card kept wholly on screen when the window or the card changes size (Codex #36849: a section unfolded
 * near the bottom grew it past the screen). Where it was left stays as it was: a smaller card goes back there.
 */
function keepOnScreen(): void {
  if (!dragging && !card.hidden && card.classList.contains("summary-floating")) putCard(savedPlace());
}
addEventListener("resize", keepOnScreen);
new ResizeObserver(keepOnScreen).observe(card);

function render(): void {
  const away = summary?.away;
  // Nothing at all, or dismissed: no card.
  card.hidden = !away || away.dismissed || summary!.sections.length === 0;
  if (card.hidden || !away) {
    card.replaceChildren();
  } else {
    const dismiss = h("button", "link-btn summary-dismiss", "✕");
    dismiss.type = "button";
    dismiss.title = `Dismiss (Tools → ${HEADING} shows it again)`;
    dismiss.setAttribute("aria-label", "Dismiss");
    dismiss.addEventListener("click", () => dismissCard(away));
    const head = h("div", "summary-head");
    head.title = "Drag to move; double-click or double-tap to put it back";
    head.append(h("h2", "summary-heading", HEADING), dismiss);
    draggable(head);
    card.replaceChildren(head, h("div", "summary-when", `Since ${dateTime(away.from)}`), ...sections(false, card), ...readNote());
    if (dismissError?.to === away.to) {
      const error = h("div", "summary-error", dismissError.text);
      error.setAttribute("role", "alert");
      card.append(error);
    }
  }
  // Where this device left it, once it has something to show (its size decides how far it may go).
  putCard(card.hidden ? undefined : savedPlace());
  if (dialog.open) renderDialog();
}

/**
 * × on the card: hidden at once, and kept so by every answer about its time away, also one to a read made before it
 * (Codex #34963, #35036). Refused by the Hub, it comes back saying so.
 */
function dismissCard(away: NonNullable<SummaryResponse["away"]>): void {
  reads++;
  dismissedTo = away.to;
  dismissError = undefined;
  away.dismissed = true;
  render();
  postJson("/api/summary/dismiss", { to: away.to }).catch((err: unknown) => {
    if (dismissedTo !== away.to || confirmedTo === away.to) return;
    dismissedTo = undefined;
    if (summary?.away?.to !== away.to) return;
    summary.away.dismissed = false;
    dismissError = { to: away.to, text: `Not dismissed: ${errorText(err)}` };
    render();
  });
}

function renderDialog(): void {
  const away = summary?.away;
  dialogTitle.textContent = HEADING;
  if (!summary) {
    // Nothing read yet: whether there was a time away is not known (Codex #51076).
    dialogBody.replaceChildren(...(readError ? readNote() : [h("p", "dialog-hint", "Loading…")]));
    return;
  }
  if (!away) {
    dialogBody.replaceChildren(...readNote(), h("p", "dialog-hint", "No time away yet. After 6 hours or more without Agent Hub open, what happened meanwhile shows here."));
    return;
  }
  const when = h("p", "dialog-hint", `${dateTime(away.from)} – ${dateTime(away.to)}`);
  dialogBody.replaceChildren(when, ...(summary!.sections.length > 0 ? sections(true, dialogBody) : [h("p", "", "Nothing happened while you were away.")]), ...readNote());
}

function openDialog(): void {
  dialogBody.replaceChildren(); // Each section open again.
  renderDialog();
  dialog.showModal();
}

/** That what shows may be out of date, until a read goes through again. */
function readNote(): HTMLElement[] {
  if (!readError) return [];
  const note = h("div", "summary-error", `${summary ? "This may be out of date" : "Could not be read"}: ${readError}. Trying again…`);
  note.setAttribute("role", "status");
  return [note];
}

const inSight = (): boolean => !card.hidden || dialog.open;

/**
 * Fetches the summary (at the start, and on every `summary` frame: back after a time away, or dismissed elsewhere).
 * Only the latest read counts: an older one answering after a newer read or a dismiss is dropped (Codex #34963). One
 * that fails leaves what shows, saying so, and is made again while that is in sight (Codex #51057).
 */
export async function refreshSummary(): Promise<void> {
  const read = ++reads;
  clearTimeout(retry);
  let answer: SummaryResponse;
  try {
    answer = await api<SummaryResponse>("/api/summary");
  } catch (err) {
    if (read !== reads || !inSight()) return;
    readError = errorText(err);
    render();
    retry = setTimeout(() => {
      if (inSight()) void refreshSummary();
    }, RETRY_MS);
    return;
  }
  // The Hub's word that a time away is dismissed holds however late it comes: nothing undismisses one. The latest such
  // window is kept: a delayed answer about an older one never replaces it (Codex #35205).
  if (answer.away?.dismissed && answer.away.to > (confirmedTo ?? -Infinity)) confirmedTo = answer.away.to;
  if (read !== reads) return;
  // Dismissed here: this read may have been answered before the dismiss reached the Hub.
  if (answer.away && answer.away.to === dismissedTo) answer.away.dismissed = true;
  summary = answer;
  readError = undefined;
  render();
}

let changed: ReturnType<typeof setTimeout> | undefined;

/** Something it lists may have changed, an approval decided, say: read again while it is in sight (Ümit #51031). */
export function summaryItemsChanged(): void {
  if (changed !== undefined || !inSight()) return;
  // Several changes in a row are one read.
  changed = setTimeout(() => {
    changed = undefined;
    void refreshSummary();
  }, 300);
}

el<HTMLButtonElement>("summary-btn").addEventListener("click", () => {
  openDialog();
  void refreshSummary();
});
el<HTMLButtonElement>("summary-close").addEventListener("click", () => dialog.close());
