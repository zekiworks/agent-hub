// The menu behind a conversation's name (Can #11463): its tab (pin, move; Can #11480) for every conversation, and for a
// group DM or project also members and adding people, my notifications there, leaving, turning a group DM into a
// project, a project's topic, visibility and name, archiving (POST /api/conversations/:id/…).
import { AGENT_VOICES, agentVoice, shownSender, type AgentVoice, type Conversation, type ConversationResponse, type NotifyLevel, type Participant, type ProjectVisibility, type ReviewModel, type ReviewSettings, type ReviewSettingsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { askText, closeWindowButton } from "./dialogs";
import { launcherItems } from "./agentpages";
import { dom, PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { loadState } from "./loading";
import { renderAll, renderMessages } from "./render";
import { forgetReviewLabels } from "./reviewlabels";
import { navigate } from "./routing";
import { renderSidebar } from "./sidebar";
import { speech } from "./speak";
import { openSettings } from "./settings";
import { conversationAddress, conversationTitle, participantDisplayName, state } from "./state";
import { isTab, setTab } from "./tabs";
import { makeOwnThread, newThread, renameThread, showThreads } from "./threadlist";
import { KINDS, openFiles } from "./files";
import { openThread, threadsOn } from "./threads";
import { moveThread, offerMoveThread } from "./movethread";
import { contributedItems, openPane } from "./pane";
import { scheduledApplies } from "./scheduled";

const NOTIFY: Array<[NotifyLevel, string]> = [
  ["all", "All messages"],
  ["mentions", "Only when I'm @mentioned"],
  ["none", "None"],
];
const VISIBILITY: Array<[ProjectVisibility, string]> = [
  ["open", "Open: anyone can find, read and join it"],
  ["discoverable", "Discoverable: its name and topic show under Other projects; a member adds people"],
  ["private", "Private: only members know it exists"],
];

function current(): Conversation | undefined {
  return state.view.kind === "conversation" ? state.conversations.get(state.view.id) : undefined;
}

/** The one agent in a direct conversation; renaming is a UI label, never a new participant/address. */
function directAgent(conv: Conversation): Participant | undefined {
  if (conv.kind !== "dm") return undefined;
  const others = conv.members.filter((id) => id !== state.me);
  if (others.length !== 1) return undefined;
  return state.participants.find((participant) => participant.id === others[0] && participant.kind === "agent");
}

/** A participant as the lists show it: a renamed agent as "Trainer (@ml-train)", anyone else by id. */
function memberLabel(id: string): string {
  const name = participantDisplayName(id);
  return name === id ? id : `${name} (@${id})`;
}

async function renameAgent(agent: Participant): Promise<void> {
  const value = await askText(
    `Rename @${agent.id}`,
    "The name Agent Hub shows for it; its address stays the same. Leave blank to show the address.",
    agent.settings.displayName ?? ""
  );
  if (value === null) return;
  try {
    await postJson(`/api/participants/${encodeURIComponent(agent.id)}/display-name`, { value });
    await loadState();
    renderSidebar();
    renderAll();
  } catch (error) {
    alert(errorText(error));
  }
}

/** The voice the agent's messages are read aloud in, for everyone, heard before it is chosen (Ümit #42770). */
function chooseVoice(agent: Participant): void {
  const dialog = h("dialog", "dialog ask-dialog");
  const select = h("select");
  for (const voice of AGENT_VOICES) {
    const [kind, step] = voice.split("-");
    const option = h("option", "", `${kind === "male" ? "Male" : "Female"} ${step}${step === "1" ? " (lowest)" : step === "4" ? " (highest)" : ""}`);
    option.value = voice;
    select.append(option);
  }
  select.value = agentVoice(agent.id, agent.settings.voice);
  const label = h("label", "", `Everyone hears @${agent.id} in this voice, in calls and when a message is read aloud.`);
  label.append(select);
  const note = h("p", "bug-note");
  const audio = new Audio();
  let heard: string | undefined;
  const release = (): void => {
    audio.pause();
    if (heard) URL.revokeObjectURL(heard);
    heard = undefined;
  };
  const listen = h("button", "btn", "Listen");
  listen.type = "button";
  listen.addEventListener("click", async () => {
    listen.disabled = true;
    note.textContent = "";
    try {
      const url = await speech(`Hello, I am ${participantDisplayName(agent.id)}. The build is green.`, select.value as AgentVoice);
      release();
      heard = url;
      if (!dialog.open) return release();
      audio.src = url;
      await audio.play();
    } catch (error) {
      note.textContent = errorText(error);
    }
    listen.disabled = false;
  });
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => dialog.close());
  const save = h("button", "btn btn-primary", "Save");
  save.type = "button";
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await postJson(`/api/participants/${encodeURIComponent(agent.id)}/voice`, { value: select.value });
      dialog.close();
    } catch (error) {
      note.textContent = errorText(error);
      save.disabled = false;
    }
  });
  const actions = h("div", "dialog-actions");
  actions.append(cancel, listen, save);
  dialog.append(h("h2", "", `Voice of @${agent.id}`), label, note, actions);
  dialog.addEventListener("close", () => {
    release();
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
}

/**
 * Does `action`; the dialog is drawn again after it. `consumed` names the fields this action used up (they start
 * empty or from the new state); every other field keeps what was typed in it (Can #12939: removing a member wiped
 * the room name being typed). True when it was saved.
 */
async function act(conv: Conversation, action: string, body: Record<string, unknown>, consumed: string[] = []): Promise<boolean> {
  const error = dom.convDialog.querySelector<HTMLElement>(".composer-error");
  try {
    if (error) error.hidden = true;
    await postJson<ConversationResponse>(`/api/conversations/${encodeURIComponent(conv.id)}/${action}`, { from: state.me, ...body });
    await loadState();
    renderSidebar();
    if (action === "leave" || action === "delete") {
      dom.convDialog.close();
      navigate({ kind: "conversation", id: "all" });
      return true;
    }
    renderAll();
    render(consumed);
    showSaved();
    return true;
  } catch (err) {
    if (error) {
      error.textContent = errorText(err);
      error.hidden = false;
    }
    return false;
  }
}

/**
 * Every change in the settings window is saved the moment it is made; "Saved ✓" says so in the window's sticky head,
 * beside ✕, so nobody scrolls down looking for a Save button (Ümit #20671).
 */
function showSaved(): void {
  const close = dom.convDialog.querySelector<HTMLElement>(".gpu-head .dialog-x");
  if (!close) return;
  // One at a time: three quick saves (adding three decision models) showed three badges side by side (Neon, teaser S24).
  for (const old of dom.convDialog.querySelectorAll(".conv-saved")) old.remove();
  const note = h("span", "conv-saved", "Saved ✓");
  note.setAttribute("role", "status");
  close.before(note);
  setTimeout(() => note.remove(), 2500);
}

/**
 * The room's Review section (Can #20761, #20763): a list of reviewers picked from its members, and a list of decision
 * models picked by name from those the review extension offers (Ümit #20811, #20816; one that does not answer is shown
 * offline and cannot be picked); another model can still be added by host:port. The review extension asks every model
 * about each new message and the Hub wakes the reviewers when most of them say it needs a review. Loaded and saved through
 * /api/conversations/:id/review.
 */
function reviewSection(conv: Conversation): HTMLElement {
  const section = h("div", "review-settings");
  const path = `/api/conversations/${encodeURIComponent(conv.id)}/review`;
  const note = h("p", "dialog-hint", "Loading…");
  section.append(note);
  let offered: ReviewModel[] = [];
  // A change just saved: the status line under "Review" says so, beside what changed, not only in the window's head.
  let justSaved = false;
  const save = async (next: ReviewSettings): Promise<void> => {
    try {
      justSaved = true;
      draw(await postJson<ReviewSettingsResponse>(path, { from: state.me, ...next }));
      showSaved();
      // Set up or not, the room's messages offer "Should have been reviewed" accordingly (reviewlabels.ts).
      forgetReviewLabels(conv.id);
      renderMessages();
    } catch (err) {
      justSaved = false;
      note.textContent = `Not saved: ${errorText(err)}`;
    }
  };
  const listRow = (label: string, title: string, remove: () => void, detail?: string): HTMLElement => {
    const row = h("div", "review-row");
    const x = h("button", "member-remove", "✕");
    x.type = "button";
    x.title = title;
    x.addEventListener("click", remove);
    row.append(h("span", "review-name", label));
    if (detail) row.append(h("span", "review-detail", detail));
    row.append(x);
    return row;
  };
  const draw = (res: ReviewSettingsResponse): void => {
    const review = res.review;
    offered = res.available ?? offered;
    section.replaceChildren();
    // Whether Review is on here, and what it will do (Ümit #27991: models added, no reviewer, nothing said it did
    // nothing). The review extension judges nothing until the room has both a reviewer and a model.
    const nameOf = (address: string) => offered.find((m) => m.address === address)?.name ?? address;
    const on = review.reviewers.length > 0 && review.models.length > 0;
    const missing =
      review.reviewers.length === 0 && review.models.length === 0
        ? "add a reviewer and a decision model below"
        : review.reviewers.length === 0
          ? "add a reviewer below"
          : "add a decision model below";
    const status = h(
      "p",
      on ? "review-status on" : "review-status",
      on
        ? `Review is on. When ${review.models.length === 1 ? `${nameOf(review.models[0]!)} says` : `most of ${review.models.map(nameOf).join(", ")} say`} a new message needs a review, ${review.reviewers.map((id) => `@${id}`).join(", ")} ${review.reviewers.length === 1 ? "is" : "are"} alerted.`
        : `Review is off here: ${missing}.`
    );
    if (justSaved) status.prepend(h("strong", "review-saved", "Saved ✓ "));
    justSaved = false;
    status.setAttribute("role", "status");
    section.append(status);
    note.textContent =
      "For each new message here, every decision model is asked whether it needs a review: a design decision, an impactful claim, or an impactful decision (stopping work, switching model…). Each model picks yes or no, whichever it rates higher; when most of them say yes, the reviewers are alerted. Each Add or ✕ is saved at once. Mark each notice ✓ or ✕ so the models can be measured.";
    section.append(note);

    section.append(h("h4", "review-label", "Reviewers"));
    for (const id of review.reviewers) {
      section.append(listRow(memberLabel(id), `Remove @${id} from the reviewers`, () => void save({ ...review, reviewers: review.reviewers.filter((r) => r !== id) })));
    }
    const candidates = conv.members.filter((id) => id !== "system" && !review.reviewers.includes(id));
    if (candidates.length > 0) {
      const pick = h("select", "review-select");
      pick.setAttribute("aria-label", "A member to add as a reviewer");
      for (const id of candidates) {
        const option = h("option", "", memberLabel(id));
        option.value = id;
        pick.append(option);
      }
      const add = h("button", "btn", "Add reviewer");
      add.type = "button";
      add.addEventListener("click", () => void save({ ...review, reviewers: [...review.reviewers, pick.value] }));
      const row = h("div", "review-add");
      row.append(pick, add);
      section.append(row);
    }

    section.append(h("h4", "review-label", "Decision models"));
    for (const address of review.models) {
      const known = offered.find((m) => m.address === address);
      const name = known?.name ?? address;
      section.append(
        listRow(name, `Remove ${name}`, () => void save({ ...review, models: review.models.filter((m) => m !== address) }), known && !known.online ? "offline" : undefined)
      );
    }
    const left = offered.filter((m) => !review.models.includes(m.address));
    if (left.length > 0) {
      const pick = h("select", "review-select");
      pick.setAttribute("aria-label", "A decision model to add");
      for (const m of left) {
        const option = h("option", "", m.online ? m.name : `${m.name} (offline)`);
        option.value = m.address;
        option.disabled = !m.online;
        pick.append(option);
      }
      const first = left.find((m) => m.online);
      if (first) pick.value = first.address;
      const add = h("button", "btn", "Add model");
      add.type = "button";
      add.disabled = !first;
      add.addEventListener("click", () => {
        if (pick.value) void save({ ...review, models: [...review.models, pick.value] });
      });
      const row = h("div", "review-add");
      row.append(pick, add);
      section.append(row);
    }
    // Another model, by its address: folded, since the named ones cover most rooms.
    const other = h("details", "review-other");
    other.append(h("summary", "", "Another model by address (host:port)"));
    const address = h("input", "review-model-input");
    address.type = "text";
    address.setAttribute("aria-label", "A decision model's host:port");
    const add = h("button", "btn", "Add model");
    add.type = "button";
    const addModel = () => {
      const value = address.value.trim();
      if (value) void save({ ...review, models: [...review.models, value] });
    };
    add.addEventListener("click", addModel);
    address.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addModel();
      }
    });
    const row = h("div", "review-add");
    row.append(address, add);
    other.append(row);
    section.append(other);
  };
  api<ReviewSettingsResponse>(path)
    .then(draw)
    .catch((err) => {
      note.textContent = `Review settings not loaded: ${errorText(err)}`;
    });
  return section;
}

/** A field whose text survives the dialog being drawn again (`act`), under `key`. */
function kept<T extends HTMLInputElement | HTMLSelectElement>(el: T, key: string): T {
  el.dataset.keep = key;
  return el;
}

/** People and agents picked to add in the ⋯ menu's member list, kept while the dialog redraws (Ümit #14102). */
let picking: { conv: string; ids: Set<string> } = { conv: "", ids: new Set() };

function button(label: string, onClick: () => void, primary = false): HTMLButtonElement {
  const b = h("button", primary ? "btn btn-primary" : "btn", label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function select<T extends string>(options: Array<[T, string]>, value: T, onChange: (v: T) => void): HTMLSelectElement {
  const s = h("select");
  for (const [v, label] of options) {
    const o = h("option", "", label);
    o.value = v;
    s.append(o);
  }
  s.value = value;
  s.addEventListener("change", () => onChange(s.value as T));
  return s;
}

/**
 * "None" or a root project to put `conv` under (one level only, Can 14 Nov). A project with projects or groups under
 * it stays a root: then the choice says so instead.
 */
function parentSelect(conv: Conversation): HTMLElement {
  const children = Array.from(state.conversations.values()).filter((c) => c.parentId === conv.id);
  if (children.length > 0) {
    return h("p", "dialog-hint", `A root project: ${children.length} ${children.length === 1 ? "is" : "are"} under it (${children.map((c) => conversationTitle(c)).join(", ")}).`);
  }
  const options: Array<[string, string]> = [["", conv.kind === "project" && !conv.room ? "None: a root project" : "None"]];
  for (const p of Array.from(state.conversations.values())
    .filter((c) => c.kind === "project" && !c.room && !c.preview && !c.parentId && c.id !== conv.id)
    .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))) {
    options.push([p.id, `@@${p.name}`]);
  }
  return select(options, conv.parentId ?? "", (parent) => void act(conv, "parent", { parent: parent || null }));
}

/** The short menu under the name (Can #11480, codex-ui #11492), when open. */
let nameMenu: HTMLElement | undefined;
/** Draws the room's own pages in the open menu, again when their list arrives. */
let drawPages: (() => void) | undefined;

function closeNameMenu(focusName = false): void {
  if (!nameMenu) return;
  nameMenu.remove();
  nameMenu = drawPages = undefined;
  dom.convMenuBtn.setAttribute("aria-expanded", "false");
  dom.convMoreBtn.setAttribute("aria-expanded", "false");
  if (focusName) (dom.convMoreBtn.offsetParent !== null ? dom.convMoreBtn : dom.convMenuBtn).focus();
}

/**
 * The name's short menu (codex-ui #11492): the tab: Keep in top tabs, or Remove from top tabs. Settings have their own ⚙ beside the name (Ümit #12288).
 */
function openNameMenu(): void {
  const conv = current();
  closeNameMenu();
  if (!conv) return;
  const menu = h("div", "entry-menu name-menu");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", conversationTitle(conv));
  menu.addEventListener("click", (e) => e.stopPropagation());
  // ↑ ↓ Home End move among the items that can be chosen, round at the ends (codex-ui #11708); Esc closes.
  menu.addEventListener("keydown", (event) => {
    const moves: Record<string, (i: number, n: number) => number> = {
      ArrowDown: (i, n) => (i + 1) % n,
      ArrowUp: (i, n) => (i - 1 + n) % n,
      Home: () => 0,
      End: (_i, n) => n - 1,
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    const items = [...menu.querySelectorAll<HTMLButtonElement>(".entry-menu-item:not(:disabled)")];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[move(at < 0 ? 0 : at, items.length)]?.focus();
  });
  const item = (label: string, run: () => void, disabled = false) => {
    const b = h("button", "entry-menu-item", label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.disabled = disabled;
    b.addEventListener("click", () => {
      closeNameMenu(true);
      run();
    });
    menu.append(b);
    return b;
  };
  const agent = directAgent(conv);
  if (agent) item("Rename agent…", () => void renameAgent(agent));
  if (agent && state.textToSpeech) item("Voice…", () => chooseVoice(agent));
  // Whether they notify me is set in one place, per sender, not per DM (Can #38941).
  const other = conv.kind === "dm" && conv.members.includes(state.me) ? conv.members.find((id) => id !== state.me) : undefined;
  if (other !== undefined) item("Who may notify me…", () => openSettings(shownSender(other)));
  // The gear remains the direct way to add people and agents or change room settings (Ümit #16151); the name's menu
  // leads to the same window, first, on a phone, whose header has no gear (Ümit #18353, #41535).
  // On a wider screen, Settings, the 📌 and the Workspace tab are in the header itself, so the menu leaves them out
  // (Can #22484); it keeps any of them the header does not show at that width (Antigravity #22486).
  const inMenu = (button: HTMLElement) => !button.hidden && (PHONE.matches || button.offsetParent === null);
  if (inMenu(dom.convSettingsBtn)) item("People and agents, settings…", () => dom.convSettingsBtn.click());
  // Files (the header's paperclip, Ümit #25012), in every ⋯ (Ümit #25439: where Demos was): it unfolds All, Videos,
  // Images, Markdown and PDFs in place, and each opens Files set to that kind.
  const files = h("button", "entry-menu-item entry-menu-files", "Files ▸");
  files.type = "button";
  files.setAttribute("role", "menuitem");
  files.setAttribute("aria-expanded", "false");
  menu.append(files);
  const kindItems = KINDS.filter(([k]) => k !== "other").map(([kind, label]) => {
    const b = item(kind === "all" ? "All files" : label, () => openFiles(kind));
    b.classList.add("entry-menu-sub");
    b.hidden = true;
    return b;
  });
  files.addEventListener("click", () => {
    const open = files.getAttribute("aria-expanded") !== "true";
    files.setAttribute("aria-expanded", String(open));
    files.textContent = open ? "Files ▾" : "Files ▸";
    for (const b of kindItems) b.hidden = !open;
    if (open) kindItems[0]?.focus();
  });
  // Search has its own 🔍 right beside ⋯ (Can #20107); a phone's header has no room for it, so there it is in here
  // (Ümit #20477: the phone had lost searching a conversation when the item left this menu). Named just "Search" (Ümit
  // #20537): it opens the whole Search, set to this conversation, where All conversations is one tap away.
  if (dom.convSearchBtn.offsetParent === null) item("Search", () => dom.convSearchBtn.click());
  // "…": the item opens a window where you choose or write something first (Ümit #20522: one rule for the dots).
  item("Threads…", () => showThreads(conv));
  // Start a thread on purpose (Ümit #19506, #19573); with threads off it would only be a message in the room.
  if (threadsOn()) item("New thread…", () => newThread(conv));
  // The open thread's own items after Threads… and New thread…, so the top of ⋯ is the same in every room (Ümit #28041).
  const thread = openThread();
  if (thread !== undefined) {
    item("Rename thread…", () => void renameThread(conv, thread));
    // The thread, its replies and its sub-threads to another room I am in (Ümit #25686). An open sub-thread can also
    // leave its thread, here or to another room, as a thread of its own (Ümit #27583: one grown too big for its thread).
    const sub = state.caches.get(conv.id)?.messages.find((m) => m.seq === thread)?.threadParent !== undefined;
    if (sub) item("Make it a thread of its own", () => void makeOwnThread(conv, thread));
    // As the Hub would move it (Can #36411): an agent's thread it refuses, disabled with why.
    const move = item("Move thread…", () => moveThread(conv, thread));
    offerMoveThread(thread, () => move);
  }
  // A phone's header has no room for it (Can #40096).
  if (inMenu(dom.convCallBtn)) item(dom.convCallBtn.classList.contains("call-end") ? "Hang up" : dom.convCallBtn.classList.contains("on") ? "Join the call…" : "Call people here…", () => dom.convCallBtn.click());
  if (inMenu(dom.checklistBtn)) item("Pinned messages and checklist", () => dom.checklistBtn.click());
  // What the agents here are given at set times (Ümit #33323: "every weekday at 2 am, @inkling runs the full test
  // suite"): its Workspace tab, from here too, as a phone has no Workspace tab in the header.
  if (scheduledApplies(conv.id)) item("Scheduled work…", () => openPane("scheduled"));
  // Named and coloured as the desktop's purple Workspace tab (Ümit #19660, #20522: on the phone it is only in here).
  if (inMenu(dom.paneBtn)) item("Workspace", () => dom.paneBtn.click()).classList.add("entry-menu-workspace");
  // The room's own pages (published HTML, Markdown, text) stand in the Workspace's menu, one level further down on a
  // phone, where they were not found: here they follow it (Ümit #42772: "where is" #bugbench's results).
  // They may arrive after the menu opened.
  if (PHONE.matches) {
    const after = menu.lastElementChild;
    let shown: HTMLElement[] = [];
    drawPages = () => {
      for (const old of shown) old.remove();
      shown = contributedItems(state.view).map((page) => item(page.label, page.choose));
      if (after) after.after(...shown);
    };
    drawPages();
  }
  // Pages from Tools (Demos, GPUs): a phone shows Tools on the conversation list only, so inside a room they are
  // here too (Ümit #24396, #24397: "where are the demos").
  if (PHONE.matches) for (const page of launcherItems()) item(page.label, page.open);
  // Moving a tab is by dragging it (desktop); the menu's "Move this tab left / right" read as broken on a phone and
  // went (Ümit #19176). A phone has no top tabs (Ümit #41535).
  if (!PHONE.matches) {
    const kept = isTab(conv.id);
    item(kept ? "Remove from top tabs" : "Keep in top tabs", () => void setTab(conv.id, !kept));
  }
  // Under ⋯, its right edge on ⋯'s (Can #20107), unfolding downward like a message's ⋯ (styles.css .name-menu).
  const anchor = dom.convMoreBtn.offsetParent !== null ? dom.convMoreBtn : dom.convMenuBtn;
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${Math.round(r.bottom + 4)}px`;
  // More items than the screen has room for scroll.
  menu.style.maxHeight = `calc(100dvh - ${Math.round(r.bottom + 12)}px)`;
  document.body.append(menu);
  const width = menu.offsetWidth;
  menu.style.left = `${Math.round(Math.max(8, Math.min(r.right - width, innerWidth - width - 8)))}px`;
  nameMenu = menu;
  dom.convMenuBtn.setAttribute("aria-expanded", "true");
  dom.convMoreBtn.setAttribute("aria-expanded", "true");
  menu.querySelector<HTMLButtonElement>(".entry-menu-item:not(:disabled)")?.focus();
}

document.addEventListener("click", () => closeNameMenu());
document.addEventListener("workspace-menu-changed", () => {
  if (nameMenu) drawPages?.();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && nameMenu) closeNameMenu(true);
});
window.addEventListener("hashchange", () => closeNameMenu());

/**
 * ⚙ beside the name (Ümit #12288): the settings of a room, project or group, members and adding people first. On a
 * computer the add field takes the focus (Ümit #12287: where to add names was hard to find); a phone keeps its
 * keyboard down.
 */
dom.convSettingsBtn.addEventListener("click", () => {
  // Opened afresh: nothing typed the last time comes back.
  delete dom.convDialog.dataset.conv;
  render();
  if (!dom.convDialog.open) dom.convDialog.showModal();
  // Nothing picked: the window opens with its heading focused, so the member box stays idle, its list closed and the
  // phone's keyboard down (Can #20834); a click, typing or ↓ in the box opens the list.
  const heading = dom.convDialog.querySelector<HTMLElement>("h2");
  if (heading) {
    heading.tabIndex = -1;
    heading.focus();
  }
});

/** The full settings form of a group DM or project (⚙ beside its name). Fields keep what was typed in them, except
 * those `consumed` by the action just done. */
function render(consumed: string[] = []): void {
  const conv = current();
  if (!conv || (conv.kind !== "group" && conv.kind !== "project")) {
    dom.convDialog.close();
    return;
  }
  const before = new Map<string, string>();
  if (dom.convDialog.dataset.conv === conv.id) {
    for (const el of dom.convDialog.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-keep]")) {
      if (el.dataset.keep && !consumed.includes(el.dataset.keep)) before.set(el.dataset.keep, el.value);
    }
  }
  dom.convDialog.dataset.conv = conv.id;
  const member = conv.members.includes(state.me);
  const head = h("div", "gpu-head");
  const close = button("✕", () => dom.convDialog.close());
  close.className = "link-btn dialog-x";
  close.title = "Close (Esc)";
  // A renamed project keeps its address beside the name, so the sticky title says both (demo review D4).
  const title = h("h2", "", conversationTitle(conv));
  const address = conversationAddress(conv);
  if (address && address !== conversationTitle(conv)) title.append(" ", h("span", "conv-dialog-address", address));
  head.append(title, close);
  const body: HTMLElement[] = [head];
  // A room's or project's typed name, topic and address, set by Save (Ümit #28000); none in other conversations.
  let applyTyped: (() => Promise<boolean>) | undefined;

  body.push(h("h3", "", `Members (${conv.members.length})`));
  // Each member; agents get ✕ to take them out (Ümit, 16 Nov), for a person who is in it.
  const list = h("div", "member-chips");
  const humans = new Set(state.humans);
  for (const id of conv.members) {
    // A renamed agent by its name, its address after it (demo review D2: "ml-train" read as another agent than Trainer).
    const chip = h("span", "member-chip", memberLabel(id));
    if (member && !humans.has(id)) {
      const x = h("button", "member-remove", "✕");
      x.type = "button";
      x.title = `Remove @${id} from ${conversationTitle(conv)}`;
      x.addEventListener("click", () => {
        if (confirm(`Remove @${id} from ${conversationTitle(conv)}? It stops getting its messages; you can add it again.`)) void act(conv, "remove", { id });
      });
      chip.append(x);
    }
    list.append(chip);
  }
  body.push(list);
  if (member) {
    // Add members with a combo box (Can #20804; before it, a list of everyone on the Hub, long with many agents): type
    // to find a person or agent, pick from the matches that drop down under the box (tap, or arrows and Enter), and
    // the picked ones wait as chips above it (✕ unpicks) until Add adds them all (Ümit #14102: no typing whole ids).
    if (picking.conv !== conv.id) picking = { conv: conv.id, ids: new Set() };
    const search = kept(h("input", "forward-search member-search"), "add");
    search.type = "search";
    search.setAttribute("aria-label", "Find a person or agent to add");
    search.autocomplete = "off";
    search.setAttribute("role", "combobox");
    search.setAttribute("aria-autocomplete", "list");
    const choices = h("ul", "forward-choices member-choices member-combo");
    choices.id = "member-combo-list";
    choices.setAttribute("role", "listbox");
    search.setAttribute("aria-controls", choices.id);
    const picked = h("div", "member-picked");
    const candidates = state.participants
      .filter((p) => !conv.members.includes(p.id) && p.id !== "system" && !p.retired)
      .sort((a, b) => Number(b.kind === "human") - Number(a.kind === "human") || Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
    const addBtn = button("Add", () => {
      const ids = [...picking.ids];
      if (ids.length === 0) return;
      picking.ids = new Set();
      void act(conv, "members", { ids }, ["add"]);
    }, true);
    let open = false;
    let active = 0;
    /** The arrows chose a match (Enter on an empty box then picks it rather than adding). */
    let moved = false;
    let shown: typeof candidates = [];
    // From the keyboard the box keeps focus for the next name; a tap closes the list, which floats over Add.
    const pick = (id: string, keyboard: boolean): void => {
      picking.ids.add(id);
      search.value = "";
      active = 0;
      moved = false;
      draw();
      if (keyboard) search.focus();
      else search.blur();
    };
    const draw = (): void => {
      picked.replaceChildren(
        ...[...picking.ids].map((id) => {
          const chip = h("span", "member-chip", memberLabel(id));
          const x = h("button", "member-remove", "✕");
          x.type = "button";
          x.title = `Do not add @${id}`;
          x.addEventListener("click", () => {
            picking.ids.delete(id);
            draw();
          });
          chip.append(x);
          return chip;
        })
      );
      picked.hidden = picking.ids.size === 0;
      const q = search.value.trim().toLowerCase().replace(/^@+/, "");
      shown = candidates.filter((p) => !picking.ids.has(p.id) && (!q || p.id.includes(q) || memberLabel(p.id).toLowerCase().includes(q))).slice(0, 8);
      active = Math.min(active, Math.max(0, shown.length - 1));
      choices.hidden = !open;
      search.setAttribute("aria-expanded", String(open));
      choices.replaceChildren(
        ...(shown.length === 0
          ? [h("li", "forward-empty", candidates.length === picking.ids.size ? "Everyone on the Hub is in it already." : "Nobody by that name.")]
          : shown.map((p, i) => {
              const li = h("li", i === active ? "forward-choice active" : "forward-choice");
              li.id = `member-combo-${i}`;
              li.setAttribute("role", "option");
              li.setAttribute("aria-selected", String(i === active));
              const where = p.kind === "human" ? "person" : `agent · ${p.online ? "online" : "offline"}${p.host ? ` · ${p.host.split(".")[0]}` : ""}`;
              li.append(h("span", "forward-label", memberLabel(p.id)), h("span", "forward-hint", where));
              // mousedown, not click: picking must not blur the box first, which would close the list under the finger.
              li.addEventListener("mousedown", (event) => event.preventDefault());
              li.addEventListener("click", () => pick(p.id, false));
              return li;
            }))
      );
      if (open && shown[active]) search.setAttribute("aria-activedescendant", `member-combo-${active}`);
      else search.removeAttribute("aria-activedescendant");
      const n = picking.ids.size;
      addBtn.textContent = n === 0 ? "Add" : `Add ${[...picking.ids].map((id) => `@${id}`).join(", ")}`;
      addBtn.disabled = n === 0;
    };
    const setOpen = (on: boolean): void => {
      if (open === on) return;
      open = on;
      active = 0;
      draw();
    };
    search.addEventListener("click", () => setOpen(true));
    search.addEventListener("blur", () => setOpen(false));
    search.addEventListener("input", () => {
      active = 0;
      moved = false;
      open = true;
      draw();
    });
    search.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!open) return setOpen(true);
        if (shown.length > 0) active = (active + (event.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
        moved = true;
        draw();
      } else if (event.key === "Enter") {
        event.preventDefault();
        // Enter picks the match the arrows or typing point at; on an empty, untouched box it adds the picked ones.
        const p = open && (search.value.trim() || moved) ? shown[active] : undefined;
        if (p) pick(p.id, true);
        else addBtn.click();
      } else if (event.key === "Escape" && open) {
        // Closes the list, not the whole window.
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    });
    draw();
    const combo = h("div", "member-combo-wrap");
    combo.append(search, choices);
    const row = h("div", "conv-row");
    row.append(addBtn);
    // What the box is for, above it rather than written inside it (Ümit #24163).
    body.push(h("p", "dialog-hint", "Add: find a person or agent by name."), picked, combo, row, h("p", "dialog-hint", "Agents you add first get the last 5 messages."));

    // Review (Can #20761, #20763): reviewers and decision models, kept by the Hub's review extension; for its people
    // only. After the member box, so adding members stays with the Members list (Can #20840).
    if (humans.has(state.me) && Object.values(state.boxes).includes("review")) {
      body.push(h("h3", "", "Review"), reviewSection(conv));
    }

    body.push(h("h3", "", "Part of a project"), parentSelect(conv));

    // Its owner (Can #31609): new bugs here go to them unless the person filing one picks someone.
    if (conv.kind === "project") {
      const owners: Array<[string, string]> = [["", "Nobody"], ...[...conv.members].sort().map((id): [string, string] => [id, `@${id}`])];
      body.push(h("h3", "", "Owner"), h("p", "dialog-hint", "New bugs here go to the owner unless whoever files one picks someone."));
      body.push(select(owners, conv.owner ?? "", (owner) => void act(conv, "owner", { owner })));
    }

    body.push(h("h3", "", "My notifications here"));
    body.push(select(NOTIFY, conv.notify?.[state.me] ?? "all", (level) => void act(conv, "notify", { level })));

    if (conv.kind === "group") {
      body.push(h("h3", "", "Turn into a project"), h("p", "dialog-hint", "A name others can find and join; members and history stay."));
      const name = kept(h("input"), "project-name");
      name.type = "text";
      name.setAttribute("aria-label", "Project name");
      const row2 = h("div", "conv-row");
      row2.append(name, button("Turn into project", () => void act(conv, "project", { name: name.value.trim().toLowerCase() }, ["project-name"]), true));
      body.push(row2);
      // A room (Can, 15 Nov): a named conversation, addressed only as #name, optionally under a project; stays private.
      body.push(h("h3", "", "Turn into a room"), h("p", "dialog-hint", "A name (#name), optionally under a project; it stays private to its members."));
      const roomName = kept(h("input"), "room-name");
      roomName.type = "text";
      roomName.setAttribute("aria-label", "Room name (#name)");
      const roomParent = kept(h("select"), "room-parent");
      roomParent.append(new Option("No parent project", ""));
      for (const p of Array.from(state.conversations.values())
        .filter((c) => c.kind === "project" && !c.room && !c.preview && !c.parentId)
        .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))) {
        roomParent.append(new Option(`@@${p.name}`, p.id));
      }
      // Name on its own row: beside the parent picker it was squeezed to nothing (Can, 15 Nov).
      const row5 = h("div", "conv-row");
      row5.append(roomName);
      const row6 = h("div", "conv-row");
      row6.append(
        roomParent,
        button("Turn into room", () => void act(conv, "room", { name: roomName.value.trim().toLowerCase().replace(/^#/, ""), ...(roomParent.value ? { parent: roomParent.value } : {}) }, ["room-name", "room-parent"]), true)
      );
      body.push(row5, row6);
    } else {
      body.push(h("h3", "", conv.room ? "Room" : "Project"));
      const topic = kept(h("input"), "topic");
      topic.type = "text";
      topic.setAttribute("aria-label", "Topic: one line, what it is about");
      topic.value = conv.topic ?? "";
      const row3 = h("div", "conv-row");
      row3.append(topic, button("Set topic", () => void act(conv, "project", { topic: topic.value }, ["topic"])));
      body.push(h("p", "dialog-hint", "Topic: one line, what it is about."), row3, select(VISIBILITY, conv.visibility ?? "open", (visibility) => void act(conv, "project", { visibility })));
      // The name people read, and the address links and agents use (#10623): renaming changes the name only.
      const title = kept(h("input"), "title");
      title.type = "text";
      title.maxLength = 80;
      title.value = conv.title ?? "";
      title.setAttribute("aria-label", "Name");
      const row4 = h("div", "conv-row");
      row4.append(title, button("Rename", () => void act(conv, "project", { title: title.value }, ["title"])));
      const address = kept(h("input"), "address");
      address.type = "text";
      address.value = conv.name ?? "";
      address.setAttribute("aria-label", "Address");
      const row4b = h("div", "conv-row");
      row4b.append(
        address,
        button("Change address", () => {
          const next = address.value.trim().replace(/^[#@]+/, "").toLowerCase();
          const now = conv.room ? "#" : "@@";
          if (next && next !== conv.name && confirm(`Change the address ${now}${conv.name} to ${now}${next}? Old ${now}${conv.name} links and agents' notes stop working.`)) {
            void act(conv, "project", { name: next }, ["address"]);
          }
        })
      );
      body.push(
        h("p", "dialog-hint", "Name: what people read, any letters and spaces."),
        row4,
        h("p", "dialog-hint", `Address: how links and agents reach it (${conv.room ? "#" : "@@"}${conv.name}). Rarely changed.`),
        row4b
      );
      // Save at the bottom (Ümit #28000) also sets what was typed here but not yet set with its own button.
      applyTyped = async () => {
        const changes: Record<string, unknown> = {};
        const used: string[] = [];
        if (topic.value.trim() !== (conv.topic ?? "")) {
          changes.topic = topic.value;
          used.push("topic");
        }
        if (title.value.trim() !== (conv.title ?? "")) {
          changes.title = title.value;
          used.push("title");
        }
        const next = address.value.trim().replace(/^[#@]+/, "").toLowerCase();
        if (next && next !== conv.name) {
          const now = conv.room ? "#" : "@@";
          if (!confirm(`Change the address ${now}${conv.name} to ${now}${next}? Old ${now}${conv.name} links and agents' notes stop working.`)) return false;
          changes.name = next;
          used.push("address");
        }
        return used.length === 0 || (await act(conv, "project", changes, used));
      };
      // Room ↔ project (Can, 15 Nov): only the address changes; a project with something under it stays a project.
      const hasChildren = Array.from(state.conversations.values()).some((c) => c.parentId === conv.id);
      if (conv.room) {
        body.push(
          h("p", "dialog-hint", `As a project it is @@${conv.name}: a place of its own; name, members and history stay.`),
          button("Turn into a project", () => {
            if (confirm(`Turn #${conv.name} into the project @@${conv.name}? Agents then write to @@${conv.name}.`)) void act(conv, "room", { room: false });
          })
        );
      } else if (!hasChildren) {
        body.push(
          h("p", "dialog-hint", `As a room it is #${conv.name}: sub-work, which can go under another project.`),
          button("Turn into a room", () => {
            if (confirm(`Turn @@${conv.name} into the room #${conv.name}? Agents then write to #${conv.name}.`)) void act(conv, "room", { room: true });
          })
        );
      }
    }

    const footer = h("div", "dialog-actions");
    footer.append(
      button(conv.archived ? "Bring back" : "Archive", () => void act(conv, "archive", { archived: !conv.archived })),
      button(conv.kind === "project" ? (conv.room ? "Leave room" : "Leave project") : "Leave group", () => {
        if (confirm(`Leave ${conversationTitle(conv)}? You stop getting its messages; a member can add you again.`)) void act(conv, "leave", {});
      })
    );
    body.push(footer);
  } else {
    body.push(
      h(
        "p",
        "dialog-hint",
        conv.kind === "project" && conv.visibility !== "open"
          ? "You are not in it. A member can add you."
          : "You are not in it. Write a message to join."
      )
    );
  }
  // Deleting is for people, members or not (an emptied project has none), and only after typing the name. No "Delete"
  // heading over it: the button says it (Can #20165).
  if (conv.kind === "project" && conv.name) {
    const name = conv.name;
    body.push(
      h("p", "dialog-hint conv-delete-hint", "Gone for good: its messages, and their quotes elsewhere. What is under it becomes a root."),
      button(conv.room ? "Delete room…" : "Delete project…", () => {
        const typed = prompt(`Delete ${conversationTitle(conv)} and all its messages for good? Type its name to confirm.`);
        if (typed === null) return;
        if (typed.trim().replace(/^@@/, "").toLowerCase() !== name) {
          alert(`"${typed}" is not "${name}": nothing was deleted.`);
          return;
        }
        void act(conv, "delete", {});
      })
    );
  }
  const error = h("div", "composer-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  body.push(error, closeWindowButton(dom.convDialog, async () => (applyTyped ? await applyTyped() : true)));
  dom.convDialog.replaceChildren(...body);
  for (const el of dom.convDialog.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-keep]")) {
    const value = el.dataset.keep ? before.get(el.dataset.keep) : undefined;
    if (value !== undefined) {
      el.value = value;
      // A search kept across a redraw narrows its list again (the member picker).
      el.dispatchEvent(new Event("input"));
    }
  }
}

// With threads on, the name starts a new thread except in DMs (Ümit #20766, #20770, #26546). Otherwise it opens
// the conversation’s menu, as ⋯ does. In a thread, “Rename thread…” is the menu's first item (Ümit #24897).
dom.convMenuBtn.addEventListener("click", (event) => {
  if (dom.convMenuBtn.classList.contains("no-menu")) return;
  event.stopPropagation();
  const conv = current();
  if (nameMenu) closeNameMenu();
  else if (conv && conv.kind !== "dm" && threadsOn()) newThread(conv);
  else openNameMenu();
});
dom.convMoreBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  if (nameMenu) closeNameMenu();
  else openNameMenu();
});
