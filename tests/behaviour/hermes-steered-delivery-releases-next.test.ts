// A Hub message the Hermes gateway steered into a turn that was already running does not hold back the agent's next
// Hub message: once that turn is over, the next message reaches the agent without waiting for the hold watchdog.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { post, startHub, type TestHub } from "../support/hub";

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

// A Hermes gateway with one session, loading the plugin through register(ctx) and calling its hooks the way
// hermes-agent does. inject_message starts a turn when the session is idle; while a turn runs, the text is steered into
// it and reaches the model as a user message after the current tool batch. Per turn: pre_llm_call at the start (with
// the conversation so far), pre_api_request per model call, post_llm_call and on_session_end at the end.
// stdin (one JSON per line): {"cmd":"turn","text":…,"batches":n} starts a person's turn once the session is idle;
// {"cmd":"tool"} finishes the running turn's current tool batch. stdout: "EVENT {…}" lines, plus the shim's frames.
const GATEWAY = String.raw`
import importlib.util, json, sys, threading
plugin, url = sys.argv[1:3]
out = threading.Lock()

def event(**kw):
    with out:
        print("EVENT " + json.dumps(kw), flush=True)

class Manager:
    has_gateway_message_injector = True

class Gateway:
    _manager = Manager()
    def __init__(self):
        self.hooks = {}
        self.cond = threading.Condition()
        self.busy = False
        self.steer = []
        self.messages = []
        self.turns = 0
        self.tool_done = threading.Semaphore(0)
    def get_config(self, key, default=None):
        return {"url": url, "name": "zeki", "session_key": "agent:main:zeki"}.get(key, default)
    def register_tool(self, *_a, **_k): pass
    def register_hook(self, name, cb): self.hooks.setdefault(name, []).append(cb)
    def call(self, name, **kw):
        for cb in self.hooks.get(name, []):
            try:
                cb(**kw)
            except Exception as err:  # Hermes isolates hook failures
                event(hook_error=name, error=repr(err))
    def inject_message(self, text, session_key="", **_):
        with self.cond:
            steered = self.busy
            if steered:
                self.steer.append(text)
            else:
                self.busy = True
        event(inject=text, steered=steered)
        if not steered:
            threading.Thread(target=self.turn, args=(text, 0), daemon=True).start()
        return True
    def person_turn(self, text, batches):
        with self.cond:
            self.cond.wait_for(lambda: not self.busy)
            self.busy = True
        threading.Thread(target=self.turn, args=(text, batches), daemon=True).start()
    def turn(self, user_message, batches):
        self.turns += 1
        tid = f"t{self.turns}"
        self.messages.append({"role": "user", "content": user_message})
        common = dict(session_id="sess-1", task_id="", turn_id=tid, model="m", platform="discord")
        self.call("pre_llm_call", user_message=user_message, conversation_history=list(self.messages),
                  is_first_turn=self.turns == 1, parent_session_id="", sender_id="", **common)
        event(turn_start=tid, user_message=user_message)
        for b in range(batches):
            self.call("pre_api_request", api_request_id=f"{tid}.{b}", user_message=user_message,
                      conversation_history=list(self.messages), **common)
            self.messages.append({"role": "assistant", "content": "", "tool_calls": [{"id": f"{tid}c{b}"}]})
            self.tool_done.acquire()
            self.messages.append({"role": "tool", "tool_call_id": f"{tid}c{b}", "content": "ok"})
            with self.cond:
                steer, self.steer = self.steer, []
            if steer:
                self.messages.append({"role": "user", "content": "\n".join(steer)})
        self.call("pre_api_request", api_request_id=f"{tid}.final", user_message=user_message,
                  conversation_history=list(self.messages), **common)
        self.messages.append({"role": "assistant", "content": "Done."})
        self.call("post_llm_call", user_message=user_message, assistant_response="Done.",
                  conversation_history=list(self.messages), **common)
        with self.cond:
            leftover, self.steer = self.steer, []
            self.busy = bool(leftover)
            self.cond.notify_all()
        self.call("on_session_end", completed=True, failed=False, interrupted=False, **common)
        event(turn_end=tid)
        if leftover:  # a steer that found no tool batch becomes the next turn's message
            threading.Thread(target=self.turn, args=("\n".join(leftover), 0), daemon=True).start()

spec = importlib.util.spec_from_file_location("hermes_message_bus", plugin + "/__init__.py", submodule_search_locations=[plugin])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
gw = Gateway()
mod.register(gw)
for line in sys.stdin:
    cmd = json.loads(line)
    if cmd["cmd"] == "turn":
        gw.person_turn(cmd["text"], cmd["batches"])
    elif cmd["cmd"] == "tool":
        gw.tool_done.release()
`;

/** A gateway event or a Hub frame the plugin handled; only the fields this test reads. */
type LineData = {
  type?: string;
  id?: string;
  message?: { seq?: number };
  inject?: string;
  steered?: boolean;
  turn_start?: string;
  turn_end?: string;
};
type Line = { kind: "EVENT" | "FRAME"; data: LineData };

/** The gateway process: every line it printed so far, and a way to wait for one. */
class GatewayProcess {
  lines: Line[] = [];
  private waiters: (() => void)[] = [];
  private ended = false;
  stderr = "";

  constructor(readonly proc: Subprocess<"pipe", "pipe", "pipe">) {
    void this.pump();
    void new Response(proc.stderr).text().then((t) => (this.stderr = t));
  }

  private async pump() {
    const decoder = new TextDecoder();
    let buffered = "";
    const reader = this.proc.stdout.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      buffered += decoder.decode(read.value, { stream: true });
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        const m = /^(EVENT|FRAME) (.*)$/.exec(line);
        if (m) this.lines.push({ kind: m[1] as Line["kind"], data: JSON.parse(m[2]!) as LineData });
      }
      for (const w of this.waiters.splice(0)) w();
    }
    this.ended = true;
    for (const w of this.waiters.splice(0)) w();
  }

  send(cmd: unknown) {
    this.proc.stdin.write(JSON.stringify(cmd) + "\n");
    this.proc.stdin.flush();
  }

  /** The first line matching `pick`, waiting up to `ms` for it; undefined if none came. */
  async find<T>(pick: (line: Line) => T | undefined, ms: number): Promise<T | undefined> {
    const deadline = Date.now() + ms;
    for (;;) {
      for (const line of this.lines) {
        const hit = pick(line);
        if (hit !== undefined) return hit;
      }
      const left = deadline - Date.now();
      if (left <= 0 || this.ended) return undefined;
      // Wakes on the next printed line, or at the deadline when none comes.
      const { promise, resolve } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, left);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
      await promise;
    }
  }

  async need<T>(what: string, pick: (line: Line) => T | undefined, ms = 5_000): Promise<T> {
    const hit = await this.find(pick, ms);
    if (hit === undefined) throw new Error(`gateway: no ${what} within ${ms} ms\n${this.stderr}`);
    return hit;
  }
}

let hub: TestHub;
let work: string;
let gateway: GatewayProcess | undefined;

beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
  work = mkdtempSync(path.join(tmpdir(), "hermes-steer-"));
  mkdirSync(path.join(work, "shim"), { recursive: true });
  writeFileSync(path.join(work, "shim", "websockets.py"), WEBSOCKETS_SHIM);
  writeFileSync(path.join(work, "gateway.py"), GATEWAY);
  const token = `hermes-steer-${crypto.randomUUID()}`;
  mkdirSync(path.join(work, "home", ".agent-bus"), { recursive: true });
  writeFileSync(path.join(work, "home", ".agent-bus", "agent-token"), `${token}\n`, { mode: 0o600 });
  hub.approveAgent(token);
  // The gateway's session index: which Hermes session the configured session key runs in.
  mkdirSync(path.join(work, "hermes", "sessions"), { recursive: true });
  writeFileSync(
    path.join(work, "hermes", "sessions", "sessions.json"),
    JSON.stringify({ "agent:main:zeki": { session_id: "sess-1" } }),
  );
});

afterAll(async () => {
  if (gateway) {
    gateway.proc.kill();
    await gateway.proc.exited;
  }
  await hub.stop();
  rmSync(work, { recursive: true, force: true });
});

function startGateway(): GatewayProcess {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("HERMES_") && !k.startsWith("AGENT_HUB_") && !k.startsWith("AGENT_BUS_")) env[k] = v;
  }
  Object.assign(env, {
    HOME: path.join(work, "home"),
    HERMES_HOME: path.join(work, "hermes"),
    PYTHONPATH: path.join(work, "shim"),
    PYTHONDONTWRITEBYTECODE: "1",
  });
  const proc = Bun.spawn(["python3", path.join(work, "gateway.py"), PLUGIN, hub.url], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  return new GatewayProcess(proc);
}

async function send(text: string): Promise<number> {
  const reply = await post<{ message: { seq: number } }>(hub, "/api/messages", "carol", { from: "carol", to: "@zeki", text });
  return reply.message.seq;
}

async function deliveredTo(seq: number, agent: string): Promise<boolean> {
  const res = await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") });
  const { message } = (await res.json()) as { message: { receipts: { to: string; deliveredAt?: number | null }[] } };
  return message.receipts.some((r) => r.to === agent && r.deliveredAt != null);
}

test("a message steered into a running Hermes turn does not hold back the next one_case037", async () => {
  gateway = startGateway();
  const g = gateway;
  const zeki = await g.need("joined frame", (l) => (l.kind === "FRAME" && l.data.type === "joined" ? l.data.id : undefined));

  // A person keeps the agent busy with a turn of two tool batches.
  g.send({ cmd: "turn", text: "Fix the benchmark", batches: 2 });
  await g.need("first turn", (l) => (l.kind === "EVENT" && l.data.turn_start === "t1" ? true : undefined));

  // carol writes while it works: the gateway steers her message into the running turn.
  await send("question A");
  const steered = await g.need("question A", (l) =>
    l.kind === "EVENT" && typeof l.data.inject === "string" && l.data.inject.includes("question A") ? l.data.steered : undefined,
  );
  expect(steered).toBe(true);
  // Then she writes again; the plugin has handled that delivery before the turn goes on.
  const b = await send("question B");
  await g.need("delivery of B", (l) => (l.kind === "FRAME" && l.data.type === "deliver" && l.data.message?.seq === b ? true : undefined));

  // The turn finishes its tool batches (question A reaches the model after the first) and ends.
  g.send({ cmd: "tool" });
  g.send({ cmd: "tool" });
  await g.need("end of the first turn", (l) => (l.kind === "EVENT" && l.data.turn_end === "t1" ? true : undefined));

  // At the latest when the person carries on with the next turn, question B reaches the agent: not 15 minutes later.
  g.send({ cmd: "turn", text: "Now update the docs", batches: 1 });
  const injectedB = await g.find(
    (l) => (l.kind === "EVENT" && typeof l.data.inject === "string" && l.data.inject.includes("question B") ? true : undefined),
    3_000,
  );
  expect(injectedB).toBe(true);

  // The Hub's receipt follows the plugin's ack over the socket; nothing announces it to the test, so poll briefly.
  const deadline = Date.now() + 3_000;
  let delivered = await deliveredTo(b, zeki);
  while (!delivered && Date.now() < deadline) {
    await Bun.sleep(50);
    delivered = await deliveredTo(b, zeki);
  }
  expect(delivered).toBe(true);
  g.send({ cmd: "tool" });
}, 30_000);
