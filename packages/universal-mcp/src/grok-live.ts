// Live for Grok Build (Ümit #33501, #33599): the agent's prompts, replies and tool calls as the website's Live shows
// them, read from its session's own record of updates ($GROK_HOME/sessions/<project>/<session>/updates.jsonl, one JSON
// envelope per line, append-only; grok-build xai-grok-shell/src/session/storage). The session is the one Grok spawned
// this bridge for: Grok sets GROK_SESSION_ID on every stdio MCP server it starts and keeps a configured value from
// overriding it (xai-grok-mcp/src/servers.rs, apply_stdio_env). Only that session's updates are shown, and never the
// model's thoughts (`agent_thought_chunk`).
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ActivityEvent } from "../../protocol/src/types";
import { toolInput, type ActivityLog } from "../../client/src/activity";
import { fileBelow, SESSION_ID, TranscriptLive, type Followed } from "./transcript-live";

/** Tool calls kept for their next update (Live itself keeps 60 entries). */
const KEEP_TOOLS = 100;
/** What is kept of a message and of a tool's output: Live's own limits. */
const MAX_TEXT = 20_000;
const MAX_OUTPUT = 4_000;

/**
 * Session `session`'s updates.jsonl: under whichever project folder of Grok's sessions holds a folder of that id
 * (Grok names project folders after the working directory, hashed when long; a session id names one session), when
 * exactly one does and the file is reached without a symlink. Else undefined.
 */
export function updatesOf(session: string): string | undefined {
  if (!SESSION_ID.test(session)) return undefined;
  const root = path.join(process.env.GROK_HOME || path.join(homedir(), ".grok"), "sessions");
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    return undefined;
  }
  const found = projects.map((project) => fileBelow(root, project, session, "updates.jsonl")).filter((file) => file !== undefined);
  return found.length === 1 ? found[0] : undefined;
}

/** A line of updates.jsonl, as far as Live reads it. */
interface Envelope {
  timestamp?: number;
  method?: string;
  params?: { sessionId?: unknown; update?: Update };
}
interface Update {
  sessionUpdate?: string;
  content?: unknown;
  messageId?: unknown;
  toolCallId?: unknown;
  title?: unknown;
  status?: unknown;
  rawInput?: unknown;
  stop_reason?: unknown;
}

/** A chunk's text (text content only). */
function chunkText(content: unknown): string {
  const block = content as { type?: unknown; text?: unknown } | undefined;
  return block?.type === "text" && typeof block.text === "string" ? block.text : "";
}

/** What a tool call's content shows: its text, and which files it changed. */
function toolText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content as Array<{ type?: unknown; content?: unknown; path?: unknown }>) {
    if (item?.type === "content") {
      const text = chunkText(item.content);
      if (text) parts.push(text);
    } else if (item?.type === "diff" && typeof item.path === "string") {
      parts.push(`Edited ${item.path}`);
    }
  }
  return parts.join("\n");
}

function toolState(status: unknown): "running" | "done" | "error" {
  return status === "completed" ? "done" : status === "failed" ? "error" : "running";
}

/** A tool call as far as its next update needs it: text only, bounded (never the raw input or output). */
interface Tool {
  at: number;
  name: string;
  input: string;
  output: string;
  state: "running" | "done" | "error";
  /** The turn that started it: a cancelled turn ends only its own tools, not earlier background work. */
  turn: number;
}

export class GrokLive extends TranscriptLive {
  /** The message being written: its chunks so far. */
  private message?: { kind: "user" | "assistant"; id: string; at: number; text: string; messageId?: string };
  private count = 0;
  /** Turns ended so far (`turn_completed`): the number of the turn being read. */
  private turn = 0;
  private readonly tools = new Map<string, Tool>();

  /** `session`: GROK_SESSION_ID, as Grok gave it to this bridge. */
  constructor(
    send: (events: ActivityEvent[], replay: boolean) => void,
    private readonly session: string | undefined
  ) {
    super(send);
  }

  protected current(): Followed | undefined {
    const file = this.session ? updatesOf(this.session) : undefined;
    return file && this.session ? { key: this.session, file } : undefined;
  }

  protected override restart(): void {
    this.message = undefined;
    this.tools.clear();
    this.turn = 0;
  }

  protected record(line: string, session: string, log: ActivityLog): void {
    let envelope: Envelope;
    try {
      envelope = JSON.parse(line) as Envelope;
    } catch {
      return;
    }
    if (envelope.params?.sessionId !== session) return;
    const update = envelope.params.update ?? {};
    if (envelope.method === "_x.ai/session/update") {
      // Grok's own records end the message being written; a turn cancelled ends the tools it left running.
      this.message = undefined;
      if (update.sessionUpdate !== "turn_completed") return;
      if (update.stop_reason === "cancelled") {
        for (const [id, tool] of this.tools) {
          if (tool.state !== "running" || tool.turn !== this.turn) continue;
          tool.state = "error";
          tool.output ||= "Cancelled";
          log.toolOutput(id, tool.output, tool.state);
        }
      }
      this.turn++;
      return;
    }
    if (envelope.method !== "session/update") return;
    const at = typeof envelope.timestamp === "number" && envelope.timestamp > 0 ? envelope.timestamp * 1000 : Date.now();
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk": {
        const kind = update.sessionUpdate === "user_message_chunk" ? "user" : "assistant";
        const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
        if (!this.message || this.message.kind !== kind || (messageId && messageId !== this.message.messageId)) {
          this.message = { kind, id: `${kind === "user" ? "u" : "a"}:${++this.count}`, at, text: "", messageId };
        }
        if (this.message.text.length < MAX_TEXT) this.message.text = (this.message.text + chunkText(update.content)).slice(0, MAX_TEXT);
        if (kind === "user") log.user(this.message.at, this.message.text, this.message.id);
        else log.assistant(this.message.at, this.message.text, "", true, this.message.id);
        return;
      }
      case "agent_thought_chunk":
        // Never the model's thoughts.
        return;
      case "tool_call":
      case "tool_call_update": {
        this.message = undefined;
        if (typeof update.toolCallId !== "string") return;
        const known = this.tools.get(update.toolCallId);
        if (!known && update.sessionUpdate === "tool_call_update") return;
        const tool: Tool = known ?? { at, name: "", input: "", output: "", state: "running", turn: this.turn };
        if (typeof update.title === "string") tool.name = update.title.slice(0, 200);
        if (update.rawInput !== undefined) tool.input = toolInput(update.rawInput);
        const output = toolText(update.content);
        if (output !== undefined) tool.output = output.slice(-MAX_OUTPUT);
        if (update.status !== undefined) tool.state = toolState(update.status);
        this.tools.delete(update.toolCallId);
        this.tools.set(update.toolCallId, tool);
        if (this.tools.size > KEEP_TOOLS) this.tools.delete(this.tools.keys().next().value as string);
        // The input is already shown text (toolInput): passed as the command, Live shows it as it is.
        log.toolStart(update.toolCallId, tool.name || "tool", { command: tool.input }, undefined, tool.at);
        if (tool.output || tool.state !== "running") log.toolOutput(update.toolCallId, tool.output, tool.state);
        return;
      }
      default:
        return;
    }
  }
}
