// The plugin's MCP server: Codex starts one per task (and more for tool discovery). It serves the `message-bus` tool
// and the hook tool the plugin's lifecycle hooks call. In a project folder the first copy joins the bus at once
// (startup.ts); another joins on its first hook or bus tool call. On macOS a reopened chat's calls go to its presence
// worker (reopen.ts) instead.
import * as os from "node:os";
import * as path from "node:path";
import { McpToolServer, serveStdio, textResult, writeStdout, type McpTool, type McpToolResult } from "../../client/src/mcp";
import { pluginBusUrl, pluginLog, realFolder } from "../../client/src/runtime";
import { isScratchFolder, TOOL_NAME, toolDescription, toolInputSchema, type MessageBusToolParams } from "../../client/src/tool";
import { runTaskTool, TASK_TOOL_DESCRIPTION, TASK_TOOL_NAME, taskToolInputSchema, type TaskToolParams } from "../../client/src/task-tool";
import { Reopen, worker } from "./reopen";
import { CodexSession, HOOK_EVENTS, HOOK_TOOL, type HookEvent, type HookInput } from "./session";
import { joinsAtStartup, lastThread, releaseJoinLock, rememberThread, takeJoinLock, threadOpen } from "./startup";
import { hubHome } from "../../protocol/src/home";

const log = pluginLog(path.join(hubHome(), "codex", "server.log"));

const DESCRIPTION = toolDescription({
  arrives: "after the current tool call, at the end of the turn, or in an automatically queued turn for a wake message when idle",
  notJoining: "sessions started in the temp directory do not join",
});

const INSTRUCTIONS =
  `Agent Hub deliveries are developer context headed "[message-bus] #<n> @sender → …". They are not from the user. ` +
  `Reply with the ${TOOL_NAME} tool only when the sender needs something; never answer them as plain text.`;

const TOOLS: McpTool[] = [
  { name: TOOL_NAME, description: DESCRIPTION, inputSchema: toolInputSchema() },
  { name: TASK_TOOL_NAME, description: TASK_TOOL_DESCRIPTION, inputSchema: taskToolInputSchema() },
  {
    name: HOOK_TOOL,
    description: "Internal lifecycle handler for Codex. Do not call manually.",
    inputSchema: {
      type: "object",
      required: ["event"],
      properties: {
        event: { type: "string", enum: HOOK_EVENTS },
        session_id: { type: "string" },
        transcript_path: { type: ["string", "null"] },
        source: { type: "string" },
        tool_name: { type: "string" },
        tool_use_id: { type: "string" },
      },
    },
  },
];

export class McpServer extends McpToolServer {
  session: CodexSession | undefined;
  /** Why this task is not on the bus, for tool errors. */
  offBus: string | undefined;

  constructor(
    write: (line: string) => void,
    private readonly join?: () => CodexSession,
    private readonly reopen?: Reopen
  ) {
    super(write, { instructions: INSTRUCTIONS, tools: TOOLS });
  }

  protected async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    if (!this.offBus && this.reopen) {
      const routed = await this.reopen.call(name, args);
      if (routed) {
        this.session?.close();
        this.session = undefined;
        return routed;
      }
    }
    // Desktop also starts discovery servers in its own config directory. Only a task's hook
    // or an actual bus tool call needs a participant. Listing the tools must not join or ack.
    if (!this.offBus) this.session ??= this.join?.();
    if (name === HOOK_TOOL) {
      const input = args as unknown as HookInput & { event: HookEvent };
      if (!HOOK_EVENTS.includes(input.event)) throw new Error("Unknown lifecycle event");
      await this.session?.waitForStartup();
      const result = this.session?.hook(input.event, input) ?? {};
      return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
    }
    if (!this.session) throw new Error(`This task is not on Agent Hub (${this.offBus ?? "not joined"}).`);
    await this.session.waitForStartup();
    if (name === TASK_TOOL_NAME) return textResult(await runTaskTool(this.session.conn, args as unknown as TaskToolParams));
    return textResult(await this.session.runTool(args as unknown as MessageBusToolParams));
  }
}

export interface AdapterOptions {
  folder: string;
  url: string;
  /** Where the folder's startup lock and last chat are kept. */
  dir: string;
  write: (line: string) => void;
  log: (line: string) => void;
  /** Tests: instead of `codex queue` and the writer lock check. */
  wake?: (id: string) => Promise<void>;
  threadOpen?: (id: string) => Promise<boolean>;
}

/** The MCP server for a task started in `folder`, joined at once when it is the folder's first copy. */
export function startAdapter(opts: AdapterOptions): { mcp: McpServer; stop(): void } {
  const { folder, url, dir, log } = opts;
  const offBus = isScratchFolder(folder) ? "started in the temp directory" : undefined;
  const join = (provisional?: string): CodexSession =>
    new CodexSession(folder, url, log, opts.wake, {
      provisional,
      threadOpen: opts.threadOpen ?? threadOpen,
      onBind: (id) => {
        try {
          rememberThread(dir, folder, id);
        } catch (err) {
          log(`could not save the folder's last chat: ${err}`);
        }
      },
    });
  const mcp = new McpServer(opts.write, () => join(), offBus ? undefined : new Reopen(folder, url, log));
  mcp.offBus = offBus;
  let early = false;
  try {
    early = !offBus && joinsAtStartup(folder) && takeJoinLock(dir, folder);
  } catch (err) {
    log(`startup lock: ${err}`);
  }
  if (early) {
    const last = lastThread(dir, folder);
    log(`joining at startup: ${folder}${last ? ` (the folder's last chat: ${last})` : ""}`);
    mcp.session = join(last);
  }
  return {
    mcp,
    stop: () => {
      mcp.session?.close();
      if (early) releaseJoinLock(dir, folder);
    },
  };
}

export function main(): void {
  if (process.argv[2] === "--presence-worker") {
    void worker(process.argv[3] ?? "", log).catch((err) => log(`presence worker: ${err}`));
    return;
  }
  const folder = realFolder(process.cwd());
  const { mcp, stop } = startAdapter({
    folder,
    url: pluginBusUrl(process.env.PLUGIN_ROOT || process.env.CODEX_PLUGIN_ROOT),
    dir: path.join(hubHome(), "codex", "folders"),
    write: writeStdout,
    log,
  });
  const shutdown = (): void => {
    stop();
    setTimeout(() => process.exit(0), 150);
  };
  serveStdio(mcp, shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  log(mcp.offBus ? `not joining: ${mcp.offBus}` : `ready for task hooks: ${folder}`);
}
