// Harness-neutral client for the message bus: one agent connection (WS /ws/agent) with reconnect,
// in-order delivery handling with acks, receipts for this agent's own messages, and the
// write/send/set calls. Harness bindings decide how a delivery reaches their session.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ActivityEvent,
  AgentClientFrame,
  BugRelatedRequest,
  BugsResponse,
  Checklist,
  ChecklistOp,
  Conversation,
  ConversationResponse,
  EmailRequest,
  EmailResponse,
  HostedOrder,
  ReadResponse,
  AgentStatus,
  AgentServerFrame,
  FileCommentResponse,
  FileRef,
  Message,
  Participant,
  PostMessageRequest,
  PostMessageResponse,
  PublishedFilesResponse,
  PublishFileResponse,
  ReplacePublishedFileResponse,
  ReceiptEvent,
  StateResponse,
  TasksResponse,
  ScheduledTask,
  ScheduledTaskResponse,
  ScheduledWorkResponse,
} from "../../protocol/src/types";
import { hubEnv, hubHome } from "../../protocol/src/home";
import type { GpuSubscription, ReservationResponse, ResourcesResponse } from "../../protocol/src/resources";

/**
 * This machine account's agent token (`agent-token` in the Hub folder, ~/.agent-hub or an older ~/.agent-bus, mode
 * 0600; `AGENT_HUB_TOKEN_FILE` or `AGENT_BUS_TOKEN_FILE` overrides),
 * created on first use. The bus binds an agent id to the first token that joins as it, so nobody else on the
 * network can join or write as that agent. Agents of one account share it (they could read each other's files anyway).
 */
export function agentToken(): string {
  const file = hubEnv("TOKEN_FILE") || path.join(hubHome(), "agent-token");
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    mkdirSync(path.dirname(file), { recursive: true });
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    try {
      writeFileSync(file, `${token}\n`, { mode: 0o600, flag: "wx" });
      return token;
    } catch {
      // Another agent of this account created it at the same moment: use theirs.
      return readFileSync(file, "utf8").trim();
    }
  }
}

export type Delivery = Extract<AgentServerFrame, { type: "deliver" }>;

export interface BusConnectionOptions {
  /** Bus base URL, e.g. http://127.0.0.1:7800 */
  url: string;
  host: string;
  harness: string;
  /** Exactly one of `path` (folder-based harnesses) or `name`. */
  path?: string;
  name?: string;
  /** Called for every delivery, one at a time in seq order; the seq is acked after it resolves. */
  onDeliver: (delivery: Delivery) => Promise<void>;
  onJoined?: (id: string) => void;
  /** A recipient's harness accepted a message this agent wrote, or the message expired for a recipient that stayed offline. */
  onReceipt?: (receipt: ReceiptEvent) => void;
  /** Someone started (true) or stopped (false) watching this agent's live output on the website. */
  onWatch?: (on: boolean) => void;
  /** To an agent that runs in Agent Hub (packages/acp-host): stop your turn, or what its person chose on a card. */
  onHosted?: (order: HostedOrder) => void;
  onLog?: (line: string) => void;
  /** The Hub refused this agent for good (its name or its machine's token): it does not try again. */
  onRefused?: (why: string) => void;
  /** This machine's token waits for a person's OK; `code` is what they approve (also logged). */
  onPending?: (code: string) => void;
  /** The agent token; default this account's (`agentToken()`). */
  token?: string;
}

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

/** Upload types by extension (the website previews images and renders markdown); everything else is generic. */
const MIME_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".heic": "image/heic", ".pdf": "application/pdf", ".md": "text/markdown",
  ".markdown": "text/markdown", ".txt": "text/plain", ".log": "text/plain", ".csv": "text/csv", ".json": "application/json",
  ".html": "text/html", ".patch": "text/x-diff", ".diff": "text/x-diff", ".zip": "application/zip",
  ".gz": "application/gzip", ".tar": "application/x-tar", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4",
};

function mimeType(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export class BusConnection {
  /** Bus id assigned by the server; undefined until the first `joined`. */
  id: string | undefined;
  participants: Participant[] = [];
  private socket: WebSocket | null = null;
  private closed = false;
  private reconnectDelay = RECONNECT_MIN_MS;
  private reconnectTimer: Timer | undefined;
  private deliveryChain: Promise<void> = Promise.resolve();
  /** `seen` reports made while disconnected; sent after the next join. */
  private unsentSeen = new Set<number>();
  private readonly baseUrl: string;
  private readonly token: string;
  /**
   * This session (window, task) among the agent's sessions; the same across reconnects so it keeps its number. The
   * bus sends messages that name no session to the session that was active most recently.
   */
  private readonly sessionKey = crypto.randomUUID();
  /** This session's number within the agent, from the latest join. */
  session: number | undefined;

  constructor(private readonly options: BusConnectionOptions) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.token = options.token ?? agentToken();
  }

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN && this.id !== undefined;
  }

  connect(): void {
    if (this.closed) return;
    const wsUrl = new URL(`${this.baseUrl.replace(/^http/, "ws")}/ws/agent`);
    wsUrl.searchParams.set("host", this.options.host);
    wsUrl.searchParams.set("harness", this.options.harness);
    if (this.options.path) wsUrl.searchParams.set("path", this.options.path);
    if (this.options.name) wsUrl.searchParams.set("name", this.options.name);
    wsUrl.searchParams.set("token", this.token);
    wsUrl.searchParams.set("session", this.sessionKey);

    const socket = new WebSocket(wsUrl.toString());
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      try {
        this.handleFrame(JSON.parse(String(event.data)) as AgentServerFrame);
      } catch (err) {
        this.log(`bad frame: ${(err as Error).message}`);
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket === socket) {
        this.socket = null;
        this.options.onWatch?.(false); // A new connection must receive its own watch request.
      }
      // 4401: the id is bound to another token; 4403: this machine's token was denied or revoked. Retrying cannot help;
      // the error frame said why.
      if (event.code === 4401 || event.code === 4403) {
        this.closed = true;
        const why = event.code === 4401 ? "this agent id belongs to another agent token" : "this machine's agent token was refused";
        this.log(`not on the Hub: ${why}`);
        this.options.onRefused?.(why);
        return;
      }
      this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      // "close" follows and schedules the reconnect.
    });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.socket?.close();
    this.socket = null;
  }

  /** Tries now, not when its turn comes; also after the Hub refused it for good (`onRefused`), which may be put right since. */
  retry(): void {
    this.closed = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (!this.socket) this.connect();
  }

  /**
   * The person closed this session on purpose (quit, not a signal or a crash): tells the Hub, then closes. The Hub then
   * leaves the agent out of what `agent-hub up` restores, unless another of its sessions is still connected.
   */
  leave(): void {
    this.sendFrame({ type: "leaving" });
    this.close();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private handleFrame(frame: AgentServerFrame): void {
    switch (frame.type) {
      case "joined":
        this.id = frame.id;
        this.session = frame.session;
        this.participants = frame.participants;
        this.reconnectDelay = RECONNECT_MIN_MS;
        for (const seq of this.unsentSeen) this.markSeen(seq);
        if (this.status) this.sendFrame({ type: "status", status: this.status });
        this.options.onJoined?.(frame.id);
        return;
      case "participants":
        this.participants = frame.participants;
        return;
      case "deliver": {
        const socket = this.socket;
        this.deliveryChain = this.deliveryChain.then(async () => {
          try {
            await this.options.onDeliver(frame);
            const ack: AgentClientFrame = { type: "ack", seq: frame.message.seq };
            if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ack));
          } catch (err) {
            // Not acked: the server re-sends it as backlog on the next join.
            this.log(`delivery of seq ${frame.message.seq} failed: ${(err as Error).message}`);
          }
        });
        return;
      }
      case "receipt":
      case "expired":
        this.options.onReceipt?.(frame);
        return;
      case "watch":
        this.options.onWatch?.(frame.on);
        return;
      case "hosted":
        this.options.onHosted?.(frame.order);
        return;
      case "pending":
        this.log(
          `waiting for a person to allow this machine on the Hub: code ${frame.code} (on the Hub website, or \`agent-hub approve ${frame.code}\` on the Hub's host)`
        );
        this.options.onPending?.(frame.code);
        return;
      case "error":
        this.log(`server: ${frame.error}`);
        return;
    }
  }

  /** Reports that delivery `seq` was handed to the model (queued until reconnected if offline). */
  markSeen(seq: number): void {
    const frame: AgentClientFrame = { type: "seen", seq };
    if (this.socket?.readyState === WebSocket.OPEN && this.id !== undefined) {
      this.socket.send(JSON.stringify(frame));
      this.unsentSeen.delete(seq);
    } else {
      this.unsentSeen.add(seq);
    }
  }

  private status: AgentStatus | undefined;

  /** Reports what this agent is doing (resent after every join). Never reaches a model. */
  reportStatus(status: AgentStatus): void {
    this.status = status;
    this.sendFrame({ type: "status", status });
  }

  /** For packages/acp-host: what a hosted agent tells the Hub (`/api/hosted/…`), as this agent. */
  hosted<T>(route: string, body: Record<string, unknown>): Promise<T> {
    return this.request<T>(`/api/hosted/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, from: this.requireId() }),
    });
  }

  /** Live output for watchers; dropped when not connected (a later watch gets a fresh replay). */
  sendActivity(events: ActivityEvent[], replay: boolean): void {
    this.sendFrame({ type: "activity", events, ...(replay ? { replay: true } : {}) });
  }

  private sendFrame(frame: AgentClientFrame): void {
    if (this.socket?.readyState === WebSocket.OPEN && this.id !== undefined) this.socket.send(JSON.stringify(frame));
  }

  private requireId(): string {
    if (!this.connected || !this.id) {
      throw new Error(`Not connected to Agent Hub at ${this.baseUrl} (it may be down; retrying in the background).`);
    }
    return this.id;
  }

  private async request<T>(pathname: string, init: RequestInit): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("X-Agent-Token", this.token);
    headers.set("X-Agent-Session", this.sessionKey);
    const res = await fetch(`${this.baseUrl}${pathname}`, { ...init, headers });
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw Object.assign(new Error(body.error ?? `HTTP ${res.status} from ${pathname}`), { status: res.status });
    return body;
  }

  /**
   * Posts to an address (`{ to: "@x" }`) or into the conversation of a message being answered (`{ replyToSeq }`).
   * `wake`: the agents it starts a turn for besides the one replied to (Message.wake). `holdHours`: how long the bus
   * holds it for recipients that are offline (default 24). `task`: makes it a task (PostMessageRequest.task).
   */
  write(
    target: { to: string } | { replyToSeq: number },
    text: string,
    opts: { wake: string[]; fileIds?: string[]; holdHours?: number; task?: PostMessageRequest["task"] }
  ): Promise<PostMessageResponse> {
    const from = this.requireId();
    const { wake, fileIds, holdHours, task } = opts;
    return this.request<PostMessageResponse>("/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, ...target, text, wake, fileIds, ...(holdHours === undefined ? {} : { holdHours }), ...(task ? { task } : {}) }),
    });
  }

  /** A conversation's checklist, or null when it has none yet. */
  async checklist(conversationId: string): Promise<Checklist | null> {
    try {
      return await this.request<Checklist>(`/api/conversations/${encodeURIComponent(conversationId)}/checklist?as=${encodeURIComponent(this.requireId())}`, { method: "GET" });
    } catch (error) {
      if (error instanceof Error && /has no checklist/.test(error.message)) return null;
      throw error;
    }
  }

  /** Applies `ops` to the checklist at version `base` (0 creates it); throws "…changed meanwhile…" when it moved on. */
  editChecklist(conversationId: string, base: number, ops: ChecklistOp[]): Promise<Checklist> {
    return this.request<Checklist>(`/api/conversations/${encodeURIComponent(conversationId)}/checklist/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), base, ops }),
    });
  }

  /** Ticks (or unticks) one of this agent's items on the list at version `base`; throws "…changed meanwhile…" when it moved on. */
  tickChecklist(conversationId: string, id: string, done: boolean, base: number): Promise<Checklist> {
    return this.request<Checklist>(`/api/conversations/${encodeURIComponent(conversationId)}/checklist/tick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), id, done, base }),
    });
  }

  /** Tasks for this agent (`mine`) or written by it (`assigned`); open ones, or all. */
  tasks(box: "mine" | "assigned", state: "open" | "all"): Promise<TasksResponse> {
    const qs = new URLSearchParams({ for: this.requireId(), box, state });
    return this.request<TasksResponse>(`/api/tasks?${qs}`, { method: "GET" });
  }

  /** Bugs this agent can read (Can #31580), filtered like the website's Bugs list. */
  bugs(filters: { status?: string; priority?: string; assignee?: string; conversation?: string; q?: string } = {}): Promise<BugsResponse> {
    const qs = new URLSearchParams({ for: this.requireId() });
    for (const [key, value] of Object.entries(filters)) if (value) qs.set(key, value);
    return this.request<BugsResponse>(`/api/bugs?${qs}`, { method: "GET" });
  }

  /** One step on task #seq: accept, done, reject (its assignee) or withdraw (who assigned it). */
  taskAction(seq: number, action: "accept" | "done" | "reject" | "withdraw" | "verify" | "signoff" | "reopen", reason?: string): Promise<{ message: Message }> {
    return this.request<{ message: Message }>(`/api/tasks/${seq}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), ...(reason ? { reason } : {}) }),
    });
  }

  /** The scheduled work of a conversation (Can #50534). */
  async scheduled(conversationId: string): Promise<ScheduledTask[]> {
    return (await this.request<ScheduledWorkResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/scheduled?as=${encodeURIComponent(this.requireId())}`, { method: "GET" })).scheduled;
  }

  /** Sets up scheduled work for this agent itself: `days` 0 (Sunday) to 6, `time` "09:00", in `timeZone` (default the Hub's). */
  async scheduleWork(conversationId: string, work: { text: string; days: number[]; time: string; timeZone?: string }): Promise<ScheduledTask> {
    return (await this.request<ScheduledTaskResponse>("/api/scheduled", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), conversationId, ...work }),
    })).scheduled!;
  }

  /** Deletes scheduled work this agent set up for itself. */
  async unscheduleWork(id: number): Promise<void> {
    await this.request<ScheduledTaskResponse>(`/api/scheduled/${id}/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId() }),
    });
  }

  /** Bug #seq's ETA (Can #34883): `hours` from now, at most 720 (30 days); null clears it. */
  bugEta(seq: number, hours: number | null): Promise<{ message: Message }> {
    // JSON turns NaN and Infinity into null, which would clear the ETA (Codex #34981).
    if (hours !== null && !Number.isFinite(hours)) return Promise.reject(new Error(`hours must be a finite number of hours, got ${hours}`));
    return this.request<{ message: Message }>(`/api/tasks/${seq}/eta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), hours }),
    });
  }

  /**
   * Links bug #seq with another bug (`add`) or unlinks it (`remove`), Ümit #35344, #35348, Can #35720: `kind` "related"
   * (default), "part-of" (#seq a part of `add`), "has-part" (`add` a part of #seq), "blocks" (#seq blocks `add`) or
   * "blocked-by" (`add` blocks #seq).
   */
  bugRelated(seq: number, link: Omit<BugRelatedRequest, "from">): Promise<{ message: Message }> {
    return this.request<{ message: Message }>(`/api/tasks/${seq}/related`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), ...link }),
    });
  }

  /** A verdict on commit `commit` of `repo` reported to bug #seq (POST /api/bugs/:seq/reviews). */
  reviewCommit(seq: number, review: { repo: string; commit: string; verdict: "approved" | "changes"; reason?: string }): Promise<{ posted: boolean }> {
    return this.request<{ posted: boolean }>(`/api/bugs/${seq}/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), ...review }),
    });
  }

  /** Titles the thread message #seq is in (its root or any reply in it); with `sub`, starts a sub-thread at #seq. Returns the root as it is now. */
  titleThread(seq: number, title: string, sub = false): Promise<{ message: Message }> {
    return this.request<{ message: Message }>(`/api/messages/${seq}/title`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), title, ...(sub ? { sub: true } : {}) }),
    });
  }

  /** Passes message #seq, which woke this agent, on to the agents `to` without writing anything (Can #17876). */
  handOff(seq: number, to: string[]): Promise<{ message: Message; handedTo: string[] }> {
    return this.request<{ message: Message; handedTo: string[] }>(`/api/messages/${seq}/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), to }),
    });
  }

  /** Mails Hub people `to` (ids) through the Hub's mail service (Can #36773): Markdown `text`, files already on the Hub. */
  email(request: Omit<EmailRequest, "from">): Promise<EmailResponse> {
    return this.request<EmailResponse>("/api/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), ...request } satisfies EmailRequest),
    });
  }

  /** The published names of a conversation, with their versions and comments (Can #24644). */
  published(conversationId: string): Promise<PublishedFilesResponse> {
    return this.request<PublishedFilesResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/published?as=${encodeURIComponent(this.requireId())}`, { method: "GET" });
  }

  /** Publishes a file shared in the conversation as `name` (its next version when the name is published there already). */
  publishFile(conversationId: string, fileId: string, name: string): Promise<PublishFileResponse> {
    return this.request<PublishFileResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/published`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), fileId, name }),
    });
  }

  /** Puts uploaded file `fileId` in place of published version `versionId`'s, without a message (Can #44376). */
  replacePublishedFile(versionId: number, fileId: string): Promise<ReplacePublishedFileResponse> {
    return this.request<ReplacePublishedFileResponse>(`/api/published/${versionId}/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), fileId }),
    });
  }

  /** Comments on published version `versionId`; @system tells its publisher. */
  commentFile(versionId: number, text: string): Promise<FileCommentResponse> {
    return this.request<FileCommentResponse>(`/api/published/${versionId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), text }),
    });
  }

  /** Comments on file `fileId` shared in `conversationId` (Ümit #25020); @system tells the agent that shared it. */
  commentSharedFile(conversationId: string, fileId: string, text: string): Promise<FileCommentResponse> {
    return this.request<FileCommentResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(fileId)}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), text }),
    });
  }

  /** Runs one action supplied by an extension manifest. */
  extensionAction(name: string, seq: number, action: string, input: Record<string, string | number | string[] | undefined> = {}): Promise<{ message: Message }> {
    return this.request<{ message: Message }>(`/api/ext/${encodeURIComponent(name)}/actions/${encodeURIComponent(action)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: this.requireId(), message_id: seq, ...input }),
    });
  }

  /** Messages sent to this agent (newest normally; oldest unseen when a prompt hook must drain every page). */
  inbox(sinceSeq: number, limit: number, unseenOnly = false): Promise<ReadResponse> {
    const qs = new URLSearchParams({ for: this.requireId(), sinceSeq: String(sinceSeq), limit: String(limit) });
    if (unseenOnly) qs.set("unseen", "1");
    return this.request<ReadResponse>(`/api/inbox?${qs}`, { method: "GET" });
  }

  /** The newest `limit` messages of a conversation: by address (as this agent would write to it) or id. */
  history(target: { to: string } | { conversationId: string }, limit: number, all: boolean): Promise<ReadResponse> {
    const qs = new URLSearchParams({ from: this.requireId(), ...target, limit: String(limit), scope: all ? "all" : "mine" });
    return this.request<ReadResponse>(`/api/history?${qs}`, { method: "GET" });
  }

  /** Messages that match `q` (typos forgiven: the Hub's search) and/or from `sender`, the best `limit`. */
  search(q: string, sender: string | undefined, limit: number, all: boolean): Promise<ReadResponse> {
    const qs = new URLSearchParams({ from: this.requireId(), q, limit: String(limit), scope: all ? "all" : "mine" });
    if (sender) qs.set("sender", sender);
    return this.request<ReadResponse>(`/api/search?${qs}`, { method: "GET" });
  }

  /** The conversations this agent can see (its own, @all, open and discoverable projects), with the participants. */
  state(): Promise<StateResponse> {
    return this.request<StateResponse>(`/api/state?${new URLSearchParams({ as: this.requireId() })}`, { method: "GET" });
  }

  /** POST /api/conversations/:id/{members,leave,notify,project,parent} as this agent. */
  conversationAction(conversationId: string, action: "members" | "leave" | "notify" | "project" | "room" | "parent" | "owner", body: Record<string, unknown> = {}): Promise<ConversationResponse> {
    const from = this.requireId();
    return this.request<ConversationResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, ...body }),
    });
  }

  /** One message by number, with its conversation. */
  message(seq: number): Promise<{ message: Message; conversation: Conversation }> {
    const qs = new URLSearchParams({ as: this.requireId(), scope: "all" });
    return this.request<{ message: Message; conversation: Conversation }>(`/api/messages/${seq}?${qs}`, { method: "GET" });
  }

  /** The resource schedule (experimental): resources, reservations, what probes see, warnings. */
  resources(): Promise<ResourcesResponse> {
    return this.request<ResourcesResponse>("/api/resources", { method: "GET" });
  }

  /** A schedule change as this agent: POST /api/reservations, /api/reservations/:id/release or …/extend. */
  schedule(pathname: string, body: Record<string, unknown>): Promise<ReservationResponse> {
    const from = this.requireId();
    return this.request<ReservationResponse>(pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, ...body }),
    });
  }

  /** Be told when a GPU (on `host`, with at least `minFreeGb` free) has no booking and computes nothing. */
  subscribe(filter: { host?: string; minFreeGb?: number }): Promise<{ subscription: GpuSubscription }> {
    const from = this.requireId();
    return this.request<{ subscription: GpuSubscription }>("/api/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from, ...filter }),
    });
  }

  /** Stops `subscribe`; false when there was none. */
  async unsubscribe(): Promise<boolean> {
    const from = this.requireId();
    const res = await this.request<{ removed: boolean }>("/api/subscriptions/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from }),
    });
    return res.removed;
  }

  /**
   * The message with its receipts, after waiting up to `waitMs` for those it woke to have seen it and the others to have
   * it. An older Hub does not know `of` and waits for all to have seen it.
   */
  async waitForReceipts(seq: number, waitMs: number): Promise<Message> {
    const qs = new URLSearchParams({ as: this.requireId(), waitMs: String(waitMs), until: "seen", of: "woken" });
    const res = await this.request<{ message: Message }>(`/api/messages/${seq}?${qs}`, { method: "GET" });
    return res.message;
  }

  async uploadFile(filePath: string): Promise<FileRef> {
    const from = this.requireId();
    let body: Buffer;
    try {
      body = await readFile(filePath);
    } catch {
      throw new Error(`File not found: ${filePath}`);
    }
    const qs = new URLSearchParams({ from, name: path.basename(filePath) });
    const res = await this.request<{ file: FileRef }>(`/api/files?${qs}`, {
      method: "POST",
      headers: { "Content-Type": mimeType(filePath) },
      body: new Uint8Array(body),
    });
    return res.file;
  }

  async downloadFile(ref: FileRef, destDir: string): Promise<string> {
    const res = await fetch(`${this.baseUrl}/api/files/${encodeURIComponent(ref.id)}`, { headers: { "X-Agent-Token": this.token } });
    if (!res.ok) throw new Error(`Download of ${ref.name} failed: HTTP ${res.status}`);
    const dest = path.join(destDir, `${ref.id}-${ref.name.replace(/[\\/]/g, "_")}`);
    await mkdir(destDir, { recursive: true });
    await writeFile(dest, new Uint8Array(await res.arrayBuffer()));
    return dest;
  }

  private log(line: string): void {
    this.options.onLog?.(line);
  }
}
