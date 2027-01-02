// Tasks on the website (Can, 15 Nov): the ✉ Inbox button (yellow: open tasks; red: some unread) opens the Inbox tab of
// the right pane, with the tasks assigned to you and those you assigned. A task is a message (its #number its id);
// ✓ finishes it (approves an approval), ✕ rejects it, "On it" accepts it, ↩ answers it with a quote. Each step is
// posted in the conversation as a reply to the task by the bus.
// "Waiting for your answer" (Ümit #14881) comes first under "For me" when the bus has a needs box: agents' messages a
// decision model (d1-2B, GLiDE-2B) marked as needing you, until you write there, mark it read, or say "Not needed".
import type { ApprovalEvidenceStatus, CommitReview, Conversation, Message, NeedsResponse, OwnTask, PermissionDetail, ReviewStanding, Task, TasksResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { setReplyTo } from "./composer";
import { dom, PHONE, paneCovers } from "./dom";
import { dateTime, errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { icon } from "./icons";
import { renderMarkdown } from "./markdown";
import { closePane, onWorkspaceChange, openPane, refreshPane, registerExtension, renderRail, savedState, saveState, tabShown, toggleGlobal, whenStateRestored } from "./pane";
import { renderElsewhere } from "./render";
import { navigate, viewHash } from "./routing";
import { renderSidebar } from "./sidebar";
import { conversationTitle, state } from "./state";
import { fetchMessage, mentionNodes } from "./text";
import { closeWindowButton } from "./dialogs";
import { checkLines } from "./requestcheck";
import { dictated } from "./dictate";

type Box = "mine" | "assigned";
let box: Box = "mine";
let showClosed = false;
// Which list (For me, Assigned by me) and whether completed tasks show are kept over a refresh (Can #34667), for the
// account signed in (Codex #34757).
type Kept = { box: Box; showClosed: boolean };
whenStateRestored(() => {
  const kept = savedState("inbox", (value): value is Kept => {
    const { box: b, showClosed: c } = (value ?? {}) as Partial<Kept>;
    return (b === "mine" || b === "assigned") && typeof c === "boolean";
  });
  if (kept) ({ box, showClosed } = kept);
});

let data: TasksResponse | undefined;
let counts = { open: 0, unread: 0 };
let visible = false;
/** "Waiting for your answer", when the bus judges messages (a "needs" box) and has answered. */
let waiting: NeedsResponse | undefined;
/** Where the open tasks for me are. */
let tasksIn: string[] = [];

const LABEL: Record<Task["type"], string> = { task: "Task", approval: "Approval", bug: "Bug" };
/** The models' names on the cards, by the short names their verdicts carry. */
const MODEL_NAMES: Record<string, string> = { d1: "d1-2B", glide: "GLiDE-2B", omni: "d1-Omni-2B" };

/** " in webapp-codex" on a card's head: "in" and the name stay together and hyphens do not break, so the name is never
 * split or left without its "in"; a long title still wraps at its own spaces (demo review D6, D7). */
function inWhere(conversation: Conversation): HTMLElement {
  return h("span", "inbox-where", ` in\u00a0${conversationTitle(state.conversations.get(conversation.id) ?? conversation).replace(/-/g, "\u2011")}`);
}

/** The rooms with something of my Inbox stay in the list with Only unread on (Ümit #49527). */
function noteInInbox(): void {
  const now = new Set([...tasksIn, ...(waiting?.items ?? []).map((item) => item.message.conversationId)]);
  if (now.size === state.inInbox.size && [...now].every((id) => state.inInbox.has(id))) return;
  state.inInbox = now;
  if (state.unreadOnly) renderSidebar();
}

/** Numbers questions to the Hub: an answer that a later one's has overtaken knows less, and is dropped (Codex #49550). */
class Turns {
  private asked = 0;
  private shown = 0;
  /** Asks; the function returned says whether the answer still counts. */
  next(): () => boolean {
    const turn = ++this.asked;
    return () => {
      if (turn < this.shown) return false;
      this.shown = turn;
      return true;
    };
  }
}
const taskTurns = new Turns();
const waitingTurns = new Turns();

/** Fetches the counts for the button, and the list when the Inbox is open. */
export async function refreshInbox(): Promise<void> {
  if (!state.me) return;
  const counted = taskTurns.next();
  try {
    const [mine] = await Promise.all([api<TasksResponse>(`/api/tasks?box=mine&state=open`), fetchWaiting()]);
    if (!counted()) return;
    counts = { open: mine.open, unread: mine.unread };
    tasksIn = mine.messages.map((message) => message.conversationId);
    noteInInbox();
    const listed = box === "mine" && !showClosed ? mine : await api<TasksResponse>(`/api/tasks?box=${box}&state=${showClosed ? "all" : "open"}`);
    if (!counted()) return;
    data = listed;
  } catch {
    return; // offline: the button keeps its last state; the next frame or reload tries again
  }
  renderRail();
  refreshPane("inbox");
  if (visible) markShownRead();
}

/** The Inbox on "For me", where "Waiting for your answer" is: the summary's "See all" (Ümit #36842). */
export function showWaiting(): void {
  if (box !== "mine") {
    box = "mine";
    saveState("inbox", { box, showClosed });
    void refreshInbox();
  }
  openPane("inbox");
}

/** The window openTask shows, while it shows. */
let taskWindow: HTMLDialogElement | undefined;
/** Bumped by every tap: an answer for an earlier one is dropped (Codex #33407: taps A then B could end on A). */
let taskTaps = 0;

/** What a notification's tap brings with the task: whom it is for, and the choice its Approve… or Deny… made. */
export interface TaskTap {
  for?: string;
  decide?: "approve" | "deny";
}

/** A notification's address (?n=…&task[&for=…][&decide=…], push.ts and sw.js): its task and tap, else undefined. */
export function taskTapOf(url: URL): { seq: number; tap: TaskTap } | undefined {
  const seq = Number(url.searchParams.get("n"));
  if (!seq || !url.searchParams.has("task")) return undefined;
  const who = url.searchParams.get("for");
  const decide = url.searchParams.get("decide");
  return { seq, tap: { ...(who ? { for: who } : {}), ...(decide === "approve" || decide === "deny" ? { decide } : {}) } };
}

/** Task tap `seq`'s window: its title, what it holds; it replaces the window of an earlier tap. */
function showTaskWindow(label: string, title: string, ...content: Node[]): HTMLDialogElement {
  const dialog = h("dialog", "dialog ask-dialog task-window") as HTMLDialogElement;
  dialog.setAttribute("aria-label", label);
  // Focus on the heading, not a button (Codex #33418: Enter must not decide what an address asked for).
  const heading = h("h2", "", title);
  heading.tabIndex = -1;
  heading.autofocus = true;
  dialog.append(heading, ...content, closeWindowButton(dialog));
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (taskWindow === dialog) taskWindow = undefined;
  });
  document.body.append(dialog);
  taskWindow = dialog;
  dialog.showModal();
  return dialog;
}

/**
 * Task `seq` in a window of its own (a notification's tap; Ümit #33337, Codex #33345, #33403): its card as the Inbox
 * draws it, whole, with its buttons while it is mine and open, else its outcome. Fetched as it is now, by its number,
 * so no list's length leaves it out; above whatever window is open (a draft there stays). Not mine: its message
 * instead. The window of an earlier tap closes at once, before the new one is known.
 *
 * `tap.for`: whom the notification was for; someone else signed in here sees nothing of it, only to sign in as them
 * (Codex #33413). `tap.decide`: Approve… or Deny… on the notification: that button is ready, Deny's reason open, and
 * the person presses it to decide; nothing is sent by opening.
 */
/**
 * Approval #seq is shown to the person it is for: the "Tap to open approval #seq" notification sw.js showed for them when
 * a button could not bring it up in time goes (Codex #33506, #33517). Best effort.
 */
function closeTapAgain(seq: number): void {
  if (!("serviceWorker" in navigator)) return;
  void navigator.serviceWorker
    .getRegistration()
    .then(async (reg) => {
      for (const shown of (await reg?.getNotifications()) ?? []) {
        const data = shown.data as { url?: string; tapAgain?: boolean } | null;
        if (!data?.tapAgain || !data.url) continue;
        const at = new URL(data.url, location.origin).searchParams;
        if (at.get("n") === String(seq) && at.get("for") === state.me) shown.close();
      }
    })
    .catch(() => undefined);
}

export async function openTask(seq: number, tap: TaskTap = {}): Promise<void> {
  const mine = ++taskTaps;
  taskWindow?.close();
  if (tap.for !== undefined && tap.for !== state.me) {
    showTaskWindow(
      `Task #${seq}`,
      `This is for @${tap.for}`,
      h("p", "check-note", `You are signed in here as @${state.me}. Sign in as @${tap.for} to see it and decide it (your name at the top right ▸ Sign out on this browser, then sign in).`)
    );
    return;
  }
  let found: { message: Message; conversation: Conversation } | undefined;
  try {
    found = await api<{ message: Message; conversation: Conversation }>(`/api/messages/${seq}`);
  } catch {
    found = undefined;
  }
  if (mine !== taskTaps) return;
  const task = found?.message.task;
  if (!found || !task?.assignees.some((a) => a.id === state.me)) {
    void hooks.showMessage(seq);
    return;
  }
  const { conversation } = found;
  const list = h("ul", "inbox-list");
  const chosen = h("p", "check-note task-chosen");
  chosen.hidden = true;
  const dialog = showTaskWindow(`${LABEL[task.type]} #${seq}`, `${LABEL[task.type]} for you`, chosen, list);
  const draw = (message: Message): void => {
    chosen.hidden = true;
    list.replaceChildren(
      renderCard(message, conversation, {
        as: "mine",
        full: true,
        // After a step, the card as it is now: its outcome, no buttons. Not fetched: no button to press again.
        after: () =>
          void api<{ message: Message }>(`/api/messages/${seq}`).then(
            (now) => draw(now.message),
            () => list.querySelectorAll<HTMLButtonElement>("button").forEach((b) => (b.disabled = true))
          ),
        leave: () => dialog.close(),
      })
    );
  };
  draw(found.message);
  closeTapAgain(seq);
  // The choice from the notification, ready and not made: Approve marked; Deny's reason open, its final Deny marked.
  const buttons = [...list.querySelectorAll<HTMLButtonElement>(".inbox-actions button")];
  const approve = buttons.find((b) => b.textContent === "✓ Approve");
  const deny = buttons.find((b) => b.textContent === "✕ Deny");
  if (tap.decide === "approve" && approve) {
    approve.classList.add("task-ready");
    chosen.textContent = "From the notification: ✓ Approve. Read it, then press ✓ Approve to decide.";
    chosen.hidden = false;
  } else if (tap.decide === "deny" && deny) {
    // One Deny to press: the reason's own; the card's comes back if the reason is cancelled.
    deny.click();
    deny.hidden = true;
    // Ready, not pressed: the ring alone, as ✓ Approve has (Ümit #33576: the filled one looked pressed already).
    const go = list.querySelector<HTMLButtonElement>(".inbox-reason .btn-primary");
    const cancel = [...list.querySelectorAll<HTMLButtonElement>(".inbox-reason .btn")].find((b) => b.textContent === "Cancel");
    go?.classList.replace("btn-primary", "task-ready");
    cancel?.addEventListener("click", () => (deny.hidden = false));
    chosen.textContent = "From the notification: ✕ Deny. Say why if you like, then press ✕ Deny to decide.";
    chosen.hidden = false;
  }
}

/** "Waiting for your answer" from the bus; nothing when it has no needs box. */
async function fetchWaiting(): Promise<void> {
  const counted = waitingTurns.next();
  if (!Object.values(state.boxes).includes("needs")) {
    if (counted()) waiting = undefined;
    return noteInInbox();
  }
  const answer = await api<NeedsResponse>(`/api/needs?from=${encodeURIComponent(state.me)}`);
  if (!counted()) return;
  // A task or an approval for me is on a card of its own already, and decided it waits for nothing (seen with Codex #49709).
  const mine = ({ message }: NeedsResponse["items"][number]): boolean => !!message.task?.assignees.some((a) => a.id === state.me);
  waiting = { ...answer, items: answer.items.filter((item) => !mine(item)), candidates: answer.candidates.filter((item) => !mine(item)) };
  noteInInbox();
}

/** The list changed on the bus (a model marked a message; you answered or dismissed one): only it is fetched again. */
export async function refreshWaiting(): Promise<void> {
  if (!state.me) return;
  try {
    await fetchWaiting();
  } catch {
    return;
  }
  renderRail();
  refreshPane("inbox");
}

/** Open tasks for me: assigned ones and my own (Can #12197), and the messages waiting for my answer (Ümit #14881). */
function openTotal(): number {
  return counts.open + state.ownTasks.filter((t) => t.doneAt === undefined).length + (waiting?.items.length ?? 0);
}

/** ✉'s tooltip: what is open, unread and waiting. */
function railTitle(): string {
  const answers = waiting?.items.length ?? 0;
  const tasks = openTotal() - answers;
  const parts = [
    ...(tasks > 0 ? [`${tasks} open task${tasks === 1 ? "" : "s"}${counts.unread ? `, ${counts.unread} unread` : ""}`] : []),
    ...(answers > 0 ? [`${answers} waiting for your answer`] : []),
  ];
  return parts.length === 0 ? "Your inbox: no open tasks" : `Your inbox: ${parts.join("; ")}`;
}

// ---- My own tasks (Can #12197): a message I took as a task for myself; only I see it, the message is untouched ----

/** Takes message `seq` as my task ("open"), marks it "done", or drops it ("none"). */
export async function setOwnTask(seq: number, taskState: "open" | "done" | "none"): Promise<void> {
  const res = await postJson<{ ownTasks: OwnTask[] }>("/api/own-tasks", { from: state.me, seq, state: taskState });
  ownTasksChanged(res.ownTasks);
}

/** My list as the bus has it now (my answer, or another of my pages changed it). */
export function ownTasksChanged(ownTasks: OwnTask[]): void {
  state.ownTasks = ownTasks;
  if (state.unreadOnly) renderSidebar();
  renderRail();
  refreshPane("inbox");
  for (const button of document.querySelectorAll<HTMLButtonElement>(".msg-owntask-btn")) drawOwnTaskButton(button);
}

function drawOwnTaskButton(button: HTMLButtonElement): void {
  const seq = Number(button.dataset.seq);
  const on = state.ownTasks.some((t) => t.seq === seq);
  button.classList.toggle("on", on);
  button.disabled = false;
  button.title = on ? "One of your tasks (in your inbox); click to remove it" : "Task for me: put it in your inbox as a task (only you see it)";
  button.setAttribute("aria-label", on ? `Remove message #${seq} from your tasks` : `Make message #${seq} a task for yourself`);
  button.setAttribute("aria-pressed", on ? "true" : "false");
}

/** "Task for me" among a message's actions: takes it into my inbox, or drops it again. */
export function ownTaskButton(seq: number): HTMLButtonElement {
  const button = h("button", "msg-action-btn msg-owntask-btn");
  button.type = "button";
  button.dataset.seq = String(seq);
  button.append(icon("task"));
  drawOwnTaskButton(button);
  button.addEventListener("click", () => {
    button.disabled = true;
    const on = state.ownTasks.some((t) => t.seq === seq);
    setOwnTask(seq, on ? "none" : "open").catch((error) => {
      button.disabled = false;
      button.title = `Not saved: ${errorText(error)}`;
    });
  });
  return button;
}

/**
 * `message` on an Inbox card as its room draws it, with all its icons, in sight (Ümit #49553: Copy was missing); the
 * card says itself whose it is, where, and what became of it.
 */
function inboxMessage(message: Message): HTMLElement {
  const li = renderElsewhere(message);
  for (const part of li.querySelectorAll(":scope > :is(.msg-head, .msg-quote, .msg-task, .msg-receipts, .msg-decide, .msg-forwards)")) part.remove();
  // Reply leaves the Inbox as its other ways to the room do, with the way back on a phone.
  const reply = li.querySelector<HTMLButtonElement>(".msg-reply-btn");
  if (reply) {
    const mine = reply.cloneNode(true) as HTMLButtonElement;
    mine.addEventListener("click", () => replyTo(message));
    reply.replaceWith(mine);
  }
  const list = h("ol", "message-list inbox-message");
  list.append(li);
  const text = h("div", "inbox-text");
  text.append(list);
  return text;
}

/** "Your own tasks" at the top of "For me": open ones, and done ones with "closed too". False when there are none. */
function renderOwnTasks(root: HTMLElement): boolean {
  const shown = state.ownTasks.filter((t) => showClosed || t.doneAt === undefined);
  if (shown.length === 0) return false;
  root.append(h("h3", "inbox-section", "Your own tasks"));
  const list = h("ul", "inbox-list");
  for (const own of shown) {
    const card = h("li", `inbox-item own-task${own.doneAt !== undefined ? " own-done" : ""}`);
    const head = h("label", "inbox-head");
    const check = h("input");
    check.type = "checkbox";
    check.checked = own.doneAt !== undefined;
    check.title = check.checked ? "Done; untick to open it again" : "Tick when done";
    const note = h("span", "inbox-note");
    check.addEventListener("change", () => {
      setOwnTask(own.seq, check.checked ? "done" : "open").catch((error) => (note.textContent = `Not saved: ${errorText(error)}`));
    });
    const from = h("span", "", ` #${own.seq}`);
    const when = h("span", "inbox-when", ` · taken ${relativeTime(own.at)}`);
    head.append(check, h("span", "task-label task-type-task", "My task"), from, when);
    const text = h("div", "inbox-text", "…");
    const actions = h("div", "inbox-actions");
    const open = h("button", "btn inbox-btn", "Open");
    open.type = "button";
    open.title = "Go to the message in its conversation";
    open.addEventListener("click", () => {
      leaveForMessage();
      void hooks.showMessage(own.seq);
    });
    const remove = h("button", "btn inbox-btn", "Remove");
    remove.type = "button";
    remove.title = "Take it off your tasks (the message stays where it is)";
    remove.addEventListener("click", () => {
      setOwnTask(own.seq, "none").catch((error) => (note.textContent = `Not removed: ${errorText(error)}`));
    });
    actions.append(open, remove, note);
    card.append(head, text, actions);
    list.append(card);
    // Sender, conversation and text from the bus (it may not be loaded on the left).
    void fetchMessage(own.seq).then(
      ({ message, conversation }) => {
        from.replaceChildren(...mentionNodes(` #${own.seq} from @${message.from}`), inWhere(conversation));
        text.replaceChildren(...inboxMessage(message).childNodes);
      },
      (error) => (text.textContent = `(${errorText(error)})`)
    );
  }
  root.append(list);
  return true;
}

// ---- Message decisions (Ümit #14881, #16204, #16206): model verdicts plus explicit human labels ----

/** Aggregate vote: ✓, ✓✓, or ✕, with each model's name and percentage beside it (Ümit #19107: a tap to see them was
 *  missed; #16210, #16328 had them behind the tap). */
function modelMarks(verdicts: NeedsResponse["items"][number]["verdicts"]): HTMLElement {
  const entries = Object.entries(verdicts);
  const selected = entries.filter(([, verdict]) => verdict.needs).length;
  const wrap = h("span", "needs-model-wrap");
  const mark = h("span", `needs-model ${selected > 0 ? "yes" : "no"}`, selected > 0 ? "✓".repeat(selected) : "✕");
  const details = entries
    .map(([model, verdict]) => `${MODEL_NAMES[model] ?? model} ${Math.round(verdict.p * 100)}%`)
    .join(" · ");
  mark.title = details;
  mark.setAttribute("aria-label", `${selected > 0 ? `${selected} decision model${selected === 1 ? "" : "s"} chose this message` : "No decision model chose this message"}: ${details}`);
  const detail = h("span", "needs-model-detail", details);
  wrap.append(mark, detail);
  return wrap;
}

/**
 * ✓ / ✕ record a training label and keep the card, marked (Ümit #20513: a ✓ made it vanish, but it is only feedback
 * for the models); × (reason "read") removes it without a label.
 */
async function dismissWaiting(seq: number, reason: "read" | "needed" | "not-needed", note: HTMLElement): Promise<void> {
  note.textContent = "…";
  try {
    await postJson("/api/needs/dismiss", { from: state.me, seq, reason });
    if (waiting) {
      const update = (list: NeedsResponse["items"]) =>
        reason === "read" ? list.filter((item) => item.message.seq !== seq) : list.map((item) => (item.message.seq === seq ? { ...item, label: reason } : item));
      waiting = { ...waiting, items: update(waiting.items), candidates: update(waiting.candidates) };
    }
    noteInInbox();
    renderRail();
    refreshPane("inbox");
  } catch (error) {
    note.textContent = `Not saved: ${errorText(error)}`;
  }
}

function openWaiting(seq: number): void {
  leaveForMessage();
  void hooks.showMessage(seq);
}

function waitingCard(item: NeedsResponse["items"][number], byId: Map<string, Conversation>): HTMLLIElement {
  const { message, verdicts, label } = item;
  const conversation = byId.get(message.conversationId);
  const card = h("li", "inbox-item needs-item");
  card.dataset.seq = String(message.seq);
  card.tabIndex = 0;
  card.title = `Open message #${message.seq}`;
  card.addEventListener("click", (event) => {
    if ((event.target as Element).closest("button, a, input, textarea, audio, video, summary, .msg-actions, .msg-decide, .msg-edit, .msg-delete-ask")) return;
    openWaiting(message.seq);
  });
  card.addEventListener("keydown", (event) => {
    if (event.target !== card || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    openWaiting(message.seq);
  });
  const note = h("span", "inbox-note");
  const close = h("button", "needs-read", "×");
  close.type = "button";
  close.title = "Remove without rating the decision models";
  close.setAttribute("aria-label", `Remove message #${message.seq} without a training label`);
  close.addEventListener("click", () => void dismissWaiting(message.seq, "read", note));
  const head = h("div", "inbox-head");
  head.append(modelMarks(verdicts), ...mentionNodes(` #${message.seq} from @${message.from}`));
  if (conversation) head.append(inWhere(conversation));
  head.append(h("span", "inbox-when", ` · ${dateTime(message.createdAt)}`));
  const text = inboxMessage(message);
  const actions = h("div", "inbox-actions needs-actions");
  const button = (label: string, className: string, title: string, run: () => void) => {
    const value = h("button", `btn inbox-btn ${className}`, label);
    value.type = "button";
    value.title = title;
    value.setAttribute("aria-label", title);
    value.addEventListener("click", run);
    actions.append(value);
    return value;
  };
  const rate = (mark: string, value: "needed" | "not-needed", className: string, title: string) => {
    const chosen = label === value;
    const b = button(mark, `${className}${chosen ? " on" : ""}`, chosen ? `${title} (your choice; it stays here until you remove it with ×)` : title, () =>
      void dismissWaiting(message.seq, value, note)
    );
    b.setAttribute("aria-pressed", String(chosen));
  };
  // ✓ / ✕ only for someone who chose to help fine-tune the models (Settings; Ümit #20950).
  if (state.participants.find((p) => p.id === state.me)?.settings.needsTraining === true) {
    rate("✓", "needed", "needs-rating-needed", "Needed my answer: positive training label");
    rate("✕", "not-needed", "needs-rating-not-needed", "Did not need my answer: negative training label");
  }
  if (label) note.textContent = "Saved for training";
  actions.append(note);
  card.append(close, head, text, actions);
  return card;
}

function renderNeedsList(root: HTMLElement, title: string, items: NeedsResponse["items"], byId: Map<string, Conversation>): void {
  root.append(h("h3", "inbox-section", title));
  const list = h("ul", "inbox-list needs-list");
  for (const item of items) list.append(waitingCard(item, byId));
  root.append(list);
}

async function clearWaiting(button: HTMLButtonElement): Promise<void> {
  if (!waiting) return;
  const seqs = [...waiting.items, ...waiting.candidates].map((item) => item.message.seq);
  if (seqs.length === 0) return;
  button.disabled = true;
  try {
    await postJson("/api/needs/dismiss", { from: state.me, seqs, reason: "read" });
    waiting = { ...waiting, items: [], candidates: [] };
    noteInInbox();
    renderRail();
    refreshPane("inbox");
  } catch (error) {
    button.disabled = false;
    button.title = `Not removed: ${errorText(error)}`;
  }
}

/** Model-selected messages first; rejected candidates below prevent one-sided fine-tuning data. */
function renderWaiting(root: HTMLElement): boolean {
  if (!waiting || (waiting.items.length === 0 && waiting.candidates.length === 0)) return false;
  const clear = h("button", "link-btn needs-clear", "Remove all");
  clear.type = "button";
  clear.title = "Remove all message decisions without giving the models training labels";
  clear.addEventListener("click", () => void clearWaiting(clear));
  root.append(clear);
  const byId = new Map(waiting.conversations.map((conversation) => [conversation.id, conversation]));
  if (waiting.items.length > 0) renderNeedsList(root, "Waiting for your answer", waiting.items, byId);
  if (waiting.candidates.length > 0) renderNeedsList(root, "Help train message choices", waiting.candidates, byId);
  return true;
}

/** Marks the tasks shown under "For me" as read (the button turns from red to yellow). */
function markShownRead(): void {
  if (box !== "mine" || !data) return;
  for (const message of data.messages) {
    const mine = message.task?.assignees.find((a) => a.id === state.me);
    if (mine && mine.readAt === undefined) {
      mine.readAt = Date.now();
      void postJson(`/api/tasks/${message.seq}/read`, { from: state.me }).catch(() => undefined);
    }
  }
  counts.unread = 0;
  renderRail();
}

/**
 * Phones: the inbox covers the conversation, so opening a task's message (↩, or its #number) leaves it, and the
 * conversation shows "Back to your inbox" (#10107); the inbox keeps its part of the page, so it returns where it was.
 */
function leaveForMessage(): void {
  if (!paneCovers()) return;
  dom.inboxReturn.hidden = !PHONE.matches;
  closePane();
}

/** ↩: the task's conversation, replying to it (the reply quotes the task). */
function replyTo(message: Message): void {
  const view = { kind: "conversation" as const, id: message.conversationId };
  leaveForMessage();
  if (location.hash === viewHash(view)) {
    setReplyTo(message);
    return;
  }
  window.addEventListener("hashchange", () => setTimeout(() => setReplyTo(message), 0), { once: true });
  navigate(view);
}

async function step(message: Message, action: "accept" | "done" | "reject" | "withdraw", note: HTMLElement, reason?: string, after?: () => void): Promise<void> {
  note.textContent = "…";
  try {
    // An approval tied to a commit is decided on the verdicts its own card last showed (Codex #33439, #33450, #33467);
    // denied before its card had checked, what was shown is not known.
    const actions = note.closest<HTMLElement>(".inbox-actions");
    const seen = (action === "done" || action === "reject") && actions ? shownRevisions.get(actions) : undefined;
    // A tool's "may I run this?": ✓ names the request whose command this card showed (Codex #33748).
    const asked = action === "done" && actions ? shownPermissions.get(actions) : undefined;
    await postJson(`/api/tasks/${message.seq}/${action}`, {
      from: state.me,
      ...(reason ? { reason } : {}),
      ...(seen === undefined ? {} : { review_revision: seen }),
      ...(asked === undefined ? {} : { permission_id: asked }),
    });
    await refreshInbox();
    after?.();
  } catch (error) {
    note.textContent = `Not saved: ${errorText(error)}`;
    // Refused for a newer commit (409): its card learns of it at once.
    if (message.task?.evidence) refreshEvidence(message.task.evidence.bug);
  }
}

/** One line of markdown, inline. */
function inline(text: string): Node[] {
  const nodes = renderMarkdown(text, mentionNodes);
  const only = nodes[0];
  return nodes.length === 1 && only instanceof HTMLElement && only.classList.contains("md-p") ? Array.from(only.childNodes) : nodes;
}

/** "@beta: accepted · @carol: open", each state its colour. */
export function taskStates(task: Task): HTMLElement {
  const line = h("span", "task-states");
  task.assignees.forEach((a, i) => {
    if (i > 0) line.append(" · ");
    // An approval's in its buttons' words, ✓ Approve and ✕ Deny (Ümit #32718).
    const word = task.type === "approval" ? (({ done: "approved", rejected: "denied" }) as Record<string, string>)[a.state] ?? a.state : a.state;
    const chip = h("span", `task-state task-${a.state}`, `@${a.id}: ${word}${a.reason ? ` (${a.reason})` : ""}`);
    if (a.at) chip.title = `${word} ${relativeTime(a.at)}${a.verified ? " · signed in" : ""}`;
    line.append(chip);
  });
  return line;
}

/**
 * An open approval or task for me, answered under its own message (Ümit #49552; a task, Can #51211): what an approval is
 * asked for, ✓ Approve and ✕ Deny, or ✓ Done and ✕ Reject, as on its card. A bug has them on its page. One I approved has
 * "Take back" (mayTakeBack). Kept while it stays as it is, so that a redraw of the room does not take a reason being
 * written.
 */
export function taskButtons(message: Message): HTMLElement | undefined {
  const mine = message.task && !message.task.bug && !message.deletedAt ? message.task.assignees.find((a) => a.id === state.me) : undefined;
  const back = mayTakeBack(message);
  if (!mine || (mine.state !== "open" && mine.state !== "accepted" && !back)) {
    buttonRows.delete(message.seq);
    return undefined;
  }
  const old = buttonRows.get(message.seq);
  if (old && old.classList.contains("msg-takeback") === back) return old;
  const card = renderCard(message, undefined, { as: "mine", full: true, inRoom: true });
  const row = h("div", `msg-decide${back ? " msg-takeback" : ""}`);
  row.append(...card.querySelectorAll<HTMLElement>(":scope > .task-evidence, :scope > .inbox-actions"));
  buttonRows.set(message.seq, row);
  return row;
}
const buttonRows = new Map<number, HTMLElement>();

/** An approval I gave, by mistake perhaps (Ümit #51373): the Hub says whether it can be taken back, not once a tool ran. */
const mayTakeBack = (message: Message): boolean =>
  message.task?.type === "approval" && message.task.assignees.some((a) => a.id === state.me && a.state === "done") && (message.ext?.task?.allowed[state.me] ?? []).includes("reject");

/** The line under a task message in the conversation: "Approval · @can: open"; a bug's: "Bug · P1 · open · @alpha". */
export function renderTaskBadge(message: Message): HTMLElement | null {
  if (!message.task) return null;
  const el = h("div", `msg-task task-type-${message.task.type}`);
  const bugLine = message.task.bug && message.ext?.task?.label.replace(/^Bug · /, "");
  el.append(h("span", "task-label", LABEL[message.task.type]), " · ", bugLine ? h("span", "task-states", bugLine) : taskStates(message.task));
  return el;
}

/** A task's card: in the Inbox, of its box; `as`, `full` (its whole text), `after` (a step done) and `leave` (↩ went to
 * its conversation) for one shown on its own (openTask); `inRoom`: only to decide it, under its message (taskButtons). */
function renderCard(
  message: Message,
  conversation: Conversation | undefined,
  opts: { as?: Box; full?: boolean; inRoom?: boolean; after?: () => void; leave?: () => void } = {}
): HTMLElement {
  const as = opts.as ?? box;
  const task = message.task as Task;
  const card = h("li", "inbox-item");
  const head = h("div", "inbox-head");
  head.append(h("span", `task-label task-type-${task.type}`, LABEL[task.type]));
  head.append(...mentionNodes(` #${message.seq} from @${message.from}`));
  if (conversation) head.append(inWhere(conversation));
  head.append(h("span", "inbox-when", ` · ${dateTime(message.createdAt)}`));
  // Whole on its own (Codex #33407: a condition at its end must be read before deciding).
  const text = opts.full ? h("div", "inbox-text") : inboxMessage(message);
  if (opts.full) text.append(...inline(message.text));
  const actions = h("div", "inbox-actions");
  const note = h("span", "inbox-note");
  const button = (label: string, title: string, run: () => void) => {
    const b = h("button", "btn inbox-btn", label);
    b.type = "button";
    b.title = title;
    b.addEventListener("click", run);
    actions.append(b);
  };
  const mine = task.assignees.find((a) => a.id === state.me);
  const live = (s: string) => s === "open" || s === "accepted";
  /**
   * ✕ / Withdraw ask for an optional reason in the card itself, not with prompt(): on phones prompt() can be missing,
   * and its Cancel silently dropped the step (Ümit, 16 Nov: "Deny doesn't work"). While it asks, its own buttons are
   * the only ones (styles.css, .inbox-reason): the ✕ Deny below it asked again, in a second empty box, with ✓ Approve
   * beside it (Ümit #51373: approved by accident). Enter decides, too.
   */
  const withReason = (action: "reject" | "withdraw", label: string) => {
    const form = h("div", "inbox-reason");
    const input = h("input");
    input.type = "text";
    // Its question as a label beside the box, not inside it (Ümit #24163: nothing written in any box). A bug's reason
    // starts with why it won't be fixed (docs/bugs.md).
    const question = task.bug ? "Why? (wai, obsolete, not-reproducible or duplicate #n)" : action === "reject" ? "Why? (shown in the conversation)" : "Why?";
    const why = h("label", "inbox-reason-label", question);
    const go = h("button", "btn btn-primary inbox-btn", label);
    go.type = "button";
    // Held until the Hub answered: Cancel meanwhile would bring ✓ Approve back under a Deny on its way (Codex #51387).
    const hold = (on: boolean): void => {
      form.inert = on;
      go.disabled = cancel.disabled = on;
    };
    go.addEventListener("click", () => {
      hold(true);
      void step(message, action, note, input.value.trim() || undefined, opts.after).finally(() => hold(false));
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      go.click();
    });
    const cancel = h("button", "btn inbox-btn", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => form.remove());
    why.append(dictated(input));
    form.append(why, go, cancel);
    actions.before(form);
    input.focus();
  };
  if (as === "mine" && mine && live(mine.state)) {
    if (mine.state === "open" && !opts.inRoom) button("On it", "Accept: you are working on it", () => void step(message, "accept", note, undefined, opts.after));
    const done = task.type === "approval" ? "✓ Approve" : task.bug ? "✓ Fixed" : "✓ Done";
    button(done, task.type === "approval" ? "Approve (signed in: it counts)" : task.bug ? "Mark the bug fixed" : "Mark it done", () => void step(message, "done", note, undefined, opts.after));
    const deny = task.type === "approval" ? "✕ Deny" : task.bug ? "✕ Won't fix" : "✕ Reject";
    button(deny, task.bug ? "Close it as won't fix, saying why" : "Reject it, with a reason if you like", () => withReason("reject", deny));
  }
  if (as === "mine" && mayTakeBack(message)) {
    button("Take back", `Approved by mistake? @${message.from} is told at once; what was done already stays done`, () => withReason("reject", "✕ Take back"));
  }
  // A bug's reporter closes it as won't fix rather than taking it back (the Bugs tab).
  if (as === "assigned" && !task.bug && task.assignees.some((a) => live(a.state))) {
    button("Withdraw", "Take the task back", () => withReason("withdraw", "Withdraw"));
  }
  // In the list and in the room, the message's own icons have Reply.
  if (opts.full && !opts.inRoom) {
    button("↩", "Reply to it in its conversation (quotes it)", () => {
      opts.leave?.();
      replyTo(message);
    });
  }
  actions.append(note);
  card.classList.toggle("inbox-unread", as === "mine" && mine?.readAt === undefined);
  const states = task.bug ? h("span", "task-states", message.ext?.task?.label.replace(/^Bug · /, "") ?? "") : taskStates(task);
  // To take back in the room, what it was asked for is not shown, so its reviews do not count as seen (Codex #51414).
  // Whole on its own it is not drawn as its room draws it, which has this under the message.
  const check = opts.full && !opts.inRoom ? checkLines(message) : undefined;
  card.append(head, text, ...(check ? [check] : []), ...(task.type === "approval" && !(opts.inRoom && mayTakeBack(message)) ? [renderEvidence(message, actions)] : []), states, actions);
  return card;
}

/**
 * What an approval is asked for (Ümit #33337, Codex #33424, #33427, #33431), each line with its source: the bug and
 * commit as reported to the Hub, the tests as their reporter gave them, and that no independent review is recorded.
 * One without evidence says it is tied to no commit. Its ✓ Approve waits until the Hub says no newer commit was
 * reported to the bug; with one, the card says so and offers no ✓ Approve (the Hub refuses it too). Checked again on
 * each commit reported to the bug and on a refusal.
 */
function renderEvidence(message: Message, actions: HTMLElement): HTMLElement {
  const evidence = message.task?.evidence;
  const panel = h("div", "task-evidence");
  if (!evidence) {
    const mine = message.task?.assignees.some((a) => a.id === state.me);
    if (mine && message.fromKind === "agent") return renderPermission(message, actions, panel);
    panel.append(h("p", "task-evidence-line", "Not tied to a commit."));
    return panel;
  }
  const line = (...parts: Array<string | Node>): HTMLElement => {
    const p = h("p", "task-evidence-line");
    p.append(...parts);
    return p;
  };
  const { receipt } = evidence;
  panel.append(
    line(...mentionNodes(`Bug #${evidence.bug} · commit `), hash(evidence.commit), ` in ${evidence.repo}`),
    line(`Commit reported to the Hub by @${receipt.by}${receipt.tool ? ` (${receipt.tool})` : ""} ${relativeTime(receipt.at)}.`),
    evidence.tests
      ? line(`Tests: ${evidence.tests.passed} passed, ${evidence.tests.failed} failed, reported by @${evidence.reportedBy}: `, h("code", "", evidence.tests.command))
      : line("No tests reported.")
  );
  const reviews = h("div", "task-evidence-reviews");
  reviews.setAttribute("aria-live", "polite");
  reviews.append(line("No independent review recorded."));
  panel.append(reviews);
  const status = line("Checking for a newer commit…");
  status.classList.add("task-evidence-status");
  panel.append(status);
  panel.dataset.bug = String(evidence.bug);
  const approve = (): HTMLButtonElement | undefined => [...actions.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "✓ Approve");
  // Each check holds ✓ Approve until it says this very commit is still the newest; an answer to an earlier check is
  // dropped (Codex #33433: a late "fresh" must not hide a newer commit).
  let asked = 0;
  // The verdicts first shown: one given since is marked new, so a change while the card is open is seen.
  let opened: number | undefined;
  const check = (): void => {
    const mine = ++asked;
    approve()?.setAttribute("disabled", "");
    void api<ApprovalEvidenceStatus>(`/api/tasks/${message.seq}/evidence`).then(
      (now) => {
        if (mine !== asked) return;
        shownRevisions.set(actions, now.reviewRevision);
        opened ??= now.reviewRevision;
        drawReviews(reviews, now, opened);
        if (!now.stale && now.latest?.sha === evidence.commit) {
          status.hidden = true;
          approve()?.removeAttribute("disabled");
          return;
        }
        status.hidden = false;
        if (now.latest) status.replaceChildren("Newer commit reported: ", hash(now.latest.sha), ` by @${now.latest.by}. Ask again for it.`);
        else status.textContent = "Its commit is no longer reported to the bug. Ask again.";
        panel.classList.add("task-evidence-stale");
        approve()?.remove();
        // A notification's "press ✓ Approve" no longer holds.
        const prompt = panel.closest(".task-window")?.querySelector<HTMLElement>(".task-chosen");
        if (prompt?.textContent?.includes("✓ Approve")) prompt.hidden = true;
      },
      () => {
        if (mine !== asked) return;
        status.hidden = false;
        status.textContent = "Not checked for a newer commit (offline?); ✓ Approve waits until it is.";
      }
    );
  };
  checks.set(panel, check);
  check();
  return panel;
}

/** The relayed request whose command each card (its actions) showed: its ✓ Approve sends its id. */
const shownPermissions = new WeakMap<HTMLElement, string>();

/** Invisible or direction-changing characters, shown as their code (Codex #33748: what runs is what is read). */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function visibleText(text: string): Node[] {
  const out: Node[] = [];
  let at = 0;
  for (const match of text.matchAll(HIDDEN)) {
    if (match.index > at) out.push(document.createTextNode(text.slice(at, match.index)));
    out.push(h("span", "task-command-hidden", `\\u{${match[0].codePointAt(0)!.toString(16).padStart(4, "0")}}`));
    at = match.index + match[0].length;
  }
  if (at < text.length) out.push(document.createTextNode(text.slice(at)));
  return out;
}

/**
 * A tool's "may I run this?" (Ümit #33599, Codex #33748): the exact command and where it runs, fetched for the person
 * asked only, with invisible characters shown; ✓ Approve waits for it, and goes once it is decided or expired (the
 * Hub keeps the command no longer). Any other approval says it is tied to no commit.
 */
function renderPermission(message: Message, actions: HTMLElement, panel: HTMLElement): HTMLElement {
  const approve = (): HTMLButtonElement | undefined => [...actions.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "✓ Approve");
  const line = (...parts: Array<string | Node>): HTMLElement => {
    const p = h("p", "task-evidence-line");
    p.append(...parts);
    return p;
  };
  const status = line("Loading what it asks to run…");
  panel.append(status);
  // The buttons are added after this panel: held from the start.
  queueMicrotask(() => approve()?.setAttribute("disabled", ""));
  void api<PermissionDetail>(`/api/permissions?task=${message.seq}`).then(
    (asked) => {
      shownPermissions.delete(actions);
      if (asked.command === undefined || asked.cwd === undefined || (asked.state !== "pending" && asked.state !== "deciding")) {
        status.textContent = `This request is ${asked.state === "allowed" ? "approved" : asked.state === "denied" ? "denied" : asked.state}; its command is no longer kept.`;
        approve()?.remove();
        return;
      }
      const command = h("pre", "task-command");
      command.append(...visibleText(typeof asked.command === "string" ? asked.command : JSON.stringify(asked.command)));
      const cwd = h("code", "task-command-cwd");
      cwd.append(...visibleText(asked.cwd));
      status.replaceChildren(
        ...mentionNodes(`@${asked.agent} (${asked.harness}) asks to run, with ${asked.tool}${typeof asked.command === "string" ? ", this command line" : ", this program and arguments"}:`)
      );
      // All of it, never scrolled out of sight; more than one line is said before it (Codex #33752).
      const text = typeof asked.command === "string" ? asked.command : JSON.stringify(asked.command);
      const lines = text.split("\n").length;
      panel.append(
        ...(lines > 1 ? [line(`${lines} lines, all below:`)] : []),
        command,
        line("In ", cwd),
        line(`Until ${dateTime(asked.expiresAt)}; after that it is denied.`)
      );
      shownPermissions.set(actions, asked.id);
      approve()?.removeAttribute("disabled");
    },
    (error) => {
      // Not a relayed request (an agent's own approval), or not reachable: nothing to approve from here unseen.
      if (String(errorText(error)).includes("No request of yours")) status.textContent = "Not tied to a commit.";
      else status.textContent = `Not loaded (${errorText(error)}); ✓ Approve waits until it is.`;
      if (status.textContent === "Not tied to a commit.") approve()?.removeAttribute("disabled");
    }
  );
  return panel;
}

/** The verdicts revision each card (its actions) last showed: its ✓ Approve sends it back. */
const shownRevisions = new WeakMap<HTMLElement, number>();

const STANDING: Record<ReviewStanding, string> = {
  person: "a person",
  "other-machine": "an agent of another machine",
  "shared-credential": "an agent on the same machine credential, or one the Hub cannot tell apart: not independent",
  requester: "the requester: not counted",
};

const independent = (review: CommitReview): boolean => review.standing === "person" || review.standing === "other-machine";

/**
 * The verdicts on the approved commit (Codex #33439): changes requested first, each with its reviewer, how independent
 * the Hub can tell it is, when, and its reason; one given after the approval was last decided says so, and one given
 * since the card showed revision `opened` is marked new. Then each decision, with the verdicts as they stood then.
 */
function drawReviews(box: HTMLElement, now: ApprovalEvidenceStatus, opened: number): void {
  const ordered = [...now.reviews].sort((a, b) => Number(a.verdict === "approved") - Number(b.verdict === "approved") || b.id - a.id);
  box.replaceChildren(
    ...(now.reviews.some(independent) ? [] : [h("p", "task-evidence-line", "No independent review recorded.")]),
    ...ordered.map((r) => {
      const p = h("p", `task-evidence-line task-review task-review-${r.verdict}${r.id > opened ? " task-review-new" : ""}`);
      p.append(
        ...(r.id > opened ? [h("em", "", "New: ")] : []),
        h("strong", "", r.verdict === "approved" ? "✓ Review approved" : "✕ Review: changes requested"),
        ` by @${r.by} (${STANDING[r.standing]}), ${relativeTime(r.at)}${r.afterDecision ? ", after the decision" : ""}${r.reason ? `: ${r.reason}` : "."}`
      );
      return p;
    }),
    ...now.decisions.map((d) => {
      const then = d.reviews?.map((r) => `${r.verdict === "approved" ? "✓" : "✕"} @${r.by} (${STANDING[r.standing]})${r.reason ? `: ${r.reason}` : ""}`);
      const seeing = !then ? "the reviews shown are not known" : then.length === 0 ? "seeing no review" : `seeing ${then.join("; ")}`;
      return h("p", "task-evidence-line task-decision", `@${d.by} ${d.action === "done" ? "approved" : "denied"} ${relativeTime(d.at)}, ${seeing}.`);
    })
  );
}

/** Each evidence card's check; a card gone from the page goes with it. */
const checks = new WeakMap<HTMLElement, () => void>();

/** A commit reported to bug `bug` (its commit> notice), or a refusal: the cards on the page tied to it check again. */
export function refreshEvidence(bug: number): void {
  for (const panel of document.querySelectorAll<HTMLElement>(`.task-evidence[data-bug="${bug}"]`)) checks.get(panel)?.();
}

/** A commit's hash: its first 12 digits; a tap (or Enter) shows the whole of it, and again the short form. */
function hash(sha: string): HTMLButtonElement {
  const code = h("button", "task-evidence-sha", sha.slice(0, 12)) as HTMLButtonElement;
  code.type = "button";
  code.title = sha;
  code.setAttribute("aria-label", `Commit ${sha}`);
  code.addEventListener("click", () => {
    code.textContent = code.textContent === sha ? sha.slice(0, 12) : sha;
  });
  return code;
}

registerExtension({
  id: "inbox",
  order: 40,
  // Yours, not the conversation's (Can, #10037): a Workspace item of its own, beside whatever is open on the left.
  scope: "global",
  title: () => (openTotal() > 0 ? `Your inbox · ${openTotal()} open` : "Your inbox"),
  applies: () => !!state.me,
  // ✉ in the rail, with the count of what is open: yellow, red while some is unread.
  rail: {
    icon: "mail",
    label: () => (openTotal() > 0 ? `Your inbox, ${openTotal()} open` : "Your inbox"),
    title: railTitle,
    badge: () => (openTotal() > 0 ? { text: String(openTotal()), tone: counts.unread > 0 ? "unread" : "open" } : undefined),
  },
  render: (body) => {
    const root = h("div", "inbox pane-pad");
    // A task's #number opens its message: on phones, out of the inbox and with the way back.
    root.addEventListener("click", (event) => {
      if ((event.target as Element).closest("a.msg-ref")) leaveForMessage();
    });
    const bar = h("div", "inbox-bar");
    for (const [value, label] of [["mine", "For me"], ["assigned", "Assigned by me"]] as const) {
      const b = h("button", value === box ? "inbox-box active" : "inbox-box", label);
      b.type = "button";
      b.addEventListener("click", () => {
        box = value;
        saveState("inbox", { box, showClosed });
        void refreshInbox();
      });
      bar.append(b);
    }
    root.append(bar);
    // This filters tasks only, not "Waiting for your answer". Keep it beside the task lists instead of the Inbox
    // close button, where "closed too" looked like another way to close the pane (Ümit #16125, #16126).
    const answers = box === "mine" && renderWaiting(root);
    const completed = h("label", "inbox-closed");
    completed.title = "Include completed, rejected and withdrawn tasks; messages waiting for your answer are unchanged";
    const check = h("input");
    check.type = "checkbox";
    check.checked = showClosed;
    check.addEventListener("change", () => {
      showClosed = check.checked;
      saveState("inbox", { box, showClosed });
      void refreshInbox();
    });
    completed.append(check, " Show completed tasks");
    root.append(completed);
    // Under "For me": my own tasks, then those others gave me.
    const own = box === "mine" && renderOwnTasks(root);
    if (!data) root.append(h("p", "check-note", "Loading…"));
    else if (data.messages.length === 0) {
      if (!own && !answers) root.append(h("p", "check-note", box === "mine" ? "No tasks for you. Make any message a task for yourself with its task button (hover, or tap it on a phone)." : "No tasks you assigned."));
    } else {
      if (own || answers) root.append(h("h3", "inbox-section", "Given to you"));
      const list = h("ul", "inbox-list");
      const byId = new Map(data.conversations.map((c) => [c.id, c]));
      for (const message of data.messages) list.append(renderCard(message, byId.get(message.conversationId)));
      root.append(list);
    }
    body.replaceChildren(root);
  },
  shown: (on) => {
    visible = on;
    if (on) markShownRead();
  },
});

// Showing your inbox again ends the phone's way back.
onWorkspaceChange(() => {
  if (tabShown("inbox")) dom.inboxReturn.hidden = true;
});
dom.inboxReturn.addEventListener("click", () => toggleGlobal("inbox"));
