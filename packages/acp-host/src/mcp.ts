// What a hosted agent's tool starts as its MCP server: a pipe between its stdio and the host (host.ts), which has the
// agent's connection to the Hub. It has nothing of its own; when either side ends, so does it.
import { connect } from "node:net";

const [file, key] = [process.env.AGENT_HUB_HOST_SOCKET, process.env.AGENT_HUB_HOST_KEY];
if (!file || !key) {
  console.error("This is started by the host of Agent Hub's own agents (agent-hub acp).");
  process.exit(2);
}
const socket = connect(file, () => {
  socket.write(`${JSON.stringify({ op: "mcp", key })}\n`);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on("error", (error) => {
  console.error(`The host of Agent Hub's own agents can't be reached: ${error.message}`);
  process.exit(1);
});
socket.on("close", () => process.exit(0));
