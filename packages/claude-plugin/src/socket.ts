// Where a session's MCP server listens for that session's hooks: named after the `claude` process, the parent of both.
import * as path from "node:path";
import { hubEnv, hubHome } from "../../protocol/src/home";

export function hookSocketPath(claudePid: number): string {
  const dir = hubEnv("CLAUDE_SOCKET_DIR") || path.join(hubHome(), "claude");
  return path.join(dir, `${claudePid}.sock`);
}
