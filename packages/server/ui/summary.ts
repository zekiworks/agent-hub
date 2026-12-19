// "While you were sleeping…" (Ümit #33323, i9): back after 6 h or more away from Agent Hub, a card at the top of the
// conversation list says what happened meanwhile (GET /api/summary): tasks done, bugs filed, fixed and verified,
// approvals waiting for you, agents blocked and messages waiting for your answer, each line opening to links to its
// messages. Counted on the Hub, worded here from a template: no model, so nothing is misstated and nothing waits on one.
// × hides it on every device; Tools → "While you were away…" shows the last one again.
import type { SummaryItem, SummaryResponse, SummarySection } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { dateTime, errorText } from "./format";
import { el, h } from "./html";
import { setPhoneList } from "./phones";
import { conversationTitle, participantDisplayName, state } from "./state";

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

/** Whether the time away covers any part of a night here (00:00–06:00 in this browser's time zone). */
function overNight(from: number, to: number): boolean {
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  for (; day.getTime() <= to; day.setDate(day.getDate() + 1)) {
    const morning = new Date(day);
    morning.setHours(6);
    if (from < morning.getTime() && to > day.getTime()) return true;
  }
  return false;
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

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
      return `${count(n, "approval", "approvals")} waiting for you`;
    case "blocked":
      return `${count(section.agents ?? n, "agent", "agents")} blocked`;
    case "needs":
      return `${count(n, "message", "messages")} waiting for your answer`;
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

function itemRow(kind: SummarySection["kind"], item: SummaryItem): HTMLLIElement {
  const li = h("li", "summary-item");
  // The message's own address (#/m/<n>, app.ts): its conversation opens, scrolled to it.
  const link = h("a", "summary-link", `#${item.seq} ${item.title}`);
  link.href = `#/m/${item.seq}`;
  link.addEventListener("click", () => {
    if (dialog.open) dialog.close();
    setPhoneList(false);
  });
  const conversation = state.conversations.get(item.conversationId);
  li.append(link, h("div", "summary-meta", `${what(kind, item)}${conversation ? ` · ${conversationTitle(conversation)}` : ""}`));
  return li;
}

/** The sections, each a line that opens to its items (`open`: all open, as in the dialog). */
function sections(open: boolean): HTMLElement[] {
  return (summary?.sections ?? []).map((section) => {
    const details = h("details", "summary-section");
    details.dataset.kind = section.kind;
    details.open = open;
    const list = h("ul", "summary-items");
    list.append(...section.items.map((item) => itemRow(section.kind, item)));
    if (section.count > section.items.length) list.append(h("li", "summary-more", `and ${section.count - section.items.length} more`));
    details.append(h("summary", "summary-line", line(section)), list);
    return details;
  });
}

function heading(away: NonNullable<SummaryResponse["away"]>): string {
  return overNight(away.from, away.to) ? "While you were sleeping…" : "While you were away…";
}

function render(): void {
  const away = summary?.away;
  // Nothing at all, or dismissed: no card.
  card.hidden = !away || away.dismissed || summary!.sections.length === 0;
  if (card.hidden || !away) {
    card.replaceChildren();
  } else {
    const dismiss = h("button", "link-btn summary-dismiss", "✕");
    dismiss.type = "button";
    dismiss.title = "Dismiss (Tools → While you were away… shows it again)";
    dismiss.setAttribute("aria-label", "Dismiss");
    dismiss.addEventListener("click", () => dismissCard(away));
    const head = h("div", "summary-head");
    head.append(h("h2", "summary-heading", heading(away)), dismiss);
    card.replaceChildren(head, h("div", "summary-when", `Since ${dateTime(away.from)}`), ...sections(false));
    if (dismissError?.to === away.to) {
      const error = h("div", "summary-error", dismissError.text);
      error.setAttribute("role", "alert");
      card.append(error);
    }
  }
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
  dialogTitle.textContent = away ? heading(away) : "While you were away…";
  if (!away) {
    dialogBody.replaceChildren(h("p", "dialog-hint", "No time away yet. After 6 hours or more without Agent Hub open, what happened meanwhile shows here."));
    return;
  }
  const when = h("p", "dialog-hint", `${dateTime(away.from)} – ${dateTime(away.to)}`);
  dialogBody.replaceChildren(when, ...(summary!.sections.length > 0 ? sections(true) : [h("p", "", "Nothing happened while you were away.")]));
}

/**
 * Fetches the summary (at the start, and on every `summary` frame: back after a time away, or dismissed elsewhere).
 * Only the latest read counts: an older one answering after a newer read or a dismiss is dropped (Codex #34963).
 */
export async function refreshSummary(): Promise<void> {
  const read = ++reads;
  let answer: SummaryResponse;
  try {
    answer = await api<SummaryResponse>("/api/summary");
  } catch {
    return;
  }
  // The Hub's word that a time away is dismissed holds however late it comes: nothing undismisses one. The latest such
  // window is kept: a delayed answer about an older one never replaces it (Codex #35205).
  if (answer.away?.dismissed && answer.away.to > (confirmedTo ?? -Infinity)) confirmedTo = answer.away.to;
  if (read !== reads) return;
  // Dismissed here: this read may have been answered before the dismiss reached the Hub.
  if (answer.away && answer.away.to === dismissedTo) answer.away.dismissed = true;
  summary = answer;
  render();
}

el<HTMLButtonElement>("summary-btn").addEventListener("click", () => {
  renderDialog();
  dialog.showModal();
  void refreshSummary();
});
el<HTMLButtonElement>("summary-close").addEventListener("click", () => dialog.close());
