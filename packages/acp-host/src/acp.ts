// The Agent Client Protocol, version 1, as the editor's side: one coding tool run as a child process and spoken to over
// its stdin and stdout (JSON-RPC, a message a line; https://agentclientprotocol.com). Only this file knows the
// protocol; hosted.ts knows "session, turn, text, tool call, question, ended". The tool's messages are data: what does
// not have the protocol's shape is left out, never trusted.
import type { Subprocess } from "bun";

/** A question the tool waits on ("may I run this?"): its own options, and the call as far as it told. */
export interface ToolQuestion {
  call: ToolCall;
  /** What the tool says with its question, in its own words. */
  words?: string;
  options: Array<{ id: string; name: string; kind: string }>;
}

export interface ToolCall {
  id: string;
  title?: string;
  /** The tool's own name of what it calls, where it gives one apart from the title. */
  tool?: string;
  kind?: string;
  status?: string;
  input?: unknown;
  output?: string;
  paths?: string[];
  /** File changes it shows, each in full. */
  changes?: Array<{ path: string; before: string; after: string }>;
}

export interface ToolLevel {
  id: string;
  name: string;
  description?: string;
}

export interface ToolEvents {
  /** A piece of what the model writes. Its thoughts are not passed on. */
  text(piece: string): void;
  /** A tool call as it stands now: what earlier updates said is kept. */
  call(call: ToolCall): void;
  plan(steps: Array<{ text: string; status: string }>): void;
  /** The level (mode) changed, also by the tool itself. */
  level(id: string): void;
  /** Answered with the id of an option, or undefined: cancelled. */
  ask(question: ToolQuestion, signal: AbortSignal): Promise<string | undefined>;
  /** The process ended; `tail` is the last of what it wrote to stderr. */
  exit(code: number | null, tail: string): void;
}

/** How a turn ended: "end_turn", "cancelled", "refusal", "max_tokens", … */
export type StopReason = string;

export class AcpError extends Error {
  constructor(
    message: string,
    readonly code?: number
  ) {
    super(message);
  }
}

/** The protocol's code for "sign in first". */
export const AUTH_REQUIRED = -32000;
/**
 * Whether the tool says that it has no session `id`: the protocol's "resource not found", or as Kimi Code 2.8.1
 * ("Invalid params: Unknown sessionId: …") and OpenCode 2.3.0 ("Invalid params: session not found: …") say it.
 */
const saysGone = (error: AcpError, id: string): boolean => error.code === -32002 || (error.code === -32602 && error.message.includes(id) && /unknown|not found/i.test(error.message));
const PROTOCOL = 1;
const STDERR_KEPT = 4000;
/** A line longer than this is not a message of the protocol: the tool is stopped rather than all memory used. */
const MAX_LINE = 64 * 1024 * 1024;
/** How long anything but a turn may take. */
const ANSWER_MS = 120_000;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);

/** The text among the content blocks of a call or a question. */
function wordsOf(raw: Json): string | undefined {
  return list(raw.content).flatMap((c) => (c.type === "content" && isObject(c.content) ? (text(c.content.text) ?? []) : [])).join("\n") || undefined;
}

function objectIn(json: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined; // Not all of it yet.
  }
}

/** What an update or a question says of a call, as far as it says anything. */
function callOf(raw: Json): Partial<ToolCall> {
  const call: Partial<ToolCall> = {};
  if (text(raw.title)) call.title = raw.title as string;
  // OpenCode's `name`, Qwen Code's `_meta.toolName`: neither is the protocol's.
  const tool = text(raw.name) ?? (isObject(raw._meta) ? text(raw._meta.toolName) : undefined);
  if (tool) call.tool = tool;
  if (text(raw.kind)) call.kind = raw.kind as string;
  if (text(raw.status)) call.status = raw.status as string;
  // An empty one is none: what the call was seen with before stays.
  if (raw.rawInput !== undefined && raw.rawInput !== null && !(isObject(raw.rawInput) && Object.keys(raw.rawInput).length === 0)) call.input = raw.rawInput;
  if (Array.isArray(raw.locations)) call.paths = list(raw.locations).flatMap((l) => text(l.path) ?? []);
  if (Array.isArray(raw.content)) {
    const content = list(raw.content);
    const shown = wordsOf(raw);
    // Kimi Code streams a call's arguments as its content and sends rawInput only once it may run (seen with 2.8.1): at
    // its question they are all that says what would run. Before a call ends, a JSON object there is its input.
    if (shown?.startsWith("{") && raw.status !== "completed" && raw.status !== "failed") {
      const streamed = objectIn(shown);
      if (streamed && call.input === undefined) call.input = streamed;
    } else if (shown) call.output = shown;
    const changes = content.flatMap((c) => (c.type === "diff" && text(c.path) ? [{ path: c.path as string, before: text(c.oldText) ?? "", after: text(c.newText) ?? "" }] : []));
    if (changes.length > 0) call.changes = changes;
  }
  if (call.output === undefined && typeof raw.rawOutput === "string") call.output = raw.rawOutput;
  return call;
}

/** The levels a session offers and the one it is at; undefined when the tool has none. */
function levelsOf(result: Json): { levels: ToolLevel[]; current?: string } | undefined {
  if (!isObject(result.modes)) return undefined;
  const levels = list(result.modes.availableModes).flatMap((m) =>
    text(m.id) ? [{ id: m.id as string, name: text(m.name) ?? (m.id as string), ...(text(m.description) ? { description: m.description as string } : {}) }] : []
  );
  return { levels, ...(text(result.modes.currentModeId) ? { current: result.modes.currentModeId as string } : {}) };
}

export interface McpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface ToolSession {
  id: string;
  levels: ToolLevel[];
  current?: string;
  /** The tool could not take up the session asked for: this is a new one. */
  fresh: boolean;
}

export class SessionGone extends Error {}

/** A conversation the tool kept, in a terminal or not. */
export interface PastSession {
  id: string;
  title: string;
  at: number;
}

/** Those of `folder` in a tool's list, newest first: `session/list`, or Kimi Code's own `kimi session list --json`. */
export function pastSessions(list: unknown, folder: string): PastSession[] {
  return (Array.isArray(list) ? list : [])
    .flatMap((s): PastSession[] => {
      const id = isObject(s) ? (text(s.sessionId) ?? text(s.id)) : undefined;
      if (!id || (text(s.cwd) ?? text(s.workDir) ?? folder) !== folder) return [];
      return [{ id, title: text(s.title) ?? "", at: new Date((s.updatedAt ?? 0) as string | number).getTime() || 0 }];
    })
    .sort((a, b) => b.at - a.at);
}

/** One running tool. `start()` first; after `exit` nothing of it is used again. */
export class AcpTool {
  private readonly child: Subprocess<"pipe", "pipe", "pipe">;
  private readonly waiting = new Map<number, { done(result: Json): void; fail(error: Error): void }>();
  private readonly calls = new Map<string, ToolCall>();
  /** The questions open now, each ended by a cancel. */
  private readonly questions = new Set<AbortController>();
  private nextId = 0;
  private stderr = "";
  private ended = false;
  private session?: string;
  /** While a session is loaded the tool replays its whole history: none of it is new. */
  private replaying = false;
  private capabilities: Json = {};
  name = "";
  version = "";

  constructor(
    command: string[],
    private readonly cwd: string,
    env: Record<string, string>,
    private readonly events: ToolEvents
  ) {
    // In a process group of its own, so that ending it ends what it runs.
    this.child = Bun.spawn(command, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true });
    const out = this.read();
    const err = this.readErrors();
    void this.child.exited.then(async (code) => {
      // What it still wrote, unless one of its own children holds the pipes.
      await Promise.race([Promise.all([out, err]), Bun.sleep(500)]);
      this.ended = true;
      const last = this.stderr.trim().slice(-500);
      for (const wait of this.waiting.values()) wait.fail(new AcpError(`it ended${last ? `: ${last}` : ` with exit code ${code}`}`));
      this.waiting.clear();
      this.endQuestions();
      this.events.exit(this.child.signalCode ? null : code, this.stderr.trim());
    });
  }

  get pid(): number {
    return this.child.pid;
  }

  /** The handshake; refuses a tool that speaks another version. */
  async start(): Promise<void> {
    const result = await this.request("initialize", {
      protocolVersion: PROTOCOL,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agent-hub", title: "Agent Hub", version: "1" },
    });
    if (result.protocolVersion !== PROTOCOL) throw new AcpError(`it speaks version ${String(result.protocolVersion)} of the Agent Client Protocol; Agent Hub speaks ${PROTOCOL}`);
    if (isObject(result.agentCapabilities)) this.capabilities = result.agentCapabilities;
    if (isObject(result.agentInfo)) {
      this.name = text(result.agentInfo.title) ?? text(result.agentInfo.name) ?? "";
      this.version = text(result.agentInfo.version) ?? "";
    }
  }

  /** A new session, or `resume` taken up again where the tool can. `only`: that one or none (SessionGone), never a new one. */
  async open(servers: McpServer[], resume?: string, only = false): Promise<ToolSession> {
    const params = { cwd: this.cwd, mcpServers: servers };
    const sessions = isObject(this.capabilities.sessionCapabilities) ? this.capabilities.sessionCapabilities : {};
    if (resume !== undefined && (sessions.resume || this.capabilities.loadSession === true)) {
      try {
        this.replaying = !sessions.resume;
        this.session = resume;
        const result = await this.request(sessions.resume ? "session/resume" : "session/load", { ...params, sessionId: resume });
        return { id: resume, levels: [], ...levelsOf(result), fresh: false };
      } catch (error) {
        // Gone (deleted, another account): a new one. Anything else is no reason to forget the old one (Codex #50880).
        if (!(error instanceof AcpError) || !saysGone(error, resume)) throw error;
        if (only) throw new SessionGone(`it knows no conversation ${resume} here`);
        this.session = undefined;
      } finally {
        this.replaying = false;
        this.calls.clear();
      }
    }
    if (only) throw new SessionGone("it can't go on with an old conversation");
    const result = await this.request("session/new", params);
    const id = text(result.sessionId);
    if (!id) throw new AcpError("it started no session");
    this.session = id;
    return { id, levels: [], ...levelsOf(result), fresh: resume !== undefined };
  }

  /** The conversations the tool knows of in its folder, newest first. */
  async sessions(): Promise<PastSession[]> {
    const sessions = isObject(this.capabilities.sessionCapabilities) ? this.capabilities.sessionCapabilities : {};
    if (!sessions.list) return [];
    return pastSessions((await this.request("session/list", { cwd: this.cwd })).sessions, this.cwd);
  }

  async setLevel(level: string): Promise<void> {
    await this.request("session/set_mode", { sessionId: this.session, modeId: level });
  }

  /** One turn; resolves when the tool says it ended. */
  async prompt(words: string): Promise<StopReason> {
    this.calls.clear();
    const result = await this.request("session/prompt", { sessionId: this.session, prompt: [{ type: "text", text: words }] }, 0);
    return text(result.stopReason) ?? "end_turn";
  }

  /** Asks the tool to end its turn; its open questions are answered "cancelled", as the protocol wants. */
  cancel(): void {
    this.send({ method: "session/cancel", params: { sessionId: this.session } });
    this.endQuestions();
  }

  /** Deletes a session that was only opened to ask what the tool offers, where it can. */
  async discard(): Promise<void> {
    const sessions = isObject(this.capabilities.sessionCapabilities) ? this.capabilities.sessionCapabilities : {};
    if (sessions.delete) await this.request("session/delete", { sessionId: this.session }, 5000).catch(() => undefined);
  }

  /** Ends the tool and the commands it runs; one that does not go is killed. */
  async kill(): Promise<void> {
    if (this.ended) return;
    this.signal("SIGTERM");
    const hard = setTimeout(() => this.signal("SIGKILL"), 3000);
    await this.child.exited;
    clearTimeout(hard);
    this.signal("SIGKILL"); // A command of its that stayed.
  }

  private signal(signal: NodeJS.Signals): void {
    try {
      process.kill(-this.child.pid, signal);
    } catch {
      // Nobody left in the group.
    }
  }

  private endQuestions(): void {
    for (const question of this.questions) question.abort();
    this.questions.clear();
  }

  private request(method: string, params: Json, limitMs = ANSWER_MS): Promise<Json> {
    if (this.ended) return Promise.reject(new AcpError("the tool ended"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = limitMs > 0 ? setTimeout(() => settle(() => reject(new AcpError(`it did not answer ${method} within ${limitMs / 1000} s`))), limitMs) : undefined;
      const settle = (then: () => void): void => {
        clearTimeout(timer);
        this.waiting.delete(id);
        then();
      };
      this.waiting.set(id, { done: (result) => settle(() => resolve(result)), fail: (error) => settle(() => reject(error)) });
      this.send({ id, method, params });
    });
  }

  private send(message: Json): void {
    if (this.ended) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      // A pipe closed by a dying tool: its exit says so.
      void Promise.resolve(this.child.stdin.flush()).catch(() => {});
    } catch {
      // The same.
    }
  }

  private async read(): Promise<void> {
    // Pieces are joined once their line is complete: a large one comes in many.
    let pieces: string[] = [];
    let size = 0;
    const decoder = new TextDecoder();
    const reader = this.child.stdout.getReader();
    for (let got; !(got = await reader.read()).done; ) {
      const chunk = decoder.decode(got.value, { stream: true });
      let from = 0;
      for (let end: number; (end = chunk.indexOf("\n", from)) >= 0; from = end + 1) {
        pieces.push(chunk.slice(from, end));
        this.line(pieces.join(""));
        pieces = [];
        size = 0;
      }
      pieces.push(chunk.slice(from));
      size += chunk.length - from;
      if (size > MAX_LINE) {
        this.stderr += "\nIt wrote a line longer than 64 MB.";
        this.signal("SIGKILL");
        return;
      }
    }
  }

  private async readErrors(): Promise<void> {
    const decoder = new TextDecoder();
    const reader = this.child.stderr.getReader();
    for (let got; !(got = await reader.read()).done; ) this.stderr = (this.stderr + decoder.decode(got.value, { stream: true })).slice(-STDERR_KEPT);
  }

  private line(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return; // Tools print to stdout what belongs to stderr.
    }
    if (!isObject(message)) return;
    if (typeof message.method === "string") {
      const params = isObject(message.params) ? message.params : {};
      if (message.id === undefined || message.id === null) {
        if (message.method === "session/update" && params.sessionId === this.session && isObject(params.update)) this.update(params.update);
        return;
      }
      if (message.method === "session/request_permission") return void this.question(message.id, params);
      // Files and terminals were not offered.
      return this.send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
    }
    const wait = typeof message.id === "number" ? this.waiting.get(message.id) : undefined;
    if (!wait) return;
    if (isObject(message.error)) {
      wait.fail(new AcpError(text(message.error.message) ?? "the tool refused", typeof message.error.code === "number" ? message.error.code : 0));
    } else wait.done(isObject(message.result) ? message.result : {});
  }

  private update(update: Json): void {
    if (update.sessionUpdate === "current_mode_update") {
      if (text(update.currentModeId)) this.events.level(update.currentModeId as string);
      return;
    }
    if (this.replaying) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (isObject(update.content) && typeof update.content.text === "string") this.events.text(update.content.text);
        return;
      case "tool_call":
      case "tool_call_update":
        if (text(update.toolCallId)) this.events.call(this.merge(update.toolCallId as string, update));
        return;
      case "plan":
        this.events.plan(list(update.entries).map((e) => ({ text: text(e.content) ?? "", status: text(e.status) ?? "pending" })));
    }
  }

  /** A later update names only what changed, and a question often only the call's number. */
  private merge(id: string, raw: Json): ToolCall {
    const call = { ...this.calls.get(id), id, ...callOf(raw) };
    this.calls.set(id, call);
    return call;
  }

  private async question(id: unknown, params: Json): Promise<void> {
    const call = isObject(params.toolCall) ? params.toolCall : {};
    const options = list(params.options).flatMap((o) => (text(o.optionId) ? [{ id: o.optionId as string, name: text(o.name) ?? (o.optionId as string), kind: text(o.kind) ?? "" }] : []));
    const open = new AbortController();
    this.questions.add(open);
    let chosen: string | undefined;
    if (params.sessionId === this.session && !this.replaying) {
      // Its text is the question's, not the call's output.
      const { output: _, ...said } = callOf(call);
      const known = text(call.toolCallId) ? this.calls.get(call.toolCallId as string) : undefined;
      const words = wordsOf(call);
      chosen = await this.events.ask({ call: { id: text(call.toolCallId) ?? "", ...known, ...said }, ...(words ? { words } : {}), options }, open.signal).catch(() => undefined);
    }
    this.questions.delete(open);
    const valid = !open.signal.aborted && options.some((o) => o.id === chosen);
    this.send({ id, result: { outcome: valid ? { outcome: "selected", optionId: chosen } : { outcome: "cancelled" } } });
  }
}
