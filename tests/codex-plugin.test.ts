import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, Participant, PostMessageResponse, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { Reopen } from "../packages/codex-plugin/src/reopen";
import { McpServer, startAdapter, type AdapterOptions } from "../packages/codex-plugin/src/server";
import { CodexSession, HOOK_TOOL, type HookInput } from "../packages/codex-plugin/src/session";
import { lastThread } from "../packages/codex-plugin/src/startup";
import { getJson, postJson, startBus, liveViewerSocket } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
let session: CodexSession | undefined;
/** Adapters (`startAdapter`) a test started, stopped after it. */
const adapters: Array<{ stop(): void }> = [];
const savedEnv = { CODEX_HOME: process.env.CODEX_HOME, AGENT_BUS_JOIN_FROM_TMP: process.env.AGENT_BUS_JOIN_FROM_TMP };

async function until<T>(check: () => T | Promise<T>, ms = 4000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false && value !== null) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

function folder(name: string): string {
  const dir = path.join(dataDir, "projects", name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function participant(id: string): Promise<Participant | undefined> {
  const state = await getJson<{ participants: Participant[] }>(bus, "/api/state");
  return state.participants.find((p) => p.id === id);
}

async function message(seq: number): Promise<Message> {
  return (await getJson<{ message: Message }>(bus, `/api/messages/${seq}`, "carol")).message; // carol wrote it: hers to read
}

async function post(body: object): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  expect(res.status).toBe(200);
  return (await res.json()) as PostMessageResponse;
}

const hookInput = (extra: Partial<HookInput> = {}): HookInput => ({ cwd: folder("alpha"), ...extra });
const seenBy = async (seq: number) => (await message(seq)).receipts.find((r) => r.to === "alpha")?.seenAt;
const deliveredTo = async (seq: number) => (await message(seq)).receipts.find((r) => r.to === "alpha")?.deliveredAt;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-codex-test-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"] });
});

afterEach(async () => {
  session?.close();
  session = undefined;
  for (const adapter of adapters.splice(0)) adapter.stop();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function start(): Promise<CodexSession> {
  session = new CodexSession(folder("alpha"), bus.url);
  session.hook("SessionStart", hookInput({ source: "startup" }));
  await until(async () => (await participant("alpha"))?.online);
  // The bus lists the agent online before the session has processed its `joined` frame.
  await session.waitForStartup();
  return session;
}

test("Codex deliveries are injected by the next hook and marked seen", async () => {
  await start();
  const { message: incoming } = await post({ from: "carol", to: "@alpha", text: "please inspect this" });
  await until(() => deliveredTo(incoming.seq));
  expect(await seenBy(incoming.seq)).toBeNull();
  const answer = session!.hook("UserPromptSubmit", hookInput({ prompt: "continue" })) as { hookSpecificOutput?: { additionalContext: string } };
  expect(answer.hookSpecificOutput?.additionalContext).toContain(`[message-bus] #${incoming.seq} @carol`);
  expect(answer.hookSpecificOutput?.additionalContext).toContain("please inspect this");
  await until(() => seenBy(incoming.seq));
  expect(session!.hook("PostToolUse", hookInput())).toEqual({});
  expect((await participant("alpha"))?.harness).toBe("codex");
});

test("a message arriving during a turn blocks Stop once so Codex continues with it", async () => {
  await start();
  session!.hook("UserPromptSubmit", hookInput());
  const { message: incoming } = await post({ from: "carol", to: "@alpha", text: "urgent follow-up" });
  await until(() => deliveredTo(incoming.seq));
  const answer = session!.hook("Stop", hookInput()) as { decision?: string; reason?: string };
  expect(answer.decision).toBe("block");
  expect(answer.reason).toContain("urgent follow-up");
  await until(() => seenBy(incoming.seq));
  expect(session!.hook("Stop", hookInput())).toEqual({});
});

test("the Codex MCP server exposes the tool and reports an off-bus task", async () => {
  const out: Array<Record<string, unknown>> = [];
  const mcp = new McpServer((line) => out.push(JSON.parse(line) as Record<string, unknown>));
  mcp.offBus = "started in the temp directory";
  mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }));
  mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
  mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "message-bus", arguments: { op: "inbox" } } }));
  await until(() => out.length === 3);
  const init = out.find((m) => m.id === 1)?.result as { instructions: string };
  expect(init.instructions).toContain("Agent Hub deliveries");
  const tools = (out.find((m) => m.id === 2)?.result as { tools: Array<{ name: string }> }).tools;
  expect(tools.map((tool) => tool.name)).toEqual(["message-bus", "task", HOOK_TOOL]);
  const call = out.find((m) => m.id === 3)?.result as { isError: boolean; content: Array<{ text: string }> };
  expect(call.isError).toBe(true);
  expect(call.content[0]?.text).toContain("not on Agent Hub (started in the temp directory)");
});

test("the message-bus tool acts as the Codex task's folder agent", async () => {
  await start();
  expect(await session!.runTool({ op: "write", to: "@carol", message: "hi from codex" })).toContain("(you are @alpha)");
});

test("by default a viewer receives only the bound Codex chat's visible items, then live updates", async () => {
  const savedHome = process.env.CODEX_HOME;
  const task = "00000000-1111-2222-3333-444444444444";
  const sessions = path.join(dataDir, "sessions");
  mkdirSync(sessions);
  const file = path.join(sessions, `rollout-test-${task}.jsonl`);
  const item = (content: object, thread = task) => JSON.stringify({ type: "event_msg",
    payload: { type: "item_completed", thread_id: thread, item: content } }) + "\n";
  const reply = { id: "a", type: "AgentMessage", phase: "commentary", content: [{ type: "Text", text: "Checking build" }] };
  writeFileSync(file, item(reply) + item({ ...reply, id: "wrong" }, "some-other-chat") +
    item({ type: "Reasoning", id: "private", raw_content: "secret" }) +
    JSON.stringify({ type: "response_item", payload: { role: "developer", content: "secret" } }) + "\n");
  let viewer: WebSocket | undefined;
  try {
    process.env.CODEX_HOME = dataDir;
    session = new CodexSession(folder("alpha"), bus.url);
    await session.waitForStartup();
    viewer = liveViewerSocket(bus);
    const frames: Extract<ViewerServerFrame, { type: "activity" }>[] = [];
    viewer.addEventListener("message", (m) => {
      const f = JSON.parse(String(m.data)) as ViewerServerFrame;
      if (f.type === "activity") frames.push(f);
    });
    await new Promise((resolve) => viewer!.addEventListener("open", resolve, { once: true }));
    viewer.send(JSON.stringify({ type: "watch", agentId: "alpha" }));
    session.hook("SessionStart", { session_id: task, transcript_path: file });
    const replay = await until(() => frames.find((f) => f.replay));
    expect(replay.events).toHaveLength(1);
    expect(replay.events[0]).toMatchObject({ id: "a", text: "Checking build", done: true });
    const cmd = item({ type: "CommandExecution", id: "t", command: ["make"], status: "completed",
      exit_code: 0, aggregated_output: "built ✓" });
    const bytes = Buffer.from(cmd), split = bytes.indexOf(Buffer.from("✓")) + 1;
    appendFileSync(file, bytes.subarray(0, split));
    await Bun.sleep(450);
    appendFileSync(file, bytes.subarray(split));
    const live = await until(() => frames.find((f) => !f.replay));
    expect(live.events).toHaveLength(1);
    expect(live.events[0]).toMatchObject({ id: "t", input: "make", output: "built ✓", state: "done" });
    viewer.send(JSON.stringify({ type: "watch", agentId: null }));
    await Bun.sleep(100);
    const count = frames.length;
    appendFileSync(file, item({ ...reply, id: "b" }));
    await Bun.sleep(850);
    expect(frames.length).toBe(count);
  } finally {
    viewer?.close();
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
  }
});

test("idle direct messages coalesce into one wake for the bound task; seen waits for the hook", async () => {
  const wakes: string[] = [];
  const task = "00000000-1111-2222-3333-444444444444";
  session = new CodexSession(folder("alpha"), bus.url, () => {}, async (id) => { wakes.push(id); });
  session.hook("SessionStart", { session_id: task });
  await until(async () => (await participant("alpha"))?.online);
  const { message: first } = await post({ from: "carol", to: "@alpha", text: "one" });
  await post({ from: "carol", to: "@alpha", text: "two" });
  await until(() => wakes.length > 0);
  expect(wakes).toEqual([task]);
  expect(await seenBy(first.seq)).toBeNull();
  expect(session.hook("UserPromptSubmit", { session_id: "00000000-1111-2222-3333-555555555555" })).toEqual({});
  const response = JSON.stringify(session.hook("UserPromptSubmit", { session_id: task }));
  expect(response).toContain("one");
  expect(response).toContain("two");
  await until(() => seenBy(first.seq));
});

test("quiet broadcasts do not queue a Codex turn; a later direct message after interrupt does", async () => {
  const wakes: string[] = [];
  const task = "00000000-1111-2222-3333-444444444444";
  session = new CodexSession(folder("alpha"), bus.url, () => {}, async (id) => { wakes.push(id); });
  const sender = new CodexSession(folder("beta"), bus.url);
  try {
    session.hook("SessionStart", { session_id: task });
    await Promise.all([session.waitForStartup(), sender.waitForStartup()]);
    // beta joined through a real session, so its id is bound to this account's agent token (which post sends).
    const { message: quiet } = await post({ from: "beta", to: "@all", text: "quiet" });
    await until(() => deliveredTo(quiet.seq));
    await Bun.sleep(250);
    expect(wakes).toEqual([]);
    session.hook("UserPromptSubmit", { session_id: task });
    session.hook("Interrupt", { session_id: task });
    await post({ from: "carol", to: "@alpha", text: "direct" });
    await until(() => wakes.length === 1);
  } finally { sender.close(); }
});

test("tool discovery stays offline; a restarted task's MCP hook recovers a queued but unseen message", async () => {
  await start();
  const { message: incoming } = await post({ from: "carol", to: "@alpha", text: "test before restart" });
  await until(() => deliveredTo(incoming.seq));
  session!.close();
  await until(async () => !(await participant("alpha"))?.online);
  const replies: string[] = [];
  const mcp = new McpServer((line) => replies.push(line), () => session = new CodexSession(folder("alpha"), bus.url));
  mcp.handleLine(JSON.stringify({ id: 1, method: "tools/list" }));
  await until(() => replies.length === 1);
  expect(mcp.session).toBeUndefined();
  const hook = (id: number) => mcp.handleLine(JSON.stringify({ id, method: "tools/call",
    params: { name: HOOK_TOOL, arguments: { event: "UserPromptSubmit" } } }));
  hook(2);
  await until(() => replies.length === 2);
  expect(JSON.parse(replies[1]!).result.structuredContent.hookSpecificOutput.additionalContext).toContain("test before restart");
  await until(() => seenBy(incoming.seq));
  hook(3);
  await until(() => replies.length === 3);
  expect(JSON.parse(replies[2]!).result.structuredContent).toEqual({});
});

test("a finished helper cannot take an unnumbered DM from its idle user chat", async () => {
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dataDir;
  const project = folder("alpha");
  const sessions = path.join(dataDir, "sessions");
  mkdirSync(sessions);
  const wakes: string[] = [];
  const receivers: CodexSession[] = [];
  function client() {
    const answers: string[] = [];
    const mcp = new McpServer((line) => answers.push(line), () => {
      const receiver = new CodexSession(project, bus.url, undefined, async (id) => { wakes.push(id); });
      receivers.push(receiver);
      return receiver;
    }, new Reopen(project, bus.url, () => {}));
    return async (name: string, args: object) => {
      const id = answers.length + 1;
      mcp.handleLine(JSON.stringify({ id, method: "tools/call", params: { name, arguments: args } }));
      return JSON.parse(await until(() => answers[id - 1])).result;
    };
  }
  const user = client(), helper = client(), second = client();
  function thread(id: string, source: object | string) {
    const transcript = path.join(sessions, `rollout-test-${id}.jsonl`);
    writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id, cwd: project, source } }) + "\n");
    return { session_id: id, transcript_path: transcript };
  }
  const root = thread(crypto.randomUUID(), "cli");
  const child = thread(crypto.randomUUID(), { subagent: { thread_spawn: { parent_thread_id: root.session_id } } });
  try {
    await user(HOOK_TOOL, { event: "SessionStart", ...root });
    expect((await participant("alpha"))?.online).toBe(true);
    await helper(HOOK_TOOL, { event: "SessionStart", session_id: child.session_id, transcript_path: null });
    expect((await helper("message-bus", { op: "inbox" })).isError).toBe(true);
    await helper(HOOK_TOOL, { event: "PreToolUse", ...child });
    await helper(HOOK_TOOL, { event: "Stop", ...child });
    expect((await helper("message-bus", { op: "inbox" })).isError).toBe(true);
    expect(receivers).toHaveLength(1);
    const { message: dm } = await post({ from: "carol", to: "@alpha", text: "plain DM after the helper finished" });
    await until(() => wakes.length > 0);
    expect(wakes).toEqual([root.session_id]);
    const delivered = await user(HOOK_TOOL, { event: "UserPromptSubmit", ...root });
    expect(delivered.structuredContent.hookSpecificOutput.additionalContext).toContain(dm.text);
    await until(() => seenBy(dm.seq));
    const reply = await user("message-bus", { op: "reply", message_id: dm.seq, message: "main chat received it" });
    expect(reply.content[0].text).toContain(`Replied to #${dm.seq}`);
    expect((await user(HOOK_TOOL, { event: "Stop", ...root })).structuredContent).toEqual({});
    await second(HOOK_TOOL, { event: "SessionStart", ...thread(crypto.randomUUID(), "cli") });
    expect(receivers).toHaveLength(2);
  } finally {
    for (const receiver of receivers) receiver.close();
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
  }
});

/** An MCP answer to a tools/call, as far as these tests read it. */
interface ToolAnswer {
  id: number;
  result: { structuredContent?: { hookSpecificOutput?: { additionalContext?: string } } };
}

/** An adapter as Codex starts it in project folder `name`, with its startup state under the test's data folder. */
function adapter(name: string, extra: Partial<AdapterOptions> = {}) {
  const answers: ToolAnswer[] = [];
  const started = startAdapter({
    folder: folder(name),
    url: bus.url,
    dir: path.join(dataDir, "hub"),
    write: (line) => answers.push(JSON.parse(line)),
    log: () => {},
    ...extra,
  });
  adapters.push(started);
  let calls = 0;
  const call = async (tool: string, args: object) => {
    const id = ++calls;
    started.mcp.handleLine(JSON.stringify({ id, method: "tools/call", params: { name: tool, arguments: args } }));
    return (await until(() => answers.find((answer) => answer.id === id))).result;
  };
  return { ...started, call };
}

// Codex fires hooks only when a turn starts; on macOS the presence worker reopens a chat instead.
const startupJoin = test.skipIf(process.platform === "darwin");

startupJoin("the first adapter in a project folder joins before any hook; a second copy there waits for its own", async () => {
  process.env.AGENT_BUS_JOIN_FROM_TMP = "1";
  const first = adapter("alpha");
  const second = adapter("alpha");
  expect(first.mcp.session).toBeDefined();
  expect(second.mcp.session).toBeUndefined();
  await until(async () => (await participant("alpha"))?.online);
  expect((await participant("alpha"))?.connections).toBe(1);
});

startupJoin("adapters in the temp folder and in Codex's own folder (tool discovery) stay offline", async () => {
  const scratch = adapter("scratch"); // The test folders are in the temp folder.
  expect(scratch.mcp.offBus).toBe("started in the temp directory");
  expect(scratch.mcp.session).toBeUndefined();
  process.env.AGENT_BUS_JOIN_FROM_TMP = "1";
  process.env.CODEX_HOME = folder("codex-home");
  const discovery = adapter("codex-home");
  expect(discovery.mcp.offBus).toBeUndefined();
  expect(discovery.mcp.session).toBeUndefined();
  expect(await participant("scratch")).toBeUndefined();
  expect(await participant("codex-home")).toBeUndefined();
});

startupJoin("a dead copy's startup lock is taken over", async () => {
  process.env.AGENT_BUS_JOIN_FROM_TMP = "1";
  const dir = path.join(dataDir, "hub");
  const killed = adapter("alpha");
  await until(async () => (await participant("alpha"))?.online);
  // Killed: its connection ends and its lock stays behind, naming a process that no longer runs.
  killed.mcp.session!.close();
  killed.mcp.session = undefined;
  const lock = path.join(dir, readdirSync(dir).find((name) => name.endsWith(".lock"))!);
  writeFileSync(lock, "2147483646");
  await until(async () => !(await participant("alpha"))?.online);
  const next = adapter("alpha");
  expect(next.mcp.session).toBeDefined();
  expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
  await until(async () => (await participant("alpha"))?.online);
});

startupJoin("after a restart the folder's last chat is woken until the first hook names the task's own chat", async () => {
  process.env.AGENT_BUS_JOIN_FROM_TMP = "1";
  process.env.CODEX_HOME = dataDir;
  const sessions = path.join(dataDir, "sessions");
  mkdirSync(sessions);
  const project = folder("alpha");
  function thread() {
    const id = crypto.randomUUID();
    const transcript = path.join(sessions, `rollout-test-${id}.jsonl`);
    writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id, cwd: project, source: "cli" } }) + "\n");
    return { session_id: id, transcript_path: transcript };
  }
  const wakes: string[] = [];
  const options = { wake: async (id: string) => void wakes.push(id), threadOpen: async () => true };
  const before = adapter("alpha", options);
  const last = thread();
  await before.call(HOOK_TOOL, { event: "SessionStart", source: "startup", ...last });
  before.stop();
  await until(async () => !(await participant("alpha"))?.online);

  const restarted = adapter("alpha", options);
  await until(async () => (await participant("alpha"))?.online);
  await post({ from: "carol", to: "@alpha", text: "for the reopened chat" });
  await until(() => wakes.length > 0);
  expect(wakes).toEqual([last.session_id]);
  const own = thread();
  const answer = await restarted.call(HOOK_TOOL, { event: "UserPromptSubmit", ...own });
  expect(answer.structuredContent?.hookSpecificOutput?.additionalContext).toContain("for the reopened chat");
  await restarted.call(HOOK_TOOL, { event: "Stop", ...own });
  expect(lastThread(path.join(dataDir, "hub"), project)).toBe(own.session_id);
  await post({ from: "carol", to: "@alpha", text: "next" });
  await until(() => wakes.length > 1);
  expect(wakes).toEqual([last.session_id, own.session_id]);
});

test("the folder's last chat is dropped when its wake fails or Codex has it closed; the first hook still gets the messages", async () => {
  const last = "00000000-1111-2222-3333-444444444444";
  const tried: string[] = [];
  session = new CodexSession(folder("alpha"), bus.url, () => {}, async (id) => {
    tried.push(id);
    throw new Error("codex queue failed");
  }, { provisional: last, threadOpen: async () => true });
  const closed = new CodexSession(folder("beta"), bus.url, () => {}, async (id) => void tried.push(id), {
    provisional: last,
    threadOpen: async () => false,
  });
  try {
    await until(async () => (await participant("alpha"))?.online && (await participant("beta"))?.online);
    await Promise.all([session.waitForStartup(), closed.waitForStartup()]);
    await post({ from: "carol", to: "@alpha", text: "one" });
    await until(() => tried.length > 0);
    const { message: second } = await post({ from: "carol", to: "@alpha", text: "two" });
    const { message: toClosed } = await post({ from: "carol", to: "@beta", text: "three" });
    await until(() => deliveredTo(second.seq));
    await until(async () => (await message(toClosed.seq)).receipts.find((r) => r.to === "beta")?.deliveredAt);
    await Bun.sleep(300); // A wake would follow a delivery within its 150 ms coalescing delay.
    expect(tried).toEqual([last]);
    const own = "00000000-1111-2222-3333-555555555555";
    const answer = JSON.stringify(session.hook("UserPromptSubmit", { session_id: own }));
    expect(answer).toContain("one");
    expect(answer).toContain("two");
    expect(JSON.stringify(closed.hook("UserPromptSubmit", { session_id: own }))).toContain("three");
  } finally {
    closed.close();
  }
});
