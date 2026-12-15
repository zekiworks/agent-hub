// A message whose attachment cannot be downloaded still reaches the agent (shared client and Hermes), naming the
// missing file, and the Hermes gateway stays connected instead of reconnecting and getting the same message again.
import { afterEach, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BusConnection } from "../../packages/client/src/connection";
import { deliveryText } from "../../packages/client/src/tool";
import { post, startHub, type TestHub } from "../support/hub";

const PLUGIN = path.resolve(import.meta.dir, "../../packages/hermes-plugin/message-bus");

let hub: TestHub | undefined;
let work: string | undefined;
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await hub?.stop();
  hub = undefined;
  if (work) rmSync(work, { recursive: true, force: true });
  work = undefined;
});

/** carol uploads `name`, then its stored copy goes missing, so every download of it fails. Returns the file id. */
async function uploadThenLose(name: string): Promise<string> {
  const res = await fetch(`${hub!.url}/api/files?${new URLSearchParams({ from: "carol", name })}`, {
    method: "POST",
    headers: { ...hub!.as("carol"), "Content-Type": "application/gzip" },
    body: "not really a tarball",
  });
  if (!res.ok) throw new Error(`upload: ${res.status} ${await res.text()}`);
  const { file } = (await res.json()) as { file: { id: string } };
  unlinkSync(path.join(hub!.dataDir, "files", file.id));
  return file.id;
}

test("a message whose attachment cannot be downloaded still reaches the agent and is acked_case018", async () => {
  hub = startHub({ humans: ["carol"] });
  const token = `attach-fail-${crypto.randomUUID()}`;
  hub.approveAgent(token);
  const logs: string[] = [];
  const delivered = Promise.withResolvers<string>();
  const joined = Promise.withResolvers<string>();
  const connection: BusConnection = new BusConnection({
    url: hub.url,
    host: "test-host",
    harness: "test",
    name: "alpha",
    token,
    // What a coding agent's adapter does with a delivery: turn it into the text its session gets.
    onDeliver: async (delivery: never) => delivered.resolve(await deliveryText(connection, delivery)),
    onJoined: (id: string) => joined.resolve(id),
    onLog: (line: string) => logs.push(line),
  } as never);
  cleanups.push(() => connection.close());
  connection.connect();
  const alpha = await joined.promise;

  const fileId = await uploadThenLose("report.tar.gz");
  const sent = await post<{ message: { seq: number } }>(hub, "/api/messages", "carol", {
    from: "carol",
    to: `@${alpha}`,
    text: "see the file",
    fileIds: [fileId],
  });

  const timer = setTimeout(() => delivered.reject(new Error(`no delivery reached the agent; client log: ${JSON.stringify(logs)}`)), 5000);
  const text = await delivered.promise.finally(() => clearTimeout(timer));
  expect(text).toContain("see the file");
  expect(text).toContain("report.tar.gz");

  // The agent acked it: the Hub counts it as delivered and does not hold it for a re-send.
  const res = await fetch(`${hub.url}/api/messages/${sent.message.seq}?waitMs=5000`, { headers: hub.as("carol") });
  const { message } = (await res.json()) as { message: { receipts: { to: string; deliveredAt: number | null }[] } };
  expect(message.receipts.find((r) => r.to === alpha)?.deliveredAt ?? null).not.toBeNull();
}, 20_000);

// Stand-in for the `websockets` package the Hermes runtime provides: a minimal client over asyncio streams. It prints
// each frame on stdout once the plugin asks for the next one (so the plugin has finished handling it), and CONNECTED
// for each connection it opens. `websockets.exceptions` holds only ConnectionClosed, which some plugin versions import.
const WEBSOCKETS_SHIM = String.raw`
import asyncio, base64, os, struct, urllib.parse

class _Conn:
    def __init__(self, reader, writer):
        self.r, self.w, self.last = reader, writer, None
    async def send(self, data):
        data = data.encode() if isinstance(data, str) else data
        n = len(data)
        head = bytes([0x81])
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
        print("CONNECTED", flush=True)
        return self.conn
    async def __aexit__(self, *exc):
        self.conn.w.close()
`;

// The live Hermes gateway: loads the plugin as Hermes does (register(ctx)); every message it injects into the session
// is printed as an INJECT line.
const DRIVER = String.raw`
import importlib.util, json, sys
plugin, url, name = sys.argv[1:4]

class Manager:
    has_gateway_message_injector = True

class Ctx:
    _manager = Manager()
    def get_config(self, key, default=None):
        return {"url": url, "name": name, "session_key": "agent:main:main"}.get(key, default)
    def register_tool(self, *_a, **_k): pass
    def register_hook(self, *_a, **_k): pass
    def inject_message(self, text, *_a, **_k):
        print("INJECT " + json.dumps(text), flush=True)
        return True

spec = importlib.util.spec_from_file_location("hermes_message_bus", plugin + "/__init__.py", submodule_search_locations=[plugin])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
mod.register(Ctx())
sys.stdin.read()  # stay up until the test closes stdin
`;

/** The gateway's stdout, line by line; `until` resolves with the first line (seen so far or later) `pick` accepts. */
function lines(proc: Subprocess) {
  const seen: string[] = [];
  const waiters: { pick: (l: string) => boolean; resolve: (l: string) => void }[] = [];
  void (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      buffered += decoder.decode(read.value, { stream: true });
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        seen.push(line);
        for (const w of waiters.filter((w) => w.pick(line))) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(line);
        }
      }
    }
  })();
  return {
    seen,
    until(what: string, pick: (l: string) => boolean, ms = 8000): Promise<string> {
      const hit = seen.find(pick);
      if (hit !== undefined) return Promise.resolve(hit);
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      const timer = setTimeout(() => reject(new Error(`gateway: ${what} never happened; its output: ${JSON.stringify(seen.slice(-12))}`)), ms);
      waiters.push({ pick, resolve: (l) => (clearTimeout(timer), resolve(l)) });
      return promise;
    },
  };
}

const frame = (line: string): { type?: string; message?: { seq: number } } | undefined =>
  line.startsWith("FRAME ") ? JSON.parse(line.slice(6)) : undefined;

test("a Hermes gateway delivers a message whose attachment cannot be downloaded and stays connected_case018", async () => {
  hub = startHub({ humans: ["carol"] });
  work = mkdtempSync(path.join(tmpdir(), "hermes-attach-fail-"));
  const home = path.join(work, "home");
  mkdirSync(path.join(work, "shim", "websockets"), { recursive: true });
  writeFileSync(path.join(work, "shim", "websockets", "__init__.py"), WEBSOCKETS_SHIM);
  writeFileSync(path.join(work, "shim", "websockets", "exceptions.py"), "class ConnectionClosed(Exception):\n    pass\n");
  writeFileSync(path.join(work, "driver.py"), DRIVER);
  const token = `hermes-attach-fail-${crypto.randomUUID()}`;
  mkdirSync(path.join(home, ".agent-bus"), { recursive: true });
  writeFileSync(path.join(home, ".agent-bus", "agent-token"), `${token}\n`, { mode: 0o600 });
  hub.approveAgent(token);

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("HERMES_") && !k.startsWith("AGENT_HUB_") && !k.startsWith("AGENT_BUS_")) env[k] = v;
  }
  Object.assign(env, { HOME: home, PYTHONPATH: path.join(work, "shim"), PYTHONDONTWRITEBYTECODE: "1" });
  const gateway = Bun.spawn(["python3", path.join(work, "driver.py"), PLUGIN, hub.url, "toolbench"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  cleanups.push(async () => {
    gateway.kill();
    await gateway.exited;
  });
  const out = lines(gateway);
  const joinedLine = await out.until("joining the Hub", (l) => frame(l)?.type === "joined");
  const id = JSON.parse(joinedLine.slice(6)).id as string;

  const fileId = await uploadThenLose("report.tar.gz");
  await post(hub, "/api/messages", "carol", { from: "carol", to: `@${id}`, text: "see the file", fileIds: [fileId] });
  const injected = JSON.parse((await out.until("injecting the message", (l) => l.startsWith("INJECT ") && l.includes("see the file"))).slice(7)) as string;
  expect(injected).toContain("report.tar.gz");

  // The next message is handled on the same connection: the gateway never dropped it and joined again.
  const next = await post<{ message: { seq: number } }>(hub, "/api/messages", "carol", { from: "carol", to: `@${id}`, text: "and one more" });
  await out.until("handling the next message", (l) => frame(l)?.type === "deliver" && frame(l)?.message?.seq === next.message.seq);
  expect(out.seen.filter((l) => l === "CONNECTED")).toHaveLength(1);
}, 30_000);
