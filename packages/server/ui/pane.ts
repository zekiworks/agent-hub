// The Workspace: the right-hand area beside the conversation (docs/right-pane.md; Can, 16 Nov: "like a desktop").
// It holds tabs (Can #12898), one per thing opened in it, each named by what and whose: "Live · @webapp",
// "Checklist · #launch", "Your inbox". The tab opened last and not pinned is the passing one: the next thing opened
// replaces it. It belongs to its conversation: each has its own, and whether the Workspace is open there (Ümit #43759).
// Only pinned tabs come along into others, showing what they showed. Every tab, and the one shown, comes back after a
// refresh, in this browser tab (#34667, #34757). ✕ on a tab closes it; ✕ at the top hides the Workspace and keeps the
// pinned tabs.
import type { Message } from "@agent-bus/protocol";
import { WORKSPACE_LAYOUT_KEY, WORKSPACE_STATE_KEY } from "./api";
import { besides, chatNeeds, leastCall, MESSAGES_PX, onCallPlaced, squeezeCall } from "./callfeed";
import { autosize } from "./composer";
import { chatClosed, dom, headHeight, LOW, overChat, PHONE, roomBehind, STACKED } from "./dom";
import { hooks } from "./hooks";
import { h } from "./html";
import { icon, isIconName, type IconName } from "./icons";
import { agents, conversationTitle, directAgentOf, dmWith, draftConversation, hasProjectColor, participantDisplayName, projectColor, state, type View } from "./state";
import { setPhoneList } from "./phones";
import { navigate, viewHash } from "./routing";

export interface PaneExtension {
  id: string;
  /** Place among the entity's menu items, lowest first (modules load in no fixed order). */
  order: number;
  /** "global": a Workspace item of its own, opened by a button outside any conversation (Inbox, GPUs); "entity" (the
   * default): about the thing on the left. */
  scope?: "entity" | "global";
  /** Its name ("Live", "Checklist"), or a global one's heading ("Your inbox · 2 open"). `view`: what the tab is about. */
  title(view: View): string;
  /** Entity: whether it has something for this view (its menu item shows only then). Global: whether it is
   * available at all. */
  applies(view: View): boolean;
  /**
   * Fills its own part of the Workspace's body for `view` (an entity's; a global one gets the main panel's). Called
   * when that view changes while it is shown, and after `refreshPane(id)`; not on tab switches or every redraw, so
   * what it shows keeps its scroll position.
   */
  render(body: HTMLElement, view: View, place?: PanePlace): void;
  /** It became visible (true) or stopped being visible (false): e.g. Live streams only while seen. */
  shown?(visible: boolean): void;
  /**
   * One of its tabs was closed: its ✕, its rail button pressed again, or the Workspace hidden while it showed (✕ at the
   * top, Esc, Hide Workspace). Not a refresh, nor another tab shown. Bugs forgets the bug pages it was on (Ümit #36857),
   * not those of its other tabs still open (Codex #36897). The tab is drawn afresh if shown again.
   */
  closed?(tab: ClosedTab): void;
  /**
   * What a tab of it is about, when that is not simply the conversation: Live is about one agent, the same in its DM,
   * a group with it, or a draft to it. Two tabs about the same subject are the same tab (Can #13093, #13103).
   */
  subject?(view: View): string | undefined;
  /**
   * Its tab's label, when what the tab shows is not about the conversation on the left: File shows one file, wherever
   * it came from (Can #32915: "File · @message-bus" over BugBench.html from #bugbench); Bugs, a bug's page names the
   * bug's room (Ümit #35420). `view`: what the tab is about. Default (or undefined): "<title> · <subject>".
   */
  label?(view: View): string | undefined;
  /** The draft `from` became the conversation `to` with its first message: what its tab showed there shows here. */
  moved?(from: View, to: View): void;
  /** Its button in the Workspace's rail at the right edge, if it has one (Can #31868); shown while `applies` holds
   * for the view on the left, lit while its tab shows, and pressed again it gives back the tab shown before. */
  rail?: RailButton;
  /** Its buttons in every message's ⋯ where they apply (Can #32103, #32109), e.g. Bugs' "File a bug about this message". */
  messageActions?: MessageAction[];
}

/**
 * A tab closed (PaneExtension.closed): what it was about, whether it was about that alone or about the conversation it
 * was in, and what the extension's other tabs are about that are still open, here or in other conversations: with the
 * Workspace hidden, not one here about the same thing, which showed as this one (Codex #36938, #36939, antigravity #36958).
 */
export interface ClosedTab {
  view: View;
  pinned: boolean;
  others: View[];
}

/**
 * Where an extension draws: its Workspace tab, or a dialog over the conversation (openPaneDialog; Can #32103). The two
 * may show different things at once; an extension that keeps state keeps it per place.
 */
export type PanePlace = "pane" | "dialog";

/** A button an extension puts in messages' ⋯ (Can #32103, #32109). */
export interface MessageAction {
  icon: IconName;
  /** What it does, for this message: its tooltip and name. */
  title(message: Message): string;
  /** Whether this message's ⋯ shows it. */
  applies(message: Message): boolean;
  /**
   * Pressed: the message, and the text selected in it ("" for none), its context. Usually ends in
   * openPaneDialog(id, view), which shows the extension's own render() for the dialog.
   */
  run(message: Message, selected: string): void;
}

/** A button an extension declares for the Workspace's rail (Can #31860, #31868). */
export interface RailButton {
  /** An icon of icons.ts by name ("mail"), or the address of an SVG the extension serves, drawn in the rail's colour.
   * Anything else shows the label's first letter. */
  icon: string;
  /** Its name, for screen readers and tests, with what it holds ("Your inbox, 2 open"). */
  label(): string;
  /** Its tooltip (default: the label). */
  title?(): string;
  /** A small count under the icon: yellow while something is open, red while something is unread, else plain. */
  badge?(): { text: string; tone: "open" | "unread" | "plain" } | undefined;
  /** Only on phones: there the Workspace covers the conversation's header, which has the same button (Ümit #40239). */
  phoneOnly?: true;
}

/** A Workspace tab: extension `ext`, about `view` (a pinned entity tab, or an agent's Live opened in a room), the
 * conversation on the left (the passing entity tab: no view), or nothing (a global extension). */
interface Tab {
  ext: string;
  view?: View;
  pinned: boolean;
}

const extensions: PaneExtension[] = [];

/**
 * Open or hidden, and the tabs here: every tab with whether it is pinned, and which one is shown (Can #34667: a refresh lost
 * the global and passing tabs, and the tab shown with them). Each browser tab keeps its own, in sessionStorage (Codex
 * #34757: Bugs shown in one browser tab came back as the Search shown in another after a refresh). A new browser tab
 * starts from what is kept per browser: the pinned tabs with the one shown among them, as before #34667 (pinning,
 * unpinning and closing a pinned tab write them), and in which conversations the Workspace is open (choices).
 */
const OPEN_KEY = "agent-bus.paneOpen";
const PINNED_KEY = "agent-bus.workspaceTabs";

/** Tabs kept as `saved` (this browser tab's, or the pinned ones kept per browser), checked; undefined for a broken entry. */
function tabsOf(saved: unknown): { tabs: Tab[]; active: Tab | undefined } | undefined {
  const { tabs: list, active: at } = (saved ?? {}) as { tabs?: unknown; active?: unknown };
  if (!Array.isArray(list)) return undefined;
  // A Home tab pinned before 21 Nov was the bus's own Home ("home"); now Home is the status extension's tab (Can #14261,
  // #14383: the refresh after that change dropped them). A passing tab has no view: it follows the conversation.
  const restored = list.map((t: Partial<Tab> | null): Tab | undefined => {
    if (typeof t?.ext !== "string") return undefined;
    const pinned = t.pinned !== false;
    const view = t.view && typeof t.view === "object" ? t.view : undefined;
    return { ext: t.ext === "home" ? "ext-status" : t.ext, ...(view ? { view } : {}), pinned };
  });
  return { tabs: restored.filter((t): t is Tab => t !== undefined), active: typeof at === "number" ? restored[at] : undefined };
}

function readJson(storage: Storage, key: string): unknown {
  try {
    return JSON.parse(storage.getItem(key) ?? "null");
  } catch {
    return null; // A broken entry: as if there were none.
  }
}

const ownLayout = readJson(sessionStorage, WORKSPACE_LAYOUT_KEY) as { open?: unknown; here?: View; places?: Place[] } | null;
const ownTabs = tabsOf(ownLayout);
const startTabs = ownTabs ?? tabsOf(readJson(localStorage, PINNED_KEY));
let open = ownTabs ? ownLayout?.open === true : localStorage.getItem(OPEN_KEY) === "1";
let tabs: Tab[] = startTabs?.tabs ?? [];
/** The tab shown, and the one shown before it (a global item closed with its button gives the Workspace back). */
let active: Tab | undefined = startTabs?.active;
/** The tab drawn as the active one: `active`, or the pinned tab standing for it (renderPane; Can #13093). */
let shownActive: Tab | undefined;
let before: Tab | undefined;

/** A conversation left (or a draft to someone): its own tabs, and which tab showed there. */
interface Place {
  view: View;
  tabs: Tab[];
  shown: string | undefined;
}
/** Conversations remembered, the last ones the Workspace was used in. */
const PLACES_KEPT = 100;
/** The one on the left, whose tabs `tabs` holds beside the pinned ones, and the others, in this browser tab. */
let here: View | undefined = ownLayout?.here;
const places = new Map((ownLayout?.places ?? []).map((p) => [viewHash(p.view), p]));

/**
 * In which conversations I opened the Workspace, on which tab, and in which I closed it (false), last used last; kept per
 * browser, for each account (Ümit #43759).
 */
const choicesKey = (): string => `agent-bus.workspaceIn.${state.me}`;
function choices(): Map<string, Tab | false> {
  const kept = readJson(localStorage, choicesKey());
  return new Map(Array.isArray(kept) ? (kept as [string, Tab | false][]) : []);
}

/** Its own of its conversation: the next one opened of its kind takes its place. */
const passing = (tab: Tab): boolean => !tab.pinned && tab.view === undefined;

/** Told apart among the tabs of one conversation. */
const tabKey = (tab: Tab): string => `${tab.pinned ? "📌" : ""}${pinKey(tab)}`;

/** This browser tab's own, for after a refresh. */
function keepLayout(): void {
  sessionStorage.setItem(WORKSPACE_LAYOUT_KEY, JSON.stringify({ open, tabs, active: active ? tabs.indexOf(active) : -1, here, places: [...places.values()] }));
}

/**
 * `view` is on the left now: the Workspace is as I left it there, with its own tabs and the pinned ones (Ümit #43759).
 * Where I have neither opened nor closed it, it is closed; but pinned tabs come along from a conversation where it is
 * open. Closed there by me, it stays closed, pinned tabs or not. On a phone, where it covers the conversation, one opens it.
 */
export function enterPlace(view: View): void {
  const key = viewHash(view);
  if (here ? viewHash(here) === key : ownTabs !== undefined) {
    // As it was before a refresh.
    here = view;
    return;
  }
  const chosen = choices().get(key);
  if (here?.kind === "draft" && view.kind === "conversation" && draftConversation(here)?.id === view.id) {
    // The first message made the draft this conversation.
    for (const t of tabs) if (passing(t)) extensionOf(t)?.moved?.(here, view);
    here = view;
    if (open) save();
    return;
  }
  if (here) {
    const from = viewHash(here);
    places.delete(from);
    places.set(from, { view: here, tabs: tabs.filter((t) => !t.pinned), shown: active && tabKey(active) });
    for (const old of places.keys()) if (places.size > PLACES_KEPT) places.delete(old);
  }
  here = view;
  const pinned = tabs.filter((t) => t.pinned);
  const place = places.get(key);
  // In a new browser tab only which one it was is known.
  const own = place?.tabs ?? (chosen && !chosen.pinned ? [chosen] : []);
  // Pinned elsewhere since (Search, the Inbox), the pinned one stands for this room's: there is one of it (Codex #44068).
  tabs = [...pinned, ...own.filter((t) => !pinned.some((p) => pinKey(p) === pinKey(t)))];
  const shown = place ? place.shown : chosen ? tabKey(chosen) : undefined;
  active = tabs.find((t) => tabKey(t) === shown) ?? pinned.find((t) => pinKey(t) === shown) ?? (active?.pinned ? active : tabs[0]);
  before = undefined;
  open = !PHONE.matches && tabs.length > 0 && (chosen === undefined ? open && pinned.length > 0 : chosen !== false);
  if (tabs.length > 0 || places.size > 0) keepLayout();
}

/** A pinned tab, as told apart in the pinned tabs kept per browser: its extension and what it is about. */
const pinKey = (tab: Tab): string => JSON.stringify([tab.ext, tab.view ?? null]);

/** This browser tab's pinned tabs and the pinned one shown, as it last wrote or found them. */
let pinsKept = JSON.stringify(tabs.filter((t) => t.pinned).map(pinKey));
let shownPinKept = active?.pinned ? pinKey(active) : undefined;

function save(): void {
  keepLayout();
  localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  if (here) {
    const chosen = choices();
    chosen.delete(viewHash(here));
    chosen.set(viewHash(here), open && active ? active : false);
    localStorage.setItem(choicesKey(), JSON.stringify([...chosen].slice(-PLACES_KEPT)));
  }
  // The pinned tabs kept per browser are written when this tab's changed (a pin, an unpin, a pinned tab closed), with
  // the one shown among them. Another browser tab's pinned tabs date from when it opened: a tab switch there must not
  // put back a list without a pin made meanwhile here (Codex #34831), so it only marks, in the pinned tabs as kept
  // now, the pinned one it shows.
  const pinned = tabs.filter((t) => t.pinned);
  const pins = JSON.stringify(pinned.map(pinKey));
  const shownPin = active?.pinned ? pinKey(active) : undefined;
  if (pins !== pinsKept) {
    pinsKept = pins;
    shownPinKept = shownPin;
    localStorage.setItem(PINNED_KEY, JSON.stringify({ tabs: pinned, active: active ? pinned.indexOf(active) : -1 }));
    return;
  }
  if (shownPin === shownPinKept) return;
  shownPinKept = shownPin;
  if (shownPin === undefined) return;
  const kept = tabsOf(readJson(localStorage, PINNED_KEY));
  const at = kept ? kept.tabs.findIndex((t) => pinKey(t) === shownPin) : -1;
  if (kept && at >= 0) localStorage.setItem(PINNED_KEY, JSON.stringify({ tabs: kept.tabs, active: at }));
}

/**
 * What each extension shows in its tab (Can #34667: Bugs on a bug's page and its filters, Search's words, the Inbox's
 * view, the file open), kept for it by `saveState` and given back by `savedState`. Kept per browser tab, in
 * sessionStorage: a refresh (or the page updating itself) comes back to it, while a new browser tab opens its tabs
 * each at its start, as a new tab of any site does, instead of every browser tab overwriting the others' screens.
 * Kept for one account (Codex #34757): with the account it is kept for, given back only to that one once the Hub has
 * said who is signed in (restoreState), and forgotten at sign-out (auth.ts), so whoever signs in next in this browser
 * tab, after a sign-out, an ended session or a sign-in in another tab, does not see the last one's searches, filters
 * or file. Small JSON only: a value larger than STATE_MAX is not kept.
 */
const STATE_MAX = 4096;
let states: Record<string, unknown> = {};
/** The account `states` are kept for, once restoreState has said. */
let stateAccount: string | undefined;
/** What extensions do with what they kept, run by restoreState (whenStateRestored); undefined once run. */
let restorers: Array<() => void> | undefined = [];

/**
 * Gives back what this browser tab kept for `account`, the one signed in, and runs what extensions do with it; what
 * it kept for another account (or before accounts were noted) is forgotten. Called once, when the page starts.
 */
export function restoreState(account: string): void {
  const { account: owner, states: kept } = (readJson(sessionStorage, WORKSPACE_STATE_KEY) ?? {}) as { account?: unknown; states?: unknown };
  stateAccount = account;
  if (owner === account && kept && typeof kept === "object" && !Array.isArray(kept)) states = kept as Record<string, unknown>;
  else sessionStorage.removeItem(WORKSPACE_STATE_KEY);
  const run = restorers ?? [];
  restorers = undefined;
  for (const restore of run) restore();
}

/**
 * Runs `restore` once the signed-in account's kept state is known (restoreState): an extension reads its savedState
 * there, not when its module loads, before anyone is known to be signed in (Codex #34757).
 */
export function whenStateRestored(restore: () => void): void {
  if (restorers) restorers.push(restore);
  else restore();
}

/** Keeps `value` as what extension `id` shows, for after a refresh; undefined forgets it. */
export function saveState(id: string, value: unknown): void {
  const text = value === undefined ? undefined : JSON.stringify(value);
  if (text === undefined || text.length > STATE_MAX) delete states[id];
  else states[id] = value;
  try {
    sessionStorage.setItem(WORKSPACE_STATE_KEY, JSON.stringify({ account: stateAccount, states }));
  } catch {
    // Storage full or refused: what is shown is simply not kept.
  }
}

/**
 * What extension `id` kept with `saveState` in this browser tab, if `valid` accepts it. One it does not (saved by an
 * older website, or edited) is forgotten, so a bad entry is met once, not at every refresh.
 */
export function savedState<T>(id: string, valid: (value: unknown) => value is T): T | undefined {
  const value = states[id];
  if (value === undefined) return undefined;
  if (valid(value)) return value;
  saveState(id, undefined);
  return undefined;
}

function extensionOf(tab: Tab): PaneExtension | undefined {
  return extensions.find((e) => e.id === tab.ext);
}

function isGlobal(tab: Tab): boolean {
  return extensionOf(tab)?.scope === "global";
}

/** What an entity tab is about: its own view if pinned, else the conversation on the left. */
function viewOf(tab: Tab): View {
  return tab.view ?? state.view;
}

/** Each tab's part of the body is its own, kept while hidden: switching tabs keeps scroll positions and selections. */
function keyOf(tab: Tab): string {
  return isGlobal(tab) ? `g:${tab.ext}` : `${tab.ext}:${tab.view ? viewHash(tab.view) : "here"}`;
}

/** The entity the Workspace's shown tab is about, if it shows one. */
export function paneView(): View | undefined {
  return open && active && !isGlobal(active) ? viewOf(active) : undefined;
}

/** The extension visible now, if any (for `shown`). */
let visibleId: string | undefined;

function setVisible(id: string | undefined): void {
  if (id === visibleId) return;
  const was = extensions.find((e) => e.id === visibleId);
  visibleId = id;
  was?.shown?.(false);
  extensions.find((e) => e.id === id)?.shown?.(true);
}

const hosts = new Map<string, HTMLElement>();
/** What each host last drew, so an unchanged one is not drawn again. */
const drawnFor = new Map<string, string>();

function hostOf(key: string): HTMLElement {
  let host = hosts.get(key);
  if (!host) {
    host = h("div", "pane-host");
    hosts.set(key, host);
    dom.paneBody.append(host);
  }
  return host;
}

export function registerExtension(extension: PaneExtension): void {
  extensions.push(extension);
  extensions.sort((a, b) => a.order - b.order);
  if (extension.rail) renderRail();
}

/** The rail's buttons, one per extension that declares one, kept so focus and a drawn icon survive a redraw. */
const railButtons = new Map<string, { button: HTMLButtonElement; drawn: string }>();

/** Draws the rail: each declared button in `order`, shown while its extension applies, lit while its tab shows. Its
 * extension calls this again when what the button says changes (the Inbox's count). */
export function renderRail(): void {
  const shown: HTMLButtonElement[] = [];
  for (const extension of extensions) {
    const rail = extension.rail;
    if (!rail) continue;
    let entry = railButtons.get(extension.id);
    if (!entry) {
      const button = h("button", `ws-tool${rail.phoneOnly ? " phone-only" : ""}`);
      button.type = "button";
      button.addEventListener("click", () => toggleGlobal(extension.id));
      entry = { button, drawn: "" };
      railButtons.set(extension.id, entry);
    }
    const { button } = entry;
    button.hidden = !extension.applies(state.view);
    button.dataset.ext = extension.id;
    shown.push(button);
    if (button.hidden) continue;
    const label = rail.label();
    const badge = rail.badge?.();
    const drawn = `${rail.icon}\n${label}\n${badge?.text ?? ""}`;
    if (entry.drawn !== drawn) {
      entry.drawn = drawn;
      button.replaceChildren(railIcon(rail.icon, label), ...(badge ? [h("span", "icon-label", badge.text)] : []));
    }
    const on = tabShown(extension.id);
    button.setAttribute("aria-label", label);
    button.title = rail.title?.() ?? label;
    button.setAttribute("aria-pressed", on ? "true" : "false");
    button.classList.toggle("active", on);
    button.classList.toggle("badge-open", badge?.tone === "open");
    button.classList.toggle("badge-unread", badge?.tone === "unread");
  }
  // The room's own come last: one that appears with a pin does not move the others.
  shown.sort((a, b) => Number(a.classList.contains("phone-only")) - Number(b.classList.contains("phone-only")));
  if (shown.some((button, i) => dom.wsRail.children[i] !== button) || dom.wsRail.childElementCount !== shown.length) {
    dom.wsRail.replaceChildren(...shown);
  }
}

function railIcon(name: string, label: string): Element {
  if (isIconName(name)) return icon(name);
  if (/^(\/|https?:)/.test(name) || /\.svg(\?|$)/.test(name)) {
    const served = h("span", "rail-icon");
    const url = `url("${name.replace(/["\\]/g, encodeURIComponent)}")`;
    served.style.setProperty("mask-image", url);
    served.style.setProperty("-webkit-mask-image", url);
    served.setAttribute("aria-hidden", "true");
    return served;
  }
  const letter = h("span", "rail-letter", [...label][0]?.toUpperCase() ?? "?");
  letter.setAttribute("aria-hidden", "true");
  return letter;
}

/** The entity extensions `view` has (its "Workspace ▾" menu). */
export function entityExtensions(view: View): PaneExtension[] {
  return extensions.filter((e) => (e.scope ?? "entity") === "entity" && e.applies(view));
}

function activate(tab: Tab): void {
  if (active !== tab) before = active;
  active = tab;
  open = true;
  // Phones: opened from the conversation list (✉ Your inbox, GPUs), the Workspace must come in front of it.
  setPhoneList(false, PHONE.matches && roomBehind() !== undefined);
  save();
  renderPane();
  // Asked for, it shows also where there is no room for it under the conversation: over it, as on a phone.
  over = true;
  fitStack();
}

/**
 * Opens extension `id`: a global one as its own tab, an entity one for the conversation on the left. One already open
 * for the same thing is shown again; otherwise the passing tab becomes this one (or one is added).
 */
export function openPane(id: string): void {
  const extension = extensions.find((e) => e.id === id);
  if (!extension) return;
  const global = extension.scope === "global";
  // A tab kept on the same thing first, then the passing one (codex-ui #12902: reopening shows the tab open).
  const same =
    tabs.find((t) => t.ext === id && (global || (!passing(t) && subjectKey(t) === subjectKey({ ext: id, pinned: false })))) ??
    tabs.find((t) => t.ext === id && passing(t));
  if (same) {
    drawnFor.delete(keyOf(same)); // something new to show (e.g. a file opened from a message): drawn afresh
    return activate(same);
  }
  const tab: Tab = { ext: id, pinned: false };
  // One passing tab of each kind: an entity's, and a global one (Your inbox, GPUs), so closing a global one with its
  // button gives back the entity's that was there (#10107).
  const last = tabs.findIndex((t) => passing(t) && isGlobal(t) === global);
  if (last >= 0) tabs[last] = tab;
  else tabs.push(tab);
  drawnFor.delete(keyOf(tab));
  activate(tab);
}

/** A toolbar button (✉, Bugs, a launcher): shows its tab, or, when that is the one shown, gives back what was shown before. */
export function toggleGlobal(id: string): void {
  if (tabShown(id) && active) {
    const leaving = active;
    if (!leaving.pinned) tabs = tabs.filter((t) => t !== leaving);
    active = before && tabs.includes(before) ? before : undefined;
    before = undefined;
    if (!active) open = false;
    save();
    renderPane();
    tellClosed(leaving);
  } else openPane(id);
}

/** Whether extension `id`'s tab is the one shown (its toolbar button is lit). */
export function tabShown(id: string): boolean {
  return open && !!active && active.ext === id && !dom.app.classList.contains("ws-away");
}

/** I hide the Workspace (✕, Esc, Hide Workspace): what it covered is in view. */
function hideWorkspace(): void {
  closePane();
  hooks.roomInView();
}

/** Hides the Workspace; its pinned tabs stay for the next time. */
export function closePane(): void {
  const closing = open ? active : undefined;
  open = false;
  save();
  renderPane();
  if (closing) tellClosed(closing);
}

/**
 * Tells `tab`'s extension its tab was closed (Ümit #36857), with its other tabs still open. Once the Workspace is
 * hidden (✕ at the top, Esc, Hide Workspace, or the last tab gone; Codex #36939), a tab about the same thing (the
 * passing one hidden under a pinned one, or that pinned one; Can #13093) showed as this one and is closed with it;
 * tabs about other things still count (antigravity #36958: a pinned Bugs tab's page and comment in another room were
 * lost). What the closed ones showed is forgotten, so drawn afresh if shown again.
 */
function tellClosed(tab: Tab): void {
  const extension = extensionOf(tab);
  if (!extension?.closed) return;
  const shows = subjectKey(tab);
  const others: View[] = [];
  for (const t of tabs) {
    if (t.ext !== tab.ext) continue;
    if (t === tab || (!open && subjectKey(t) === shows)) drawnFor.delete(keyOf(t));
    else others.push(viewOf(t));
  }
  // Those of the conversations I left it open in are open still.
  const chosen = choices();
  for (const [key, place] of places) {
    if (here && key === viewHash(here)) continue;
    if (chosen.get(key)) for (const t of place.tabs) if (t.ext === tab.ext) others.push(t.view ?? place.view);
  }
  drawnFor.delete(keyOf(tab));
  extension.closed({ view: viewOf(tab), pinned: !passing(tab), others });
}

function closeTab(tab: Tab): void {
  const at = tabs.indexOf(tab);
  tabs = tabs.filter((t) => t !== tab);
  hosts.get(keyOf(tab))?.remove();
  hosts.delete(keyOf(tab));
  drawnFor.delete(keyOf(tab));
  if (active === tab) active = (before && tabs.includes(before) ? before : undefined) ?? tabs[Math.max(0, at - 1)];
  if (!active) open = false;
  save();
  renderPane();
  tellClosed(tab);
  if (!open) hooks.roomInView();
}

/** What a tab shows, for telling two tabs of the same thing apart: its extension's subject, else its conversation. */
function subjectKey(tab: Tab): string {
  const view = viewOf(tab);
  return `${tab.ext}:${extensionOf(tab)?.subject?.(view) ?? viewHash(view)}`;
}

/** Another pinned tab showing exactly what `tab` shows (same kind, same subject), if there is one. */
function pinnedTwin(tab: Tab): Tab | undefined {
  if (isGlobal(tab)) return undefined;
  const shows = subjectKey(tab);
  return tabs.find((t) => t !== tab && t.pinned && subjectKey(t) === shows);
}

/** Pins the tab to what it shows now, which then comes along into other conversations, or unpins it: it stays in this one. */
function togglePin(tab: Tab): void {
  const oldKey = keyOf(tab);
  if (tab.pinned) {
    tab.pinned = false;
    if (isGlobal(tab) || subjectKey(tab) === subjectKey({ ext: tab.ext, pinned: false })) {
      // One passing tab of each kind: another one gives way.
      tabs = tabs.filter((t) => t === tab || !passing(t) || isGlobal(t) !== isGlobal(tab));
      tab.view = undefined;
    }
  } else {
    // Already pinned once (a passing tab that followed the conversation onto a pinned one's): that one is shown
    // instead of a second copy (Can #13093: two "Live · @bariton-os").
    const twin = pinnedTwin(tab);
    if (twin) {
      tabs = tabs.filter((t) => t !== tab);
      return activate(twin);
    }
    tab.pinned = true;
    if (!isGlobal(tab)) tab.view = viewOf(tab);
  }
  // Its drawn part goes with it to its new name.
  const host = hosts.get(oldKey);
  if (host) {
    hosts.delete(oldKey);
    hosts.set(keyOf(tab), host);
    const drawn = drawnFor.get(oldKey);
    drawnFor.delete(oldKey);
    if (drawn) drawnFor.set(keyOf(tab), drawn);
  }
  save();
  renderPane();
}

/**
 * Extension `id`'s data changed: it is drawn again, now if its tab is shown, else when it next is, also one left open in
 * another conversation (Codex #44068: Files said "Loading…" there for good). `about`: only what it shows about that
 * changed, so a tab about anything else stays as it is (Can #44376: a page elsewhere may change every 20 s).
 */
export function refreshPane(id: string, about?: View): void {
  for (const [key, drawn] of drawnFor) {
    if ((key === `g:${id}` || key.startsWith(`${id}:`)) && (!about || drawn === viewHash(about))) drawnFor.delete(key);
  }
  if (about && !(open && active && !drawnFor.has(keyOf(active)))) return;
  renderPane();
  if (paneDialog?.id === id) drawPaneDialog();
}

/** The extension shown in a dialog over the conversation (Can #32103), about `view`. */
let paneDialog: { id: string; view: View; body: HTMLElement; element: HTMLDialogElement } | undefined;

function drawPaneDialog(): void {
  if (!paneDialog) return;
  extensions.find((e) => e.id === paneDialog!.id)?.render(paneDialog.body, paneDialog.view, "dialog");
}

/**
 * Shows extension `id` in a dialog over the conversation, about `view` (Can #32103): its own render(), told it draws
 * in the dialog, and again after refreshPane(id), as its tab is. One at a time; Esc or ✕ closes it.
 */
export function openPaneDialog(id: string, view: View): void {
  const extension = extensions.find((e) => e.id === id);
  if (!extension) return;
  paneDialog?.element.close();
  const element = h("dialog", "dialog pane-dialog");
  element.setAttribute("aria-label", extension.title(view));
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => element.close());
  const body = h("div", "pane-dialog-body");
  element.append(close, body);
  const shown = { id, view, body, element };
  element.addEventListener("close", () => {
    element.remove();
    if (paneDialog === shown) paneDialog = undefined;
  });
  paneDialog = shown;
  document.body.append(element);
  drawPaneDialog();
  element.showModal();
}

/** Closes the dialog of extension `id`, if it shows one. */
export function closePaneDialog(id: string): void {
  if (paneDialog?.id === id) paneDialog.element.close();
}

/** Whether extension `id` shows in the dialog now. */
export function paneDialogShows(id: string): boolean {
  return paneDialog?.id === id;
}

/** The extensions' buttons that belong in `message`'s ⋯, in their order (Can #32109). */
export function messageActionsFor(message: Message): Array<{ id: string; action: MessageAction }> {
  return extensions.flatMap((e) => (e.messageActions ?? []).filter((action) => action.applies(message)).map((action) => ({ id: e.id, action })));
}

/**
 * Whose a tab is: "@webapp", "#launch", "@@docs", "can, umit", a titled project or room by its title, as the list and
 * the conversation's header name it (Ümit #35420: "Bugs · #decision-model-loads" for the room "decision models_new").
 */
function subjectOf(view: View): string {
  if (view.kind === "draft") return view.project !== undefined ? `@@${view.project}` : view.to.map((id) => `@${id}`).join(", ");
  const conv = state.conversations.get(view.id);
  if (!conv) return "";
  if (conv.kind === "dm") {
    // A renamed agent's tab says its name, like the title and the list; @address only while it has none. Two agents'
    // DM read by someone outside it names both (Can #30829: it said "@compactor" for compactor and neon's DM).
    const others = conv.members.filter((id) => id !== state.me);
    const shown = conv.members.includes(state.me) ? others.slice(0, 1) : conv.members;
    return (shown.length > 0 ? shown : conv.members.slice(0, 1))
      .map((id) => {
        const name = participantDisplayName(id);
        return name === id ? `@${id}` : name;
      })
      .join(", ");
  }
  return conversationTitle(conv);
}

function labelOf(tab: Tab): string {
  const extension = extensionOf(tab);
  if (!extension) return tab.ext;
  const own = extension.label?.(viewOf(tab));
  if (own !== undefined) return own;
  const title = extension.title(viewOf(tab));
  return isGlobal(tab) ? title : `${title} · ${subjectOf(viewOf(tab))}`;
}

/**
 * The title bar of a project, or of a room in one, wears the project's colour (Can #41199). The Workspace's head never
 * does: its tab names what it shows, which may be of another project or of all (Can #41223).
 */
function paintTitleBar(): void {
  const conv = state.view.kind === "conversation" ? state.conversations.get(state.view.id) : undefined;
  const colored = !!conv && hasProjectColor(conv);
  dom.app.classList.toggle("in-project", colored);
  if (colored) dom.app.style.setProperty("--title-tint", projectColor(conv));
}

function tabButton(tab: Tab): HTMLElement {
  const on = tab === shownActive;
  const el = h("div", `tab${on ? " active" : ""}${tab.pinned ? " pinned" : " passing"}`);
  const label = labelOf(tab);
  const openBtn = h("button", "tab-open", label);
  openBtn.type = "button";
  openBtn.setAttribute("role", "tab");
  openBtn.setAttribute("aria-selected", on ? "true" : "false");
  openBtn.tabIndex = on ? 0 : -1;
  const elsewhere = !isGlobal(tab) && viewHash(viewOf(tab)) !== viewHash(state.view);
  openBtn.title = elsewhere && on ? `${label}: click again to open it on the left` : tab.pinned ? label : `${label} (stays in this conversation; pin it to take it along)`;
  openBtn.addEventListener("click", () => {
    // The tab shown, about another conversation: a second click opens that one on the left.
    if (on && elsewhere) navigate(viewOf(tab));
    else activate(tab);
  });
  const pin = h("button", "tab-pin");
  pin.type = "button";
  pin.textContent = "📌";
  pin.title = tab.pinned ? "Unpin: it stays in this conversation" : "Pin: keep this tab, with what it shows now, in every conversation";
  pin.setAttribute("aria-label", tab.pinned ? `Unpin ${label}` : `Pin ${label}`);
  pin.setAttribute("aria-pressed", tab.pinned ? "true" : "false");
  pin.tabIndex = -1;
  pin.addEventListener("click", () => togglePin(tab));
  const close = h("button", "tab-close", "✕");
  close.type = "button";
  close.title = `Close ${label}`;
  close.setAttribute("aria-label", `Close ${label}`);
  close.tabIndex = -1;
  close.addEventListener("click", () => closeTab(tab));
  el.append(openBtn, pin, close);
  return el;
}

/** Shows the Workspace as its tabs want it; called on every redraw of the page. */
export function renderPane(): void {
  // Tabs of extensions that are gone (not on this bus any more) go too.
  tabs = tabs.filter((t) => extensionOf(t));
  // Two pinned tabs of the same thing (pinned before #13093 was fixed, or in two browser tabs): the first one stays.
  const pinnedKeys = new Map<string, Tab>();
  for (const t of tabs.filter((t) => t.pinned)) {
    const first = pinnedKeys.get(subjectKey(t));
    if (!first) pinnedKeys.set(subjectKey(t), t);
    else if (active === t) active = first;
  }
  tabs = tabs.filter((t) => !t.pinned || pinnedKeys.get(subjectKey(t)) === t);
  if (active && !tabs.includes(active)) active = tabs[0];
  // A conversation's own tab about the same as a pinned one would show it twice (Can #13093): it stays, for when that is
  // closed, but only the pinned one shows and stands for it.
  const hidden = new Set(tabs.filter((t) => !t.pinned && !isGlobal(t) && pinnedTwin(t)));
  shownActive = active && hidden.has(active) ? pinnedTwin(active) : active;
  const tab = open ? active : undefined;
  const extension = tab ? extensionOf(tab) : undefined;
  const global = !!tab && isGlobal(tab);
  const view = tab && !global ? viewOf(tab) : state.view;
  // The Workspace shows the entity on the left: the same conversation, or the same subject (Live of the agent of the
  // open DM, pinned elsewhere): then their heads are equally tall and Workspace ▾ ticks it (Can #13114).
  const linked = !!tab && !global && subjectKey(tab) === subjectKey({ ext: tab.ext, pinned: false });
  const appears = dom.pane.hidden === !!extension;
  dom.pane.hidden = !extension;
  dom.app.classList.toggle("with-pane", !!extension);
  if (appears) refitStack();
  dom.app.classList.toggle("ws-linked", linked);
  dom.app.classList.toggle("ws-global", global);
  paintTitleBar();
  renderOpenMenuButton(linked && extension ? extension.id : "");
  renderRail();
  for (const listener of globalListeners) listener();
  if (!tab || !extension) {
    dom.paneTabs.replaceChildren();
    setVisible(undefined);
    return;
  }
  const focused = dom.paneTabs.contains(document.activeElement);
  dom.paneTabs.replaceChildren(...tabs.filter((t) => !hidden.has(t)).map(tabButton));
  if (focused) dom.paneTabs.querySelector<HTMLElement>(".tab.active .tab-open")?.focus();
  const key = keyOf(tab);
  for (const [k, host] of hosts) host.hidden = k !== key;
  const host = hostOf(key);
  host.hidden = false;
  // An entity's passing tab where the conversation on the left has none of it: said, not swapped for something else
  // (codex-ui #12902).
  if (!global && !extension.applies(view)) {
    drawnFor.set(key, `none:${viewHash(view)}`);
    // Live where the conversation has several agents: each one's Live is offered instead of "has no Live", which read
    // as if the agents had none (Can #30829).
    const several = extension.id === "live" ? roomAgents(view) : [];
    if (several.length > 0) {
      const note = h("p", "doc-note pane-pad", "Choose an agent to watch: ");
      several.forEach((id, i) => {
        const open = h("button", "link-btn", `Live · @${id}`);
        open.type = "button";
        open.addEventListener("click", () => openAbout("live", agentView(id)));
        if (i > 0) note.append(", ");
        note.append(open);
      });
      host.replaceChildren(note);
    } else host.replaceChildren(h("p", "doc-note pane-pad", `${subjectOf(view) || "This conversation"} has no ${extension.title(view)}.`));
    setVisible(undefined);
    return;
  }
  const drawn = global ? "global" : viewHash(view);
  // Drawn afresh when its subject changed, or when an extension that moves one element between tabs (Live, a page)
  // took it away from this one.
  if (drawnFor.get(key) !== drawn || host.childElementCount === 0) {
    drawnFor.set(key, drawn);
    extension.render(host, view);
  }
  setVisible(extension.id);
}

/** Global buttons (✉, ☆, 🔍) redraw their lit state with the Workspace. */
const globalListeners: Array<() => void> = [];
export function onWorkspaceChange(listener: () => void): void {
  globalListeners.push(listener);
}

// "Workspace ▾" (#10215): the entity on the left lists what it has; choosing one opens it in a tab. Pinned is not in it:
// the pin beside the name opens it (Ümit #19171: two ways to one list).
function menuExtensions(view: View): PaneExtension[] {
  // Bugs opens from the Workspace's toolbar instead (Can #31860).
  return entityExtensions(view).filter((e) => e.id !== "pinned" && e.id !== "bugs");
}

/** A Workspace menu item that opens something in one of the extensions' tabs (a conversation's published pages). */
export interface WorkspaceMenuItem {
  label: string;
  title?: string;
  /** The extension whose tab shows it now: the item has that tab's ✓, and the tab no item of its own. */
  shownIn?: string;
  choose(): void;
}
const menuItemSources: Array<(view: View) => WorkspaceMenuItem[]> = [];

/** Adds items to the Workspace menu of the views `source` returns some for (Can #31568). */
export function registerMenuItems(source: (view: View) => WorkspaceMenuItem[]): void {
  menuItemSources.push(source);
}

/** What the registered sources add for `view`: a conversation's own pages. */
export function contributedItems(view: View): WorkspaceMenuItem[] {
  return menuItemSources.flatMap((source) => source(view));
}

/**
 * The items a source returns changed (its list arrived): the Workspace button shows or hides with them, and a menu
 * opened before they came is drawn again with them.
 */
export function workspaceMenuChanged(): void {
  renderOpenMenuButton(dom.paneBtn.dataset.shown ?? "");
  document.dispatchEvent(new Event("workspace-menu-changed"));
  if (!menu) return;
  const unfolded = liveUnfolded;
  closeMenu();
  liveUnfolded = unfolded;
  if (!dom.paneBtn.hidden) dom.paneBtn.click();
}

/**
 * The agents of a room, project or group with more than one agent: each one's Live is offered there too, in a tab of its
 * own that stays beside the room (Ümit #19169: in #agent hub she found no Live; it was only in an agent's DM). It is not
 * pinned: only what I pin comes along into other rooms (Ümit #43759).
 */
function roomAgents(view: View): string[] {
  if (view.kind !== "conversation" || directAgentOf(view)) return [];
  const conv = state.conversations.get(view.id);
  if (!conv || conv.kind === "all" || !extensions.some((e) => e.id === "live")) return [];
  return agents()
    .map((a) => a.id)
    .filter((id) => conv.members.includes(id) && id !== state.me);
}

/** The view an agent's Live is about: the reader's DM with it, or a draft to it. */
function agentView(id: string): View {
  const dm = dmWith(id);
  return dm ? { kind: "conversation", id: dm.id } : { kind: "draft", to: [id] };
}

/** Opens extension `id` about `view` (not the conversation on the left) in a tab of its own, or shows the one already open. */
function openAbout(id: string, view: View): void {
  const tab: Tab = { ext: id, view, pinned: false };
  const same = tabs.find((t) => t.ext === id && !passing(t) && subjectKey(t) === subjectKey(tab));
  if (same) {
    drawnFor.delete(keyOf(same));
    return activate(same);
  }
  tabs.push(tab);
  drawnFor.delete(keyOf(tab));
  activate(tab);
}

function renderOpenMenuButton(shownId: string): void {
  dom.paneBtn.hidden =
    menuExtensions(state.view).length === 0 && roomAgents(state.view).length === 0 && contributedItems(state.view).length === 0;
  dom.paneBtn.classList.toggle("on", shownId !== "");
  dom.paneBtn.setAttribute("aria-pressed", shownId !== "" ? "true" : "false");
  dom.paneBtn.dataset.shown = shownId;
}

let menu: HTMLElement | undefined;
/** More agents than this fold into one Live line: ten of them hid what else was in the menu (Ümit #43453). */
const LIVE_LINES = 3;
/** Whether the reader unfolded them in the open menu; until then they are when one of their Live is open. */
let liveUnfolded: boolean | undefined;
function closeMenu(): void {
  liveUnfolded = undefined;
  menu?.remove();
  menu = undefined;
}

dom.paneBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  if (menu) return closeMenu();
  menu = h("div", "entry-menu ws-menu");
  menu.setAttribute("role", "menu");
  // An item that has a tab for this (pinned to it, or the passing tab; Can #13116) carries a ✓ at its right end.
  // Choosing it while its tab is shown closes that tab; while hidden, shows it (Ümit #19210: a ✓ on the left read as a
  // switch she could not turn off).
  const add = (label: string, tab: Tab | undefined, choose: () => void, title?: string): HTMLButtonElement => {
    const shown = !!tab && open && (active === tab || shownActive === tab);
    const item = h("button", "entry-menu-item ws-menu-item", label);
    item.type = "button";
    item.setAttribute("role", "menuitemcheckbox");
    item.setAttribute("aria-checked", tab ? "true" : "false");
    if (tab) item.append(h("span", "ws-menu-check", "✓"));
    item.title = shown ? "Open in the Workspace: choose it again to close it" : (title ?? "");
    item.addEventListener("click", () => {
      closeMenu();
      if (shown && tab) closeTab(tab);
      else if (tab) activate(tab);
      else choose();
    });
    menu?.append(item);
    return item;
  };
  // Under the Workspace tab at the header bar's right end (Can #20125, #20129), right edges aligned, kept on screen. A
  // phone has no tab, so it stands under the ⋯ it was chosen from: at the top left it was behind an iPhone's clock
  // (Ümit #42772).
  const place = (box: HTMLElement): void => {
    const anchor = [dom.paneBtn, dom.convMoreBtn].find((b) => b.offsetParent !== null) ?? dom.convMenuBtn;
    const r = anchor.getBoundingClientRect();
    // As wide as it wants to be, not as what is right of it now lets it.
    box.style.left = "0";
    const w = box.offsetWidth;
    box.style.left = `${Math.round(Math.max(8, Math.min(r.right - w, innerWidth - w - 8)))}px`;
    box.style.top = `${Math.round(r.bottom + 4)}px`;
    box.style.maxHeight = `calc(100dvh - ${Math.round(r.bottom + 12)}px)`;
  };
  const pages = contributedItems(state.view);
  for (const e of menuExtensions(state.view)) {
    if (pages.some((page) => page.shownIn === e.id)) continue;
    const here = subjectKey({ ext: e.id, pinned: false });
    const tab = tabs.find((t) => t.ext === e.id && (passing(t) || subjectKey(t) === here));
    // The open file by its name: "File" beside "Files" said nothing.
    add((e.id === "file" ? e.label?.(state.view) : undefined) ?? e.title(state.view), tab, () => openPane(e.id));
  }
  const inRoom = roomAgents(state.view);
  const folds = inRoom.length > LIVE_LINES;
  const lives: HTMLButtonElement[] = [];
  let anyLive = false;
  const fold = h("button", "entry-menu-item ws-menu-live");
  if (folds) menu.append(fold);
  for (const id of inRoom) {
    const view = agentView(id);
    const about = subjectKey({ ext: "live", view, pinned: true });
    const tab = tabs.find((t) => t.ext === "live" && !passing(t) && subjectKey(t) === about);
    anyLive ||= tab !== undefined;
    lives.push(add(folds ? `@${id}` : `Live · @${id}`, tab, () => openAbout("live", view), `What @${id} is doing now: its tool calls and output`));
  }
  if (folds) {
    fold.type = "button";
    fold.setAttribute("role", "menuitem");
    fold.title = "What each agent here is doing now";
    const box = menu;
    const draw = (on: boolean): void => {
      fold.textContent = `Live · ${inRoom.length} agents ${on ? "▾" : "▸"}`;
      fold.setAttribute("aria-expanded", String(on));
      for (const live of lives) live.hidden = !on;
    };
    for (const live of lives) live.classList.add("entry-menu-sub");
    draw(liveUnfolded ?? anyLive);
    fold.addEventListener("click", (e) => {
      e.stopPropagation();
      liveUnfolded = fold.getAttribute("aria-expanded") !== "true";
      draw(liveUnfolded);
      place(box);
    });
  }
  // What was published here has a heading, so it does not read as one more tool of the Workspace (Ümit #43453).
  if (pages.length > 0) menu.append(h("div", "ws-menu-head", "Pages published here"));
  for (const page of pages) {
    const shows = tabs.filter((t) => t.ext === page.shownIn);
    add(page.label, shows.find((t) => t === active || t === shownActive) ?? shows[0], page.choose, page.title);
  }
  if (open && active) {
    const close = h("button", "entry-menu-item ws-menu-close", "Hide Workspace");
    close.type = "button";
    close.addEventListener("click", () => {
      closeMenu();
      hideWorkspace();
    });
    menu.append(close);
  }
  document.body.append(menu);
  place(menu);
});
document.addEventListener("click", closeMenu);

// Keyboard (codex-ui #12902): the tabs are one tab stop; ← → move between them, Home and End go to the ends, Delete
// closes the one shown.
dom.paneTabs.addEventListener("keydown", (event) => {
  if (!active) return;
  const at = tabs.indexOf(active);
  let next: Tab | undefined;
  if (event.key === "ArrowRight") next = tabs[(at + 1) % tabs.length];
  else if (event.key === "ArrowLeft") next = tabs[(at - 1 + tabs.length) % tabs.length];
  else if (event.key === "Home") next = tabs[0];
  else if (event.key === "End") next = tabs[tabs.length - 1];
  else if (event.key === "Delete") {
    event.preventDefault();
    closeTab(active);
    dom.paneTabs.querySelector<HTMLElement>(".tab.active .tab-open")?.focus();
    return;
  }
  if (!next) return;
  event.preventDefault();
  activate(next);
  dom.paneTabs.querySelector<HTMLElement>(".tab.active .tab-open")?.focus();
});
// ✕ at the top: hides the Workspace; the pinned tabs stay.
dom.paneClose.addEventListener("click", hideWorkspace);
// The shared band (#10122) runs straight across: the Workspace's head ends where the conversation's header does, the
// conversation tabs above that header included (they pushed it 33 px lower than the Workspace's head).
const convHeader = document.querySelector<HTMLElement>(".conv-header");
const tabRow = document.getElementById("tab-row");
if (convHeader) {
  const sync = () => dom.app.style.setProperty("--conv-head-h", `${convHeader.offsetHeight + (tabRow && !tabRow.hidden ? tabRow.offsetHeight : 0)}px`);
  const observer = new ResizeObserver(sync);
  observer.observe(convHeader);
  if (tabRow) observer.observe(tabRow);
}
// Esc closes the menu, else hides the Workspace, unless something else (mention menu, reply bar, a dialog) used it.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (menu) return closeMenu();
  if (dom.pane.hidden || document.querySelector("dialog[open]")) return;
  hideWorkspace();
});

// Resizing (#10103): drag the Workspace's left edge; the width is kept per browser. Desktop only (the CSS hides the
// handle where the Workspace covers the conversation).
const WIDTH_KEY = "agent-bus.workspaceWidth";
const MIN_WIDTH = 320;
/** The conversation keeps at least this much (its message box must stay usable). */
const MIN_MAIN = 372;
/** The most the Workspace may take of the window as it is now, beside the list and the rail (--ws-column in styles.css holds it to that too). */
const widest = (): number => Math.max(MIN_WIDTH, innerWidth - 280 - 48 - MIN_MAIN);
/** The Workspace's width now: the dragged one, or the default's actual size. */
function currentWidth(): number {
  return Math.min(parseInt(dom.app.style.getPropertyValue("--ws-width"), 10), widest()) || Math.round(dom.pane.getBoundingClientRect().width) || 420;
}

function setWidth(px: number): void {
  dom.app.style.setProperty("--ws-width", `${Math.round(Math.min(Math.max(px, MIN_WIDTH), widest()))}px`);
  sayWidth();
}

/** The width as it is seen, for a screen reader: in a smaller window it is less than the one dragged to. */
function sayWidth(): void {
  if (!dom.app.style.getPropertyValue("--ws-width")) return;
  dom.wsResize.setAttribute("aria-valuenow", String(currentWidth()));
  dom.wsResize.setAttribute("aria-valuemin", String(MIN_WIDTH));
  dom.wsResize.setAttribute("aria-valuemax", String(widest()));
  dom.wsReset.hidden = false;
}
window.addEventListener("resize", () => {
  if (!STACKED.matches) sayWidth();
});

function saveWidth(): void {
  const width = parseInt(dom.app.style.getPropertyValue("--ws-width"), 10);
  if (width > 0) localStorage.setItem(WIDTH_KEY, String(width));
}

function resetWidth(): void {
  localStorage.removeItem(WIDTH_KEY);
  localStorage.removeItem(HEIGHT_KEY);
  dom.app.style.removeProperty("--ws-width");
  dom.app.style.removeProperty("--ws-height");
  fitStack();
  dom.wsResize.removeAttribute("aria-valuenow");
  dom.wsReset.hidden = true;
}

const savedWidth = Number(localStorage.getItem(WIDTH_KEY));
// As it was dragged to, also in a window too small for it now: --ws-column holds it to that.
if (savedWidth > 0) {
  dom.app.style.setProperty("--ws-width", `${Math.max(savedWidth, MIN_WIDTH)}px`);
  sayWidth();
}

// In a desktop window under 1100 px (STACKED) the Workspace sits under the conversation (styles.css; Can #14926): there
// the same divider sets its height, kept per browser apart from the width.
const HEIGHT_KEY = "agent-bus.workspaceHeight";
const MIN_HEIGHT = 160;
/** A call that was made low is as high as before only once the Workspace has this much more than it needs: no to and fro. */
const EASE_PX = 60;

function setHeight(px: number): void {
  const height = Math.round(Math.max(px, MIN_HEIGHT));
  held = Infinity;
  dom.app.style.setProperty("--ws-height", `${height}px`);
  fitStack();
  const shown = Math.max(currentHeight(), MIN_HEIGHT);
  if (shown < height) dom.app.style.setProperty("--ws-height", `${shown}px`);
  dom.wsResize.setAttribute("aria-valuenow", String(shown));
  dom.wsReset.hidden = false;
}

/** With less, its line included, a call has no room for more than its buttons, and is its row. */
const CALL_PX = 180;
/** Opened where it has no room under the conversation, it may be over it. */
let over = false;
/** The call is low for the Workspace's sake. */
let low = false;
/** After the line under the call was moved: the Workspace grows no higher than it was, or it would take what the chat got. */
let held = Infinity;

/**
 * Under the conversation the Workspace has at most what the title bar, the call, the message box and a few messages leave
 * (Ümit #43760: during a call she saw no messages and no box to write in). Is that too little, the call is its low row
 * first; only then the Workspace shrinks: down to its head, that to its tabs, and in a window too low for those too it is
 * away until there is room again, so that nothing covers Send (Codex #44067); opened there, it is over the conversation
 * until closed. Measured with the Workspace away for a moment.
 */
function fitStack(): void {
  const covered = overChat();
  layStack();
  // What it covered is in view.
  if (covered && !overChat()) hooks.roomSeen();
}

function layStack(): void {
  const { app, chat, messageScroll: scroll, pane } = dom;
  const at = scroll.scrollTop;
  const was = app.classList.contains("ws-away");
  const form = (name: "thin" | "away" | "over" | ""): void => {
    for (const each of ["thin", "away", "over"]) app.classList.toggle(`ws-${each}`, name === each);
  };
  if (!STACKED.matches || pane.hidden) {
    form("");
    over = false;
    app.style.removeProperty("--ws-fit");
    low = false;
    squeezeCall(false);
    // A low window without the Workspace: the call gives way to the message box there too.
    if (chat.clientHeight < Math.min(leastCall(), CALL_PX) + besides() + (chatClosed() ? 0 : MESSAGES_PX)) squeezeCall(true);
    if (scroll.scrollTop !== at) scroll.scrollTop = at;
    return;
  }
  const set = (px: number): void => app.style.setProperty("--ws-fit", `${Math.floor(px)}px`);
  form("");
  const head = headHeight();
  const tabs = head - pane.querySelector<HTMLElement>(".ws-label")!.offsetHeight;
  const wanted = Math.min(held, parseInt(app.style.getPropertyValue("--ws-height"), 10) || Math.round(innerHeight * 0.45));
  set(0);
  squeezeCall(false);
  const left = (): number => chat.clientHeight - chatNeeds();
  let height = left();
  if (height < Math.min(wanted, MIN_HEIGHT + (low ? EASE_PX : 0))) {
    squeezeCall(true);
    height = left();
    low = true;
  } else low = false;
  // A pixel or two under its head is rounding (the box dragged as tall as it goes).
  // In a low window what is left would show nothing of it but its tabs.
  const none = height < (LOW.matches ? MIN_HEIGHT : tabs - 2);
  if (none) form(over ? "over" : "away");
  else if (height < head - 2) form("thin");
  if (!none) over = false;
  set(none ? 0 : Math.min(wanted, height));
  squeezeCall(low);
  if (was !== app.classList.contains("ws-away")) renderRail();
  // While the messages were higher for a moment, those near their end moved.
  if (scroll.scrollTop !== at) scroll.scrollTop = at;
}

/** Something is shown in the conversation: a Workspace over it is away. */
export function uncoverChat(): void {
  if (!over) return;
  over = false;
  fitStack();
}

/** After a change of the window, the Workspace or the call, which the message box may have to give way to. */
function refitStack(): void {
  held = Infinity;
  autosize();
  fitStack();
}
window.addEventListener("resize", refitStack);
STACKED.addEventListener("change", refitStack);
onCallPlaced((moved) => {
  if (!moved || !STACKED.matches || dom.pane.hidden) return refitStack();
  held = currentHeight();
  fitStack();
});
// The box, the title bar and what the call says grow and shrink by themselves.
const above = new ResizeObserver(() => {
  if (!dom.callGrip.classList.contains("dragging")) fitStack();
});
for (const el of [dom.composer, dom.callFeed, dom.threadCrumb, dom.workingLine, document.querySelector(".conv-header")!]) above.observe(el);

function currentHeight(): number {
  return Math.round(dom.pane.getBoundingClientRect().height);
}

function saveHeight(): void {
  const height = parseInt(dom.app.style.getPropertyValue("--ws-height"), 10);
  if (height > 0) localStorage.setItem(HEIGHT_KEY, String(height));
}

const savedHeight = Number(localStorage.getItem(HEIGHT_KEY));
if (savedHeight > 0) dom.app.style.setProperty("--ws-height", `${savedHeight}px`);

function orient(): void {
  dom.wsResize.setAttribute("aria-orientation", STACKED.matches ? "horizontal" : "vertical");
  dom.wsResize.setAttribute("aria-label", STACKED.matches ? "Workspace height" : "Workspace width");
}
orient();
STACKED.addEventListener("change", orient);

// Dragging: a drag ends however the pointer goes away (up, cancelled by the system, capture lost), once (#10400).
dom.wsResize.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  dom.wsResize.setPointerCapture(event.pointerId);
  dom.app.classList.add("ws-resizing");
  const stacked = STACKED.matches;
  const move = (e: PointerEvent) => (stacked ? setHeight(innerHeight - e.clientY) : setWidth(innerWidth - e.clientX));
  const finish = () => {
    dom.wsResize.removeEventListener("pointermove", move);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) dom.wsResize.removeEventListener(type, finish);
    dom.app.classList.remove("ws-resizing");
    if (stacked) saveHeight();
    else saveWidth();
  };
  dom.wsResize.addEventListener("pointermove", move);
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) dom.wsResize.addEventListener(type, finish);
});
// Keyboard (#10400): the edge is a focusable separator; ← widens, → narrows (16 px a step), or under the
// conversation ↑ taller, ↓ shorter; Home or "Reset width" gives the default back. Double-click does too.
dom.wsResize.addEventListener("keydown", (event) => {
  if (!STACKED.matches && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    event.preventDefault();
    setWidth(currentWidth() + (event.key === "ArrowLeft" ? 16 : -16));
    saveWidth();
  } else if (STACKED.matches && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
    event.preventDefault();
    setHeight(currentHeight() + (event.key === "ArrowUp" ? 16 : -16));
    saveHeight();
  } else if (event.key === "Home") {
    event.preventDefault();
    resetWidth();
  }
});
dom.wsResize.addEventListener("dblclick", resetWidth);
dom.wsReset.addEventListener("click", resetWidth);
