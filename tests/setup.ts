// Preloaded by bun test (bunfig.toml): isolate tests from this machine account's bus state.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Settings inherited from the shell that runs the tests (an agent session exports AGENT_HUB_URL and AGENT_BUS_URL)
// would point the tests at that session's Hub: none of them reach a test.
for (const name of Object.keys(process.env)) if (/^AGENT_(HUB|BUS)_/.test(name)) delete process.env[name];

const dir = mkdtempSync(path.join(tmpdir(), "mb-tests-"));
// The shared client creates and reads the agent token here instead of ~/.agent-hub/agent-token (or ~/.agent-bus/…),
// under both names so a test or child process reading either finds it.
process.env.AGENT_HUB_TOKEN_FILE = path.join(dir, "agent-token");
process.env.AGENT_BUS_TOKEN_FILE = process.env.AGENT_HUB_TOKEN_FILE;
// Times on the bus are local; tests format and parse them in one fixed zone, wherever they run.
process.env.TZ = "UTC";
