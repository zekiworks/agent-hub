// Preloaded by bun test (bunfig.toml): isolate tests from this machine account's bus state.
import { afterAll } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Settings inherited from the shell that runs the tests (an agent session exports AGENT_HUB_URL and AGENT_BUS_URL)
// would point the tests at that session's Hub: none of them reach a test.
for (const name of Object.keys(process.env)) if (/^AGENT_(HUB|BUS)_/.test(name)) delete process.env[name];

// Everything a run writes to the temporary folder goes into one folder of its own, removed when the run is over: the
// tests' Hubs left theirs behind, 35 GB in nine days on one machine. A killed run's goes at the next start.
const shared = tmpdir();
/** In every run's folder: only what this file made is ever swept, whatever else is called so (Codex #40596). */
const MARKER = ".agent-hub-test-run";
for (const name of readdirSync(shared)) {
  const pid = /^ahtest-(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1];
  if (pid && !running(Number(pid)) && ours(path.join(shared, name))) removeRun(path.join(shared, name));
}
const dir = mkdtempSync(path.join(shared, `ahtest-${process.pid}-`));
writeFileSync(path.join(dir, MARKER), "");
process.env.TMPDIR = dir;
afterAll(() => removeRun(dir));

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function ours(folder: string): boolean {
  try {
    return lstatSync(folder).isDirectory() && existsSync(path.join(folder, MARKER));
  } catch {
    return false; // another run's sweep took it first
  }
}

/** What cannot be removed now (a browser still closing, another account's) is left for a later start. */
function removeRun(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}

// The shared client creates and reads the agent token here instead of ~/.agent-hub/agent-token (or ~/.agent-bus/…),
// under both names so a test or child process reading either finds it.
process.env.AGENT_HUB_TOKEN_FILE = path.join(dir, "agent-token");
process.env.AGENT_BUS_TOKEN_FILE = process.env.AGENT_HUB_TOKEN_FILE;
// Times on the bus are local; tests format and parse them in one fixed zone, wherever they run.
process.env.TZ = "UTC";
