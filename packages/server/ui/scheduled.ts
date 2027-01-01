// Workspace extension "Scheduled work" (Ümit #33323 item 4: "every weekday at 2 am, @inkling runs the full test
// suite"): a conversation's scheduled tasks, each with when it runs, its agent, what to do, its next run and how its
// last runs went, and Edit, Pause or Resume, and Delete for its people. "New scheduled task…" sets one up: an agent of
// the conversation, what to do, the weekdays, the time and its time zone. At each time the Hub posts it there as a
// task from the person who set it up or last changed it (scheduled.ts). Opened from the Workspace menu and from ⋯.
import { SYSTEM_AGENT_ID, type Message, type ScheduledRun, type ScheduledTask, type ScheduledTaskResponse, type ScheduledWorkResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { refreshPane, registerExtension } from "./pane";
import { state } from "./state";

/** Monday first, as people read a week; 0 = Sunday, as the Hub counts. */
const WEEK: Array<[number, string]> = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [0, "Sun"],
];

/** Per conversation: its scheduled tasks, or why they could not be loaded (no entry: not asked yet). */
const lists = new Map<string, { items?: ScheduledTask[]; error?: string }>();
/** Per conversation, the latest load asked for: an answer to an earlier one is dropped. */
const loads = new Map<string, number>();
/** Per conversation, the load whose answer is shown: while it is not the latest asked for, one is on its way. */
const shown = new Map<string, number>();
/**
 * Per conversation, the form shown instead of the list: a new scheduled task, or the one with this id. Once drawn it is
 * kept (`root`), so what is typed in it survives the list being loaded again meanwhile (a run, another person's change).
 */
const forms = new Map<string, { id?: number; root?: HTMLElement }>();

async function load(conversationId: string): Promise<void> {
  const generation = (loads.get(conversationId) ?? 0) + 1;
  loads.set(conversationId, generation);
  let entry: { items?: ScheduledTask[]; error?: string };
  try {
    entry = { items: (await api<ScheduledWorkResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/scheduled`)).scheduled };
  } catch (error) {
    entry = { error: errorText(error) };
  }
  if (loads.get(conversationId) !== generation) return;
  shown.set(conversationId, generation);
  lists.set(conversationId, entry);
  refreshPane("scheduled");
}

/**
 * The Hub says a conversation's scheduled work changed: its list is loaded again if it was asked for, also while its
 * first load is on the way, whose answer may be from before the change (Codex #35127).
 */
export function scheduledChanged(conversationId: string): void {
  if (loads.has(conversationId)) void load(conversationId);
}

/**
 * A task changed (accepted, done, rejected…): a list showing it as one of its runs is loaded again, so its last run reads
 * as it is now (Codex #35127: a done run still showed open); so is a list while any load of it is on its way, whose
 * answer may have read the task before the change and lack it from the list shown now (Codex #35179: a run done just
 * after it was posted stayed "open").
 */
export function scheduledTaskChanged(message: Message): void {
  const asked = loads.get(message.conversationId);
  if (!message.task || asked === undefined) return;
  const items = lists.get(message.conversationId)?.items;
  if (asked !== shown.get(message.conversationId) || items?.some((item) => item.runs.some((run) => run.seq === message.seq))) void load(message.conversationId);
}

/**
 * Scheduled work is for the people of a DM, group, room or project, where the Tasks service runs (tasks need it): its
 * Workspace tab, and "Scheduled work…" in the conversation's ⋯ (convmenu.ts).
 */
export function scheduledApplies(conversationId: string): boolean {
  const conv = state.conversations.get(conversationId);
  return !!conv && conv.kind !== "all" && conv.members.includes(state.me) && state.commands.some((command) => command.extension === "task");
}

/** The agents of a conversation: who a scheduled task can be for. */
function agentsOf(conversationId: string): string[] {
  const conv = state.conversations.get(conversationId);
  return (conv?.members ?? []).filter((id) => id !== SYSTEM_AGENT_ID && !state.humans.includes(id));
}

function button(label: string, onClick: () => void, className = "link-btn"): HTMLButtonElement {
  const b = h("button", className, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/** A form field: its name above the control, which it names. */
function labelled(text: string, control: HTMLElement): HTMLLabelElement {
  const label = h("label", "bug-field");
  control.setAttribute("aria-label", text);
  label.append(h("span", "bug-label", text), control);
  return label;
}

/** "Mon 28 Dec, 02:00", in the scheduled task's own time zone (its "when" names the zone). */
function at(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(ms);
}

const STATE_WORDS: Record<string, string> = { open: "open", accepted: "accepted", done: "✓ done", rejected: "✕ rejected", withdrawn: "withdrawn" };
const SKIP_WORDS: Record<Exclude<ScheduledRun["outcome"], "posted">, string> = {
  open: "skipped: the last run was still open",
  missed: "skipped: Agent Hub was not running",
  left: "skipped: its agent is no longer here",
  archived: "skipped: the conversation is archived",
  limit: "skipped: the agent had all its own runs for 22 hours",
};

/** Its latest run, as a line: "Last run: ✓ done #123", or why it was skipped, and how many times in a row. */
function lastRun(item: ScheduledTask): HTMLElement | undefined {
  const [last] = item.runs;
  if (!last) return undefined;
  const line = h("div", "sched-meta");
  if (last.outcome === "posted") {
    line.append(`Last run ${at(last.dueAt, item.timeZone)}: ${STATE_WORDS[last.state ?? ""] ?? "deleted"} `);
    if (last.seq !== undefined) {
      const link = h("a", "sched-link", `#${last.seq}`);
      link.href = `#/m/${last.seq}`;
      line.append(link);
    }
    return line;
  }
  let row = 0;
  while (item.runs[row]?.outcome === last.outcome) row++;
  line.textContent = `Last run ${at(last.dueAt, item.timeZone)}: ${SKIP_WORDS[last.outcome]}${row > 1 ? ` (${row} in a row)` : ""}`;
  return line;
}

/** One scheduled task in the list, with its steps. */
function itemRow(conversationId: string, item: ScheduledTask): HTMLElement {
  const li = h("li", "sched-item");
  li.append(h("div", "sched-when", `${item.when} → @${item.assignee}`), h("div", "sched-text", item.text));
  // Paused by the Hub itself when its owner left: the meta line says so with "tasks from @owner".
  const next =
    item.pausedAt !== undefined
      ? `Paused${item.pausedBy && item.pausedBy !== SYSTEM_AGENT_ID ? ` by @${item.pausedBy}` : " (its owner left)"}`
      : `Next run ${at(item.nextAt ?? 0, item.timeZone)}`;
  li.append(h("div", "sched-meta", `${next} · ${item.owner === item.assignee ? `@${item.owner} set it up for itself` : `tasks from @${item.owner}`}`));
  const last = lastRun(item);
  if (last) li.append(last);
  const note = h("span", "bug-note");
  const step = (path: string, done: string) => async () => {
    note.textContent = "";
    try {
      await postJson<ScheduledTaskResponse>(`/api/scheduled/${item.id}${path}`, { from: state.me });
      note.textContent = done;
      await load(conversationId);
    } catch (error) {
      note.textContent = `Not done: ${errorText(error)}`;
    }
  };
  const actions = h("div", "sched-actions");
  actions.append(
    button("Edit", () => {
      forms.set(conversationId, { id: item.id });
      refreshPane("scheduled");
    }),
    item.pausedAt !== undefined ? button("Resume", step("/resume", "Resumed")) : button("Pause", step("/pause", "Paused")),
    button("Delete", () => {
      if (confirm(`Delete “${item.when} → @${item.assignee}”? Tasks it posted stay.`)) void step("/delete", "Deleted")();
    }),
    note
  );
  li.append(actions);
  return li;
}

function drawList(root: HTMLElement, conversationId: string, items: ScheduledTask[]): void {
  root.append(button("New scheduled task…", () => {
    forms.set(conversationId, {});
    refreshPane("scheduled");
  }, "bug-new sched-new"));
  if (items.length === 0) {
    root.append(h("p", "check-note", "Nothing scheduled here. A scheduled task is posted here at its time, as a task from you for one of the agents here: e.g. every weekday at 02:00, @inkling runs the full test suite."));
    return;
  }
  const list = h("ul", "sched-list");
  list.setAttribute("aria-label", "Scheduled tasks");
  list.append(...items.map((item) => itemRow(conversationId, item)));
  root.append(list, h("p", "check-foot", "At most one run a day; none while the last run's task is still open. Anyone here can pause or delete one; whoever changes or resumes it becomes its owner. An agent can set up work for itself."));
}

function drawForm(root: HTMLElement, conversationId: string, editing: ScheduledTask | undefined): void {
  const close = (): void => {
    forms.delete(conversationId);
    refreshPane("scheduled");
  };
  root.append(button("← Scheduled work", close, "link-btn bug-back"), h("h3", "bug-heading", editing ? "Change scheduled task" : "New scheduled task"));
  const agents = agentsOf(conversationId);
  if (agents.length === 0) {
    root.append(h("p", "bug-note", "There is no agent in this conversation to give it to."));
    return;
  }
  const form = h("form", "bug-form");
  const agent = h("select", "bug-select");
  for (const id of agents) {
    const option = h("option", undefined, `@${id}`);
    option.value = id;
    agent.append(option);
  }
  agent.value = editing && agents.includes(editing.assignee) ? editing.assignee : agents[0]!;
  const text = h("textarea", "bug-edit");
  text.rows = 4;
  text.value = editing?.text ?? "";
  text.placeholder = "Run the full test suite";
  // The weekdays, Monday first, with the two usual choices one tap away.
  const days = h("fieldset", "sched-days");
  days.append(h("legend", "bug-label", "Days"));
  const boxes = WEEK.map(([day, name]) => {
    const box = h("input");
    box.type = "checkbox";
    box.value = String(day);
    box.checked = editing ? editing.days.includes(day) : day >= 1 && day <= 5;
    const label = h("label", "sched-day");
    label.append(box, name);
    days.append(label);
    return box;
  });
  const choose = (wanted: (day: number) => boolean) => () => boxes.forEach((box) => (box.checked = wanted(Number(box.value))));
  days.append(button("Weekdays", choose((day) => day >= 1 && day <= 5)), button("Every day", choose(() => true)));
  const time = h("input");
  time.type = "time";
  time.required = true;
  time.value = editing?.time ?? "02:00";
  // Its time zone: this browser's unless it was set to another; the Hub's own may differ (Ümit in Istanbul, the Hub in Zurich).
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = h("select", "bug-select");
  const zones = new Set([editing?.timeZone ?? here, here, "UTC", ...Intl.supportedValuesOf("timeZone")]);
  for (const id of zones) {
    const option = h("option", undefined, id);
    option.value = id;
    zone.append(option);
  }
  zone.value = editing?.timeZone ?? here;
  const when = h("div", "sched-when-row");
  when.append(labelled("Time", time), labelled("Time zone", zone));
  const note = h("p", "bug-note");
  if (editing && editing.owner !== state.me) note.textContent = `Saving makes you its owner: its runs will be tasks from you, not from @${editing.owner === editing.assignee ? SYSTEM_AGENT_ID : editing.owner}.`;
  const save = h("button", "bug-new", editing ? "Save" : "Set up");
  save.type = "submit";
  const row = h("div", "bug-form-row");
  row.append(save, button("Cancel", close));
  form.append(labelled("Agent", agent), labelled("What to do", text), days, when, note, row);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const chosen = boxes.filter((box) => box.checked).map((box) => Number(box.value));
    if (chosen.length === 0) {
      note.textContent = "Choose at least one day.";
      return;
    }
    if (!text.value.trim()) {
      note.textContent = "Say what to do.";
      return;
    }
    save.disabled = true;
    const body = { from: state.me, conversationId, assignee: agent.value, text: text.value, days: chosen, time: time.value, timeZone: zone.value };
    void postJson<ScheduledTaskResponse>(editing ? `/api/scheduled/${editing.id}` : "/api/scheduled", body)
      .then(async () => {
        forms.delete(conversationId);
        await load(conversationId);
      })
      .catch((error) => {
        note.textContent = `Not saved: ${errorText(error)}`;
        save.disabled = false;
      });
  });
  root.append(form);
}

registerExtension({
  id: "scheduled",
  order: 6,
  title: () => "Scheduled work",
  applies: (view) => view.kind === "conversation" && scheduledApplies(view.id),
  render: (body, view) => {
    if (view.kind !== "conversation") return;
    const entry = lists.get(view.id);
    if (!entry) void load(view.id);
    const form = forms.get(view.id);
    if (form?.root) return void body.replaceChildren(form.root);
    const root = h("div", "scheduled pane-pad");
    if (form) {
      drawForm(root, view.id, entry?.items?.find((item) => item.id === form.id));
      form.root = root;
    } else if (entry?.items) drawList(root, view.id, entry.items);
    else root.append(h("p", "check-note", entry?.error ? `Could not load it: ${entry.error}` : "Loading…"));
    body.replaceChildren(root);
  },
});
