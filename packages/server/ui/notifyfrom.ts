// Settings → "Who may notify me" (Can #38941): for @system and each person and agent, whether their messages alert me
// (Quiet, Mentions only, For me, Threads I follow; #38948). Kept on the Hub, so it counts on all my devices, and only my own pages ever get it; the
// rule itself is the protocol's mayAlert. Each choice is saved at once, one sender per request.
import { senderLevel, SYSTEM_AGENT_ID, type NotifyFromChoices, type NotifyFromResponse, type SenderLevel } from "@agent-bus/protocol";
import { postJson } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { participantDisplayName, state } from "./state";

const LEVELS: ReadonlyArray<[SenderLevel, string]> = [
  ["quiet", "Quiet"],
  ["mentions", "Mentions only"],
  ["for-me", "For me"],
  ["following", "Threads I follow"],
];
/** More senders than this get a box to find one. */
const FILTER_ABOVE = 8;

/** Chosen here and not saved yet: shown rather than what the Hub last said. */
const saving = new Map<string, SenderLevel>();
/** Each sender's radios in the section as last drawn. */
let radios = new Map<string, HTMLInputElement[]>();

const labelOf = (id: string): string => {
  const name = participantDisplayName(id);
  return name === id ? `@${id}` : `${name} (@${id})`;
};

function show(sender: string): void {
  const level = saving.get(sender) ?? senderLevel(state.notifyFrom.levels, sender);
  for (const radio of radios.get(sender) ?? []) radio.checked = radio.value === level;
}

/**
 * My levels as the Hub gave them: with the state, in a "notifyFrom" frame (this page or another of mine changed one), or
 * in answer to a change here. They may come in any order: older ones than those shown are dropped.
 */
export function notifyFromChanged(notifyFrom: NotifyFromChoices): void {
  if (notifyFrom.rev < state.notifyFrom.rev) return;
  state.notifyFrom = notifyFrom;
  for (const sender of radios.keys()) show(sender);
}

/** Saves `level` for `sender`; chosen again meanwhile (the arrow keys pass over what lies between), the last one after it. */
async function save(sender: string, level: SenderLevel, note: HTMLElement): Promise<void> {
  const running = saving.has(sender);
  saving.set(sender, level);
  if (running) return;
  const say = (text: string, failed: boolean): void => {
    note.textContent = text;
    note.classList.toggle("notify-from-failed", failed);
  };
  const nameOf = (value: SenderLevel) => LEVELS.find(([l]) => l === value)![1];
  try {
    for (let next: SenderLevel | undefined = level; next !== undefined; ) {
      const now: SenderLevel = next;
      const res = await postJson<NotifyFromResponse>("/api/settings", { from: state.me, key: "notifyFrom", value: { sender, level: now } });
      notifyFromChanged(res.notifyFrom);
      const wanted = saving.get(sender);
      next = wanted === now ? undefined : wanted;
      if (next !== undefined) continue;
      // Not what was chosen here when another of my pages chose after it.
      const is = senderLevel(state.notifyFrom.levels, sender);
      say(`${is === now ? "Saved" : "Changed on another page"}: ${labelOf(sender)} is on ${nameOf(is)}.`, false);
    }
  } catch (error) {
    say(`Not saved: ${errorText(error)}. ${labelOf(sender)} stays on ${nameOf(senderLevel(state.notifyFrom.levels, sender))}.`, true);
  } finally {
    saving.delete(sender);
    show(sender);
  }
}

/** @system, then people, then agents, by name. A retired or removed one only while it has a level, to undo it. */
function senders(): string[] {
  const people = new Set(state.humans);
  const rank = (id: string) => (id === SYSTEM_AGENT_ID ? 0 : people.has(id) ? 1 : 2);
  const ids = new Set([SYSTEM_AGENT_ID, ...state.participants.filter((p) => !p.retired).map((p) => p.id), ...Object.keys(state.notifyFrom.levels)]);
  ids.delete(state.me);
  return [...ids].sort((a, b) => rank(a) - rank(b) || participantDisplayName(a).localeCompare(participantDisplayName(b)));
}

export function notifyFromSetting(): HTMLElement | string {
  if (!state.me) return "";
  const note = h("p", "dialog-hint notify-from-note", "");
  note.setAttribute("role", "status");
  radios = new Map();
  const rows = senders().map((sender) => {
    const row = h("div", "notify-from-row");
    row.dataset.sender = sender;
    const group = h("div", "segmented");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", `Notifications from ${labelOf(sender)}`);
    const inputs = LEVELS.map(([level, label]) => {
      const radio = h("input");
      radio.type = "radio";
      radio.name = `notify-from-${sender}`;
      radio.value = level;
      radio.addEventListener("change", () => void save(sender, level, note));
      const option = h("label", "segmented-option");
      option.append(radio, h("span", "", label));
      group.append(option);
      return radio;
    });
    radios.set(sender, inputs);
    show(sender);
    const name = h("span", "notify-from-name", labelOf(sender));
    name.title = labelOf(sender);
    row.append(name, group);
    return row;
  });
  const list = h("div", "notify-from-list");
  const nobody = h("p", "dialog-hint notify-from-nobody", "Nobody by that name.");
  nobody.hidden = true;
  list.append(...rows, nobody);
  const filter = h("input", "threads-filter notify-from-filter");
  filter.type = "search";
  filter.autocomplete = "off";
  filter.placeholder = "Find a person or agent";
  filter.setAttribute("aria-label", "Find a person or agent in Who may notify me");
  filter.addEventListener("input", () => {
    const q = filter.value.trim().toLowerCase();
    for (const row of rows) row.hidden = !labelOf(row.dataset.sender!).toLowerCase().includes(q);
    nobody.hidden = rows.some((row) => !row.hidden);
  });
  const key = h("ul", "notify-from-key");
  for (const [level, meaning] of [
    ["Quiet", "nothing, except an approval that waits for you and a reminder you set yourself."],
    ["Mentions only", `only messages that name you (@${state.me}), and tasks and approvals for you.`],
    ["For me (the default)", "direct messages, messages that name you, replies to you, and tasks for you."],
    ["Threads I follow", "the same, and every message in a thread you wrote in and in its sub-threads."],
  ] as const) {
    const item = h("li");
    item.append(h("strong", "", level), `: ${meaning}`);
    key.append(item);
  }
  const section = h("div", "notify-from");
  section.append(
    h("h3", "", "Who may notify me"),
    h("p", "dialog-hint", "For phone and desktop notifications and the banners on this website, on all your devices."),
    key,
    h("p", "dialog-hint", "Messages that do not notify you still count as unread, and your Inbox stays as it is. A room you muted stays muted."),
    ...(rows.length > FILTER_ABOVE ? [filter] : []),
    list,
    note
  );
  return section;
}

/** Brings `sender`'s row into view, its choice focused (a DM's ⋯ → Who may notify me…). */
export function showNotifyFrom(sender: string): void {
  const chosen = radios.get(sender)?.find((radio) => radio.checked);
  chosen?.closest(".notify-from")?.scrollIntoView({ block: "start" });
  chosen?.focus();
}
