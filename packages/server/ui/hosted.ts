// Agents that run in Agent Hub itself (packages/acp-host; Can #50755), on the website: the cards that wait for who
// started one (what its tool asks, a turn that was cut off, its last words when it did not reply, why it is paused),
// under the message that led to them and in the Inbox; the line everybody else reads there; Stop, on the agent's page;
// and the question whether a computer may run agents for me. A tool's words are shown as text, never as markup.
import { HOSTED_NOTE, type HostedCard, type HostedKeyRequest, type HostedNote, type HostedOption, type HostedOverview, type Message, type Participant } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { confirmed } from "./confirm";
import { dom } from "./dom";
import { errorText, relativeTime, shortPath } from "./format";
import { el, h } from "./html";
import { placeRequests } from "./machines";
import { refreshPane, renderRail } from "./pane";
import { navigate } from "./routing";
import { state } from "./state";
import { mentionNodes } from "./text";

let mine: HostedOverview = { cards: [], agents: [], computers: [] };
let asked = 0;
let shown = 0;

/** Fetches what waits for me (at boot, and on each `hosted` frame). */
export async function refreshHosted(): Promise<void> {
  if (!state.me) return;
  const turn = ++asked;
  let now: HostedOverview;
  try {
    now = await api<HostedOverview>("/api/hosted");
  } catch {
    return; // Offline: the page asks again when it is back.
  }
  if (turn < shown) return;
  shown = turn;
  mine = now;
  for (const box of document.querySelectorAll<HTMLElement>(".hosted-box")) {
    const message = boxes.get(box);
    if (message) draw(box, message);
  }
  dom.newAgentBtn.hidden = mine.computers.length === 0;
  renderRail();
  refreshPane("inbox");
}

/** The cards I have not decided yet. */
export function hostedWaiting(): HostedCard[] {
  return mine.cards.filter((card) => card.answer === undefined);
}

// ---- Cards ----

/** Invisible or direction-changing characters, shown as their code (Codex #33748: what runs is what is read). */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export function visibleText(text: string): Node[] {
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

const TITLES: Record<HostedCard["kind"], string> = {
  permission: "asks for your yes",
  interrupted: "was cut off in the middle of its work",
  finished: "finished without a reply",
  paused: "is paused",
};

const line = (...parts: Array<string | Node>): HTMLElement => {
  const p = h("p", "hosted-line");
  p.append(...parts);
  return p;
};
const block = (text: string): HTMLElement => {
  const pre = h("pre", "task-command");
  pre.append(...visibleText(text));
  return pre;
};
const code = (text: string): HTMLElement => {
  const c = h("code");
  c.append(...visibleText(text));
  return c;
};

/** All of what the tool asks, never cut or scrolled out of sight; what it did not say is said to be missing. */
function asks(card: HostedCard): HTMLElement[] {
  const { detail } = card;
  if (detail.text !== undefined) return [line(detail.text)];
  const out: HTMLElement[] = [];
  const edits = (detail.changes?.length ?? 0) > 0 || (detail.paths?.length ?? 0) > 0;
  if (detail.command !== undefined) {
    const lines = detail.command.split("\n").length;
    out.push(line(`${detail.title ? "With " : "To run"}`, ...(detail.title ? [code(detail.title)] : []), lines > 1 ? `, ${lines} lines, all below:` : ":"), block(detail.command));
  } else {
    if (detail.title || detail.words) out.push(line("It says: ", ...visibleText([detail.title, detail.words].filter(Boolean).join(" · "))));
    if (!edits) out.push(line(h("strong", "", "Command not given.")));
  }
  if (detail.input !== undefined) out.push(line(detail.command === undefined ? "All it gave:" : "With it:"), block(detail.input));
  for (const path of detail.paths ?? []) out.push(line("File: ", code(path)));
  for (const change of detail.changes ?? []) {
    out.push(line("Changes ", code(change.path), change.before ? " from:" : ", new:"));
    if (change.before) out.push(block(change.before), line("to:"));
    out.push(block(change.after));
  }
  if (detail.folder !== undefined) out.push(line("In ", code(detail.folder)));
  else if (detail.command !== undefined) {
    const started = mine.agents.find((a) => a.id === card.agent)?.folder;
    out.push(line("Folder not given", ...(started ? ["; the agent was started in ", code(started)] : []), "."));
  }
  return out;
}

function content(card: HostedCard): HTMLElement[] {
  if (card.kind === "permission") return asks(card);
  const { text, done } = card.detail;
  if (card.kind === "finished") return [line("Its last words, which only you see:"), block(text ?? "")];
  if (card.kind === "paused") return [block(text ?? "")];
  return [
    line(text ?? ""),
    ...(done?.length ? [line("What it was seen doing:"), block(done.join("\n"))] : []),
    ...(card.options.some((o) => o.id === "continue") ? [line("Nothing is sent twice by itself. “Let the agent check” starts a new turn that is to look and change nothing; “Continue” has it check and finish the rest.")] : []),
  ];
}

/** The tool's own options in its own words; the colour and the warning follow their kind, not the label. */
function optionButton(card: HostedCard, option: HostedOption, note: HTMLElement): HTMLButtonElement {
  const refuses = option.kind.startsWith("reject");
  const button = h("button", `btn inbox-btn${refuses ? " hosted-no" : option.kind === "allow_once" || option.id === "continue" || option.id === "send" || option.id === "start" || option.id === "again" ? " btn-primary" : ""}`);
  button.type = "button";
  button.append(...visibleText(option.name));
  if (option.kind === "allow_always") button.title = "The tool then stops asking for what it means by this; Agent Hub can't see how much that covers";
  if (option.kind === "reject_always") button.title = "The tool then refuses this by itself";
  button.addEventListener("click", () => {
    const buttons = button.parentElement!.querySelectorAll("button");
    for (const b of buttons) b.disabled = true;
    note.textContent = "";
    postJson(`/api/hosted/cards/${card.id}/answer`, { option: option.id }).then(
      () => void refreshHosted(),
      (error) => {
        note.textContent = errorText(error);
        for (const b of buttons) b.disabled = false;
        void refreshHosted();
      }
    );
  });
  return button;
}

function cardNode(card: HostedCard, inInbox: boolean): HTMLElement {
  const box = h("div", `hosted-card hosted-${card.kind}`);
  box.dataset.card = card.id;
  const head = h("p", "hosted-head");
  head.append(h("strong", "", `@${card.agent} ${TITLES[card.kind]}`), ` · ${relativeTime(card.at)}`);
  box.append(head);
  if (card.seq !== undefined && (inInbox || (card.asker && card.asker !== state.me))) {
    const from = card.asker === state.me ? "your message" : `@${card.asker}'s message`;
    box.append(line(...mentionNodes(`For ${from} #${card.seq}`)));
  }
  if (card.answer !== undefined) {
    const chosen = card.options.find((o) => o.id === card.answer)?.name ?? card.answer;
    const agent = state.participants.find((p) => p.id === card.agent);
    box.append(line(`You chose “${chosen}”. ${agent?.online ? "The agent is taking it in…" : "The agent is offline and gets it when it is back."}`));
    return box;
  }
  box.append(...content(card));
  const note = h("span", "inbox-note");
  note.setAttribute("role", "status");
  const buttons = h("div", "hosted-buttons");
  buttons.append(...card.options.map((option) => optionButton(card, option, note)));
  if (card.kind === "permission") buttons.append(stopButton(card.agent, note));
  box.append(buttons, note);
  return box;
}

// ---- Under a message ----

const boxes = new WeakMap<HTMLElement, Message>();
const SAYS: Record<HostedNote["state"], (agent: string, person: string) => string> = {
  permission: (agent, person) => `⏳ @${agent} waits for @${person}'s yes`,
  interrupted: (agent, person) => `⏸ @${agent} was cut off; @${person} decides how it goes on`,
  finished: (agent) => `@${agent} finished without a reply`,
};

/** What hosted agents have to say under `message`: my cards to me, one line to the others. */
export function hostedUnder(message: Message): HTMLElement | undefined {
  if (message.deletedAt || !message.ext?.[HOSTED_NOTE]) return undefined;
  const box = h("div", "hosted-box");
  boxes.set(box, message);
  draw(box, message);
  return box;
}

function draw(box: HTMLElement, message: Message): void {
  const notes = Object.entries((message.ext?.[HOSTED_NOTE]?.data ?? {}) as Record<string, HostedNote>);
  box.replaceChildren(
    ...notes.flatMap(([agent, note]) => {
      const cards = mine.cards.filter((card) => card.agent === agent && card.seq === message.seq);
      if (cards.length > 0) return cards.map((card) => cardNode(card, false));
      const says = h("p", "msg-check-line");
      says.append(...mentionNodes(SAYS[note.state](agent, note.person)));
      return [says];
    })
  );
}

// ---- The Inbox ----

/** "Your agents wait for you", at the top of the Inbox; whether there was anything. */
export function renderHosted(root: HTMLElement): boolean {
  if (mine.cards.length === 0) return false;
  root.append(h("h3", "inbox-section", "Your agents wait for you"), ...mine.cards.map((card) => cardNode(card, true)));
  return true;
}

// ---- Stop ----

/** Ends the agent's turn; whoever started it, and administrators. */
export function stopButton(agentId: string, note: HTMLElement): HTMLButtonElement {
  const button = h("button", "btn inbox-btn hosted-stop", "■ Stop its turn");
  button.type = "button";
  button.title = `@${agentId} stops what it is doing; messages that came meanwhile are its next turn`;
  button.addEventListener("click", () => {
    button.disabled = true;
    postJson("/api/hosted/stop", { agent: agentId }).then(
      () => (note.textContent = "Stopping…"),
      (error) => {
        button.disabled = false;
        note.textContent = errorText(error);
      }
    );
  });
  return button;
}

export const mayStop = (agent: Participant): boolean => agent.hosted !== undefined && (agent.hosted.person === state.me || state.roles.includes("admin"));

const HOLDS: Record<string, string> = { asks: "waits for a yes", stopping: "stopping", interrupted: "was cut off and waits for a decision", paused: "paused", terminal: "open in a terminal; messages wait" };

/** What holds `agent` up, in words, or undefined. */
export function holdText(agent: Participant): string | undefined {
  const hold = agent.online ? agent.status?.hold : undefined;
  if (!hold) return undefined;
  return agent.hosted && hold !== "stopping" && hold !== "terminal" ? `${HOLDS[hold]} (@${agent.hosted.person})` : HOLDS[hold];
}

// ---- + Agent ----

dom.newAgentBtn.addEventListener("click", () => newAgent());

/** Starts an agent where one of my computers allows it (`agent-hub acp allow` there), and opens my DM with it. */
function newAgent(): void {
  const places = mine.computers.flatMap((computer) => computer.offers.map((offer) => ({ computer, offer })));
  if (places.length === 0) return;
  const dialog = h("dialog", "dialog ask-dialog");
  const form = h("form");
  const field = (text: string, control: HTMLElement): HTMLLabelElement => {
    const label = h("label", "", text);
    label.append(control);
    return label;
  };
  const where = h("select");
  places.forEach(({ computer, offer }, i) => where.append(new Option(`${offer.tool} in ${offer.folder.split("/").at(-1)}, on ${computer.machine}`, String(i))));
  const level = h("select");
  const levels = field("What it may do without asking you", level);
  const about = h("p", "dialog-hint");
  const folder = h("p", "dialog-hint hosted-folder");
  const beside = h("p", "dialog-hint");
  const name = h("input");
  name.type = "text";
  name.maxLength = 48;
  name.autocomplete = "off";
  name.placeholder = "its folder and tool";
  const problem = h("p", "agent-request-error");
  problem.setAttribute("role", "alert");
  const describe = (): void => {
    const { offer } = places[Number(where.value)]!;
    about.textContent = offer.levels.length > 0 ? (offer.levels.find((l) => l.id === level.value)?.description ?? "") : (offer.unasked ?? "");
  };
  const place = (): void => {
    const { offer } = places[Number(where.value)]!;
    level.replaceChildren(...offer.levels.map((l) => new Option(l.name, l.id)));
    if (offer.levels.some((l) => l.id === "default")) level.value = "default";
    levels.hidden = offer.levels.length === 0;
    const there = mine.agents.filter((agent) => agent.folder === offer.folder).map((agent) => `@${agent.id}`);
    folder.textContent = shortPath(offer.folder);
    beside.textContent = there.length > 0 ? `${there.join(" and ")} also ${there.length > 1 ? "work" : "works"} in this folder. They can overwrite each other's changes.` : "";
    describe();
  };
  where.addEventListener("change", place);
  level.addEventListener("change", describe);
  place();
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => dialog.close());
  const start = h("button", "btn btn-primary", "Start");
  start.type = "submit";
  const actions = h("div", "dialog-actions");
  actions.append(cancel, start);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const { computer, offer } = places[Number(where.value)]!;
    start.disabled = true;
    start.textContent = "Starting…";
    problem.textContent = "";
    try {
      const body = { computer: computer.id, offer: offer.id, ...(offer.levels.length > 0 ? { level: level.value } : {}), ...(name.value.trim() ? { name: name.value.trim() } : {}) };
      const started = await confirmed(() => postJson<{ agent: string }>("/api/hosted/start", body));
      if (started) {
        dialog.close();
        return navigate({ kind: "draft", to: [started.agent] });
      }
    } catch (error) {
      problem.textContent = errorText(error);
    }
    start.disabled = false;
    start.textContent = "Start";
  });
  form.append(h("h2", "", "New agent"), field("Where", where), folder, beside, levels, about, field("Name (optional)", name), problem, actions);
  dialog.append(form);
  dialog.setAttribute("aria-label", "New agent");
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// ---- A computer that asks ----

/** The address `agent-hub acp` prints, #/host/ABC-DEF: asks once whether that computer may run agents for me. */
export async function askedByComputer(): Promise<void> {
  const found = /^#\/host\/([A-Za-z0-9-]{6,8})$/.exec(location.hash);
  if (!found || !state.me) return;
  history.replaceState(history.state, "", `${location.pathname}#/c/all`);
  const card = h("div", "agent-request");
  const error = h("div", "agent-request-error");
  const close = (): void => card.remove();
  el("requests").prepend(card);
  placeRequests();
  let request: HostedKeyRequest;
  try {
    request = await api<HostedKeyRequest>(`/api/hosted/keys/${encodeURIComponent(found[1]!)}`);
  } catch (err) {
    const ok = h("button", "btn", "Close");
    ok.type = "button";
    ok.addEventListener("click", close);
    return card.replaceChildren(h("div", "agent-request-title", "This computer can't run agents for you yet"), h("div", "agent-request-what", errorText(err)), ok);
  }
  const actions = h("div", "agent-request-actions");
  const decide = (label: string, allow: boolean): HTMLButtonElement => {
    const button = h("button", `btn${allow ? " btn-primary" : ""}`, label);
    button.type = "button";
    button.addEventListener("click", () => {
      postJson(`/api/hosted/keys/${request.code}`, { allow }).then(close, (err) => (error.textContent = errorText(err)));
    });
    return button;
  };
  actions.append(decide("Allow", true), decide("Don't allow", false));
  const line = h("div", "agent-request-code", "Code ");
  line.append(h("strong", "agent-request-code-value", request.code), ". Allow only if the command you ran there shows the same code.");
  card.replaceChildren(
    h("div", "agent-request-title", `Run agents on ${request.machine} for you, @${state.me}?`),
    h("div", "agent-request-what", "Agents started there with “agent-hub acp” then work in your name: what they want to do is asked of you, and nobody else."),
    ...(request.known ? [] : [h("div", "agent-request-what", "This computer is new to this Hub: you let its agents on it, too.")]),
    line,
    actions,
    error
  );
}
