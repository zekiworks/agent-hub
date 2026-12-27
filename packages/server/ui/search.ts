// Search (Can #11398, codex-ui #11399): a Workspace item of its own, opened from "🔍 Search" under ☆ Bookmarks. One box;
// results in two parts: rooms, projects, groups and people whose name matches (from what the page already has), and
// messages whose text matches (the bus's GET /api/search, as yourself: only conversations you may read). Scope: every
// conversation, or the one open on the left. The query, scope and results stay while you go and look at a match.
// Messages match as protocol's search.ts says (typos and Turkish letters forgiven; or whole words only; Can #20088,
// #20094): best matches first, the matched words marked.
import { matchText, searchQuery, type Conversation, type Message, type ReadResponse, type SearchMatch } from "@agent-bus/protocol";
import { api } from "./api";
import { dom, PHONE, paneCovers } from "./dom";
import { dateTime, errorText } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { closePane, onWorkspaceChange, registerExtension, savedState, saveState, tabShown, toggleGlobal, whenStateRestored } from "./pane";
import { navigate } from "./routing";
import { conversationAddress, conversationTitle, state } from "./state";

const MIN_CHARS = 2;
const LIMIT = 50;
const WHOLE_WORDS_KEY = "agent-bus.searchWholeWords";

let query = "";
let scope: "all" | "here" = "all";
let match: SearchMatch = localStorage.getItem(WHOLE_WORDS_KEY) === "1" ? "words" : "fuzzy";

/**
 * The words and where they are searched are kept over a refresh, and searched again at the first draw (Can #34667),
 * for the account signed in (Codex #34757). Whole words only was kept before, per browser.
 */
type Kept = { query: string; scope: "all" | "here" };
/** Whether the first draw searches the kept words again. */
let searchKept = false;
whenStateRestored(() => {
  const kept = savedState("search", (value): value is Kept => {
    const { query: q, scope: s } = (value ?? {}) as Partial<Kept>;
    return typeof q === "string" && (s === "all" || s === "here");
  });
  if (!kept) return;
  ({ query, scope } = kept);
  searchKept = query.trim().length >= MIN_CHARS;
});
const remember = (): void => saveState("search", query ? { query, scope } : undefined);

let messages: Message[] = [];
/** How many messages match in all (the Hub's count; `messages` are the best LIMIT of them; Can #20102). */
let total = 0;
let conversations = new Map<string, Conversation>();
let status = "";
/** What the hits shown are for: scope, conversation and text ("" while none are). */
let searched = "";
/**
 * Each search, and each change of what to search, counts up; an answer for an older count is dropped, success or
 * failure, so a slow earlier request never overwrites a newer one (codex-ui #11708).
 */
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let input: HTMLInputElement | undefined;
let results: HTMLElement | undefined;
let hereLabel: HTMLElement | undefined;

/** The conversation open on the left, for "This conversation". */
function here(): Conversation | undefined {
  return state.view.kind === "conversation" ? state.conversations.get(state.view.id) : undefined;
}

/**
 * Whether a name matches: case, spaces, "-" and "_" alike, a leading # or @ ignored, so "launch checklist" finds
 * #launch-checklist (codex-ui #11426 screenshots: it did not).
 */
function matches(text: string, q: string): boolean {
  const plain = (s: string) => s.toLowerCase().replace(/^[#@]+/, "").replace(/[\s_-]+/g, " ").trim();
  return plain(text).includes(plain(q));
}

/** The words around the first match, the matched words marked. */
function excerpt(text: string, q: string): HTMLElement {
  const flat = text.replace(/\s+/g, " ").trim();
  const spans = matchText(flat, searchQuery(q, match))?.spans ?? [];
  const span = h("span", "search-excerpt");
  if (spans.length === 0) {
    span.textContent = flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
    return span;
  }
  const start = Math.max(0, spans[0]![0] - 60);
  const end = Math.min(flat.length, spans[0]![1] + 100);
  let at = start;
  span.append(start > 0 ? "…" : "");
  for (const [from, to] of spans) {
    if (from < at || to > end) continue;
    span.append(flat.slice(at, from), h("mark", undefined, flat.slice(from, to)));
    at = to;
  }
  span.append(`${flat.slice(at, end)}${end < flat.length ? "…" : ""}`);
  return span;
}

/** Best match first (as the Hub chose them), then the newest. */
function ranked(q: string): Message[] {
  const wanted = searchQuery(q, match);
  const score = new Map(messages.map((m) => [m.seq, matchText(m.text.replace(/\s+/g, " ").trim(), wanted)?.score ?? Infinity]));
  return [...messages].sort((a, b) => score.get(a.seq)! - score.get(b.seq)! || b.seq - a.seq);
}

/** Phones: the Workspace covers the conversation, so opening a match leaves it, with the way back. */
function leave(): void {
  if (!paneCovers()) return;
  dom.searchReturn.hidden = !PHONE.matches;
  closePane();
}

function nameResults(q: string): HTMLElement[] {
  if (!q) return [];
  const out: HTMLElement[] = [];
  for (const conv of state.conversations.values()) {
    if (conv.preview || conv.kind === "dm") continue;
    const title = conversationTitle(conv);
    const address = conversationAddress(conv) ?? "";
    if (!matches(title, q) && !matches(address, q) && !(conv.kind === "group" && conv.members.some((m) => matches(m, q)))) continue;
    const button = h("button", "search-hit");
    button.type = "button";
    button.append(
      h("span", "search-hit-title", title),
      h("span", "search-hit-detail", [address && address !== title ? address : "", `${conv.members.length} member${conv.members.length === 1 ? "" : "s"}`].filter(Boolean).join(" · "))
    );
    button.addEventListener("click", () => {
      leave();
      navigate({ kind: "conversation", id: conv.id });
    });
    out.push(button);
  }
  for (const p of state.participants) {
    if (p.id === state.me || !matches(p.id, q)) continue;
    const button = h("button", "search-hit");
    button.type = "button";
    button.append(h("span", "search-hit-title", `@${p.id}`), h("span", "search-hit-detail", p.kind === "agent" ? `agent${p.online ? " · online" : ""}` : "person"));
    button.addEventListener("click", () => {
      leave();
      navigate({ kind: "draft", to: [p.id] });
    });
    out.push(button);
  }
  return out.slice(0, 12);
}

function renderResults(): void {
  if (!results) return;
  const q = query.trim();
  const parts: HTMLElement[] = [];
  const names = scope === "all" ? nameResults(q) : [];
  if (names.length > 0) {
    parts.push(h("h3", "search-heading", "Rooms and people"));
    const list = h("div", "search-list");
    list.append(...names);
    parts.push(list);
  }
  if (q.length >= MIN_CHARS) {
    const where = scope === "here" ? `Messages in ${here() ? conversationTitle(here()!) : "this conversation"}` : "Messages";
    const done = !status && searched === searchKey(q);
    parts.push(h("h3", "search-heading", done && total > 0 ? `${where} · ${total === 1 ? "1 match" : `${total.toLocaleString()} matches`}` : where));
    if (status) parts.push(h("p", "check-note", status));
    else if (done && messages.length === 0) parts.push(h("p", "check-note", "No messages found."));
    const list = h("div", "search-list");
    for (const message of ranked(q)) {
      const conv = conversations.get(message.conversationId) ?? state.conversations.get(message.conversationId);
      const button = h("button", "search-hit");
      button.type = "button";
      button.append(
        h("span", "search-hit-title", `@${message.from}${conv ? ` · ${conversationTitle(conv)}` : ""} · #${message.seq} · ${dateTime(message.createdAt)}`),
        excerpt(message.text || (message.files.length > 0 ? `(${message.files.map((f) => f.name).join(", ")})` : ""), q)
      );
      button.addEventListener("click", () => {
        leave();
        void hooks.showMessage(message.seq);
      });
      list.append(button);
    }
    parts.push(list);
    if (done && total > messages.length) parts.push(h("p", "check-foot", `The best ${messages.length} of ${total.toLocaleString()}; type more words to narrow it.`));
  } else if (q && names.length === 0) {
    parts.push(h("p", "check-note", `Type at least ${MIN_CHARS} letters to search messages.`));
  }
  if (!q) parts.push(h("p", "check-note", "Search the names of rooms, projects, groups and people, and the text of messages you can read."));
  results.replaceChildren(...parts);
}

/** Scope, conversation and text: what a set of hits answers. */
function searchKey(q: string): string {
  return `${scope}|${scope === "here" ? (here()?.id ?? "") : ""}|${match}|${q}`;
}

/** What to search changed (text, scope, the open conversation): hits for anything else go, and so do late answers. */
function invalidate(): void {
  generation++;
  if (searched !== searchKey(query.trim())) {
    messages = [];
    total = 0;
    searched = "";
  }
}

async function run(): Promise<void> {
  remember();
  invalidate();
  const gen = generation;
  const q = query.trim();
  if (q.length < MIN_CHARS) {
    status = "";
    renderResults();
    return;
  }
  const conv = scope === "here" ? here() : undefined;
  if (scope === "here" && !conv) {
    status = "Open a conversation on the left to search in it.";
    renderResults();
    return;
  }
  const key = searchKey(q);
  status = "Searching…";
  renderResults();
  const params = new URLSearchParams({ from: state.me, q, match, scope: "all", limit: String(LIMIT), ...(conv ? { conversationId: conv.id } : {}) });
  try {
    const res = await api<ReadResponse>(`/api/search?${params}`);
    if (gen !== generation) return; // something newer was asked meanwhile
    messages = res.messages;
    total = res.total ?? res.messages.length;
    conversations = new Map(res.conversations.map((c) => [c.id, c]));
    status = "";
    searched = key;
  } catch (error) {
    if (gen !== generation) return;
    status = `Search failed: ${errorText(error)}`;
  }
  renderResults();
}

registerExtension({
  id: "search",
  order: 42,
  scope: "global",
  title: () => "Search",
  applies: () => !!state.me,
  rail: { icon: "search", label: () => "Search", title: () => "Search rooms, people and messages" },
  render: (body) => {
    const root = h("div", "search pane-pad");
    input = h("input", "search-input");
    input.type = "search";
    input.setAttribute("aria-label", "Search");
    input.value = query;
    input.addEventListener("input", () => {
      query = input?.value ?? "";
      remember();
      clearTimeout(timer);
      invalidate();
      status = query.trim().length >= MIN_CHARS ? "Searching…" : "";
      renderResults();
      timer = setTimeout(() => void run(), 300);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      clearTimeout(timer);
      void run();
    });
    const scopes = h("div", "search-scopes");
    scopes.setAttribute("role", "radiogroup");
    scopes.setAttribute("aria-label", "Where to search");
    for (const [value, label] of [["all", "All conversations"], ["here", "This conversation"]] as const) {
      const option = h("label", "search-scope");
      const radio = h("input");
      radio.type = "radio";
      radio.name = "search-scope";
      radio.value = value;
      radio.checked = scope === value;
      radio.addEventListener("change", () => {
        scope = value;
        void run();
      });
      const text = h("span", undefined, label);
      if (value === "here") hereLabel = text;
      option.append(radio, text);
      scopes.append(option);
    }
    // Whole words only (Can #20094): no typos, no parts of words; kept in this browser.
    const whole = h("label", "search-scope search-whole");
    const box = h("input");
    box.type = "checkbox";
    box.checked = match === "words";
    box.addEventListener("change", () => {
      match = box.checked ? "words" : "fuzzy";
      localStorage.setItem(WHOLE_WORDS_KEY, box.checked ? "1" : "0");
      void run();
    });
    whole.title = "Off: words also match with a typo or two, as the start of a longer word, and without Turkish letters";
    whole.append(box, h("span", undefined, "Whole words only"));
    const options = h("div", "search-scopes");
    options.append(whole);
    results = h("div", "search-results");
    root.append(input, scopes, options, results);
    body.replaceChildren(root);
    renderHereLabel();
    renderResults();
    if (searchKept) {
      searchKept = false;
      void run();
    }
    if (!PHONE.matches) queueMicrotask(() => input?.focus());
  },
});

function renderHereLabel(): void {
  const conv = here();
  if (hereLabel) hereLabel.textContent = conv ? `This conversation (${conversationTitle(conv)})` : "This conversation";
}

onWorkspaceChange(() => {
  if (tabShown("search")) dom.searchReturn.hidden = true;
  renderHereLabel();
});
dom.searchReturn.addEventListener("click", () => toggleGlobal("search"));
// 🔍 in the conversation's header (Ümit #14829, #14830): Search, set to this conversation, its threads included.
dom.convSearchBtn.addEventListener("click", () => {
  scope = "here";
  if (!tabShown("search")) toggleGlobal("search");
  else {
    for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="search-scope"]')) radio.checked = radio.value === "here";
    void run();
  }
  input?.focus();
});
// A new conversation on the left changes what "This conversation" searches.
window.addEventListener("hashchange", () => {
  if (scope === "here" && query.trim().length >= MIN_CHARS) void run();
});
