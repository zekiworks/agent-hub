// A helper task a Codex chat spawns must not join Agent Hub as the chat: a DM to the chat still wakes and reaches the
// user's chat, not the helper's MCP server.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { post, startHub, type TestHub } from "../support/hub";

const SERVER = path.resolve(import.meta.dir, "../../packages/codex-plugin/src/server-main.ts");

let hub: TestHub;
let root = "";
let project = "";
let codexHome = "";
let wakeLog = "";
let env: Record<string, string> = {};
const servers: Subprocess[] = [];

async function until<T>(check: () => T | Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== null && value !== false) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

beforeEach(() => {
  hub = startHub({ humans: ["carol"] });
  root = mkdtempSync(path.join(tmpdir(), "codex-helper-"));
  project = path.join(root, "projects", "alpha");
  codexHome = path.join(root, "home", ".codex");
  mkdirSync(project, { recursive: true });
  mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  const token = `codex-helper-${crypto.randomUUID()}`;
  hub.approveAgent(token);
  const tokenFile = path.join(root, "agent-token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  // Stands in for the `codex` CLI: records which thread the plugin queues a wake turn on.
  wakeLog = path.join(root, "wakes.log");
  const cli = path.join(root, "codex-cli");
  writeFileSync(cli, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${wakeLog}'\n`);
  chmodSync(cli, 0o755);
  env = {
    PATH: process.env.PATH ?? "",
    HOME: path.join(root, "home"),
    CODEX_HOME: codexHome,
    AGENT_BUS_URL: hub.url,
    AGENT_BUS_TOKEN_FILE: tokenFile,
    AGENT_BUS_CODEX_CLI: cli,
    AGENT_BUS_JOIN_FROM_TMP: "1",
  };
});

afterEach(async () => {
  for (const server of servers.splice(0)) server.kill();
  await hub.stop();
  rmSync(root, { recursive: true, force: true });
});

/** The plugin's MCP server as Codex starts it for one task in the project folder; `call` makes a tools/call. */
function task() {
  const server = Bun.spawn([process.execPath, SERVER], { cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  servers.push(server);
  const answers = new Map<number, Record<string, any>>();
  void (async () => {
    const reader = server.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        const reply = JSON.parse(line) as { id?: number; result?: Record<string, any>; error?: unknown };
        if (typeof reply.id === "number") answers.set(reply.id, reply.result ?? { error: reply.error });
      }
    }
  })();
  let next = 0;
  const send = (message: object) => {
    server.stdin.write(JSON.stringify(message) + "\n");
    server.stdin.flush();
  };
  const ready = (async () => {
    const id = ++next;
    send({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex", version: "0.169.0" } } });
    await until(() => answers.get(id), "initialize");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
  })();
  return async (name: string, args: object): Promise<Record<string, any>> => {
    await ready;
    const id = ++next;
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    return until(() => answers.get(id), `${name} answer`);
  };
}

/** A Codex thread with its rollout file, whose first line is the header Codex writes for it. */
function thread(source: unknown, threadSource: string) {
  const id = crypto.randomUUID();
  const transcript = path.join(codexHome, "sessions", `rollout-2026-12-15T10-00-00-${id}.jsonl`);
  const meta = { type: "session_meta", payload: { id, cwd: project, source, thread_source: threadSource } };
  writeFileSync(transcript, JSON.stringify(meta) + "\n");
  return { session_id: id, transcript_path: transcript, cwd: project };
}

/** The tool the plugin's lifecycle hooks call. */
const HOOK = "codex_bus_hook";
const wakes = () => (existsSync(wakeLog) ? readFileSync(wakeLog, "utf8").split("\n").filter(Boolean) : []);

async function online(): Promise<string[]> {
  const res = await fetch(`${hub.url}/api/state?as=carol`, { headers: hub.as("carol") });
  const state = (await res.json()) as { participants: Array<{ id: string; online?: boolean }> };
  return state.participants.filter((p) => p.online).map((p) => p.id);
}

test("a spawned Codex helper does not take the chat's place on Agent Hub_case188", async () => {
  const user = task();
  const chat = thread("cli", "user");
  await user(HOOK, { event: "SessionStart", source: "startup", ...chat });
  await until(async () => (await online()).includes("alpha"), "the chat on the Hub");

  // The chat spawns a helper: Codex starts another MCP server for it and runs the helper's hooks there. The helper's
  // rollout header is the one Codex writes for a spawned agent; its SessionStart carries no agent id.
  const helper = task();
  const spawned = thread({ subagent: { thread_spawn: { parent_thread_id: chat.session_id, depth: 1 } } }, "subagent");
  await helper(HOOK, { event: "SessionStart", source: "startup", ...spawned });
  await helper(HOOK, { event: "UserPromptSubmit", prompt: "run echo", ...spawned });
  await helper(HOOK, { event: "Stop", ...spawned });
  await user(HOOK, { event: "Stop", ...chat });

  await post(hub, "/api/messages", "carol", {
    from: "carol",
    to: "@alpha",
    text: "ping from carol after the helper finished",
  });
  // The idle chat gets a wake turn queued, and that turn's prompt hook hands it the DM.
  await until(() => wakes().includes(chat.session_id), "a wake queued on the user's chat");
  expect(wakes()).not.toContain(spawned.session_id);
  const prompt = await user(HOOK, { event: "UserPromptSubmit", prompt: "wake", ...chat });
  expect(JSON.stringify(prompt)).toContain("ping from carol after the helper finished");
}, 30_000);
