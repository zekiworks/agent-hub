// The sidebar: agents (a row is my DM with it), mentions, projects and group DMs, their filters and toggles.
import { RETIRED_AFTER_DAYS, type Conversation, type Participant } from "@agent-bus/protocol";
import { callButton, callMark } from "./calls";
import { askText } from "./dialogs";
import { dom } from "./dom";
import { postJson } from "./api";
import { agentDetail, errorText, nameList, relativeTime } from "./format";
import { holdText } from "./hosted";
import { h } from "./html";
import { presenceDot } from "./presence";
import { icon, setIcon } from "./icons";
import { renderLive } from "./live";
import { applyTitle, renderNotifyButton } from "./notify";
import { renderBackBadge } from "./phones";
import { navigate } from "./routing";
import { renderTabs } from "./tabs";
import {
  agents,
  browsableProjects,
  hasProjectColor,
  otherGroups,
  projectColor,
  sortedGroups,
  conversationAddress,
  conversationTitle,
  currentDirectAgent,
  dmWith,
  INCLUDE_OFFLINE_KEY,
  isCurrent,
  passesFilter,
  pinnedByMe,
  sortedConversations,
  sortedRooms,
  state,
  participantDisplayName,
  UNREAD_ONLY_KEY,
  MINIMAL_KEY,
  listedMembers,
  SHOW_RETIRED_KEY,
} from "./state";

/** How long an agent that went offline stays in the agent list (dimmed) when offline agents are hidden. */
const RECENTLY_SEEN_MS = 2 * 60_000;
const SIDEBAR_HIDDEN_KEY = "agent-bus.sidebar-hidden";

/**
 * Desktop navigation can yield the full window to the conversation; phones already show one screen at a time. The
 * button keeps the left-panel icon, its arrow pointing the way the navigation will go (Can #19670: the icon used to be
 * mirrored while hidden, which drew the Workspace's right-side panel instead).
 */
function setSidebarHidden(hidden: boolean): void {
  dom.app.classList.toggle("sidebar-hidden", hidden);
  setIcon(dom.sidebarBtn, hidden ? "panel-left-open" : "panel-left-close");
  dom.sidebarBtn.title = hidden ? "Show navigation" : "Hide navigation";
  dom.sidebarBtn.setAttribute("aria-label", dom.sidebarBtn.title);
  dom.sidebarBtn.setAttribute("aria-pressed", String(hidden));
}

setSidebarHidden(localStorage.getItem(SIDEBAR_HIDDEN_KEY) === "1");
dom.sidebarBtn.addEventListener("click", () => {
  const hidden = !dom.app.classList.contains("sidebar-hidden");
  localStorage.setItem(SIDEBAR_HIDDEN_KEY, hidden ? "1" : "0");
  setSidebarHidden(hidden);
});


/**
 * "zeki is working ···" under the messages, like Discord's typing line: the open conversation's agents that report
 * they are busy. Not for @all (some agent is always busy). The line keeps its height, so nothing jumps.
 */
function renderWorkingLine(): void {
  const view = state.view;
  const ids =
    view.kind === "draft"
      ? view.to
      : view.id === "all"
        ? []
        : (state.conversations.get(view.id)?.members ?? []);
  const busy = agents()
    .filter((a) => ids.includes(a.id) && a.online && a.status?.state === "busy")
    .map((a) => a.id);
  if (busy.length === 0) {
    dom.workingLine.replaceChildren();
    return;
  }
  const who = busy.length <= 3 ? nameList(busy.map(participantDisplayName)) : `${busy.length} agents`;
  const dots = h("span", "working-dots");
  dots.append(h("span"), h("span"), h("span"));
  dom.workingLine.replaceChildren(dots, h("span", "", ` ${who} ${busy.length === 1 ? "is" : "are"} working`));
}

export function renderSidebar(): void {
  renderBackBadge();
  renderTabs();
  renderUnreadToggle();
  renderMinimalToggle();
  renderOfflineToggle();
  renderConversationList();
  renderPeopleList();
  renderAgentList();
  renderLive();
  renderWorkingLine();
  renderNotifyButton();
  applyTitle();
}

function renderOfflineToggle(): void {
  dom.offlineBtn.classList.toggle("on", state.includeOffline);
  dom.offlineBtn.setAttribute("aria-pressed", String(state.includeOffline));
  dom.offlineBtn.title = state.includeOffline
    ? "Showing offline agents and their conversations — click to hide them"
    : "Also show offline agents and the conversations with them (a message to an offline agent waits until it is back)";
}

dom.offlineBtn.addEventListener("click", () => {
  state.includeOffline = !state.includeOffline;
  localStorage.setItem(INCLUDE_OFFLINE_KEY, state.includeOffline ? "1" : "0");
  renderSidebar();
});

// The name in Agent Hub's own dialog, not the browser's prompt(), which some phones' Home Screen apps lack (as for
// renaming an agent, dialogs.ts); a name that is not valid asks again with the reason (demo script review S2).
dom.newProjectBtn.addEventListener("click", async () => {
  const rule = "Lowercase letters, digits, - and _, at most 48.";
  let hint = rule;
  let typed = "";
  for (;;) {
    const raw = (await askText("New project", hint, typed, "Create"))?.trim().toLowerCase();
    if (!raw) return;
    if (/^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw)) {
      const existing = Array.from(state.conversations.values()).find((c) => c.kind === "project" && c.name === raw);
      navigate(existing ? { kind: "conversation", id: existing.id } : { kind: "draft", to: [], project: raw });
      return;
    }
    typed = raw;
    hint = `"${raw}" is not a project name. ${rule}`;
  }
});


dom.browseBtn.addEventListener("click", () => {
  state.browsing = !state.browsing;
  renderSidebar();
});

/**
 * Only unread, in the Tools menu: as a closed envelope above the list it was taken for the Inbox (Ümit #49554). On, the
 * list says in words what it leaves out (Ümit #19155: rooms with nothing unread vanished unnoticed).
 */
function renderUnreadToggle(): void {
  dom.unreadBtn.setAttribute("aria-checked", String(state.unreadOnly));
  dom.unreadBtn.textContent = `${state.unreadOnly ? "✓ " : ""}Only unread in the list`;
  dom.unreadBtn.title = "Leave out rooms, projects and groups with nothing new and nothing in your inbox";
  dom.unreadOn.hidden = !state.unreadOnly;
  dom.unreadOn.textContent = "Only unread is on: rooms, projects and groups with nothing new and nothing in your inbox are hidden · Show all";
}

function toggleUnreadOnly(): void {
  state.unreadOnly = !state.unreadOnly;
  localStorage.setItem(UNREAD_ONLY_KEY, state.unreadOnly ? "1" : "0");
  renderSidebar();
}
dom.unreadBtn.addEventListener("click", toggleUnreadOnly);
dom.unreadOn.addEventListener("click", toggleUnreadOnly);

/** Minimal (Can #31850): every entry its name only, without the second line (folder and host, members, time). */
function renderMinimalToggle(): void {
  dom.minimalBtn.classList.toggle("on", state.minimal);
  dom.minimalBtn.setAttribute("aria-pressed", String(state.minimal));
  setIcon(dom.minimalBtn, "leaf");
  dom.minimalBtn.setAttribute("aria-label", "Minimal");
  dom.minimalBtn.title = state.minimal
    ? "Minimal: names only — click to show folders, hosts, members and times again"
    : "Minimal: names only, without folders, hosts, members and times";
  document.querySelector(".sidebar")?.classList.toggle("side-minimal", state.minimal);
}

dom.minimalBtn.addEventListener("click", () => {
  state.minimal = !state.minimal;
  localStorage.setItem(MINIMAL_KEY, state.minimal ? "1" : "0");
  renderMinimalToggle();
});

function toggleFilter(agentId: string): void {
  if (!state.filter.delete(agentId)) state.filter.add(agentId);
  renderSidebar();
}

/** Small funnel icon for the agent filter toggle. */
function funnelIcon(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M2 3h12l-4.5 5.5V13l-3 1.5V8.5z");
  svg.append(path);
  return svg;
}

/** Unread messages for me directly (●●: they mention me, or a conversation of me and one other). */
function hasMention(conv: Conversation): boolean {
  return (state.urgent.get(conv.id) ?? 0) > 0;
}

/**
 * Mentions: conversations with unread ●● messages, newest first, whatever the filters (they are for me). A shortcut
 * on top: each also stays in its own list (Ümit #11394: #hilde-hub was only under Mentions, not in Rooms).
 */
function renderMentionList(): void {
  const mentions = Array.from(state.conversations.values())
    .filter(hasMention)
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  dom.mentionSection.hidden = mentions.length === 0;
  dom.mentionCount.textContent = mentions.length > 0 ? String(mentions.length) : "";
  dom.mentionList.replaceChildren(...mentions.map(conversationItem));
}

/** A DM's second line (Ümit #12323): with a person, whether they saw my last message or answered; else "DM". */
function dmStatus(conv: Conversation): string {
  const other = conv.members.find((id) => id !== state.me);
  if (!other || !state.humans.includes(other) || !conv.members.includes(state.me)) return "DM";
  if (conv.lastMessageFrom === other) return "Answered";
  if (conv.lastMessageFrom === state.me) return (conv.seen?.[other] ?? 0) >= conv.lastMessageAt ? "Seen ✓" : "Sent · not seen yet";
  return "DM";
}

function conversationItem(conv: Conversation): HTMLLIElement {
  const li = h("li");
  const button = h("button", "side-item conv-item");
  button.type = "button";
  if (isCurrent(conv.id)) button.classList.add("active");
  const title = h("span", "side-item-title", conversationTitle(conv));
  // Pinned (a tab): a small pin before the name, never over the unread count (Ümit #11840 screenshot).
  if (pinnedByMe(conv)) title.prepend(icon("pin", true));
  title.prepend(...callMark(conv.id));
  // Second line (Can #10855, codex-ui #10856): no room type or privacy, that is for the room's details. A named room or
  // project shows its address, so two similar names stay apart (#10623); then its topic, if it has one, and the members.
  const members = listedMembers(conv);
  const parts =
    conv.kind === "all"
      ? ["everyone"]
      : conv.kind === "dm"
        ? [dmStatus(conv)]
        : [
            ...(conv.kind === "project" && conv.title ? [conversationAddress(conv) ?? ""] : []),
            ...(conv.kind === "project" && conv.topic ? [conv.topic] : []),
            `${members.length} member${members.length === 1 ? "" : "s"}`,
          ];
  if (conv.kind !== "all" && !conv.members.includes(state.me)) parts.push("you're not in it");
  if (conv.archived) parts.push("archived");
  const meta = h("span", "side-item-detail", parts.join(" · "));
  if (hasProjectColor(conv)) {
    button.classList.add("conv-project");
    button.style.setProperty("--project-color", projectColor(conv));
  }
  if (conv.notify?.[state.me]) button.classList.add("conv-muted");
  const text = h("span", "side-item-text");
  // The time of the last message goes on the second line, at its end (Can #10852: in the first it hid the names);
  // there the description and member count give way to it.
  const second = h("span", "side-item-second");
  second.append(meta);
  const unread = state.unread.get(conv.id) ?? 0;
  if (unread === 0 && conv.lastMessageAt > 0) second.append(h("span", "side-item-time", relativeTime(conv.lastMessageAt)));
  text.append(title, second);
  button.append(text);
  if (unread > 0) {
    button.append(h("span", "badge", unread > 99 ? "99+" : String(unread)));
    if (hasMention(conv)) {
      const dots = h("span", "attention-dots");
      dots.append(h("span", "attention-dot"), h("span", "attention-dot"));
      dots.title = "For you directly: mentions you, or a conversation of just you and one other";
      button.append(dots);
    } else if ((state.attention.get(conv.id) ?? 0) > 0) {
      const dot = h("span", "attention-dot");
      dot.title = "In a conversation you are in";
      button.append(dot);
    }
  }
  // The whole name first: a long one is cut off in the list (Can #10852).
  button.title =
    conv.kind === "all"
      ? `#all: delivered to every agent seen in the last ${RETIRED_AFTER_DAYS} days`
      : `${conversationTitle(conv)}\nMembers: ${nameList(members.map(participantDisplayName))}`;
  button.addEventListener("click", () => navigate({ kind: "conversation", id: conv.id }));
  li.append(button);
  if (conv.kind === "project" || conv.kind === "group") li.append(entryMenuButton(conv));
  return li;
}

/** Pins (or unpins) `conv` for me: first in its section, on every device (kept on the bus). */
async function setPinned(conv: Conversation, pinned: boolean): Promise<void> {
  const others = (conv.pinnedBy ?? []).filter((id) => id !== state.me);
  state.conversations.set(conv.id, { ...conv, pinnedBy: pinned ? [...others, state.me] : others });
  renderSidebar();
  try {
    await postJson(`/api/conversations/${encodeURIComponent(conv.id)}/pin`, { from: state.me, pinned });
  } catch (error) {
    state.conversations.set(conv.id, conv);
    renderSidebar();
    alert(`Could not ${pinned ? "pin" : "unpin"} it: ${errorText(error)}`);
  }
}

async function setArchived(conv: Conversation, archived: boolean): Promise<void> {
  try {
    await postJson(`/api/conversations/${encodeURIComponent(conv.id)}/archive`, { from: state.me, archived });
  } catch (error) {
    alert(`Could not ${archived ? "archive" : "bring back"} it: ${errorText(error)}`);
  }
}

/** The open entry menu, if any (one at a time). */
let openEntryMenu: HTMLElement | undefined;

function closeEntryMenu(): void {
  openEntryMenu?.remove();
  openEntryMenu = undefined;
}

document.addEventListener("click", closeEntryMenu);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeEntryMenu();
});

/** ⋯ on a project, room or group in the sidebar (Can, 15 Nov): Pin/Unpin, and for its members Rename (projects and
 * rooms; Ümit #10496) and Archive. */
function entryMenuButton(conv: Conversation): HTMLButtonElement {
  const btn = h("button", "entry-btn", "⋯");
  btn.type = "button";
  btn.title = conv.kind === "project" ? `Pin, rename or archive ${conversationTitle(conv)}` : `Pin or archive ${conversationTitle(conv)}`;
  btn.setAttribute("aria-label", btn.title);
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    const wasOpen = openEntryMenu?.dataset.conv === conv.id;
    closeEntryMenu();
    if (wasOpen) return;
    const menu = h("div", "entry-menu");
    menu.dataset.conv = conv.id;
    // Clicks inside the menu (the rename field) must not close it.
    menu.addEventListener("click", (e) => e.stopPropagation());
    const item = (label: string, run: () => void, disabledWhy?: string) => {
      const b = h("button", "entry-menu-item", label);
      b.type = "button";
      if (disabledWhy) {
        b.disabled = true;
        b.title = disabledWhy;
      }
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        run();
      });
      menu.append(b);
    };
    const member = conv.members.includes(state.me);
    const pinned = pinnedByMe(conv);
    // The same set as the tabs above the conversation (Can #11480): pinned ones also sort first here.
    item(pinned ? "Unpin tab" : "Pin as tab", () => {
      closeEntryMenu();
      void setPinned(conv, !pinned);
    });
    if (conv.kind === "project") {
      const what = conv.room ? "room" : "project";
      item(member ? `Rename ${what}…` : `Rename ${what} (members only)`, () => renameIn(menu, conv), member ? undefined : `Only members of ${conversationTitle(conv)} rename it`);
    }
    if (member) {
      item(conv.archived ? "Bring back (unarchive)" : "Archive", () => {
        closeEntryMenu();
        void setArchived(conv, !conv.archived);
      });
    }
    const r = btn.getBoundingClientRect();
    menu.style.top = `${Math.round(r.bottom + 4)}px`;
    menu.style.left = `${Math.round(Math.max(8, Math.min(r.right - 220, innerWidth - 228)))}px`;
    document.body.append(menu);
    openEntryMenu = menu;
  });
  return btn;
}

/**
 * The menu becomes a rename form: the current name filled in, Save or Cancel; Enter saves, Esc cancels. Renaming
 * changes the name people read, never the address (#10623): links and agents keep working.
 */
function renameIn(menu: HTMLElement, conv: Conversation): void {
  const address = conversationAddress(conv) ?? "";
  const form = h("form", "entry-rename");
  const label = h("label", "entry-rename-label", conv.room ? "Room name" : "Project name");
  const input = h("input");
  input.type = "text";
  input.maxLength = 80;
  // The raw title, without the "#" rooms wear elsewhere: that is what gets saved (#35340).
  const current = conv.title || conversationTitle(conv);
  input.value = current;
  input.autocomplete = "off";
  label.append(input);
  const hint = h("p", "entry-rename-hint", `Address stays ${address}`);
  const error = h("p", "entry-rename-error");
  error.hidden = true;
  error.setAttribute("role", "alert");
  const save = h("button", "btn btn-primary", "Save");
  save.type = "submit";
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", closeEntryMenu);
  const row = h("div", "entry-rename-actions");
  row.append(cancel, save);
  form.append(label, hint, error, row);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = input.value.replace(/\s+/g, " ").trim();
    if (title === current) return closeEntryMenu();
    // Typing the address itself (or nothing) gives the address back as the name.
    const titleToSave = title === address || title === "" ? "" : title;
    save.disabled = true;
    try {
      await postJson(`/api/conversations/${encodeURIComponent(conv.id)}/project`, { from: state.me, title: titleToSave });
      closeEntryMenu();
    } catch (err) {
      error.textContent = errorText(err);
      error.hidden = false;
      save.disabled = false;
      input.focus();
    }
  });
  menu.replaceChildren(form);
  menu.classList.add("entry-menu-form");
  input.focus();
  input.select();
}

/** The open draft of a new project or group DM ("new — not sent yet"); a draft DM with an agent is its Agents row. */
function draftItem(): HTMLLIElement | undefined {
  const view = state.view;
  if (view.kind !== "draft" || (view.project === undefined && view.to.length < 2)) return undefined;
  const li = h("li");
  const button = h("button", "side-item conv-item active");
  button.type = "button";
  const text = h("span", "side-item-text");
  text.append(
    h("span", "side-item-title", view.project !== undefined ? `@@${view.project}` : nameList(view.to)),
    h("span", "side-item-detail", "new — not sent yet")
  );
  button.append(text);
  li.append(button);
  return li;
}

/**
 * People (Ümit #12286): a row for each other person, standing for my DM with them as an agent's row does; it opens the
 * DM, or starts one when there is none yet. DMs with people are no longer listed under Groups. 📞 at its end calls them
 * (Can #40083).
 */
function renderPeopleList(): void {
  const others = state.humans.filter((id) => id !== state.me);
  dom.peopleSection.hidden = !state.me || others.length === 0;
  dom.peopleList.replaceChildren(
    ...others.map((id) => {
      const dm = dmWith(id);
      if (dm) {
        const row = conversationItem(dm);
        row.classList.add("person-row");
        row.querySelector(".conv-item")!.prepend(presenceDot(id));
        row.append(callButton(id));
        return row;
      }
      const li = h("li", "person-row");
      const button = h("button", "side-item conv-item");
      button.type = "button";
      const view = state.view;
      if (view.kind === "draft" && view.project === undefined && view.to.length === 1 && view.to[0] === id) button.classList.add("active");
      const text = h("span", "side-item-text");
      text.append(h("span", "side-item-title", id), h("span", "side-item-detail", "no messages yet"));
      button.append(presenceDot(id), text);
      button.title = `Write to ${id} (a DM only the two of you see)`;
      button.addEventListener("click", () => navigate({ kind: "draft", to: [id] }));
      li.append(button, callButton(id));
      return li;
    })
  );
}

let otherRoomsOpen = false;
dom.otherRoomsBtn.addEventListener("click", () => {
  otherRoomsOpen = !otherRoomsOpen;
  renderSidebar();
});

function renderConversationList(): void {
  renderMentionList();
  const rooms = sortedRooms().filter(passesFilter);
  dom.roomList.replaceChildren(...rooms.map(conversationItem));
  // Rooms I am not in (open or discoverable ones, and my archived ones), folded like Other projects.
  const otherRooms = browsableProjects(true);
  dom.otherRoomsBtn.hidden = otherRooms.length === 0;
  dom.otherRoomsBtn.textContent = `${otherRoomsOpen ? "▾" : "▸"} Other rooms (${otherRooms.length})`;
  dom.otherRoomsList.hidden = !otherRoomsOpen || otherRooms.length === 0;
  dom.otherRoomsList.replaceChildren(...(otherRoomsOpen ? otherRooms.map(conversationItem) : []));
  const conversations = sortedConversations();
  const shown = conversations.filter(passesFilter);
  renderFilterNote(conversations.filter((c) => !passesFilter(c)));
  const items = shown.map(conversationItem);
  const draft = draftItem();
  if (draft && state.view.kind === "draft" && state.view.project !== undefined) items.splice(1, 0, draft);
  if (state.unreadOnly && shown.every((c) => isCurrent(c.id))) {
    items.push(h("li", "side-empty", "No unread conversations."));
  } else if (!state.unreadOnly && state.filter.size > 0 && shown.every((c) => c.kind === "all")) {
    items.push(h("li", "side-empty", `No conversations with ${nameList([...state.filter])} yet.`));
  }
  dom.conversationList.replaceChildren(...items);
  const browsable = browsableProjects();
  dom.browseBtn.hidden = browsable.length === 0;
  dom.browseBtn.textContent = `${state.browsing ? "▾" : "▸"} Other projects (${browsable.length})`;
  dom.browseList.hidden = !state.browsing || browsable.length === 0;
  dom.browseList.replaceChildren(...(state.browsing ? browsable.map(conversationItem) : []));

  const groups = sortedGroups().filter(passesFilter);
  const groupItems = groups.map(conversationItem);
  if (draft && state.view.kind === "draft" && state.view.project === undefined) groupItems.unshift(draft);
  dom.groupList.replaceChildren(...(groupItems.length > 0 ? groupItems : [h("li", "side-empty", "No group conversations.")]));
  // Three folds, each with its own count (Can, 16 Nov), one open at a time.
  const folds = otherGroups();
  const parts: HTMLElement[] = [];
  for (const [key, label, title] of [
    ["agentGroups", "Agents' groups", "Group DMs of agents only; you read them as a universal reader"],
    ["agentDms", "Agents' DMs", "DMs between two agents; you read them as a universal reader"],
    ["archived", "Archived", "Archived group DMs and DMs: yours, and agents' ones"],
  ] as const) {
    const list = folds[key];
    if (list.length === 0) continue;
    const open = state.otherGroupsOpen === key;
    const btn = h("button", "link-btn browse-btn", `${open ? "▾" : "▸"} ${label} (${list.length})`);
    btn.type = "button";
    btn.title = title;
    btn.addEventListener("click", () => {
      state.otherGroupsOpen = open ? "" : key;
      renderSidebar();
    });
    parts.push(btn);
    if (open) {
      const ul = h("ul", "side-list");
      ul.append(...list.map(conversationItem));
      parts.push(ul);
    }
  }
  dom.groupFolds.replaceChildren(...parts);
}

/** "with @a, @b · clear", plus how many unread messages the filter hides. */
function renderFilterNote(hidden: Conversation[]): void {
  if (state.filter.size === 0) {
    dom.convFilter.hidden = true;
    return;
  }
  const hiddenUnread = hidden.reduce((n, c) => n + (state.unread.get(c.id) ?? 0), 0);
  const hiddenForMe = hidden.some((c) => (state.attention.get(c.id) ?? 0) > 0);
  const clear = h("button", "link-btn", "clear");
  clear.type = "button";
  clear.addEventListener("click", () => {
    state.filter.clear();
    renderSidebar();
  });
  const parts: Array<string | HTMLElement> = [`with ${nameList([...state.filter])} · `, clear];
  if (hiddenUnread > 0) {
    const note = h("span", hiddenForMe ? "filter-hidden filter-hidden-me" : "filter-hidden", ` · ${hiddenUnread} unread hidden`);
    parts.push(note);
  }
  dom.convFilter.replaceChildren(...parts);
  dom.convFilter.hidden = false;
}

/**
 * A section's fold: its title is the one control, white on purple like the Workspace tab, a click hides or shows the
 * list under it (Can #20167: the "hide ▴" / "show ▾" pill beside it went).
 */
function renderFold(section: HTMLElement, toggle: HTMLButtonElement, label: string, folded: boolean): void {
  section.classList.toggle("folded", folded);
  toggle.replaceChildren(h("span", "side-title", label));
  toggle.setAttribute("aria-expanded", folded ? "false" : "true");
  toggle.title = folded ? `Show the ${label.toLowerCase()}` : `Hide the ${label.toLowerCase()}`;
}

/** The Agents section folded (Can, 15 Nov), per browser. Unread DMs from agents still show under Mentions. */
const AGENTS_FOLDED_KEY = "agent-bus.agentsFolded";
let agentsFolded = localStorage.getItem(AGENTS_FOLDED_KEY) === "1";
const agentsSection = dom.agentsToggle.closest("section") as HTMLElement;

function setAgentsFolded(folded: boolean): void {
  agentsFolded = folded;
  localStorage.setItem(AGENTS_FOLDED_KEY, folded ? "1" : "0");
  renderAgentList();
}
dom.agentsToggle.addEventListener("click", () => setAgentsFolded(!agentsFolded));

// Projects and Groups fold too (codex-ui #11405: Rooms first and roomy, the rest out of the way when not in use),
// remembered per browser like Agents; People as well (Ümit #19178), and Rooms and Mentions (Ümit #36478: a tap on
// their title did nothing, as on Agents it folds). Folded, a section keeps its heading, its count and its + button.
for (const [section, toggle, label] of [
  [dom.peopleSection, dom.peopleToggle, "People"],
  [dom.roomsSection, dom.roomsToggle, "Rooms"],
  [dom.mentionSection, dom.mentionsToggle, "Mentions"],
  [dom.projectsSection, dom.projectsToggle, "Projects"],
  [dom.groupsSection, dom.groupsToggle, "Groups"],
] as const) {
  const key = `agent-bus.folded.${label.toLowerCase()}`;
  const apply = (folded: boolean): void => {
    localStorage.setItem(key, folded ? "1" : "0");
    renderFold(section, toggle, label, folded);
  };
  renderFold(section, toggle, label, localStorage.getItem(key) === "1");
  toggle.addEventListener("click", () => apply(!section.classList.contains("folded")));
}

function renderAgentList(): void {
  renderFold(agentsSection, dom.agentsToggle, "Agents", agentsFolded);
  dom.agentList.hidden = agentsFolded;
  dom.offlineBtn.hidden = agentsFolded;
  const all = agents();
  // Agents seen in the last two minutes stay listed (dimmed while offline): an agent that keeps reconnecting would
  // otherwise blink in and out and shift every row below it.
  const recent = Date.now() - RECENTLY_SEEN_MS;
  const list = state.includeOffline ? all : all.filter((a) => a.online || a.lastSeenAt > recent || a.id === currentDirectAgent());
  // Agents not seen for RETIRED_AFTER_DAYS (Can #26164, #26173) get no messages; with offline agents shown, they are
  // folded under them like Other projects, out of the count.
  const retired = state.includeOffline ? agents(true).filter((a) => a.retired) : [];
  const shownRetired = state.showRetired ? retired : [];
  // The built-in system agent has no host: counting it made one-machine Hubs show every host (launch demos, 26 Nov).
  const hosts = new Set([...list, ...shownRetired].filter((a) => a.harness !== "system").map((a) => a.host ?? ""));
  const showHost = hosts.size > 1;
  const active = currentDirectAgent();
  // The built-in system agent is not one of the person's agents (film 1, Ümit #32806: with Tasks on it is online, and
  // "2/5 online" said two agents were up while only Qwen was): out of the count, and listed after the others.
  const counted = all.filter((a) => a.harness !== "system");
  const online = counted.filter((a) => a.online).length;
  dom.agentCount.textContent = counted.length > 0 ? `${online}/${counted.length} online` : "";
  const retiredRow: HTMLElement[] = [];
  if (retired.length > 0) {
    const btn = h("button", "link-btn browse-btn", `${state.showRetired ? "▾" : "▸"} Not seen for ${RETIRED_AFTER_DAYS} days (${retired.length})`);
    btn.type = "button";
    btn.title = state.showRetired
      ? `Hide the agents not seen for ${RETIRED_AFTER_DAYS} days`
      : `Show the agents not seen for ${RETIRED_AFTER_DAYS} days: they get no messages (nothing is held for them) until they connect again`;
    btn.setAttribute("aria-expanded", String(state.showRetired));
    btn.addEventListener("click", () => {
      state.showRetired = !state.showRetired;
      localStorage.setItem(SHOW_RETIRED_KEY, state.showRetired ? "1" : "0");
      renderSidebar();
    });
    const row = h("li", "retired-row");
    row.append(btn);
    retiredRow.push(row);
  }
  const empty = list.length === 0 ? [h("li", "side-empty", agents(true).length === 0 ? "No agents have joined yet." : "No agents online.")] : [];
  // Pinned ones first, as pinned rooms (Can #32310): an agent is pinned through my DM with it, which is also its tab.
  const pinnedAgent = (id: string): boolean => {
    const dm = dmWith(id);
    return !!dm && pinnedByMe(dm);
  };
  const system = (a: Participant): boolean => a.harness === "system";
  const mine = list.filter((a) => !system(a));
  const ordered = [...mine.filter((a) => pinnedAgent(a.id)), ...mine.filter((a) => !pinnedAgent(a.id)), ...list.filter(system)];
  const rows: HTMLElement[] = [...ordered, ...shownRetired].map((agent) => {
    const li = h("li", "agent-row");
    const button = h("button", "side-item agent-item");
    button.type = "button";
    if (agent.id === active) button.classList.add("active");
    if (!agent.online) button.classList.add("offline");
    // Busy is an orange dot, not a "busy 14 min" line: a line that comes and goes made the column jump. The duration
    // is on the agent's page.
    const busy = agent.online && agent.status?.state === "busy";
    // Online without a status (Hermes reports none yet): a green ring, not the full green of "idle" (Can, 15 Nov).
    const unknown = agent.online && (!agent.status || ["paused", "interrupted", "terminal"].includes(agent.status.hold ?? ""));
    const dot = h("span", `dot ${busy ? "dot-busy" : unknown ? "dot-unknown" : agent.online ? "dot-on" : "dot-off"}`);
    const text = h("span", "side-item-text");
    const displayName = agent.settings.displayName || agent.id;
    const name = h("span", "side-item-title", displayName);
    if (agent.connections > 1 && agent.online) name.append(h("span", "conn-count", ` ×${agent.connections}`));
    if (agent.connectionError) {
      const err = h("span", "agent-err", "ERR");
      err.title = agent.connectionError;
      name.append(" ", err);
    }
    text.append(name);
    // One that runs in Agent Hub and waits for its person, or is paused, says so first (hosted.ts).
    const detail = [holdText(agent), agentDetail(agent, showHost)].filter(Boolean).join(" · ");
    if (detail) text.append(h("span", "side-item-detail", detail));
    button.append(dot, text);
    // The row stands for my DM with it: its unread count shows here.
    const dm = dmWith(agent.id);
    const unread = dm ? (state.unread.get(dm.id) ?? 0) : 0;
    if (unread > 0) button.append(h("span", "badge", unread > 99 ? "99+" : String(unread)));
    const tip = [
      displayName === agent.id ? `@${agent.id}` : `${displayName}\naddress: @${agent.id}`,
      agent.harness ? `harness: ${agent.harness}` : "",
      agent.path ? `path: ${agent.path}` : "",
      agent.host ? `host: ${agent.host}` : "",
      agent.connectionError ?? "",
      agent.online
        ? `${busy ? "busy" : unknown ? "busy or idle: not reported by its harness" : "idle"}, online (${agent.connections} connection${agent.connections === 1 ? "" : "s"})`
        : `last seen ${relativeTime(agent.lastSeenAt)}`,
      "Open its page for what it is doing now.",
    ];
    button.title = tip.filter(Boolean).join("\n");
    button.addEventListener("click", () => navigate(dm ? { kind: "conversation", id: dm.id } : { kind: "draft", to: [agent.id] }));
    const filtering = state.filter.has(agent.id);
    const filter = h("button", `agent-filter${filtering ? " on" : ""}`);
    filter.type = "button";
    filter.title = filtering
      ? `Showing only conversations with ${agent.id} — click to remove`
      : `Show only conversations with ${agent.id}`;
    filter.setAttribute("aria-pressed", String(filtering));
    filter.append(funnelIcon());
    filter.addEventListener("click", () => toggleFilter(agent.id));
    li.append(button);
    // The pin itself, pressed to pin it as a tab and again to unpin (Can #32310, #32325: no ⋯, the icon); an agent I
    // have never written to has no DM to pin yet. Before the filter, so each kind keeps its column: every filter at the
    // row's end, every pin just left of it (Can #32326).
    if (dm) {
      const pinned = pinnedByMe(dm);
      const pin = h("button", `agent-pin${pinned ? " on" : ""}`);
      pin.type = "button";
      pin.title = pinned ? `Unpin ${displayName}'s tab` : `Pin ${displayName} as a tab`;
      pin.setAttribute("aria-label", pin.title);
      pin.setAttribute("aria-pressed", String(pinned));
      pin.append(icon("pin", pinned));
      pin.addEventListener("click", () => void setPinned(dm, !pinned));
      li.append(pin);
    }
    li.append(filter);
    return li;
  });
  rows.splice(list.length, 0, ...empty, ...retiredRow);
  dom.agentList.replaceChildren(...rows);
}
