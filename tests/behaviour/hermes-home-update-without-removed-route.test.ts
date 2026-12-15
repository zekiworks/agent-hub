// A Hermes agent's message-bus tool never calls the Hub's removed project Home route, and the agent can still publish
// an update that the status extension shows on its Home tab.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Server, Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startHub, type TestHub } from "../support/hub";

const ROOT = path.resolve(import.meta.dir, "../..");
const PLUGIN = path.join(ROOT, "packages/hermes-plugin/message-bus");
const AGENT = "demo";

// Loads the plugin as Hermes does (register(ctx), no gateway session) and runs its tool once with the JSON arguments in
// argv[3]. Prints what the agent sees: the tool's schema and its reply or error.
const DRIVER = String.raw`
import importlib.util, json, sys
plugin, url, args = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])

class Ctx:
    def __init__(self): self.tool = None
    def get_config(self, key, default=None):
        return {"url": url, "name": "${AGENT}", "session_key": None}.get(key, default)
    def register_tool(self, **kwargs): self.tool = kwargs
    def register_hook(self, *_a, **_k): pass

spec = importlib.util.spec_from_file_location("hermes_message_bus", plugin + "/__init__.py", submodule_search_locations=[plugin])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
ctx = Ctx()
mod.register(ctx)
schema = ctx.tool["schema"]
out = {"ops": schema["parameters"]["properties"]["op"]["enum"], "description": schema["description"]}
try:
    out["reply"] = ctx.tool["handler"](args)
except Exception as err:
    out["error"] = f"{type(err).__name__}: {err}"
print("RESULT " + json.dumps(out), flush=True)
`;

type ToolRun = { ops: string[]; description: string; reply?: string; error?: string };
type Request = { method: string; path: string; status: number; body: string };

let hub: TestHub;
let work: string;
let token: string;
let tokenFile: string;
let proxy: Server<undefined>;
let statusExt: Subprocess;
let statusUrl: string;
let agentSocket: WebSocket;
const requests: Request[] = [];

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("HERMES_") && !k.startsWith("AGENT_HUB_") && !k.startsWith("AGENT_BUS_")) env[k] = v;
  }
  return env;
}

/** A port nobody listens on right now. */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

/** Runs the Hermes message-bus tool once, as the agent would, and returns what it saw plus the HTTP requests it made. */
async function tool(args: Record<string, unknown>): Promise<ToolRun & { requests: Request[] }> {
  const before = requests.length;
  const proc = Bun.spawn(["python3", path.join(work, "driver.py"), PLUGIN, proxy.url.href.replace(/\/$/, ""), JSON.stringify(args)], {
    env: {
      ...cleanEnv(),
      HOME: path.join(work, "home"),
      AGENT_HUB_TOKEN_FILE: tokenFile,
      AGENT_BUS_TOKEN_FILE: tokenFile,
      PYTHONDONTWRITEBYTECODE: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error(`tool run printed no result:\n${stdout}\n${stderr}`);
  return { ...(JSON.parse(line.slice(7)) as ToolRun), requests: requests.slice(before) };
}

/** The updates the status extension keeps for the agent's Home tab, newest first. */
async function homeUpdates(): Promise<string[]> {
  const res = await fetch(`${statusUrl}/updates.json?agent=${AGENT}`).catch(() => undefined); // not started yet
  if (!res?.ok) return [];
  const body = (await res.json()) as { updates: { text: string }[] };
  return body.updates.map((u) => u.text);
}

/**
 * Waits until the agent's Home tab shows `text`. The extension stores it when the Hub delivers it to @status, in
 * another process that signals nothing, so its page is polled.
 */
async function homeShows(text: string): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((await homeUpdates()).includes(text)) return true;
    await Bun.sleep(50);
  }
  return false;
}


beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  work = mkdtempSync(path.join(tmpdir(), "hermes-home-"));
  mkdirSync(path.join(work, "home"), { recursive: true });
  mkdirSync(path.join(work, "status-data"), { recursive: true });
  writeFileSync(path.join(work, "driver.py"), DRIVER);
  token = `hermes-home-${crypto.randomUUID()}`;
  tokenFile = path.join(work, "agent-token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  hub.approveAgent(token);
  const agentHeaders = { "X-Agent-Token": token, "Content-Type": "application/json" };

  // Every request the plugin sends goes through this recorder to the Hub.
  proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const res = await fetch(`${hub.url}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      const text = await res.text();
      requests.push({ method: req.method, path: url.pathname, status: res.status, body: text.slice(0, 200) });
      return new Response(text, { status: res.status, headers: res.headers });
    },
  });

  // The agent is online on the Hub, as a running Hermes gateway keeps it.
  agentSocket = new WebSocket(
    `${hub.url.replace(/^http/, "ws")}/ws/agent?${new URLSearchParams({ token, host: "test-host", harness: "hermes", name: AGENT })}`,
  );
  const joined = Promise.withResolvers<void>();
  agentSocket.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data));
    if (frame.type === "joined") joined.resolve();
    else if (frame.type === "deliver") agentSocket.send(JSON.stringify({ type: "ack", seq: frame.message.seq }));
  });
  agentSocket.addEventListener("close", () => joined.reject(new Error("agent socket closed before joining")));
  await joined.promise;

  // The status extension, which shows each agent's messages to @status on its Home tab.
  const statusPort = freePort();
  statusUrl = `http://127.0.0.1:${statusPort}`;
  const statusData = path.join(work, "status-data");
  statusExt = Bun.spawn(["bun", "run", path.join(ROOT, "packages/status-ext/src/server.ts")], {
    cwd: ROOT,
    env: {
      ...cleanEnv(),
      STATUS_PORT: String(statusPort),
      BUS_URL: hub.url,
      AGENT_HUB_DATA_DIR: statusData,
      AGENT_BUS_DATA_DIR: statusData,
      AGENT_HUB_TOKEN_FILE: tokenFile,
      AGENT_BUS_TOKEN_FILE: tokenFile,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  // Ready once an update the agent writes to @status shows on its Home tab: until the extension has joined, the Hub
  // refuses messages to @status (or holds them), and its page answers only once it has started.
  const first = "Started on the import.";
  const deadline = Date.now() + 15_000;
  let posted = false;
  while (!(posted && (await homeUpdates()).includes(first))) {
    if (Date.now() > deadline) throw new Error("the status extension never showed the agent's update");
    if (!posted) {
      const res = await fetch(`${hub.url}/api/messages`, { method: "POST", headers: agentHeaders, body: JSON.stringify({ from: AGENT, to: "@status", text: first }) });
      posted = res.ok;
    }
    await Bun.sleep(50); // another process, which signals nothing: polled
  }
  // The agent's own project @@demo exists, as every agent's does once it has written there.
  const res = await fetch(`${hub.url}/api/messages`, {
    method: "POST",
    headers: agentHeaders,
    body: JSON.stringify({ from: AGENT, to: `@@${AGENT}`, text: "Project started." }),
  });
  if (!res.ok) throw new Error(`creating @@${AGENT}: ${res.status} ${await res.text()}`);
}, 30_000);

afterAll(async () => {
  statusExt?.kill();
  await statusExt?.exited;
  agentSocket?.close();
  proxy?.stop(true);
  await hub?.stop();
  rmSync(work, { recursive: true, force: true });
});

/** Requests to the removed project Home route, or any the Hub answered with "not found". */
const removedRoute = (rs: Request[]) => rs.filter((r) => /^\/api\/conversations\/[^/]+\/home$/.test(r.path) || r.status === 404);

test("Hermes agent publishes a Home update without calling the removed Home route_case158", async () => {
  const update = "Finished the import; writing the weekly report next.";
  const { ops, description } = await tool({ op: "inbox" });

  if (ops.includes("home")) {
    // The tool still offers op=home: publishing and reading it must work and reach the Home tab.
    const published = await tool({ op: "home", message: update });
    expect(removedRoute(published.requests)).toEqual([]);
    expect(published.error).toBeUndefined();
    expect(await homeShows(update)).toBe(true);

    const read = await tool({ op: "home" });
    expect(removedRoute(read.requests)).toEqual([]);
    expect(read.error).toBeUndefined();
  } else {
    // The tool no longer offers op=home: it does not advertise it, refuses it without calling the Hub, and the agent
    // publishes its update by writing to @status instead.
    expect(description).not.toContain("op=home");
    const refused = await tool({ op: "home", message: update });
    expect(refused.error).toBeDefined();
    expect(refused.requests).toEqual([]);

    const written = await tool({ op: "write", to: "@status", message: update });
    expect(removedRoute(written.requests)).toEqual([]);
    expect(written.error).toBeUndefined();
    expect(await homeShows(update)).toBe(true);
  }
}, 30_000);
