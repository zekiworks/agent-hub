// Workspace tab "Bugs" (Can #31580; design with Ali, #31580–#31610): the bugs of the project or room on the left (with
// what is under a project), or every bug the person can read. A list with filters and multi-select for bulk changes; a
// bug's own page with its state, description and comments; and the form that files one (+). A bug is a task message
// of type "bug" (docs/bugs.md): every change goes through the Hub's task routes, and the list follows live updates.
import { matchText, searchQuery, type BoxTitleResponse, type BugPriority, type BugsResponse, type BulkBugsResponse, type Conversation, type InstructionsResponse, type Message, type MessagesResponse, type PostMessageResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { renderFile } from "./attachments";
import { pastedName } from "./composer";
import { errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { setIcon } from "./icons";
import { renderMarkdown } from "./markdown";
import { dictated } from "./dictate";
import { closePaneDialog, openPaneDialog, paneDialogShows, refreshPane, registerExtension, type PanePlace } from "./pane";
import { uploadFile } from "./send";
import { conversationTitle, hasProjectColor, projectColor, state, type View } from "./state";
import { mentionNodes } from "./text";

/**
 * Files for a new bug or a comment (Can #31855): 📎 picks them, and a picture pasted or dropped into `box` is added, as
 * in the message box (text pastes as text). Each shows in the list, a picture as a small preview, with ✕. `upload()`
 * sends them to the Hub and gives their ids for the message.
 */
function attachments(box: HTMLTextAreaElement): { button: HTMLButtonElement; list: HTMLUListElement; upload(): Promise<string[]> } {
  const files: File[] = [];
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
        if (file.type.startsWith("image/")) {
          const url = URL.createObjectURL(file);
          previews.push(url);
          const img = h("img", "staged-preview");
          img.src = url;
          img.alt = file.name;
          li.append(img);
        }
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
  const add = (more: File[]): void => {
    files.push(...more);
    draw();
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
    upload: async () => (await Promise.all(files.map(uploadFile))).map((ref) => ref.id),
  };
}

/** A message's files as the conversation shows them (pictures as previews), for a bug's page. */
function filesOf(message: Message): HTMLElement[] {
  if (message.files.length === 0) return [];
  const list = h("ul", "msg-files");
  for (const file of message.files) list.append(renderFile(file, message));
  return [list];
}

const PRIORITIES: BugPriority[] = ["P0", "P1", "P2", "P3"];
/** What each priority means, beside its name wherever one is picked (Ümit #32189: nobody knew whether P0 or P1 came first). */
const PRIORITY_MEANING: Record<BugPriority, string> = { P0: "Urgent", P1: "High", P2: "Normal", P3: "Low" };
const priorityOptions = (): Array<[string, string]> => PRIORITIES.map((p): [string, string] => [p, `${p} · ${PRIORITY_MEANING[p]}`]);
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

type Screen = { kind: "list" } | { kind: "bug"; seq: number } | { kind: "new"; draft?: string };

/** What each place shows: the Workspace's tab, and the dialog a message's ⋯ opens (Can #32103). */
const screens: Record<PanePlace, Screen> = { pane: { kind: "list" }, dialog: { kind: "list" } };
/**
 * The New bug form drawn for each opening of it: drawn once, never again while it shows, so nothing typed into it is
 * lost when a bug changes somewhere and the pane is drawn again (Ümit #32444, #32446).
 */
const forms = new WeakMap<Screen, Element>();
const filters = { status: "open", priority: "", assignee: "", q: "", everywhere: false };
const selected = new Set<number>();
let lastClicked: number | undefined;
/** The list as last loaded, and for which query; `loading` is the query being fetched. */
let list: { query: string; data: BugsResponse } | undefined;
let loading: string | undefined;
let listError: string | undefined;
/** Bugs' pages, as last loaded, by number: the Workspace's and the dialog's (Can #32103) may show different bugs. */
type Page = { seq: number; root?: Message; replies: Message[]; error?: string; instructions?: string };
const pages = new Map<number, Page>();
/** "✓ Saved: …" under a bug's controls after a change made there, until the next one (Ümit #32528). */
const savedNotes = new Map<number, string>();
/**
 * Bugs just filed here, until when their page says "✓ Created" (Can #32715: after Create the window showed the new
 * bug's page with nothing saying it was filed, as if the form had opened again).
 */
const created = new Map<number, number>();
const CREATED_MS = 6000;
/** What the last bulk change could not do, shown above the list until the next one. */
let bulkNote: string | undefined;

const projectOf = (view: View): Conversation | undefined => {
  if (view.kind !== "conversation") return undefined;
  const conversation = state.conversations.get(view.id);
  return conversation?.kind === "project" ? conversation : undefined;
};

/** The query the list shows for `view`: its project or room unless "everywhere" was chosen, and the filters. */
function queryFor(view: View): string {
  const qs = new URLSearchParams();
  const project = projectOf(view);
  if (project && !filters.everywhere) qs.set("conversation", project.id);
  if (filters.status !== "all") qs.set("status", filters.status);
  if (filters.priority) qs.set("priority", filters.priority);
  if (filters.assignee) qs.set("assignee", filters.assignee);
  if (filters.q.trim()) qs.set("q", filters.q.trim());
  return qs.toString();
}

async function load(query: string): Promise<void> {
  loading = query;
  try {
    const data = await api<BugsResponse>(`/api/bugs?${query}`);
    if (loading !== query) return;
    list = { query, data };
    listError = undefined;
  } catch (error) {
    if (loading !== query) return;
    listError = errorText(error);
  }
  loading = undefined;
  refreshPane("bugs");
}

async function loadPage(seq: number): Promise<void> {
  const known = list?.data.messages.find((message) => message.seq === seq);
  const conversationId = known?.conversationId ?? pages.get(seq)?.root?.conversationId;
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
    pages.set(seq, { seq, ...(root ? { root } : {}), replies: answer.messages.filter((message) => message.seq !== seq), ...(instructions ? { instructions } : {}) });
  } catch (error) {
    pages.set(seq, { seq, replies: [], error: errorText(error) });
  }
  refreshPane("bugs");
}

/** The bugs whose pages show now, in the Workspace or the dialog; only theirs are kept. */
function shownBugs(): number[] {
  const places: PanePlace[] = paneDialogShows("bugs") ? ["pane", "dialog"] : ["pane"];
  const shown = places.flatMap((place) => {
    const screen = screens[place];
    return screen.kind === "bug" ? [screen.seq] : [];
  });
  for (const seq of pages.keys()) if (!shown.includes(seq)) pages.delete(seq);
  return shown;
}

/** A bug (or something said in a bug's thread) changed: the list and the bug pages showing follow. */
export function bugsChanged(message: Message): void {
  const bug = message.task?.type === "bug";
  const about = shownBugs().filter((seq) => message.seq === seq || message.threadId === seq || message.quote?.seq === seq);
  if (!bug && about.length === 0) return;
  if (bug) list = list && { ...list, query: "" }; // stale: the next draw loads it again
  for (const seq of about) void loadPage(seq);
  if (about.length === 0) refreshPane("bugs");
}

function show(next: Screen, place: PanePlace): void {
  screens[place] = next;
  if (next.kind === "bug") {
    if (!pages.has(next.seq)) pages.set(next.seq, { seq: next.seq, replies: [] });
    void loadPage(next.seq);
  }
  shownBugs();
  refreshPane("bugs");
}

/**
 * The form for a new bug in a window over the room, as the room's settings open (Ümit #32186: "like our other
 * windows"); in that window already, it turns to the form.
 */
function newBug(place: PanePlace, view: View): void {
  if (place === "dialog") return show({ kind: "new" }, "dialog");
  screens.dialog = { kind: "new" };
  openPaneDialog("bugs", view);
}

/** A new bug's description about `message` (Can #32109): its number, then what was selected in it, quoted. */
function contextOf(message: Message, selected: string): string {
  const quote = selected ? `\n\n${selected.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n")}` : "";
  return `#${message.seq}${quote}\n\n`;
}

const conversationOf = (message: Message): Conversation | undefined =>
  state.conversations.get(message.conversationId) ?? list?.data.conversations.find((c) => c.id === message.conversationId);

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
  if (bug.status === "fixed") return "Fixed";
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
 * descriptions, "Open only" (and "Everywhere" with a project or room on the left), the rest folded under More filters.
 */
function toolbar(view: View, place: PanePlace): HTMLElement {
  const bar = h("div", "bug-toolbar");
  const reload = (): void => refreshPane("bugs");
  const project = projectOf(view);
  const head = h("div", "group-head");
  const heading = h("h2", "", "Bugs ");
  if (project && !filters.everywhere) heading.append(h("span", "threads-room", conversationTitle(project)));
  const add = button("+ New bug", () => newBug(place, view), "bug-new");
  add.title = "File a bug in a project or room";
  head.append(heading, add);
  const search = h("input", "threads-filter") as HTMLInputElement;
  search.type = "search";
  search.autocomplete = "off";
  search.value = filters.q;
  const label = h("label", "threads-filter-label", "Search the bugs: their titles and descriptions");
  label.append(search);
  // As Threads…: the list follows the typing, a moment after it stops. Only the list under it is drawn again
  // (drawList), never the box: replacing the box being typed in closed an iPhone's keyboard and opened it again at
  // every pause (Ümit #32434).
  let timer: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      filters.q = search.value;
      reload();
    }, 250);
  });
  const check = (text: string, checked: boolean, onChange: (on: boolean) => void): HTMLLabelElement => {
    const box = h("input") as HTMLInputElement;
    box.type = "checkbox";
    box.checked = checked;
    box.addEventListener("change", () => onChange(box.checked));
    const l = h("label", "settings-check bug-check");
    l.append(box, ` ${text}`);
    return l;
  };
  const checks = h("div", "bug-checks");
  checks.append(
    check("Open only", filters.status === "open", (on) => {
      filters.status = on ? "open" : "all";
      reload();
    })
  );
  if (project) {
    checks.append(
      check(`Everywhere, not only ${conversationTitle(project)}`, filters.everywhere, (on) => {
        filters.everywhere = on;
        reload();
      })
    );
  }
  const more = h("details", "bug-more");
  more.open = filters.status !== "open" && filters.status !== "all" ? true : !!(filters.priority || filters.assignee);
  const moreRow = h("div", "bug-toolbar");
  moreRow.append(
    select("Filter by status", [["open", "Open"], ["fixed", "Fixed"], ["wontfix", "Won't fix"], ["closed", "Closed"], ["all", "All"]], filters.status, (v) => {
      filters.status = v;
      reload();
    }),
    select("Filter by priority", [["", "Any priority"], ...priorityOptions()], filters.priority, (v) => {
      filters.priority = v;
      reload();
    }),
    select("Filter by assignee", [["", "Anyone"], ["me", "Assigned to me"], ["none", "Unassigned"]], filters.assignee, (v) => {
      filters.assignee = v;
      reload();
    })
  );
  more.append(h("summary", undefined, "More filters"), moreRow);
  bar.append(head, label, checks, more);
  return bar;
}
/**
 * Each place's list head as last drawn, and for which filters (all but the search text) and view: drawn again only
 * when those change, so the search box keeps its focus and its keyboard while the list under it follows the typing.
 */
const listHeads = new Map<PanePlace, { root: HTMLElement; results: HTMLElement; key: string }>();

function bulkBar(messages: Message[]): HTMLElement | undefined {
  const seqs = messages.filter((message) => selected.has(message.seq)).map((message) => message.seq);
  if (seqs.length === 0) return bulkNote ? h("p", "bug-note", bulkNote) : undefined;
  const bar = h("div", "bug-bulk");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Change the selected bugs");
  const run = async (action: string, fields: Record<string, unknown> = {}): Promise<void> => {
    const answer = await postJson<BulkBugsResponse>("/api/bugs/bulk", { from: state.me, seqs, action, ...fields });
    const failed = answer.results.filter((result): result is { seq: number; ok: false; error: string } => !result.ok);
    for (const result of answer.results) if (result.ok) selected.delete(result.seq);
    bulkNote = failed.length > 0 ? `${failed.length} of ${seqs.length} not changed: ${failed[0]!.error}` : undefined;
    refreshPane("bugs");
  };
  const safely = (action: string, fields?: Record<string, unknown>) => () => {
    void run(action, fields).catch((error) => {
      bulkNote = errorText(error);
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
  const box = h("input", "bug-pick") as HTMLInputElement;
  box.type = "checkbox";
  box.checked = selected.has(message.seq);
  box.setAttribute("aria-label", `Select bug #${message.seq}`);
  box.addEventListener("click", (event) => {
    // Shift+click selects the range from the last one clicked.
    const from = lastClicked === undefined ? -1 : messages.findIndex((m) => m.seq === lastClicked);
    const range = event.shiftKey && from >= 0 ? messages.slice(Math.min(from, index), Math.max(from, index) + 1) : [message];
    for (const m of range) {
      if (box.checked) selected.add(m.seq);
      else selected.delete(m.seq);
    }
    lastClicked = message.seq;
    refreshPane("bugs");
  });
  // A row of Threads…: the title over a grey line with the rest (Ümit #32254).
  const open = h("button", "threads-item bug-open");
  open.type = "button";
  const who = message.task!.assignees[0] ? `@${message.task!.assignees[0].id}` : "unassigned";
  const where = conversation ? conversationTitle(conversation) : "";
  const meta = h("span", "threads-meta");
  meta.append(
    `#${message.seq} · `,
    h("span", `bug-pri bug-${bug.priority.toLowerCase()}`, `${bug.priority} ${PRIORITY_MEANING[bug.priority]}`),
    ` · `,
    h("span", "bug-status", statusText(message)),
    ` · ${who}${where ? ` · ${where}` : ""} · ${relativeTime(message.createdAt)}`
  );
  open.append(h("span", "threads-title bug-title", titleOf(message)), meta);
  open.addEventListener("click", () => show({ kind: "bug", seq: message.seq }, place));
  item.append(box, open);
  return item;
}

function drawList(body: HTMLElement, view: View, place: PanePlace): void {
  const query = queryFor(view);
  if (list?.query !== query && loading !== query) void load(query);
  const key = JSON.stringify([view, filters.status, filters.priority, filters.assignee, filters.everywhere]);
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
  const messages = list?.query === query || (list && loading === query) ? list.data.messages : [];
  for (const seq of [...selected]) if (!messages.some((message) => message.seq === seq)) selected.delete(seq);
  const parts: HTMLElement[] = [];
  const bulk = bulkBar(messages);
  if (bulk) parts.push(bulk);
  if (listError) parts.push(h("p", "bug-note", `The bugs could not be loaded: ${listError}`));
  else if (!list) parts.push(h("p", "bug-note", "Loading…"));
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

/**
 * Bug `seq`'s page into `body`. Drawn again over itself (a reply came, the bug changed), it keeps what the person is in
 * the middle of: a comment being written, the description being edited, a Won't fix reason (Ümit #32444, #32446: every
 * reply in the thread redrew the page and erased the typing). Those parts (`data-keep`) stay where they are, never
 * moved, so focus and an iPhone's keyboard stay with them; the rest of the page is replaced around them.
 */
function placePage(body: HTMLElement, root: HTMLElement, seq: number): void {
  root.dataset.bug = String(seq);
  const old = body.firstElementChild;
  if (!(old instanceof HTMLElement) || old.dataset.bug !== root.dataset.bug) {
    body.replaceChildren(root);
    return;
  }
  const next = [...root.children].map((part) => {
    const key = part instanceof HTMLElement ? part.dataset.keep : undefined;
    const kept = key ? [...old.children].find((o): o is HTMLElement => o instanceof HTMLElement && o.dataset.keep === key) : undefined;
    return kept && inUse(kept) ? kept : part;
  });
  for (const part of [...old.children]) if (!next.includes(part)) part.remove();
  let after: Element | undefined;
  for (const part of next) {
    if (part.parentElement !== old) {
      if (after) after.after(part);
      else old.prepend(part);
    }
    after = part;
  }
  old.className = root.className;
  old.style.cssText = root.style.cssText;
}

/** Whether a part of a bug's page holds something the person is doing: focus, typed text, files to attach, an edit. */
function inUse(part: HTMLElement): boolean {
  if (part.dataset.sent) return false;
  if (part.dataset.editing || part.contains(document.activeElement)) return true;
  const fields = part.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("textarea, input:not([type=checkbox]):not([type=hidden]):not([type=file])");
  return [...fields].some((field) => field.value.trim() !== "") || !!part.querySelector(".new-thread-files li");
}

function drawBug(body: HTMLElement, seq: number, place: PanePlace): void {
  const page = pages.get(seq);
  const root = h("div", "bugs bug-page pane-pad");
  // Back to the list, or straight to another new bug (Ümit #32191: after filing one there was no way back to the form).
  const nav = h("div", "bug-nav");
  nav.append(button("← Bugs", () => show({ kind: "list" }, place), "link-btn bug-back"), button("+ New bug", () => newBug(place, state.view), "link-btn bug-back"));
  root.append(nav);
  const message = page?.root;
  if (!message) {
    root.append(h("p", "bug-note", page?.error ? `Bug #${seq} could not be loaded: ${page.error}` : "Loading…"));
    placePage(body, root, seq);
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
  const title = h("h3", "bug-heading", titleOf(message));
  if (conversation && hasProjectColor(conversation)) root.style.setProperty("--bug-color", projectColor(conversation));
  if ((created.get(seq) ?? 0) > Date.now()) {
    const who = message.task.assignees[0]?.id;
    root.append(h("p", "bug-created", `✓ Created${who ? ` and assigned to @${who}` : ""}`));
  }
  const meta = h("p", "bug-meta");
  meta.append(
    `#${seq} in ${conversation ? conversationTitle(conversation) : message.conversationId} · filed by @${message.from} ${relativeTime(message.createdAt)} · `,
    button("Open in conversation", () => {
      closePaneDialog("bugs");
      void hooks.showMessage(seq);
    })
  );
  root.append(title, meta);

  const controls = h("div", "bug-controls");
  const note = h("span", "bug-note", savedNotes.get(seq) ?? "");
  // A change here is saved at once; the page says so (Ümit #32528: after changing the priority she looked for a way
  // to send it, and found only Comment).
  const attempt = (work: () => Promise<void>, saved?: string) => () => {
    note.textContent = "";
    savedNotes.delete(seq);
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
  if (allowed.has("priority")) {
    const priority = select("Priority", priorityOptions(), bug.priority, (v) =>
      attempt(() => act(seq, "priority", { priority: v }), `✓ Saved: priority ${v} · ${PRIORITY_MEANING[v as BugPriority]}`)()
    );
    controls.append(labelled("Priority", priority));
  } else controls.append(h("span", "bug-pri", bug.priority));
  const assignee = message.task.assignees[0]?.id ?? "";
  if (allowed.has("assign") && conversation) {
    const options: Array<[string, string]> = [["", "Unassigned"], ...[...conversation.members].sort().map((id): [string, string] => [id, `@${id}`])];
    const who = select("Assignee", options, assignee, (v) => attempt(() => act(seq, "assign", { to: v }), v ? `✓ Saved: assigned to @${v}` : "✓ Saved: unassigned")());
    controls.append(labelled("Assignee", who));
  } else controls.append(h("span", "bug-who", assignee ? `@${assignee}` : "unassigned"));
  root.append(controls);
  // Ümit #32528, #32553: after changing the priority she looked for a way to save it and found only Comment.
  if (allowed.has("priority") || allowed.has("assign")) root.append(h("p", "bug-hint", "Changes here are saved as soon as you make them."));
  if (wontfix) {
    wontfix.form.dataset.keep = "wontfix";
    root.append(wontfix.form);
  }
  root.append(note);

  // The description: the bug's message, edited and deleted by its writer as any message is.
  const description = h("div", "bug-text");
  description.dataset.keep = "description";
  // Filed with a title alone (Can #32317), its text is the title: not shown twice.
  const untold = message.text.trim() === titleOf(message) && message.files.length === 0;
  // Said in a plain grey line, not in the description's frame (Ümit #32645: the framed line read as an empty box).
  if (untold) {
    description.classList.add("bug-text-none");
    description.append(h("p", "bug-note", "No description."));
  }
  else description.append(...renderMarkdown(message.text, mentionNodes), ...filesOf(message));
  root.append(description);
  if (message.from === state.me) {
    const edit = button(untold ? "Add a description" : "Edit", () => {
      const area = h("textarea", "bug-edit") as HTMLTextAreaElement;
      area.value = untold ? "" : message.text;
      area.rows = Math.min(16, Math.max(4, message.text.split("\n").length + 1));
      area.setAttribute("aria-label", "The bug's description");
      const save = button("Save", attempt(async () => {
        if (!area.value.trim()) return;
        await postJson(`/api/messages/${seq}/edit`, { from: state.me, text: area.value });
        delete description.dataset.editing;
        await loadPage(seq);
      }));
      const cancel = button("Cancel", () => {
        delete description.dataset.editing;
        refreshPane("bugs");
      });
      description.dataset.editing = "1";
      description.classList.remove("bug-text-none");
      description.replaceChildren(area, save, cancel);
      area.focus();
    });
    const remove = button("Delete", attempt(async () => {
      if (!confirm(`Delete bug #${seq}? Its message is deleted; the replies stay.`)) return;
      await postJson(`/api/messages/${seq}/delete`, { from: state.me });
      show({ kind: "list" }, place);
    }));
    const own = h("div", "bug-own");
    own.append(edit, remove);
    root.append(own);
  }

  // What agents are told with it, folded: kept out of the conversation, never out of sight (Can #31593).
  if (page?.instructions) {
    const fold = h("details", "bug-more");
    const told = h("div", "bug-text");
    told.append(...renderMarkdown(page.instructions, mentionNodes));
    fold.append(h("summary", undefined, "Agent instructions"), told);
    root.append(fold);
  }

  // Comments: the thread's replies, notices from @system among them.
  const comments = h("ol", "bug-comments");
  comments.setAttribute("aria-label", "Comments");
  for (const reply of page?.replies ?? []) {
    if (reply.deletedAt) continue;
    const item = h("li", `bug-comment${reply.from === "system" ? " bug-notice" : ""}`);
    const text = h("div", "bug-comment-text");
    text.append(...renderMarkdown(reply.text, mentionNodes), ...filesOf(reply));
    item.append(h("div", "bug-comment-head", `@${reply.from} · ${relativeTime(reply.createdAt)}`), text);
    comments.append(item);
  }
  root.append(h("h4", "bug-sub", `Comments (${comments.childElementCount})`), comments);
  const form = h("form", "bug-reply");
  form.dataset.keep = "reply";
  const area = h("textarea", "bug-edit") as HTMLTextAreaElement;
  area.rows = 3;
  area.setAttribute("aria-label", "Comment on this bug");
  // "Send comment", not "Comment": it sends what is in the box, nothing else (Ümit #32558: after setting P0 she pressed
  // Comment to save it). Pressed with nothing written, it says the changes above are already saved.
  const send = h("button", "bug-new", "Send comment");
  send.type = "submit";
  const files = attachments(area);
  const row = h("div", "bug-form-row");
  const empty = h("span", "bug-note");
  row.append(send, files.button, empty);
  form.append(labelled("Comment on this bug", area), files.list, row);
  area.addEventListener("input", () => (empty.textContent = ""));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!area.value.trim() && files.list.childElementCount === 0) {
      empty.textContent = "Nothing written yet. Status, priority and assignee are already saved.";
      return;
    }
    send.disabled = true;
    attempt(async () => {
      try {
        await postJson("/api/messages", { from: state.me, replyToSeq: seq, text: area.value, fileIds: await files.upload() });
        form.dataset.sent = "1"; // sent: the page drawn next has an empty box
        await loadPage(seq);
      } finally {
        send.disabled = false;
      }
    })();
  });
  root.append(form);
  placePage(body, root, seq);
}

// ---- Filing a bug ----

/** Project "": no project, for the rooms that are under none. */
const NO_PROJECT = "";
/** New bug offers "Find a room or project" over its list from this many places on; a shorter list is read at a glance. */
const PLACE_FILTER_FROM = 8;

/**
 * Where I can file a bug: the projects and rooms I am a member of (an archived one only while open on the left). Projects
 * lists the root projects among them and the projects those rooms are under, even one archived or without me (Can
 * #31852: #agent hub's project, archived when idle, was missing, so the room could not be chosen); rooms under no
 * project come under "No project", never in the Project list itself.
 */
function places(view: View): { projects: Conversation[]; canPost: (c: Conversation) => boolean; under: (id: string) => Conversation[] } {
  const open = projectOf(view)?.id;
  // Archived for being idle is no bar: a person's message brings it back (Ümit #32684: all her projects were idle, so
  // none could take a bug without a room). Archived by hand, only while open on the left.
  const canPost = (c: Conversation): boolean => c.kind === "project" && c.members.includes(state.me) && (!c.archived || !!c.archivedIdle || c.id === open);
  const all = [...state.conversations.values()];
  const byTitle = (a: Conversation, b: Conversation) => conversationTitle(a).localeCompare(conversationTitle(b));
  const parents = new Set(all.filter((c) => canPost(c) && c.parentId).map((c) => c.parentId!));
  return {
    projects: all.filter((c) => c.kind === "project" && !c.room && !c.parentId && (canPost(c) || parents.has(c.id))).sort(byTitle),
    canPost,
    under: (id) => all.filter((c) => canPost(c) && (id === NO_PROJECT ? c.room && !c.parentId : c.parentId === id)).sort(byTitle),
  };
}

/** The form that files a bug, its description starting with `draft` (a message's context, Can #32109). */
function drawForm(body: HTMLElement, view: View, place: PanePlace, draft = ""): HTMLElement {
  const root = h("div", "bugs pane-pad");
  // In its window ✕ closes it, as in the other windows; in the Workspace ← goes back to the list.
  if (place === "pane") root.append(button("← Bugs", () => show({ kind: "list" }, place), "link-btn bug-back"));
  root.append(h("h3", "bug-heading", "New bug"));
  const { projects, canPost, under } = places(view);
  const loose = under(NO_PROJECT);
  if (projects.length === 0 && loose.length === 0) {
    root.append(h("p", "bug-note", "Bugs go in a project or room, and you are a member of none yet."));
    body.replaceChildren(root);
    return root;
  }
  const remembered = state.participants.find((p) => p.id === state.me)?.settings.bugForm;
  // The project or room on the left first (Can #31852), else where the last bug went.
  const start = [projectOf(view), state.conversations.get(remembered?.conversationId ?? "")].find((c): c is Conversation => !!c && canPost(c));

  const form = h("form", "bug-form");
  // Every place a bug can go in one list (Ümit #32525: a Project field of agents' names and "No project (a room of its
  // own)" said nothing, and a room took two fields to reach): rooms under no project first, then each project's own
  // places under its name.
  const whereBox = h("select", "bug-select") as HTMLSelectElement;
  const group = (label: string, options: HTMLOptionElement[]): HTMLOptGroupElement => {
    const g = document.createElement("optgroup");
    g.label = label;
    g.append(...options);
    return g;
  };
  const groups: Array<{ label: string; places: Array<[id: string, text: string]> }> = [
    ...(loose.length > 0 ? [{ label: "Rooms", places: loose.map((c): [string, string] => [c.id, conversationTitle(c)]) }] : []),
    ...projects.map((p) => ({
      label: `In ${conversationTitle(p)}`,
      places: [...(canPost(p) ? [[p.id, `${conversationTitle(p)} (no room)`] as [string, string]] : []), ...under(p.id).map((c): [string, string] => [c.id, conversationTitle(c)])],
    })),
  ].filter((g) => g.places.length > 0);
  // A box that narrows the list as you type (Can #33011: the list is long), as search matches: by the room's name or
  // its project's, a typo forgiven. The chosen one stays chosen while it still matches; else the first that does.
  // It says what it is in the box itself, and is there only for a list long enough to need it (Ümit #33310: "type to
  // narrow the list" beside the label, over an empty box, did not say why it was there).
  const placeFilter = h("input", "bug-edit bug-place-filter") as HTMLInputElement;
  placeFilter.type = "search";
  placeFilter.autocomplete = "off";
  placeFilter.spellcheck = false;
  placeFilter.placeholder = "Find a room or project";
  placeFilter.setAttribute("aria-label", "Find a room or project");
  const drawPlaces = (): void => {
    const wanted = placeFilter.value.trim() ? searchQuery(placeFilter.value) : undefined;
    const was = whereBox.value;
    const shown = groups
      .map((g) => group(g.label, g.places.filter(([, text]) => !wanted || !!matchText(`${g.label} ${text}`, wanted)).map(([id, text]) => option(id, text))))
      .filter((g) => g.childElementCount > 0);
    const none = option("", "Nothing matches");
    none.disabled = true;
    whereBox.replaceChildren(...(shown.length > 0 ? shown : [none]));
    whereBox.value = [...whereBox.options].some((o) => o.value === was && !o.disabled) ? was : (shown[0]?.querySelector("option")?.value ?? "");
  };
  drawPlaces();
  whereBox.value = start?.id ?? whereBox.options[0]?.value ?? "";
  const whereField = h("div", "bug-place");
  const placeCount = groups.reduce((n, g) => n + g.places.length, 0);
  whereField.append(...(placeCount >= PLACE_FILTER_FROM ? [placeFilter] : []), whereBox);
  // The members by @name, picked from a list (Ümit #32186: typing a name was no way to choose).
  const assignee = h("select", "bug-select") as HTMLSelectElement;
  const text = h("textarea", "bug-edit") as HTMLTextAreaElement;
  text.rows = 6;
  const more = h("details", "bug-more");
  // The title (Can #32051): a model writes it from the description, with ↻ or on Create when it is empty; the person
  // may type or dictate one instead (Ümit #32186: the closed box read as broken). Two lines, as a title can run long.
  // Agents filing through the `task` tool still get the first line.
  const hasModel = Object.values(state.boxes).includes("title");
  const title = h("textarea", "bug-edit bug-title-input") as HTMLTextAreaElement;
  title.rows = 2;
  title.maxLength = 200;
  // One line: Enter does not break it.
  title.addEventListener("keydown", (event) => {
    if (event.key === "Enter") event.preventDefault();
  });
  const titleNote = h("p", "bug-note");
  const generate = h("button", "msg-action-btn bug-generate") as HTMLButtonElement;
  generate.type = "button";
  generate.hidden = !hasModel;
  generate.title = "Generate a title from the description";
  generate.setAttribute("aria-label", generate.title);
  setIcon(generate, "refresh");
  const titleRow = h("div", "bug-title-row");
  titleRow.append(dictated(title), generate);
  const priority = select("Priority", priorityOptions(), "P2", () => {});
  const instructions = h("textarea", "bug-edit") as HTMLTextAreaElement;
  instructions.rows = 3;
  instructions.maxLength = 1000;
  more.append(h("summary", undefined, "More"), labelled("Priority", priority), labelled("Instructions for agents", instructions, instructions, "only for this bug, beside every bug's in Settings"));
  const note = h("p", "bug-note");
  const create = h("button", "bug-new", "Create");
  create.type = "submit";

  const target = (): Conversation | undefined => state.conversations.get(whereBox.value);
  /** The owner of where the bug goes: the room's, else its project's (Can #31609). */
  const owner = (): string | undefined => {
    const where = target();
    const fallback = where?.owner ?? (where?.parentId ? state.conversations.get(where.parentId)?.owner : undefined);
    return fallback && where?.members.includes(fallback) ? fallback : undefined;
  };
  const fill = (): void => {
    const where = target();
    create.disabled = !where;
    // The last bug filed here, as it was set up (Can #33012): its assignee (or none) and priority. Elsewhere a
    // remembered or chosen assignee who is no member here gives way to the owner, else nobody.
    const last = where ? remembered?.rooms?.[where.id] : undefined;
    const chosen = last ? (last.assignee ?? "") : assignee.value || remembered?.assignee || "";
    assignee.replaceChildren(option("", "Unassigned"), ...[...(where?.members ?? [])].sort().map((id) => option(id, `@${id}`)));
    assignee.value = where?.members.includes(chosen) ? chosen : last && !chosen ? "" : (owner() ?? "");
    if (last?.priority) priority.value = last.priority;
  };
  fill();
  whereBox.addEventListener("change", fill);
  placeFilter.addEventListener("input", () => {
    const was = whereBox.value;
    drawPlaces();
    if (whereBox.value !== was) fill();
  });
  // Enter in the filter goes on to the list, rather than filing the bug from a half-typed name.
  placeFilter.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    whereBox.focus();
  });

  const files = attachments(text);
  const row = h("div", "bug-form-row");
  row.append(create, files.button);
  /** Asks the Hub's title model, saying under the title why there is none. Whether there is a title now. */
  const writeTitle = async (): Promise<boolean> => {
    const where = target();
    if (!where) return false;
    if (!text.value.trim()) {
      titleNote.textContent = "Write the description first, then ↻.";
      text.focus();
      return false;
    }
    generate.disabled = true;
    titleNote.textContent = "Writing a title…";
    try {
      title.value = (await postJson<BoxTitleResponse>("/api/bugs/title", { from: state.me, conversationId: where.id, text: text.value })).title;
      title.dataset.generated = title.value;
      titleNote.textContent = "";
      return true;
    } catch (error) {
      titleNote.textContent = `No title came: ${errorText(error)}. Type one.`;
      title.focus();
      return false;
    } finally {
      generate.disabled = false;
    }
  };
  generate.addEventListener("click", () => void writeTitle());
  // Unchanged, the model's title goes as a draft: the bug's assignee is asked whether it fits (Can #32056).
  title.addEventListener("input", () => (title.dataset.generated = ""));
  const titleField = labelled("Title", titleRow, title, hasModel ? "a few words, or ↻ to write them from the description" : "a few words on what goes wrong");
  titleField.append(titleNote);
  form.append(labelled("Room or project", whereField, whereBox), labelled("Assignee", assignee), titleField, labelled("Description", dictated(text), text, "optional: what goes wrong, and how to see it"), files.list, more, row, note);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const where = target();
    const who = assignee.value;
    if (!where) return;
    // A title alone is a bug (Can #32317): its message then reads as the title. With neither, there is nothing to file;
    // with only a description, the model writes the title from it.
    if (!title.value.trim()) {
      if (!hasModel || !text.value.trim()) {
        titleNote.textContent = text.value.trim() ? "Give the bug a title." : "Give the bug a title, or describe it and ↻.";
        title.focus();
        return;
      }
      if (!(await writeTitle())) return;
    }
    const titleText = title.value.replace(/\s+/g, " ").trim();
    create.disabled = true;
    try {
      const posted = await postJson<PostMessageResponse>("/api/messages", {
        from: state.me,
        conversationId: where.id,
        text: text.value.trim() ? text.value : titleText,
        fileIds: await files.upload(),
        task: {
          type: "bug",
          assignees: who ? [who] : [],
          priority: priority.value,
          title: titleText,
          ...(title.dataset.generated && title.dataset.generated === title.value ? { titleBy: "model" } : {}),
        },
        ...(instructions.value.trim() ? { instructions: instructions.value.trim() } : {}),
      });
      // Where it went and how it was set up, that place's setup moved to the newest (the Hub keeps the newest 200).
      // Kept here at once too: the next form may open before the Hub's word on it arrives.
      const { [where.id]: _, ...rooms } = remembered?.rooms ?? {};
      const setup = { ...(who ? { assignee: who } : {}), priority: priority.value as BugPriority };
      const bugForm = { conversationId: where.id, ...(who ? { assignee: who } : {}), rooms: { ...rooms, [where.id]: setup } };
      const me = state.participants.find((p) => p.id === state.me);
      if (me) me.settings = { ...me.settings, bugForm };
      await postJson("/api/settings", { from: state.me, key: "bugForm", value: bugForm });
      const seq = posted.message.seq;
      created.set(seq, Date.now() + CREATED_MS);
      setTimeout(() => {
        created.delete(seq);
        refreshPane("bugs");
      }, CREATED_MS);
      show({ kind: "bug", seq }, place);
    } catch (error) {
      note.textContent = errorText(error);
      create.disabled = false;
    }
  });
  root.append(form);
  body.replaceChildren(root);
  text.value = draft;
  text.focus();
  return root;
  text.setSelectionRange(draft.length, draft.length);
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
  const head = h("span", "bug-label", text);
  if (hint) head.append(h("span", "bug-hint", ` · ${hint}`));
  label.append(head, control);
  return label;
}

registerExtension({
  id: "bugs",
  // After Inbox, Bookmarks and Search in the rail (Can #31860).
  order: 43,
  title: () => "Bugs",
  // Wherever the Hub has its task extension: a project's or room's bugs there, every bug elsewhere.
  applies: () => !!state.me && state.commands.some((command) => command.extension === "task"),
  rail: { icon: "bug", label: () => "Bugs", title: () => "Bugs: of the project or room on the left, or everywhere" },
  render: (body, view, place = "pane") => {
    const screen = screens[place];
    if (screen.kind === "bug") drawBug(body, screen.seq, place);
    else if (screen.kind === "new") {
      if (body.firstElementChild === forms.get(screen)) return;
      forms.set(screen, drawForm(body, view, place, screen.draft));
    }
    else drawList(body, view, place);
  },
  // From any message's ⋯ (Can #32103, #32109): a new bug about it, starting with its number and what is selected in
  // it, or a bug message's own page; either in a dialog over the conversation.
  messageAction: {
    icon: "bug",
    applies: () => !!state.me && state.commands.some((command) => command.extension === "task"),
    title: (message) => (message.task?.type === "bug" ? `Open bug #${message.seq}'s page` : "File a bug about this message"),
    run: (message, selected) => {
      screens.dialog = message.task?.type === "bug" ? { kind: "bug", seq: message.seq } : { kind: "new", draft: contextOf(message, selected) };
      if (message.task?.type === "bug" && !pages.has(message.seq)) pages.set(message.seq, { seq: message.seq, replies: [] });
      openPaneDialog("bugs", { kind: "conversation", id: message.conversationId });
      if (message.task?.type === "bug") void loadPage(message.seq);
    },
  },
  subject: (view) => projectOf(view)?.id ?? "everywhere",
});

