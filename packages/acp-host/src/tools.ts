// The coding tools Agent Hub can run itself, each tried on the version named: a message wakes it, a restart in the
// middle of a turn, and a permission denied (Can #17468).
import type { ToolCall } from "./acp";

export interface HostedTool {
  /** As people read it. */
  name: string;
  /** Its program on the PATH, and the arguments that make it speak the protocol. */
  command: string[];
  /** The arguments that open the conversation `session` in its own window, in the folder it is of. */
  open: (session: string) => string[];
  /**
   * Its program's arguments that list the conversations of a folder as JSON, where the protocol's own list leaves out
   * those from a terminal.
   */
  past?: (folder: string) => string[];
  tried: string;
  signIn: string;
  /** For a tool without levels: what it does without asking, and where that is set. Confirmed once at the start. */
  unasked?: string;
  /** Levels that ask nobody: `agent-hub acp` asks once more before it starts one. */
  asksNobody: string[];
  /**
   * Whether `call` is the message-bus tool of the MCP server `server`, which is Agent Hub's own: using it needs no yes.
   * By the name the tool gives it, which its model does not choose.
   */
  isHub(call: ToolCall, server: string): boolean;
}

export const TOOLS: Record<string, HostedTool> = {
  kimi: {
    name: "Kimi Code",
    command: ["kimi", "acp"],
    open: (session) => ["--session", session],
    past: (folder) => ["session", "list", "--cwd", folder, "--json"],
    tried: "2.12.0",
    signIn: "kimi login",
    // 2.8 says that "yolo" approves everything, 2.12 that "auto" does.
    asksNobody: ["auto", "yolo"],
    isHub: (call, server) => call.title === `mcp__${server}__message-bus`,
  },
  qwen: {
    name: "Qwen Code",
    command: ["qwen", "--acp"],
    open: (session) => ["--resume", session],
    tried: "0.28.4",
    signIn: "qwen",
    asksNobody: ["yolo"],
    isHub: (call, server) => call.tool === `mcp__${server}__message-bus`,
  },
  opencode: {
    name: "OpenCode",
    command: ["opencode", "acp"],
    open: (session) => ["--session", session],
    tried: "2.3.0",
    signIn: "opencode auth login",
    unasked: 'OpenCode has no levels. Unless its settings say "ask" ("permission" in opencode.json), it changes files and runs commands without asking anybody, also when somebody else writes to it.',
    asksNobody: [],
    // In its "code mode" a call of the tool is a piece of code, which could do anything else too: that is asked about,
    // where its settings ask about code.
    isHub: (call, server) => call.tool === `${server}_message-bus`,
  },
};
