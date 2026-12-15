// Two Hermes profiles of one account (shared HOME, each with its own HERMES_HOME and name) each see their own Hub id
// in their message-bus tool, not the id of whichever profile joined last.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectAgent, startHub, type TestHub } from "../support/hub";

const PLUGIN = path.resolve(import.meta.dir, "../../packages/hermes-plugin/message-bus");

// Stand-in for the `websockets` package the Hermes runtime provides: a minimal client over asyncio streams. It reports
// each frame on stdout once the plugin asks for the next one (so the plugin has finished handling it).
const WEBSOCKETS_SHIM = String.raw`
import asyncio, base64, json, os, struct, sys, urllib.parse

class _Conn:
    def __init__(self, reader, writer):
        self.r, self.w, self.last = reader, writer, None
    async def send(self, data):
        data = data.encode() if isinstance(data, str) else data
        head = bytes([0x81 if isinstance(data, bytes) else 0x82])
        n = len(data)
        head += bytes([0x80 | n]) if n < 126 else (bytes([0xFE]) + struct.pack(">H", n) if n < 65536 else bytes([0xFF]) + struct.pack(">Q", n))
        mask = os.urandom(4)
        self.w.write(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))
        await self.w.drain()
    async def _frame(self):
        b1, b2 = await self.r.readexactly(2)
        n = b2 & 0x7F
        if n == 126: n = struct.unpack(">H", await self.r.readexactly(2))[0]
        elif n == 127: n = struct.unpack(">Q", await self.r.readexactly(8))[0]
        return b1 & 0x0F, await self.r.readexactly(n)
    def __aiter__(self):
        return self
    async def __anext__(self):
        if self.last is not None:
            print("FRAME " + self.last, flush=True)
        while True:
            op, payload = await self._frame()
            if op == 8: raise StopAsyncIteration
            if op == 9:
                self.w.write(bytes([0x8A, 0x80 | len(payload)]) + b"\0\0\0\0" + payload); await self.w.drain(); continue
            if op in (1, 2):
                self.last = payload.decode()
                return self.last

class connect:
    def __init__(self, url, **_):
        self.url = urllib.parse.urlsplit(url)
    async def __aenter__(self):
        u = self.url
        r, w = await asyncio.open_connection(u.hostname, u.port)
        key = base64.b64encode(os.urandom(16)).decode()
        w.write((f"GET {u.path}?{u.query} HTTP/1.1\r\nHost: {u.netloc}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                 f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        await w.drain()
        status = await r.readuntil(b"\r\n\r\n")
        if b" 101 " not in status.split(b"\r\n")[0]: raise ConnectionError(status.decode(errors="replace"))
        self.conn = _Conn(r, w)
        return self.conn
    async def __aexit__(self, *exc):
        self.conn.w.close()
`;

// Loads the plugin as Hermes does (register(ctx)) in this process. ROLE gateway: the live gateway, which joins the Hub.
// ROLE tool: a non-gateway process (CLI/agent turn) that runs the message-bus tool once and prints its reply.
const DRIVER = String.raw`
import importlib.util, json, sys
plugin, url, role, name = sys.argv[1:5]

class Manager:
    has_gateway_message_injector = role == "gateway"

class Ctx:
    _manager = Manager()
    def __init__(self): self.tools = {}
    def get_config(self, key, default=None):
        return {"url": url, "name": name, "session_key": "agent:main:main" if role == "gateway" else None}.get(key, default)
    def register_tool(self, name, handler, **_): self.tools[name] = handler
    def register_hook(self, *_a, **_k): pass
    def inject_message(self, *_a, **_k): return True

spec = importlib.util.spec_from_file_location("hermes_message_bus", plugin + "/__init__.py", submodule_search_locations=[plugin])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
ctx = Ctx()
mod.register(ctx)
if role == "gateway":
    sys.stdin.read()  # stay connected until the test closes stdin
else:
    print("TOOL " + json.dumps(ctx.tools["message-bus"]({"op": "inbox"})), flush=True)
`;

let hub: TestHub;
let work: string;
let home: string;
const others: { connection: { close(): void } }[] = [];
const gateways: Subprocess[] = [];

type Profile = { name: string; hermesHome?: string };

function envFor(profile: Profile): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("HERMES_") && !k.startsWith("AGENT_HUB_") && !k.startsWith("AGENT_BUS_")) env[k] = v;
  }
  env.HOME = home;
  env.PYTHONPATH = path.join(work, "shim");
  env.PYTHONDONTWRITEBYTECODE = "1";
  if (profile.hermesHome) env.HERMES_HOME = profile.hermesHome;
  return env;
}

function spawn(profile: Profile, role: "gateway" | "tool") {
  return Bun.spawn(["python3", path.join(work, "driver.py"), PLUGIN, hub.url, role, profile.name], {
    env: envFor(profile),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Reads `proc`'s stdout line by line until `pick` returns a value. */
async function readUntil<T>(proc: Subprocess, pick: (line: string) => T | undefined): Promise<T> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`process ended first:\n${buffered}\n${await new Response(proc.stderr as ReadableStream).text()}`);
      buffered += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        const hit = pick(line);
        if (hit !== undefined) return hit;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Starts the profile's gateway and resolves with the id the Hub gave it in its `joined` frame. */
async function startGateway(profile: Profile): Promise<string> {
  const proc = spawn(profile, "gateway");
  gateways.push(proc);
  return readUntil(proc, (line) => {
    if (!line.startsWith("FRAME ")) return undefined;
    const frame = JSON.parse(line.slice(6));
    return frame.type === "joined" ? (frame.id as string) : undefined;
  });
}

/** Runs the message-bus tool in a fresh non-gateway process of the profile and returns its reply. */
async function toolReply(profile: Profile): Promise<string> {
  const proc = spawn(profile, "tool");
  const reply = await readUntil(proc, (line) => (line.startsWith("TOOL ") ? (JSON.parse(line.slice(5)) as string) : undefined));
  await proc.exited;
  return reply;
}

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  work = mkdtempSync(path.join(tmpdir(), "hermes-profiles-"));
  home = path.join(work, "home");
  mkdirSync(path.join(work, "shim"), { recursive: true });
  writeFileSync(path.join(work, "shim", "websockets.py"), WEBSOCKETS_SHIM);
  writeFileSync(path.join(work, "driver.py"), DRIVER);
  // One account: one HOME, one agent token, approved on the Hub.
  const token = `hermes-profiles-${crypto.randomUUID()}`;
  mkdirSync(path.join(home, ".agent-bus"), { recursive: true });
  writeFileSync(path.join(home, ".agent-bus", "agent-token"), `${token}\n`, { mode: 0o600 });
  hub.approveAgent(token);
  // Agents elsewhere already hold both names, so this machine's profiles get ids that differ from their names.
  for (const name of ["zeki", "toolbench"]) others.push(await connectAgent(hub, name, "elsewhere"));
});

afterAll(async () => {
  for (const g of gateways) {
    g.kill();
    await g.exited;
  }
  for (const o of others) o.connection.close();
  await hub.stop();
  rmSync(work, { recursive: true, force: true });
});

test("each Hermes profile of one account reports its own Hub id_case002", async () => {
  // Default profile (no HERMES_HOME) and a second profile in its own HERMES_HOME, as `hermes -p toolbench` runs it.
  const zeki: Profile = { name: "zeki" };
  const toolbench: Profile = { name: "toolbench", hermesHome: path.join(home, ".hermes", "profiles", "toolbench") };
  mkdirSync(toolbench.hermesHome!, { recursive: true });

  const zekiId = await startGateway(zeki);
  const toolbenchId = await startGateway(toolbench);
  expect(zekiId).not.toBe(toolbenchId);

  const [zekiReply, toolbenchReply] = await Promise.all([toolReply(zeki), toolReply(toolbench)]);
  expect(zekiReply).toContain(`(you are @${zekiId})`);
  expect(toolbenchReply).toContain(`(you are @${toolbenchId})`);
}, 30_000);
