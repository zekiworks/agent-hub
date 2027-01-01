// Right-pane extension "Live": the status and live output of the agent whose page is open (its DM). The output is
// streamed only while the Live tab is visible and the browser tab is in front (Can, 15 Nov: moved out of the header).
import type { ActivityEvent, AgentSession, ViewerServerFrame } from "@agent-bus/protocol";
import { elapsed, relativeTime, shortPath, toolName } from "./format";
import { holdText, mayStop, stopButton } from "./hosted";
import { h } from "./html";
import { renderMarkdown } from "./markdown";
import { paneView, registerExtension } from "./pane";
import { sendViewer } from "./socket";
import { directAgentOf, state, type View } from "./state";
import { mentionNodes } from "./text";

/** If the agent sends no replay within this long, its session predates live output. */
const NO_STREAM_AFTER_MS = 3000;

/**
 * Coding tools whose adapter never reports busy or idle (README, "See what is happening"): the MCP bridge of Qwen Code
 * and Grok Build. Restarting them shows no more, so the State line says so instead (1.2.2 new-user pass).
 */
const NO_STATUS_HARNESSES = new Set(["qwen", "grok"]);

/** The extension's own elements: the status list, who can watch, then the live output under a small head. */
const info = h("div", "live-info");
/**
 * Live may hold private information, so it is only for people given it (Can #29464, #29471, Ümit #33597); said where it
 * opens, with what it shows.
 */
const privacy = h(
  "p",
  "live-shared",
  "Live shows this agent's prompts, tool results and the messages others send it, so it may contain private information. Only people the Hub's owner gave this agent's Live can view it."
);
const outputNote = h("span", "agent-output-note");
const outputHead = h("div", "agent-output-head");
outputHead.append(h("span", "", "Live output"), outputNote);
const output = h("div", "agent-output");
const root = h("div", "live-pane pane-pad");
root.append(info, privacy, outputHead, output);

const live = {
  /** The Live tab is visible (pane open on it). */
  visible: false,
  /** Agent the server was last told this page watches. */
  sent: null as string | null,
  agentId: null as string | null,
  entries: new Map<string, ActivityEvent>(),
  replayed: false,
  silentTimer: undefined as Timer | undefined,
  silent: false,
  /** The Hub refused this agent's Live (not given it, or the grant, role or session ended while watching). */
  denied: null as string | null,
};

/** The session picked on an agent's page: its live output is shown and messages go to it (else: the latest). */
const chosen = new Map<string, number>();

/** The session of `agentId` picked on its page, while that session is live. */
export function chosenSession(agentId: string): number | undefined {
  const n = chosen.get(agentId);
  const agent = state.participants.find((p) => p.id === agentId);
  return n !== undefined && agent?.sessions?.some((s) => s.n === n) ? n : undefined;
}

/** "Sessions" row: one chip per live session; picking one sends messages there and shows its live output. */
function sessionChips(agentId: string, sessions: AgentSession[]): HTMLElement {
  const latest = sessions.reduce((a, b) => (b.activeAt > a.activeAt ? b : a));
  const picked = chosenSession(agentId);
  const row = h("span", "session-chips");
  for (const s of sessions) {
    const label = `${agentId}-${s.n} · ${s.status?.state ?? "online"}${s.n === latest.n ? " · latest" : ""}`;
    const chip = h("button", `session-chip${(picked ?? latest.n) === s.n ? " on" : ""}`, label);
    chip.type = "button";
    chip.title =
      picked === s.n
        ? "Messages go to this session; click again to follow the latest one"
        : "Send messages to this session and show its live output";
    chip.addEventListener("click", () => {
      if (picked === s.n) chosen.delete(agentId);
      else chosen.set(agentId, s.n);
      live.entries.clear();
      live.replayed = false;
      renderLive();
      syncWatch(true);
    });
    row.append(chip);
  }
  return row;
}

/** The agent of `view` (its DM, or a draft to it), if it is an agent. */
function agentOf(view: View | undefined) {
  const agentId = view ? directAgentOf(view) : undefined;
  return agentId ? state.participants.find((p) => p.id === agentId && p.kind === "agent") : undefined;
}

/** The agent the pane shows (its source may be another conversation than the open one). */
function pageAgent() {
  return agentOf(paneView());
}

/**
 * Whether I may watch `agent`'s Live: universal_reader, or that agent's Live given to me. The Hub checks too, and stops
 * the stream when it is taken away (live-denied).
 */
function liveReader(agent: string | undefined): boolean {
  return state.roles.includes("universal_reader") || (agent !== undefined && state.liveAgents.includes(agent));
}

/** Draws the status of the agent whose page is open (called on every sidebar redraw: status changes live). */
export function renderLive(): void {
  const agent = pageAgent();
  if (!agent) {
    syncWatch();
    return;
  }
  const rows: Array<[string, string | HTMLElement]> = [];
  const status = agent.online ? agent.status : undefined;
  if (!agent.online) {
    rows.push(["State", `offline · last seen ${relativeTime(agent.lastSeenAt)}`]);
  } else if (!status) {
    rows.push([
      "State",
      agent.harness && NO_STATUS_HARNESSES.has(agent.harness)
        ? `online · ${toolName(agent.harness)} does not report busy or idle`
        : "online · no status reported (session started before status reporting; restart it to see more)",
    ]);
  } else {
    rows.push(["State", h("span", `agent-state agent-${status.state}-text`, `${status.state} for ${elapsed(status.since)}`)]);
    const hold = holdText(agent);
    if (hold) rows.push(["Holds", hold]);
    if (status.state === "busy" && status.tool) {
      rows.push(["Running", `${status.tool}${status.toolSince ? ` for ${elapsed(status.toolSince)}` : ""}`]);
    }
    if (status.state === "busy" && status.activity) rows.push(["Doing", status.activity]);
  }
  if (agent.online && agent.waiting !== undefined) {
    rows.push([
      "Waiting",
      agent.waiting === 0
        ? "no Hub messages waiting"
        : `${agent.waiting} Hub message${agent.waiting === 1 ? "" : "s"} delivered, not seen by its model yet`,
    ]);
  }
  const where = [agent.path ? shortPath(agent.path) : "", agent.host ?? "", agent.harness ? toolName(agent.harness) : ""].filter(Boolean).join(" · ");
  if (where) rows.push(["Where", where]);
  if (agent.hosted) rows.push(["Runs", `in Agent Hub, started by @${agent.hosted.person} with ${agent.hosted.tool}${agent.hosted.level ? `, level ${agent.hosted.level}` : ""}`]);
  if (agent.sessions && agent.sessions.length > 1) rows.push(["Sessions", sessionChips(agent.id, agent.sessions)]);
  const list = h("dl", "agent-panel-list");
  for (const [label, value] of rows) {
    const dd = h("dd");
    dd.append(value);
    list.append(h("dt", "", label), dd);
  }
  const stop = h("div", "hosted-buttons");
  if (agent.online && status?.state === "busy" && status.hold !== "stopping" && mayStop(agent)) {
    const note = h("span", "inbox-note");
    stop.append(stopButton(agent.id, note), note);
  }
  info.replaceChildren(list, ...(stop.childElementCount > 0 ? [stop] : []));
  syncWatch();
  renderLiveOutput();
}

/** The agent to watch now: its page is open, the Live tab is visible and the browser tab is in front. */
function wantedWatch(): string | null {
  const agent = pageAgent();
  if (!live.visible || document.visibilityState !== "visible" || !liveReader(agent?.id)) return null;
  return agent?.online && live.denied !== agent.id ? agent.id : null;
}

/** Tells the server which agent this page watches when that changes (and after reconnects, `force`). */
export function syncWatch(force = false): void {
  const wanted = wantedWatch();
  if (wanted !== live.agentId) {
    live.agentId = wanted;
    live.entries.clear();
    live.replayed = false;
    live.silent = false;
    clearTimeout(live.silentTimer);
    live.silentTimer = undefined;
  }
  if (!force && wanted === live.sent) return;
  const session = wanted ? chosenSession(wanted) : undefined;
  if (!sendViewer({ type: "watch", agentId: wanted, ...(session === undefined ? {} : { session }) })) return;
  live.sent = wanted;
  if (wanted !== null && !live.replayed) {
    clearTimeout(live.silentTimer);
    live.silentTimer = setTimeout(() => {
      if (live.agentId === wanted && !live.replayed) {
        live.silent = true;
        renderLiveOutput();
      }
    }, NO_STREAM_AFTER_MS);
  }
}

/**
 * The agents whose Live I was given changed (the participants frame says, Ümit #33597): one given again after a refusal
 * is watched again, without a reload (Codex #33811).
 */
export function setLiveAgents(agents: string[]): void {
  const before = state.liveAgents;
  state.liveAgents = agents;
  if (live.denied !== null && agents.includes(live.denied) && !before.includes(live.denied)) live.denied = null;
  if (agents.length !== before.length || agents.some((a, i) => a !== before[i])) renderLive();
}

/** The Hub refused `agentId`'s Live, or stopped it (role or session ended): no more output, and say why. */
export function applyLiveDenied(agentId: string): void {
  live.denied = agentId;
  live.entries.clear();
  live.replayed = false;
  live.sent = null;
  live.agentId = null;
  renderLiveOutput();
}

export function applyActivity(frame: Extract<ViewerServerFrame, { type: "activity" }>): void {
  if (frame.agentId !== live.agentId) return;
  if (frame.replay) {
    live.entries.clear();
    live.replayed = true;
    live.silent = false;
  }
  for (const event of frame.events) live.entries.set(event.id, event);
  renderLiveOutput();
}

function renderActivityEntry(event: ActivityEvent): HTMLElement {
  if (event.kind === "user") {
    const text = event.text.length > 1200 ? `${event.text.slice(0, 1199)}…` : event.text;
    return h("div", "act act-user", text);
  }
  if (event.kind === "assistant") {
    const wrap = h("div", `act act-assistant${event.done ? "" : " act-streaming"}`);
    if (event.thinking) {
      const thought = h("div", "act-thinking msg-text");
      thought.append(...renderMarkdown(event.thinking, mentionNodes));
      wrap.append(thought);
    }
    if (event.text) {
      const text = h("div", "msg-text");
      text.append(...renderMarkdown(event.text, mentionNodes));
      wrap.append(text);
    }
    return wrap;
  }
  const el = h("div", `act act-tool act-${event.state}`);
  const head = h("div", "act-tool-head");
  head.append(h("span", "act-tool-name", event.name));
  if (event.intent) head.append(h("span", "act-tool-intent", event.intent));
  head.append(h("span", "act-tool-state", event.state === "running" ? "running…" : event.state === "error" ? "error" : "done"));
  el.append(head);
  if (event.input) el.append(h("pre", "act-tool-input", event.input));
  if (event.output) el.append(h("pre", "act-tool-output", event.output));
  return el;
}

function renderLiveOutput(): void {
  if (live.agentId === null) {
    outputNote.textContent = "";
    const agent = pageAgent();
    const refused = !liveReader(agent?.id) || (agent !== undefined && live.denied === agent.id);
    output.replaceChildren(
      h("div", "act-note", refused ? `@${agent?.id ?? "this agent"}'s Live is private to it. Ask the Hub's owner to give it to you (agent-hub live ${state.me || "YOU"} --grant ${agent?.id ?? "AGENT"}, on the Hub's machine).` : "Shown while the agent is online.")
    );
    return;
  }
  if (!live.replayed) {
    outputNote.textContent = "";
    output.replaceChildren(
      h(
        "div",
        "act-note",
        live.silent
          ? "This agent's session does not stream its output yet; it needs an omp restart."
          : "Connecting…"
      )
    );
    return;
  }
  outputNote.textContent = "live";
  const box = output;
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const entries = [...live.entries.values()];
  box.replaceChildren(
    ...(entries.length > 0 ? entries.map(renderActivityEntry) : [h("div", "act-note", "Nothing yet in this session.")])
  );
  if (stick) box.scrollTop = box.scrollHeight;
}

document.addEventListener("visibilitychange", () => syncWatch());

registerExtension({
  id: "live",
  order: 0,
  title: () => "Live",
  applies: (view) => agentOf(view) !== undefined,
  // One agent's Live, whether opened in its DM, a group with it or a draft to it: one tab (Can #13103).
  subject: (view) => agentOf(view)?.id,
  render: (body) => {
    if (root.parentElement !== body) body.replaceChildren(root);
    renderLive();
  },
  shown: (visible) => {
    live.visible = visible;
    syncWatch();
    if (visible) renderLive();
  },
});
