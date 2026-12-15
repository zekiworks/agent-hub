// When a harness such as Kimi or Grok starts the Hub's MCP bridge twice in one window, both bridges act as one agent session: a new message
// reaches the model in the next tool result of whichever bridge it calls, exactly once, also after one bridge exits.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { post, startHub } from "../support/hub";

const repo = path.resolve(import.meta.dir, "../..");

type Bridge = ReturnType<typeof Bun.spawn>;
type Reply = { id?: number; result?: unknown; error?: unknown };
type Call = (method: string, params?: unknown) => Promise<Reply>;
type Participant = { id: string; kind: string; path?: string; online?: boolean; sessions?: unknown[] };

/** Speaks MCP over a bridge's stdio, as the harness does. */
function mcp(child: Bridge): Call {
  const stdin = child.stdin as { write(chunk: string): void };
  let nextId = 0;
  const waiting = new Map<number, (reply: Reply) => void>();
  void (async () => {
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let at = buffer.indexOf("\n");
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf("\n");
        if (!line.trim()) continue;
        const reply = JSON.parse(line) as Reply;
        const resolve = reply.id === undefined ? undefined : waiting.get(reply.id);
        if (resolve) {
          waiting.delete(reply.id as number);
          resolve(reply);
        }
      }
    }
  })();
  return (method, params) => {
    const id = (nextId += 1);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      waiting.set(id, resolve);
      setTimeout(() => reject(new Error(`The bridge did not answer ${method}`)), 10_000);
    });
  };
}

function endStdin(child: Bridge): void {
  const stdin = child.stdin;
  if (stdin && typeof stdin !== "number") stdin.end();
}

test("two MCP bridges of one window deliver each message once to the bridge the model calls_case200", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "twin-mcp-"));
  const project = path.join(root, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(path.join(root, ".agent-bus"), { recursive: true });
  const token = `twin-mcp-${crypto.randomUUID()}`;
  const tokenFile = path.join(root, ".agent-bus", "agent-token");
  await Bun.write(tokenFile, `${token}\n`);
  const hub = startHub({ humans: ["carol"] });
  hub.approveAgent(token);
  const bridges: Bridge[] = [];
  // The bridges read this test's token, whichever name their revision looks for.
  const env = { ...process.env, HOME: root, AGENT_HUB_TOKEN_FILE: tokenFile, AGENT_BUS_TOKEN_FILE: tokenFile, GROK_HOME: path.join(root, ".grok"), AGENT_BUS_JOIN_FROM_TMP: "1" };

  const mine = async (): Promise<Participant[]> => {
    const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") });
    const state = (await res.json()) as { participants: Participant[] };
    return state.participants.filter((p) => p.kind === "agent" && p.path === project);
  };
  const until = async (what: string, ok: () => Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await ok()) return;
      await Bun.sleep(50);
    }
    throw new Error(`Timed out waiting for ${what}`);
  };

  try {
    const install = Bun.spawn([process.execPath, "run", path.join(repo, "packages/cli/src/bin.ts"), "install", "grok", "--url", hub.url], {
      cwd: repo,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await install.exited).toBe(0);
    // Grok reads its MCP servers from config.toml; without leader mode it sees a message on its next message-bus call.
    const config = readFileSync(path.join(root, ".grok", "config.toml"), "utf8");
    const setting = (key: string): unknown => {
      const line = new RegExp(`^${key} = (.*)$`, "m").exec(config);
      if (!line?.[1]) throw new Error(`No ${key} in Grok's config.toml:\n${config}`);
      return JSON.parse(line[1]);
    };
    const server = { command: String(setting("command")), args: (setting("args") as unknown[]).map(String) };

    // One harness window: the same parent starts the bridge twice in the same folder.
    const start = async (): Promise<{ child: Bridge; call: Call }> => {
      const child = Bun.spawn([server.command, ...server.args], { cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      bridges.push(child);
      const call = mcp(child);
      await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "harness", version: "0" } });
      (child.stdin as { write(chunk: string): void }).write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      return { child, call };
    };
    const a = await start();
    await until("the agent to come online", async () => (await mine()).some((p) => p.online));
    const b = await start();
    // The twin has no event to await while it settles in; give it a moment before reading the Hub's view.
    await Bun.sleep(1000);

    // One agent, one session: the twins don't push each other aside.
    const [agent, ...others] = await mine();
    expect(others.length).toBe(0);
    if (!agent) throw new Error("The agent is not on the Hub");
    expect(agent.sessions?.length ?? 1).toBe(1);
    const agentId = agent.id;

    const seen: string[] = [];
    // carol writes; a moment later the model makes an unrelated tool call through `call`.
    const deliver = async (label: string, call: Call): Promise<void> => {
      const text = `twin-message-${label}`;
      await post(hub, "/api/messages", "carol", { from: "carol", to: `@${agentId}`, text });
      await Bun.sleep(1000);
      const reply = await call("tools/call", { name: "message-bus", arguments: { op: "projects" } });
      const shown = JSON.stringify(reply.result ?? reply.error);
      expect({ label, delivered: shown.includes(text) }).toEqual({ label, delivered: true });
      expect({ label, replayed: seen.filter((old) => shown.includes(old)) }).toEqual({ label, replayed: [] });
      seen.push(text);
    };

    // The model alternates between the twins.
    await deliver("m1", a.call);
    await deliver("m2", b.call);
    await deliver("m3", a.call);
    await deliver("m4", b.call);
    // The model only uses the older bridge.
    await deliver("m5", a.call);
    await deliver("m6", a.call);
    // The older bridge exits; the survivor carries on.
    endStdin(a.child);
    await a.child.exited;
    await Bun.sleep(1000);
    await deliver("m7", b.call);
  } finally {
    for (const child of bridges) endStdin(child);
    await Promise.all(bridges.map((child) => child.exited));
    await hub.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
