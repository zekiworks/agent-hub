// The bus's live state: the agents' and viewers' sockets and everything sent over them (participant lists with
// status, deliveries, receipts, live-output watching). Everything else is in the database.
import {
  type HostedAgentInfo,
  type HostedOrder,
  replyAddress,
  threadPath,
  RETIRED_AFTER_DAYS,
  shouldWake,
  senderLevel,
  SYSTEM_AGENT_ID,
  SYSTEM_SOURCE_AGENT_IDS,
  type AgentServerFrame,
  type AgentSession,
  type AgentStatus,
  type Bookmark,
  type CallState,
  type OwnTask,
  type ReadMark,
  type Conversation,
  type DeliveryWhere,
  type PathThread,
  type ExpiredFrame,
  type Message,
  type NotifyFromChoices,
  type Participant,
  type Receipt,
  type ReceiptFrame,
  type ViewerServerFrame,
} from "@agent-bus/protocol";
import { readable } from "./conversations";
import type { BusDatabase, ParticipantRecord } from "./db";

const HIDDEN_SYSTEM_SOURCES = new Set<string>(SYSTEM_SOURCE_AGENT_IDS);
/** RETIRED_AFTER_DAYS (Can #26164; one number in @agent-bus/protocol for the Hub and the website) in ms. */
export const RETIRED_AFTER_MS = RETIRED_AFTER_DAYS * 24 * 3600_000;

/** How long a session keeps its number after its last connection closed (a reconnect after a short drop). */
const SESSION_HOLD_MS = 60_000;
/** An agent whose connections dropped this many times within FLAP_WINDOW_MS is reported offline with an error. */
export const FLAP_DROPS = 4;
export const FLAP_WINDOW_MS = 2 * 60_000;

export type SocketData =
  | {
      kind: "agent";
      host: string | null;
      path: string | null;
      name: string | null;
      harness: string | null;
      /** SHA-256 of the agent's token (query `token`): it must be approved, and binds or must match the id. */
      tokenHash: string | null;
      /** The network address the connection came from (shown when asking a person to allow the token). */
      addr: string | null;
      /**
       * The session this connection belongs to: the harness's key (query `session`, one per window or task, kept
       * across reconnects), or a key of its own for harnesses that send none.
       */
      sessionKey: string;
      /** The session's number within the agent (from 1); 0 until joined. */
      sessionNo: number;
      /** Last time this connection joined or started working: messages that name no session go to the latest. */
      activeAt: number;
      /** When this connection joined (0 until then); never moved by activity. */
      joinedAt: number;
      /** Deliveries sent here and not acked yet: handed to another session if this one goes away. */
      inflight: Set<number>;
      /**
       * Messages this agent gets once more, edited (Hub.edited): an ack names the message, not which copy of it (Codex
       * #41262, #41276). "waiting": the new copy goes out here once the earlier one, still on its way, is acknowledged;
       * "sent": the next ack is the new one's; "seen": as "sent", and the model was given a copy meanwhile. The new copy
       * went to another connection, so nothing this one says is about it: "old", or "old-due" while its ack of the
       * earlier copy is still to come.
       */
      again: Map<number, "waiting" | "sent" | "seen" | "old" | "old-due">;
      /** Assigned on open; "" until joined. */
      id: string;
      /** Latest status this connection reported, when, and when its first report arrived. */
      status?: AgentStatus;
      statusAt?: number;
      reportingSince?: number;
      /** The person is closing this session on purpose (frame `leaving`): its close is not a loss to restore. */
      leaving?: boolean;
    }
  | {
      kind: "viewer";
      /** Signed in (passkey session or approved agent token, at upgrade or by the first frame); before that it gets nothing. */
      signedIn: boolean;
      /** The person signed in, if a person (an agent token sees only what agents may read). */
      human?: string;
      /** Their session token, checked again while they watch Live: signing out ends the stream (Codex #29466). */
      session?: string;
      /** The one agent an agent key named (Can #29509), and that key, checked again while it watches Live. */
      agent?: string;
      agentKey?: string;
      /** Agent whose live output this viewer watches, and which session (undefined: its most recently active one). */
      watching?: string;
      watchingSession?: number;
      /** When the page last said it is in front (frame "visible"); undefined while it is in the background. */
      visibleAt?: number;
      /** Whose "doing" lines its last participants frame carried ("*": all; ids): changed, it gets them again. */
      liveShown?: string;
    }
  /** A person's channel of a voice call (calls.ts), for its sound or its cameras; `person` once its first frame signed it in. */
  | { kind: "call"; carries: "sound" | "pictures"; person?: string };

export type Socket = Bun.ServerWebSocket<SocketData>;

/**
 * `participants` without the "doing" line of agents' status: it is written from the agent's work and may hold private
 * human information, so like Live it is only for those who may watch that agent's Live (Can #29471, Ümit #33597):
 * `keep` names the agents whose line stays. State, tool and times stay.
 */
export function redactActivity(participants: Participant[], keep: ReadonlySet<string> = new Set()): Participant[] {
  const strip = (status: AgentStatus): AgentStatus => {
    const { activity: _, ...rest } = status;
    return rest;
  };
  return participants.map((p) => {
    // The agent's line and every session's own (Codex #33810).
    const sessionsHave = p.sessions?.some((s) => s.status?.activity !== undefined) === true;
    if (keep.has(p.id) || (p.status?.activity === undefined && !sessionsHave)) return p;
    return {
      ...p,
      ...(p.status ? { status: strip(p.status) } : {}),
      ...(p.sessions && sessionsHave ? { sessions: p.sessions.map((s) => (s.status?.activity === undefined ? s : { ...s, status: strip(s.status) })) } : {}),
    };
  });
}

export function sendFrame(ws: Socket, frame: AgentServerFrame | ViewerServerFrame): void {
  ws.send(JSON.stringify(frame));
}

type ReceiptWaiter = { done: (r: Receipt) => boolean; resolve: (came: boolean) => void };

export class Hub {
  /** Live agent sockets by participant id. */
  private readonly agentSockets = new Map<string, Set<Socket>>();
  private readonly viewers = new Set<Socket>();
  /** Viewers by the agent they watch; the agent streams while it has at least one. */
  private readonly watchers = new Map<string, Set<Socket>>();
  /** GET /api/messages/:seq?waitMs= callers, resolved once `done` holds for every receipt of the message. */
  private readonly receiptWaiters = new Map<number, Set<ReceiptWaiter>>();
  /** Agent sockets whose machine account's token waits for a person's decision, by token hash. */
  private readonly pending = new Map<string, Set<Socket>>();
  /**
   * Session numbers kept for a while after a session's last connection closed, so a session that reconnects after a
   * short drop keeps its number: agent id → session key → {number, until}.
   */
  private readonly heldSessions = new Map<string, Map<string, { n: number; until: number }>>();
  private lastStamp = 0;
  private viewerParticipantsTimer: Timer | undefined;
  private resourcesTimer: Timer | undefined;
  private conversationsTimer: Timer | undefined;
  /** When each agent's connections dropped, within the last FLAP_WINDOW_MS (see `connectionError`). */
  private readonly drops = new Map<string, number[]>();
  /** Per flapping agent: the broadcast that clears its error once the window has passed without drops. */
  private readonly flapTimers = new Map<string, Timer>();
  /** Set by `stop()`: the sockets closing after it must not start timers that would fire on the closed database. */
  private stopped = false;

  constructor(
    private readonly db: BusDatabase,
    /** The people of the Hub (--humans and those who signed up); other stored humans are not participants. */
    private readonly humans: Set<string>
  ) {}

  // ---- Participants ----

  /** Returns the participant if `id` may act as a writer: any stored agent or a configured human. */
  knownParticipant(id: string): ParticipantRecord | null {
    const record = this.db.getParticipant(id);
    if (!record) return null;
    return record.kind === "agent" || this.humans.has(record.id) ? record : null;
  }

  /** Agent `id` has a live connection. */
  isConnected(id: string): boolean {
    return (this.agentSockets.get(id)?.size ?? 0) > 0;
  }

  knownIds(): string[] {
    return this.knownRecords().map((p) => p.id);
  }

  private knownRecords(): ParticipantRecord[] {
    return this.db.listParticipants().filter((p) => p.kind === "agent" || this.humans.has(p.id));
  }

  isHuman(id: string): boolean {
    return this.humans.has(id);
  }

  /** A person who just signed up (Can #33343): a participant from now on, in every list at once. */
  addHuman(id: string): void {
    this.humans.add(id);
    this.broadcastParticipants();
  }

  /**
   * An agent offline and not seen for RETIRED_AFTER_DAYS (Can #26164, #26173): no recipient of any message (nothing is
   * held for it) and hidden from the website's lists. Nothing is deleted; joining again sets its last seen, and it is
   * back. The Hub's own agents (@system, @resources, …) never connect and never retire.
   */
  isRetired(record: ParticipantRecord, now = Date.now()): boolean {
    return (
      record.kind === "agent" &&
      record.lastSeenAt < now - RETIRED_AFTER_MS &&
      (this.agentSockets.get(record.id)?.size ?? 0) === 0 &&
      record.id !== SYSTEM_AGENT_ID &&
      !HIDDEN_SYSTEM_SOURCES.has(record.id) &&
      record.harness !== "bus"
    );
  }

  /** Ids of the agents connected now. */
  onlineAgentIds(): Iterable<string> {
    return this.agentSockets.keys();
  }

  /** Agent `id` is at work now, as its own session says. */
  isBusy(id: string): boolean {
    return this.statusOf(this.agentSockets.get(id) ?? [])?.state === "busy";
  }

  /** Status of a set of connections: a busy one beats an idle one; among equals, the latest report wins. */
  private statusOf(sockets: Iterable<Socket>): AgentStatus | undefined {
    let best: { status: AgentStatus; at: number } | undefined;
    for (const ws of sockets) {
      const data = ws.data;
      if (data.kind !== "agent" || !data.status) continue;
      const at = data.statusAt ?? 0;
      const busy = data.status.state === "busy";
      const bestBusy = best?.status.state === "busy";
      if (!best || (busy && !bestBusy) || (busy === bestBusy && at > best.at)) best = { status: data.status, at };
    }
    return best?.status;
  }

  // ---- Sessions: the windows or tasks of one agent, numbered from 1 ----

  /** The live sessions of `id`: number → its connections, joined order. */
  private sessionsMap(id: string): Map<number, Socket[]> {
    const sessions = new Map<number, Socket[]>();
    for (const ws of this.agentSockets.get(id) ?? []) {
      if (ws.data.kind !== "agent") continue;
      const list = sessions.get(ws.data.sessionNo) ?? [];
      list.push(ws);
      sessions.set(ws.data.sessionNo, list);
    }
    return sessions;
  }

  sessionsOf(id: string): AgentSession[] {
    return [...this.sessionsMap(id)]
      .map(([n, sockets]) => {
        const status = this.statusOf(sockets);
        const activeAt = Math.max(...sockets.map((ws) => (ws.data.kind === "agent" ? ws.data.activeAt : 0)));
        const joinedAt = Math.max(...sockets.map((ws) => (ws.data.kind === "agent" ? ws.data.joinedAt : 0)));
        return { n, ...(status ? { status } : {}), activeAt, joinedAt };
      })
      .sort((a, b) => a.n - b.n);
  }

  /**
   * The number for session `key` of agent `id`: the one it has (live, or held after a short drop), else the lowest
   * number no live or held session uses.
   */
  sessionNumber(id: string, key: string, now = Date.now()): number {
    const held = this.heldSessions.get(id);
    for (const [k, h] of held ?? []) if (h.until < now) held?.delete(k);
    for (const ws of this.agentSockets.get(id) ?? []) {
      if (ws.data.kind === "agent" && ws.data.sessionKey === key && ws.data.sessionNo > 0) return ws.data.sessionNo;
    }
    const mine = held?.get(key);
    if (mine) {
      held?.delete(key);
      return mine.n;
    }
    const used = new Set([...this.sessionsMap(id).keys(), ...[...(held?.values() ?? [])].map((h) => h.n)]);
    let n = 1;
    while (used.has(n)) n++;
    return n;
  }

  /** The live session number of `key` for agent `id`, if it is connected. */
  liveSessionNumber(id: string, key: string): number | undefined {
    for (const ws of this.agentSockets.get(id) ?? []) {
      if (ws.data.kind === "agent" && ws.data.sessionKey === key && ws.data.sessionNo > 0) return ws.data.sessionNo;
    }
    return undefined;
  }

  /**
   * A time for "this session is active now", strictly later than any given before, so two sessions that become
   * active in the same millisecond are still ordered.
   */
  activityStamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  /** Marks session `key` of `id` as just active (it wrote, or started working): it now gets un-numbered messages. */
  touchSession(id: string, key: string): void {
    const now = this.activityStamp();
    for (const ws of this.agentSockets.get(id) ?? []) {
      if (ws.data.kind === "agent" && ws.data.sessionKey === key) ws.data.activeAt = now;
    }
  }

  /**
   * Where a delivery for `id` goes: session `n` when given and live, else the most recently active session (all its
   * connections). Empty when the agent is offline: the message then waits for its next session.
   */
  deliveryTargets(id: string, n?: number): Socket[] {
    const sessions = this.sessionsMap(id);
    if (n !== undefined && sessions.has(n)) return sessions.get(n) ?? [];
    let best: { at: number; sockets: Socket[] } | undefined;
    for (const sockets of sessions.values()) {
      const at = Math.max(...sockets.map((ws) => (ws.data.kind === "agent" ? ws.data.activeAt : 0)));
      if (!best || at > best.at) best = { at, sockets };
    }
    return best?.sockets ?? [];
  }

  /** The most recently active session number of `id`, if online. */
  private latestSession(id: string): number | undefined {
    const target = this.deliveryTargets(id)[0];
    return target?.data.kind === "agent" ? target.data.sessionNo : undefined;
  }

  /**
   * Messages waiting for an agent's model, counted only since its status-reporting connection joined: a harness
   * that reports status also reports `seen`; older sessions never do, so their deliveries would count forever.
   */
  private waitingOf(id: string): number | undefined {
    let since: number | undefined;
    for (const ws of this.agentSockets.get(id) ?? []) {
      const data = ws.data;
      if (data.kind === "agent" && data.reportingSince !== undefined) {
        since = Math.min(since ?? data.reportingSince, data.reportingSince);
      }
    }
    return since === undefined ? undefined : this.db.waitingCount(id, since);
  }

  /** Why `id` counts as offline although it may be connected right now: its connections keep dropping. */
  private connectionError(id: string, now = Date.now()): string | undefined {
    const recent = (this.drops.get(id) ?? []).filter((t) => t > now - FLAP_WINDOW_MS);
    if (recent.length === 0) this.drops.delete(id);
    else this.drops.set(id, recent);
    if (recent.length < FLAP_DROPS) return undefined;
    return `Keeps reconnecting: ${recent.length} dropped connections in the last ${FLAP_WINDOW_MS / 60_000} minutes`;
  }

  toParticipant(record: ParticipantRecord): Participant {
    const connections = record.kind === "agent" ? (this.agentSockets.get(record.id)?.size ?? 0) : 0;
    const connectionError = record.kind === "agent" ? this.connectionError(record.id) : undefined;
    // Everyone gets everyone's settings; whom a person keeps quiet (Can #38941), the words they often say (Ümit #49791) and
    // whether they show when they are here (Ümit #47189) are theirs alone.
    const { notifyFrom: _, speechWords: _words, showPresence, ...settings } = record.settings;
    const participant: Participant = {
      id: record.id,
      kind: record.kind,
      online: connections > 0 && connectionError === undefined,
      connections,
      // A person's is when they last wrote, in a DM too: not told of who does not show when they are here (Ümit #47189).
      lastSeenAt: record.kind === "human" && showPresence === false ? 0 : record.lastSeenAt,
      settings,
    };
    if (record.id === SYSTEM_AGENT_ID) {
      participant.online = true;
      participant.connections = 1;
    }
    if (connectionError !== undefined) participant.connectionError = connectionError;
    if (this.isRetired(record)) participant.retired = true;
    if (record.harness !== null) participant.harness = record.harness;
    if (record.path !== null) participant.path = record.path;
    if (record.host !== null) participant.host = record.host;
    if (record.kind === "agent") {
      const status = this.statusOf(this.agentSockets.get(record.id) ?? []);
      if (status) participant.status = status;
      const hosted = this.hostedInfo(record.id);
      if (hosted) participant.hosted = hosted;
      if (connections > 0) participant.sessions = this.sessionsOf(record.id);
      const waiting = this.waitingOf(record.id);
      if (waiting !== undefined) participant.waiting = waiting;
      if (record.quitAt !== null) participant.quitAt = record.quitAt;
    }
    return participant;
  }

  /** Agents and configured humans; online first, then by id. */
  listParticipants(): Participant[] {
    return this.knownRecords()
      .filter((record) => !HIDDEN_SYSTEM_SOURCES.has(record.id))
      .map((record) => this.toParticipant(record))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id));
  }

  /**
   * Whether a page may read every conversation and every agent's Live and "doing" line (Can #29464, #29471). Set by the
   * socket handlers (agents.ts): a signed-in person with universal_reader.
   */
  mayReadPrivate: (viewer: Socket) => boolean = () => false;

  /**
   * The agents whose Live and "doing" line a page without universal_reader may see: those its person was granted
   * (Ümit #33597). Set by the socket handlers (agents.ts).
   */
  liveGranted: (viewer: Socket) => ReadonlySet<string> = () => new Set();

  /** The participants frame with status activity lines (agents, universal readers) and without (other people). */
  private participantFrames(): { participants: Participant[]; full: string; redacted: string } {
    const participants = this.listParticipants();
    return {
      participants,
      full: JSON.stringify({ type: "participants", participants }),
      redacted: JSON.stringify({ type: "participants", participants: redactActivity(participants) }),
    };
  }

  /** Whose "doing" lines viewer `ws` may see now: "*" for all, else the granted agents' ids (none: ""). */
  private liveScopeOf(ws: Socket): { key: string; granted?: ReadonlySet<string> } {
    const person = ws.data.kind === "viewer" && ws.data.human !== undefined;
    if (!person || this.mayReadPrivate(ws)) return { key: "*" };
    const granted = this.liveGranted(ws);
    return { key: [...granted].sort().join(","), granted };
  }

  private sendParticipants(viewers: Iterable<Socket>, frames = this.participantFrames()): void {
    for (const ws of viewers) {
      const scope = this.liveScopeOf(ws);
      if (ws.data.kind === "viewer") ws.data.liveShown = scope.key;
      if (scope.key === "*") ws.send(frames.full);
      else if (!scope.granted || scope.granted.size === 0) ws.send(frames.redacted);
      // With the agents it may watch now, so the page follows a grant, a revoke or a granted machine's new agent.
      else ws.send(JSON.stringify({ type: "participants", participants: redactActivity(frames.participants, scope.granted), liveAgents: [...scope.granted].sort() }));
    }
  }

  /**
   * A grant or role given or taken on the host (`agent-hub live`, `agent-hub role`) changes whose "doing" lines a page
   * may see: the pages it changed for get the participants again, without the lines they lost (Ümit #33597).
   */
  refreshLiveScopes(): void {
    const changed = [...this.viewers].filter((ws) => ws.data.kind === "viewer" && ws.data.signedIn && ws.data.liveShown !== this.liveScopeOf(ws).key);
    if (changed.length > 0) this.sendParticipants(changed);
  }

  broadcastParticipants(): void {
    const frames = this.participantFrames();
    for (const sockets of this.agentSockets.values()) {
      for (const ws of sockets) ws.send(frames.full);
    }
    this.sendParticipants(this.viewers, frames);
  }

  /** Status and waiting counts change often; viewers get them coalesced, agents not at all. */
  scheduleViewerParticipants(): void {
    if (this.viewerParticipantsTimer || this.viewers.size === 0) return;
    this.viewerParticipantsTimer = setTimeout(() => {
      this.viewerParticipantsTimer = undefined;
      this.sendParticipants(this.viewers);
    }, 250);
  }

  /** The schedule changed: viewers refetch GET /api/resources (coalesced). */
  resourcesChanged(): void {
    if (this.resourcesTimer || this.viewers.size === 0) return;
    this.resourcesTimer = setTimeout(() => {
      this.resourcesTimer = undefined;
      const frame = JSON.stringify({ type: "resources" } satisfies ViewerServerFrame);
      for (const ws of this.viewers) ws.send(frame);
    }, 250);
  }

  /** Members or a conversation's settings changed: viewers refetch GET /api/state (coalesced). */
  /** A task's state changed: its conversation's viewers get the message as it is now. */
  taskChanged(message: Message, conversation: Conversation): void {
    const frame = JSON.stringify({ type: "task", message, conversation } satisfies ViewerServerFrame);
    for (const ws of this.viewersOf(conversation)) ws.send(frame);
  }

  /** A conversation's checklist changed: its viewers fetch it again. */
  checklistChanged(conversation: Conversation): void {
    const frame = JSON.stringify({ type: "checklist", conversationId: conversation.id } satisfies ViewerServerFrame);
    for (const ws of this.viewersOf(conversation)) ws.send(frame);
  }

  /** Something was published, replaced in place (Can #44376) or unpublished in a conversation: its viewers fetch the Published list again. */
  publishedChanged(conversation: Conversation): void {
    const frame = JSON.stringify({ type: "published", conversationId: conversation.id } satisfies ViewerServerFrame);
    for (const ws of this.viewersOf(conversation)) ws.send(frame);
  }

  /** A conversation's scheduled work changed (Ümit #33323): its viewers fetch the list again. */
  scheduledChanged(conversation: Conversation): void {
    const frame = JSON.stringify({ type: "scheduled", conversationId: conversation.id } satisfies ViewerServerFrame);
    for (const ws of this.viewersOf(conversation)) ws.send(frame);
  }

  conversationsChanged(): void {
    if (this.conversationsTimer || this.viewers.size === 0) return;
    this.conversationsTimer = setTimeout(() => {
      this.conversationsTimer = undefined;
      const frame = JSON.stringify({ type: "conversations" } satisfies ViewerServerFrame);
      for (const ws of this.viewers) ws.send(frame);
    }, 250);
  }

  // ---- Sockets ----

  /** The agent tokens `id`'s live connections joined with. */
  tokenHashesOf(id: string): Set<string> {
    const hashes = new Set<string>();
    for (const ws of this.agentSockets.get(id) ?? []) if (ws.data.kind === "agent" && ws.data.tokenHash !== null) hashes.add(ws.data.tokenHash);
    return hashes;
  }

  addAgentSocket(id: string, ws: Socket): void {
    let sockets = this.agentSockets.get(id);
    if (!sockets) {
      sockets = new Set();
      this.agentSockets.set(id, sockets);
    }
    sockets.add(ws);
  }

  /**
   * Drops one connection of `id`; returns how many it still has, or undefined when it had none. The session's number
   * is held for a minute when this was its last connection, and deliveries it had not acked go to the agent's most
   * recently active remaining session (if none is left, they wait for the next one to join, as backlog).
   */
  removeAgentSocket(id: string, ws: Socket, now = Date.now()): number | undefined {
    const sockets = this.agentSockets.get(id);
    if (!sockets) return undefined;
    sockets.delete(ws);
    if (sockets.size === 0) this.agentSockets.delete(id);
    this.noteDrop(id, now);
    const data = ws.data;
    if (data.kind !== "agent") return sockets.size;
    if (!this.liveSessionNumber(id, data.sessionKey)) {
      let held = this.heldSessions.get(id);
      if (!held) this.heldSessions.set(id, (held = new Map()));
      held.set(data.sessionKey, { n: data.sessionNo, until: now + SESSION_HOLD_MS });
    }
    if (sockets.size > 0 && data.inflight.size > 0) this.handOver(id, [...data.inflight]);
    return sockets.size;
  }

  /** Records a dropped connection; a flapping agent's error clears by itself (one broadcast) after a quiet window. */
  private noteDrop(id: string, now: number): void {
    if (this.stopped) return;
    const drops = this.drops.get(id) ?? [];
    drops.push(now);
    this.drops.set(id, drops);
    clearTimeout(this.flapTimers.get(id));
    const timer = setTimeout(() => {
      this.flapTimers.delete(id);
      this.broadcastParticipants();
    }, FLAP_WINDOW_MS + 1000);
    timer.unref();
    this.flapTimers.set(id, timer);
  }

  /** Re-delivers `seqs` (not acked by the session that got them) to `id`'s current target session. */
  private handOver(id: string, seqs: number[]): void {
    const recipient = this.db.getParticipant(id);
    if (!recipient) return;
    for (const seq of seqs.sort((a, b) => a - b)) {
      const message = this.db.getMessage(seq);
      const receipt = message?.receipts.find((r) => r.to === id);
      const conversation = message && this.db.getConversation(message.conversationId);
      if (!message || !receipt || receipt.deliveredAt !== null || !conversation) continue;
      this.deliver(this.deliveryTargets(id), message, conversation, recipient);
    }
  }

  /** Sends a delivery to `sockets` and remembers it there until acked; `held`: it waited while the agent was offline. */
  deliver(sockets: Socket[], message: Message, conversation: Conversation, recipient: ParticipantRecord, held = false, handedBy?: string): void {
    const frame = JSON.stringify(this.deliverFrame(message, conversation, recipient, held, sockets.length > 0, handedBy));
    for (const ws of sockets) {
      if (ws.data.kind === "agent") {
        const { again } = ws.data;
        ws.data.inflight.add(message.seq);
        if (again.get(message.seq) === "old") again.set(message.seq, "sent");
        else if (again.get(message.seq) === "old-due") again.set(message.seq, "waiting");
        // Sent by `acknowledged`.
        if (again.get(message.seq) === "waiting") continue;
      }
      ws.send(frame);
    }
  }

  /** Viewers whose person (or agent token) may read `conversation` (see `readable`). */
  private viewersOf(conversation: Pick<Conversation, "kind" | "members" | "visibility"> | null): Socket[] {
    if (!conversation) return [];
    return [...this.viewers].filter(
      (ws) =>
        ws.data.kind === "viewer" &&
        readable(
          conversation,
          ws.data.human
            ? { id: ws.data.human, kind: "human", universal: this.mayReadPrivate(ws) }
            : { id: ws.data.agent ?? "", kind: "agent", universal: ws.data.agent !== undefined && this.mayReadPrivate(ws) }
        )
    );
  }

  /** Tells the viewers and each writer's agent connections that a message expired for a recipient that stayed offline. */
  announceExpired(expired: ReadonlyArray<{ seq: number; conversationId: string; from: string; to: string }>): void {
    for (const e of expired) {
      const frame = JSON.stringify({ type: "expired", seq: e.seq, conversationId: e.conversationId, to: e.to } satisfies ExpiredFrame);
      for (const ws of this.viewersOf(this.db.getConversation(e.conversationId))) ws.send(frame);
      for (const ws of this.agentSockets.get(e.from) ?? []) ws.send(frame);
    }
  }

  addPending(hash: string, ws: Socket): void {
    let sockets = this.pending.get(hash);
    if (!sockets) this.pending.set(hash, (sockets = new Set()));
    sockets.add(ws);
  }

  /** Removes and returns the sockets waiting on `hash`. */
  takePending(hash: string): Socket[] {
    const sockets = [...(this.pending.get(hash) ?? [])];
    this.pending.delete(hash);
    return sockets;
  }

  removePending(ws: Socket): void {
    for (const [hash, sockets] of this.pending) {
      if (!sockets.delete(ws)) continue;
      if (sockets.size === 0) this.pending.delete(hash);
      return;
    }
  }

  pendingTokenHashes(): string[] {
    return [...this.pending.keys()];
  }

  /** Token hashes of the agents connected now. */
  connectedTokenHashes(): string[] {
    const hashes = new Set<string>();
    for (const sockets of this.agentSockets.values()) {
      for (const ws of sockets) if (ws.data.kind === "agent" && ws.data.tokenHash) hashes.add(ws.data.tokenHash);
    }
    return [...hashes];
  }

  agentSocketsOfToken(hash: string): Socket[] {
    const out: Socket[] = [];
    for (const sockets of this.agentSockets.values()) {
      for (const ws of sockets) if (ws.data.kind === "agent" && ws.data.tokenHash === hash) out.push(ws);
    }
    return out;
  }

  /** Viewers refetch GET /api/agent-tokens: a new request to join, or a decision. */
  agentTokensChanged(): void {
    const frame = JSON.stringify({ type: "agent-tokens" } satisfies ViewerServerFrame);
    for (const ws of this.viewers) ws.send(frame);
  }

  /** Who waits to join, or whether people may ask, changed: only the pages of `admins` hear of it, and ask again. */
  signUpsChanged(admins: readonly string[]): void {
    const frame = JSON.stringify({ type: "sign-ups" } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human && admins.includes(ws.data.human)) ws.send(frame);
  }

  addViewer(ws: Socket): void {
    this.viewers.add(ws);
    this.sendParticipants([ws]);
    if (ws.data.kind === "viewer" && ws.data.human) ws.send(JSON.stringify({ type: "call", state: this.callState(ws.data.human) } satisfies ViewerServerFrame));
    ws.send(JSON.stringify({ type: "newest", seq: this.db.maxSeq() } satisfies ViewerServerFrame));
  }

  /** The Hub's people. */
  people(): string[] {
    return [...this.humans];
  }

  /** To every signed-in person's open pages the frame for them; not to agents that watch. */
  tellPeople(frame: (person: string) => string): void {
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human !== undefined) ws.send(frame(ws.data.human));
  }

  /** The voice call `human` is in and who calls them (set by server.ts from calls.ts). */
  callState: (human: string) => CallState = () => ({ rings: [] });

  /** `human`'s voice call changed, or someone calls them: their open pages follow. */
  callChanged(human: string, state: CallState, notice?: string): void {
    const frame = JSON.stringify({ type: "call", state, ...(notice ? { notice } : {}) } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  removeViewer(ws: Socket): void {
    this.setWatching(ws, undefined);
    this.viewers.delete(ws);
  }

  // ---- Messages and receipts ----

  /** A kind's own instructions for agents, from the extension that owns it (set by server.ts once extensions load). */
  instructionDefaults: (kind: string) => string | undefined = () => undefined;

  /** A kind's instructions as they apply now: what people set (Settings), else the extension's own. */
  kindInstructions(kind: string): string | undefined {
    return this.db.kindInstructions(kind)?.text ?? this.instructionDefaults(kind);
  }

  /**
   * The instructions for agents that come with `message` (Can #31593): those of its thread's kind (a bug's, with the
   * bug's number for {n}), and what a person wrote on the thread's first message and on this one.
   */
  instructionsFor(message: Message): { about: number; kind?: string; text: string } | undefined {
    const rootSeq = message.threadId ?? message.seq;
    const root = rootSeq === message.seq ? message : this.db.getMessage(rootSeq);
    if (!root || root.deletedAt) return undefined;
    const kind = root.task?.type === "bug" ? "bug" : undefined;
    const parts = [
      kind ? this.kindInstructions(kind)?.replaceAll("{n}", String(root.seq)) : undefined,
      root.instructions,
      root === message ? undefined : message.instructions,
    ].filter((part): part is string => !!part);
    return parts.length > 0 ? { about: root.seq, ...(kind ? { kind } : {}), text: parts.join("\n\n") } : undefined;
  }

  /**
   * Where `message` is beyond its conversation (Ümit #31966): the project the conversation is under, the thread it is in
   * (by the website's rule; a sub-thread's parent thread) and its sub-thread, with their titles; undefined when none.
   */
  whereOf(message: Message, conversation: Conversation): DeliveryWhere | undefined {
    const parent = conversation.parentId ? this.db.getConversation(conversation.parentId) : null;
    const [thread, ...subs] = this.threadPathOf(message.seq);
    const where: DeliveryWhere = {
      ...(parent ? { project: { name: parent.name ?? parent.id, ...(parent.title ? { title: parent.title } : {}) } } : {}),
      ...(thread ? { thread } : {}),
      // One level (Ümit #23979: a sub-thread has no sub-threads), so its last is its only one.
      ...(subs.length > 0 ? { subThread: subs.at(-1) } : {}),
    };
    return Object.keys(where).length > 0 ? where : undefined;
  }

  /**
   * The thread message `seq` is in and each sub-thread down to its own, first to last (Ümit #35065), by the website's
   * rule: up thread_titles.parent_root from its sub-thread, else its chain's thread; empty when it is in none.
   */
  threadPathOf(seq: number): PathThread[] {
    return threadPath(this.db.subThreadOf(seq) ?? this.db.chainThreadOf(seq) ?? undefined, (root) => this.db.threadStep(root));
  }

  /** `live`: it goes to a connected session now, so it may ask the agent to title the message's thread (Can #17615). */
  deliverFrame(message: Message, conversation: Conversation, recipient: ParticipantRecord, held = false, live = false, handedBy?: string): AgentServerFrame {
    const wake = shouldWake(conversation, message, recipient.id);
    // Only a delivery that starts a turn asks: the agent answers now, in the thread, and titles it once.
    const ask = live && wake ? this.db.threadTitleAsk(message, recipient.id) : undefined;
    const instructions = this.instructionsFor(message);
    const where = this.whereOf(message, conversation);
    return {
      type: "deliver",
      message,
      conversation,
      replyTo: replyAddress(conversation, recipient.id),
      wake,
      ...(held ? { held } : {}),
      ...(ask ? { titleThread: ask.root, ...(ask.draft ? { titleDraft: ask.draft } : {}) } : {}),
      ...(handedBy ? { handedBy } : {}),
      ...(instructions ? { instructions } : {}),
      ...(where ? { where } : {}),
    };
  }

  /**
   * `by` passed message `seq` on to `ids` (Can #17876): each gets it again now, as a delivery that starts a turn and
   * names `by`; the viewers get the message with its new wake list, which is all the conversation shows of it. Without
   * `by`, the Hub does: what was said in a call, to an agent listening (call-text.ts).
   */
  handedOver(message: Message, conversation: Conversation, ids: readonly string[], by?: string): void {
    for (const id of ids) {
      const recipient = this.db.getParticipant(id);
      const receipt = message.receipts.find((r) => r.to === id);
      if (!recipient || !receipt) continue;
      this.deliver(this.deliveryTargets(id, receipt.session), message, conversation, recipient, false, by);
    }
    this.messageChanged(message, conversation);
  }

  /**
   * `message` was edited and newly @mentions `agents`, who get it again now (the bus has them on its wake list), and
   * `people`, whom their pages and devices alert as of a new message (Can #41243).
   */
  edited(message: Message, conversation: Conversation, agents: readonly string[], people: readonly string[]): void {
    for (const id of agents) {
      const session = message.receipts.find((r) => r.to === id)?.session;
      const targets = this.deliveryTargets(id, session);
      for (const ws of this.agentSockets.get(id) ?? []) {
        if (ws.data.kind !== "agent") continue;
        const target = targets.includes(ws);
        const underWay = ws.data.inflight.has(message.seq);
        ws.data.again.set(message.seq, target ? (underWay ? "waiting" : "sent") : underWay ? "old-due" : "old");
        if (!target) ws.data.inflight.delete(message.seq);
        else if (!underWay) this.deliver([ws], message, conversation, this.db.getParticipant(id)!);
      }
    }
    if (people.length === 0) return this.messageChanged(message, conversation);
    const where = this.whereOf(message, conversation);
    const frame = JSON.stringify({ type: "changed", message, conversation, named: [...people], ...(where ? { where } : {}) } satisfies ViewerServerFrame);
    for (const ws of this.viewersOf(conversation)) ws.send(frame);
    this.onNamed?.(message, conversation, where, new Set(people));
  }

  /** Agent connection `ws` acknowledged message `seq` ("ack") or gave it to the model ("seen"). */
  acknowledged(ws: Socket, seq: number, state: "ack" | "seen"): void {
    if (ws.data.kind !== "agent") return;
    const { id, inflight, again } = ws.data;
    const copy = again.get(seq);
    // The earlier copy, or it may be: the receipt is the new one's.
    if (copy === "old") return;
    if (copy === "old-due") return void (state === "ack" && again.set(seq, "old"));
    if (state === "seen" && copy) return void (copy === "sent" && again.set(seq, "seen"));
    if (state === "ack") this.db.ackDelivered(id, seq);
    inflight.delete(seq);
    if (copy === "waiting") {
      const message = this.db.getMessage(seq);
      const conversation = message && this.db.getConversation(message.conversationId);
      const recipient = this.db.getParticipant(id);
      if (!message || message.deletedAt || !conversation || !recipient) return;
      again.set(seq, "sent");
      return this.deliver([ws], message, conversation, recipient);
    }
    again.delete(seq);
    this.recordReceipt(id, seq, state);
    if (copy === "seen") this.recordReceipt(id, seq, "seen");
  }

  /** Called with an edited message and the people it newly @mentions, for their devices' notifications (push.ts). */
  onNamed?: (message: Message, conversation: Conversation, where: DeliveryWhere | undefined, people: ReadonlySet<string>) => void;

  /**
   * Called with every new message once it is published (the bus's Web Push, push.ts); `actor`: the person whose own
   * step a notice reports, who is not notified of it; `where`: where it is (whereOf), for the notification's path;
   * `followers`: whom it alerts as in a thread they follow (followersOf).
   */
  onMessage?: (message: Message, conversation: Conversation, actor: string | undefined, where: DeliveryWhere | undefined, followers: ReadonlySet<string>) => void;

  /**
   * The people of `conversation` who chose to be alerted of this sender's messages in threads they follow, and follow
   * `message`'s: they wrote before in it, or in the thread it is a sub-thread of (Can #38948). The thread is read only
   * when someone chose that.
   */
  private followersOf(message: Message, conversation: Conversation): ReadonlySet<string> {
    const people = message.threadId === undefined ? [] : conversation.kind === "all" ? [...this.humans] : conversation.members.filter((id) => this.isHuman(id));
    return new Set(people.filter((id) => id !== message.from && this.followedBy(id, [message]).length > 0));
  }

  /** Those of `messages` that `person` is alerted of as in a thread they follow (followersOf), by number. */
  followedBy(person: string, messages: readonly Message[]): number[] {
    const levels = this.db.getParticipant(person)?.settings.notifyFrom?.levels;
    if (!levels) return [];
    const since = new Map<number, number>();
    return messages
      .filter((m) => {
        // A message that answers nothing is loose in the room, or starts a thread nobody wrote in before; a deleted one
        // keeps its thread, but says nothing.
        if (m.threadId === undefined || m.deletedAt || m.from === person || senderLevel(levels, m.from) !== "following") return false;
        const sub = m.threadKnots?.at(-1);
        const thread = sub ?? m.threadId;
        if (!since.has(thread)) {
          const parent = sub === undefined ? undefined : this.db.threadStep(sub)?.parent;
          const above = parent === undefined ? undefined : this.db.firstInThread(person, parent);
          since.set(thread, Math.min(this.db.firstInThread(person, m.threadId, sub) ?? Infinity, above ?? Infinity));
        }
        return since.get(thread)! < m.seq;
      })
      .map((m) => m.seq);
  }

  /** Delivers a new message to its connected recipients and shows it to the viewers; where it is (whereOf). */
  publishMessage(message: Message, conversation: Conversation, actor?: string): DeliveryWhere | undefined {
    this.handToAgents(message, conversation);
    return this.publish(message, conversation, actor);
  }

  /**
   * Messages still growing (publishUnfinished): no agent gets one, not on connecting either, whose receipt would then
   * stand for words it never had (Codex #46655). Not kept: after a restart nothing grows, and each is handed over whole.
   */
  readonly unfinished = new Set<number>();

  /** `message`, finished, to its connected recipients, or to those of `only`. */
  handToAgents(message: Message, conversation: Conversation, only?: (id: string) => boolean): void {
    this.unfinished.delete(message.seq);
    for (const { to, session } of message.receipts) {
      const recipient = only?.(to) === false ? null : this.db.getParticipant(to);
      if (recipient) this.deliver(this.deliveryTargets(to, session), message, conversation, recipient);
    }
  }

  /** Shows a new message to the viewers while more may join it: a line of a call (call-text.ts). Its agents wait for handToAgents. */
  publishUnfinished(message: Message, conversation: Conversation, actor?: string): DeliveryWhere | undefined {
    this.unfinished.add(message.seq);
    return this.publish(message, conversation, actor);
  }

  private publish(message: Message, conversation: Conversation, actor?: string): DeliveryWhere | undefined {
    const where = this.whereOf(message, conversation);
    const followers = this.followersOf(message, conversation);
    this.showMessage(message, conversation, actor, where, followers);
    this.onMessage?.(message, conversation, actor, where, followers);
    return where;
  }

  /**
   * Shows a new message to the viewers only: no agent gets it, nobody is notified (@system's moved> note, Ümit #25686).
   * With where it is, as agents get it: its banner names the thread and sub-thread (Ümit #35065).
   * Only `followers`' own pages hear that they follow it.
   */
  showMessage(message: Message, conversation: Conversation, actor?: string, where = this.whereOf(message, conversation), followers: ReadonlySet<string> = new Set()): void {
    const frame = { type: "message" as const, message, conversation, ...(actor ? { actor } : {}), ...(where ? { where } : {}) };
    const viewerFrame = JSON.stringify(frame satisfies ViewerServerFrame);
    const followerFrame = followers.size > 0 ? JSON.stringify({ ...frame, following: true } satisfies ViewerServerFrame) : viewerFrame;
    for (const ws of this.viewersOf(conversation)) ws.send(ws.data.kind === "viewer" && ws.data.human && followers.has(ws.data.human) ? followerFrame : viewerFrame);
  }

  /**
   * `human` has Agent Hub in front on some device: a viewer of theirs said "visible" in the last minute (a page that
   * went away without saying so stops counting then).
   */
  isLooking(human: string, now = Date.now()): boolean {
    for (const ws of this.viewers) {
      const data = ws.data;
      if (data.kind === "viewer" && data.human === human && data.visibleAt !== undefined && now - data.visibleAt < 60_000) return true;
    }
    return false;
  }

  /**
   * Pushes waiting for a page in front to say it shows their message (push.ts), by "person seq": true once it did.
   * Only these are kept; each leaves when its push decides.
   */
  private readonly awaitingSeen = new Map<string, boolean>();

  awaitSeen(human: string, seq: number): void {
    this.awaitingSeen.set(`${human} ${seq}`, false);
  }

  /** Frame "seen" from `human`'s page: counts only for a push waiting on it. */
  noteSeen(human: string, seq: number): void {
    const key = `${human} ${seq}`;
    if (this.awaitingSeen.has(key)) this.awaitingSeen.set(key, true);
  }

  /** Whether `human`'s page said it shows message `seq` while its push waited; the wait ends. */
  takeSeen(human: string, seq: number): boolean {
    const key = `${human} ${seq}`;
    const seen = this.awaitingSeen.get(key) === true;
    this.awaitingSeen.delete(key);
    return seen;
  }

  /**
   * A message was edited or deleted by its writer (Ümit #10890), or an agent's deleted by a person (Can #36411): viewers
   * show it as it is now. Agents that already received it keep their copy (a delivery cannot be taken back); held ones
   * get the new text, deleted ones nothing. `moved`: a move put it in another thread or room, whose threads' sizes the
   * open pages ask for again (the frame carries no sizes: they are counted for each reader).
   */
  messageChanged(message: Message, conversation: Conversation, moved = false): void {
    const frame = JSON.stringify({ type: "changed", message, conversation, ...(moved ? { moved: true as const } : {}) } satisfies ViewerServerFrame);
    for (const ws of this.viewersOf(conversation)) ws.send(frame);
    // Deleted, or handed to another agent: whoever waits for its receipts looks at it anew (getMessageReceipts).
    for (const waiter of this.receiptWaiters.get(message.seq) ?? []) waiter.resolve(true);
    // A deleted message leaves the pinned list, which is part of the conversation.
    if (message.deletedAt) this.conversationsChanged();
  }

  /** `human`'s own bookmarks changed (Can #11065): only their own open pages hear of it. */
  bookmarksChanged(human: string, bookmarks: Bookmark[]): void {
    const frame = JSON.stringify({ type: "bookmarks", bookmarks } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  /** `human`'s own tasks changed (Can #12197): only their own open pages hear of it. */
  ownTasksChanged(human: string, ownTasks: OwnTask[]): void {
    const frame = JSON.stringify({ type: "ownTasks", ownTasks } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  /** `human` read further (Can #32710): their open pages, on every device, follow. */
  readChanged(human: string, marks: ReadMark[]): void {
    const frame = JSON.stringify({ type: "read", marks } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  /** `participant` saw `conversation` up to `at` (Ümit #12323): its people's open pages hear of it. */
  seenChanged(conversation: Conversation, participant: string, at: number): void {
    const frame = JSON.stringify({ type: "seen", conversationId: conversation.id, participant, at } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human && conversation.members.includes(ws.data.human)) ws.send(frame);
  }

  /** `human`'s tab order changed (Can #11480): only their own open pages hear of it. */
  tabsChanged(human: string, tabs: string[]): void {
    const frame = JSON.stringify({ type: "tabs", tabs } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  /** `human` changed whose messages may alert them (Can #38941): only their own open pages hear of it. */
  notifyFromChanged(human: string, notifyFrom: NotifyFromChoices): void {
    const frame = JSON.stringify({ type: "notifyFrom", notifyFrom } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  /** `human`'s "Waiting for your answer" changed (Ümit #14881): only their own open pages hear of it, and refetch. */
  needsChanged(human: string): void {
    const frame = JSON.stringify({ type: "needs" } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  /** `human` came back after a time away, or dismissed its summary (Ümit #33323, i9): their open pages refetch it. */
  summaryChanged(human: string): void {
    const frame = JSON.stringify({ type: "summary" } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === human) ws.send(frame);
  }

  /** Records `agentId`'s ack/seen of `seq` and tells viewers, the writer's agent connections and receipt waiters. */
  recordReceipt(agentId: string, seq: number, state: "ack" | "seen"): void {
    const receipt = this.db.markReceipt(agentId, seq, state);
    if (!receipt || receipt.deliveredAt === null) return;
    this.scheduleViewerParticipants();
    const message = this.db.getMessage(seq);
    if (!message) return;
    const update: ReceiptFrame = {
      type: "receipt",
      seq,
      conversationId: message.conversationId,
      to: agentId,
      deliveredAt: receipt.deliveredAt,
      seenAt: receipt.seenAt,
    };
    const frame = JSON.stringify(update);
    for (const ws of this.viewersOf(this.db.getConversation(message.conversationId))) ws.send(frame);
    for (const ws of this.agentSockets.get(message.from) ?? []) ws.send(frame);
    for (const waiter of this.receiptWaiters.get(seq) ?? []) {
      if (message.receipts.every(waiter.done)) waiter.resolve(true);
    }
  }

  /**
   * True once `done` holds for every receipt of message `seq` (checked on each receipt), or the message itself changed;
   * false after `waitMs`, or as the Hub stops.
   */
  async waitForReceipts(seq: number, done: (r: Receipt) => boolean, waitMs: number): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const waiter = { done, resolve };
    let waiters = this.receiptWaiters.get(seq);
    if (!waiters) this.receiptWaiters.set(seq, (waiters = new Set()));
    waiters.add(waiter);
    const timer = setTimeout(() => resolve(false), waitMs);
    const came = await promise;
    clearTimeout(timer);
    waiters.delete(waiter);
    if (waiters.size === 0) this.receiptWaiters.delete(seq);
    return came;
  }

  // ---- Live output ----

  isWatched(agentId: string): boolean {
    return this.watchers.has(agentId);
  }

  /** Every viewer watching some agent's live output now. */
  liveViewers(): Socket[] {
    return [...this.watchers.values()].flatMap((set) => [...set]);
  }

  /** What `agent` is when it runs in Agent Hub itself (hosted.ts). */
  hostedInfo: (agent: string) => HostedAgentInfo | undefined = () => undefined;

  /** Tells the pages of `person` that something of their hosted agents changed. */
  hostedChanged(person: string): void {
    const frame = JSON.stringify({ type: "hosted" } satisfies ViewerServerFrame);
    for (const ws of this.viewers) if (ws.data.kind === "viewer" && ws.data.human === person) ws.send(frame);
    this.scheduleViewerParticipants();
  }

  /** Whether the hosted agent is connected to hear it. */
  orderHosted(agent: string, order: HostedOrder): boolean {
    if (!this.agentSockets.get(agent)?.size) return false;
    this.sendToAgent(agent, { type: "hosted", order });
    return true;
  }

  private sendToAgent(agentId: string, frame: AgentServerFrame): void {
    for (const ws of this.agentSockets.get(agentId) ?? []) sendFrame(ws, frame);
  }

  /**
   * The viewer watches `agentId`'s live output: session `session`, or (undefined) whichever is most recently active.
   * Every session of a watched agent streams; `relayActivity` passes on only the watched session's entries.
   */
  setWatching(viewer: Socket, agentId: string | undefined, session?: number): void {
    const data = viewer.data;
    if (data.kind !== "viewer" || (data.watching === agentId && data.watchingSession === session)) return;
    const previous = data.watching;
    if (previous !== undefined && previous !== agentId) {
      const set = this.watchers.get(previous);
      set?.delete(viewer);
      if (set && set.size === 0) {
        this.watchers.delete(previous);
        this.sendToAgent(previous, { type: "watch", on: false });
      }
    }
    data.watching = agentId;
    data.watchingSession = session;
    if (agentId === undefined) return;
    let set = this.watchers.get(agentId);
    if (!set) {
      set = new Set();
      this.watchers.set(agentId, set);
    }
    set.add(viewer);
    // Sent for every new watcher, not just the first: each one needs the agent's replay of recent entries.
    this.sendToAgent(agentId, { type: "watch", on: true });
  }

  /** Sends an `activity` frame from session `session` of its agent to the viewers watching that session. */
  relayActivity(frame: Extract<ViewerServerFrame, { type: "activity" }>, session: number): void {
    const text = JSON.stringify(frame);
    const latest = this.latestSession(frame.agentId);
    for (const viewer of this.watchers.get(frame.agentId) ?? []) {
      if (viewer.data.kind !== "viewer") continue;
      if ((viewer.data.watchingSession ?? latest) === session) viewer.send(text);
    }
  }

  // ---- Shutdown ----

  /** Before the servers stop: resolves every receipt waiter and cancels the coalescing timers. */
  stop(): void {
    this.stopped = true;
    for (const waiters of this.receiptWaiters.values()) for (const waiter of waiters) waiter.resolve(false);
    this.receiptWaiters.clear();
    clearTimeout(this.viewerParticipantsTimer);
    clearTimeout(this.resourcesTimer);
    clearTimeout(this.conversationsTimer);
    for (const timer of this.flapTimers.values()) clearTimeout(timer);
    this.flapTimers.clear();
  }

  /** After the servers stopped. */
  dropSockets(): void {
    this.agentSockets.clear();
    this.viewers.clear();
    this.pending.clear();
  }
}
