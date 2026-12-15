// A Copilot session on the Hub hands Hub messages to Copilot as another agent's (never as the user's own prompt), keeps
// held messages for the main agent rather than a subagent, and its extension process ends and leaves the Hub once
// Copilot closes the extension's input.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BusConnection } from "../../packages/client/src/connection";
import { connectAgent, startHub, type TestHub } from "../support/hub";

const repo = path.resolve(import.meta.dir, "../..");
const extensionMain = path.join(repo, "packages/copilot-plugin/src/extension-main.ts");
const TOKEN = `copilot-session-${crypto.randomUUID()}`;
const RPC = "copilot-rpc ";

// Stands in for the Copilot CLI, which resolves `@github/copilot-sdk/extension` for its extension processes and talks
// to them over stdio. This fake speaks JSON lines: it prints each message the extension sends into the session, and
// runs the extension's hooks for the lines it reads, printing their results.
const fakeCopilotCli = `
import { plugin } from "bun";
const out = (msg) => process.stdout.write(${JSON.stringify(RPC)} + JSON.stringify(msg) + "\\n");
async function joinSession(config) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\\n"); i >= 0; i = buffer.indexOf("\\n")) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      const { id, hook, input } = JSON.parse(line);
      const full = { sessionId: "session-1", timestamp: new Date(), workingDirectory: process.cwd(), ...input };
      Promise.resolve(config.hooks?.[hook]?.(full, { sessionId: "session-1" })).then((result) => out({ id, result: result ?? null }));
    }
  });
  return {
    sessionId: "session-1",
    send: async (options) => { out({ send: options }); return "turn-1"; },
    log: async () => {},
    on: () => () => {},
  };
}
plugin({ name: "fake copilot cli", setup(build) {
  build.module("@github/copilot-sdk/extension", () => ({ loader: "object", exports: { joinSession } }));
} });
`;

let hub: TestHub;
let scratch: string;
let alice: { id: string; connection: BusConnection };

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "copilot-session-")));
  writeFileSync(path.join(scratch, "fake-copilot-cli.ts"), fakeCopilotCli);
  writeFileSync(path.join(scratch, "agent-token"), TOKEN, { mode: 0o600 });
  hub = startHub({ humans: ["carol"] });
  hub.approveAgent(TOKEN);
  alice = await connectAgent(hub, "alice");
});

afterAll(async () => {
  alice?.connection.close();
  await hub?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

// The extension is another process: its Hub presence is polled, and its exit or messages get a watchdog deadline.
async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await Bun.sleep(50);
  }
}

/** The Hub's agent for `folder`, as people see it, or undefined while there is none. */
async function agentOf(folder: string): Promise<{ id: string; online: boolean } | undefined> {
  const res = await fetch(`${hub.url}/api/state?as=carol`, { headers: hub.as("carol") });
  const state = (await res.json()) as { participants: { id: string; kind: string; path?: string; online: boolean }[] };
  return state.participants.find((p) => p.kind === "agent" && p.path === folder);
}

interface CopilotSession {
  /** The Hub id of the session's agent. */
  id: string;
  /** Resolves with the next message the extension sends into the Copilot session; rejects after `ms`. */
  nextSend(ms?: number): Promise<Record<string, unknown>>;
  /** Copilot runs one of the extension's hooks and gets its result. */
  hook(name: string, input: Record<string, unknown>): Promise<{ additionalContext?: string } | null>;
  /** Copilot closes the extension's input, as when the CLI goes away without a signal. */
  closeInput(): void;
  exited: Promise<number>;
  stderr(): string;
  stop(): Promise<void>;
}

/** A Copilot session in project folder `name`: the extension runs as its own process, as the Copilot CLI starts it. */
async function startCopilotSession(name: string): Promise<CopilotSession> {
  const folder = path.join(scratch, name);
  const home = path.join(scratch, `${name}-home`);
  mkdirSync(folder, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^AGENT_(HUB|BUS)_/.test(k)) env[k] = v;
  Object.assign(env, {
    HOME: home,
    COPILOT_HOME: path.join(home, ".copilot"),
    AGENT_BUS_URL: hub.url,
    AGENT_BUS_TOKEN_FILE: path.join(scratch, "agent-token"),
    AGENT_BUS_JOIN_FROM_TMP: "1",
  });
  const proc = Bun.spawn(["bun", "--preload", path.join(scratch, "fake-copilot-cli.ts"), extensionMain], {
    cwd: folder,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const sends: Record<string, unknown>[] = [];
  const sendWaiters: ((m: Record<string, unknown>) => void)[] = [];
  const replies = new Map<number, (result: unknown) => void>();
  let errors = "";
  void (async () => {
    let buffer = "";
    const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      buffer += read.value;
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line.startsWith(RPC)) continue;
        const msg = JSON.parse(line.slice(RPC.length)) as { send?: Record<string, unknown>; id?: number; result?: unknown };
        if (msg.send) {
          const waiter = sendWaiters.shift();
          if (waiter) waiter(msg.send);
          else sends.push(msg.send);
        } else if (msg.id !== undefined) replies.get(msg.id)?.(msg.result);
      }
    }
  })();
  void (async () => {
    const reader = proc.stderr.pipeThrough(new TextDecoderStream()).getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) errors += read.value;
  })();

  let nextId = 0;
  const session: CopilotSession = {
    id: "",
    nextSend(ms = 5000) {
      const queued = sends.shift();
      if (queued) return Promise.resolve(queued);
      const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
      const timer = setTimeout(() => reject(new Error(`nothing was sent into the Copilot session:\n${errors}`)), ms);
      sendWaiters.push((m) => (clearTimeout(timer), resolve(m)));
      return promise;
    },
    hook(hook, input) {
      const id = ++nextId;
      const { promise, resolve } = Promise.withResolvers<{ additionalContext?: string } | null>();
      replies.set(id, resolve as (r: unknown) => void);
      proc.stdin.write(`${JSON.stringify({ id, hook, input })}\n`);
      proc.stdin.flush();
      return promise;
    },
    closeInput() {
      proc.stdin.end();
    },
    exited: proc.exited,
    stderr: () => errors,
    async stop() {
      proc.kill();
      await proc.exited;
    },
  };
  let agent: { id: string; online: boolean } | undefined;
  const joined = await until(async () => (agent = await agentOf(folder))?.online === true, 10_000);
  if (!joined) {
    await session.stop();
    throw new Error(`the Copilot session never joined the Hub:\n${errors}`);
  }
  session.id = agent!.id;
  return session;
}

test("a Hub message reaches Copilot as another agent's, never as the user's own prompt_case089", async () => {
  const copilot = await startCopilotSession("sender");
  try {
    await alice.connection.write({ to: `@${copilot.id}` }, "please rerun the build", { wake: [copilot.id] });
    const sent = await copilot.nextSend();
    expect(String(sent.prompt)).toContain("please rerun the build");
    // Copilot treats a message without a source, or with source "user", as typed by its user, with the user's
    // authority. The SDK's other sources: "system", `agent-<id>`, `automation-<id>`.
    expect(sent.source).toBeDefined();
    expect(sent.source).not.toBe("user");
    expect(String(sent.source)).toMatch(/^(system|agent-.+|automation-.+)$/);
  } finally {
    await copilot.stop();
  }
}, 20_000);

test("a subagent's hooks leave a held Hub message for the main agent_case089", async () => {
  const copilot = await startCopilotSession("subagents");
  try {
    // Held (wakes nobody): handed over at the main agent's next prompt or tool result.
    await alice.connection.write({ to: `@${copilot.id}` }, "fyi: the staging database is read-only today", { wake: [] });
    // A later waking message reaches the session only after the held one was taken in.
    await alice.connection.write({ to: `@${copilot.id}` }, "ping", { wake: [copilot.id] });
    await copilot.nextSend();

    const subTool = await copilot.hook("onPostToolUse", { toolName: "bash", toolArgs: {}, agentId: "sub-1", agentType: "explore" });
    const subPrompt = await copilot.hook("onUserPromptSubmitted", { prompt: "look around", agentId: "sub-1", agentType: "explore" });
    expect(subTool?.additionalContext ?? "").not.toContain("staging database is read-only");
    expect(subPrompt?.additionalContext ?? "").not.toContain("staging database is read-only");

    const mainTool = await copilot.hook("onPostToolUse", { toolName: "bash", toolArgs: {} });
    expect(mainTool?.additionalContext ?? "").toContain("staging database is read-only");
  } finally {
    await copilot.stop();
  }
}, 20_000);

test("Copilot's extension ends and leaves the Hub once Copilot closes its input_case089", async () => {
  const copilot = await startCopilotSession("lifetime");
  try {
    copilot.closeInput();
    const ended = await Promise.race([copilot.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
    expect(ended).toBe(true);
    // Gone from the Hub: shown offline, or no longer listed (an agent that never wrote is not kept).
    expect(await until(async () => (await agentOf(path.join(scratch, "lifetime")))?.online !== true, 5000)).toBe(true);
  } finally {
    await copilot.stop();
  }
}, 20_000);
