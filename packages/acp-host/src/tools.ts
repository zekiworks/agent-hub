// The coding tools Agent Hub can run itself, each tried on the version named: a message wakes it, a restart in the
// middle of a turn, and a permission denied (Can #17468).
import type { ToolCall } from "./acp";

export interface HostedTool {
  /** As people read it. */
  name: string;
  /** Its program on the PATH, and the arguments that make it speak the protocol. */
  command: string[];
  tried: string;
  signIn: string;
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
    tried: "2.8.1",
    signIn: "kimi login",
    asksNobody: ["yolo"],
    isHub: (call, server) => call.title === `mcp__${server}__message-bus`,
  },
};
