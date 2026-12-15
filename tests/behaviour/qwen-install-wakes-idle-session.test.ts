// An Agent Hub message to an idle Qwen session reaches Qwen's peer inbox once `agent-bus install qwen` has set it up.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { post, startHub, type TestHub } from "../support/hub";

const repo = resolve(import.meta.dir, "../..");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface UserFrame {
  type: "user";
  message: { role: "user"; content: string };
}

/**
 * Qwen Code's cross-session peer inbox as Qwen serves it: a Unix socket where each connection must first send
 * `{msgV, type: "auth", token}` with the session's token, then newline-delimited frames carrying `msgV` and `msgId`.
 * Anything else is dropped, as Qwen drops it.
 */
async function startQwenInbox(socketPath: string, token: string): Promise<{ frames: UserFrame[]; arrived: Promise<void>; server: Server }> {
  const frames: UserFrame[] = [];
  let signal!: () => void;
  const arrived = new Promise<void>((r) => (signal = r));
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    let authed = false;
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let value: Record<string, unknown>;
        try {
          value = JSON.parse(line);
        } catch {
          if (!authed) socket.destroy();
          continue;
        }
        const versionOk = typeof value.msgV === "number" && value.msgV <= 1;
        if (!authed) {
          if (versionOk && value.type === "auth" && value.token === token) authed = true;
          else socket.destroy();
          continue;
        }
        const message = value.message as { role?: unknown; content?: unknown } | undefined;
        if (
          versionOk &&
          typeof value.msgId === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value.msgId) &&
          value.type === "user" &&
          message?.role === "user" &&
          typeof message.content === "string" &&
          message.content.length > 0
        ) {
          frames.push({ type: "user", message: { role: "user", content: message.content } });
          signal();
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((r, j) => {
    server.once("error", j);
    server.listen(socketPath, () => r());
  });
  return { frames, arrived, server };
}

async function agentBus(home: string, ...args: string[]): Promise<{ code: number; output: string }> {
  const child = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...process.env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: `${stdout}${stderr}` };
}

async function waitForAgent(hub: TestHub): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") });
    const state = (await res.json()) as { participants: { id: string; kind: string; path?: string }[] };
    const agent = state.participants.find((p) => p.kind === "agent" && p.path === repo);
    if (agent) return agent.id;
    await Bun.sleep(25);
  }
  throw new Error("the installed Qwen bridge never joined the Hub");
}

test("a Hub message wakes an idle Qwen session after agent-bus install qwen_case193", async () => {
  const home = mkdtempSync(join(tmpdir(), "qwen-wake-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const token = `agent-${crypto.randomUUID()}`;
  mkdirSync(join(home, ".agent-bus"), { recursive: true, mode: 0o700 });
  const tokenFile = join(home, ".agent-bus", "agent-token");
  await Bun.write(tokenFile, `${token}\n`);

  const hub = startHub({ humans: ["carol"] });
  cleanups.push(async () => {
    await hub.stop();
    rmSync(hub.dataDir, { recursive: true, force: true });
  });
  hub.approveAgent(token);

  const install = await agentBus(home, "install", "qwen", "--url", hub.url);
  expect(install.output).not.toContain("failed");
  expect(install.code).toBe(0);

  const sockDir = mkdtempSync(join(home, "q-"));
  const sessionToken = `session-${crypto.randomUUID()}`;
  const inbox = await startQwenInbox(join(sockDir, "s.sock"), sessionToken);
  cleanups.push(() => new Promise<void>((r) => inbox.server.close(() => r())));

  const settings = JSON.parse(readFileSync(join(home, ".qwen", "settings.json"), "utf8")) as {
    mcpServers: Record<string, { command: string; args?: string[] }>;
  };
  const server = settings.mcpServers["agent-hub"];
  expect(server).toBeDefined();
  const bridge = Bun.spawn([server!.command, ...(server!.args ?? [])], {
    cwd: repo,
    env: {
      ...process.env,
      HOME: home,
      AGENT_BUS_JOIN_FROM_TMP: "1",
      AGENT_HUB_TOKEN_FILE: tokenFile,
      AGENT_BUS_TOKEN_FILE: tokenFile,
      QWEN_CODE_MESSAGING_SOCKET: join(sockDir, "s.sock"),
      QWEN_CODE_MESSAGING_TOKEN: sessionToken,
    },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.push(async () => {
    bridge.stdin.end();
    bridge.kill();
    await bridge.exited;
  });

  const agent = await waitForAgent(hub);
  const text = "Please review the release notes before Friday.";
  await post(hub, "/api/messages", "carol", { from: "carol", to: `@${agent}`, text });

  await Promise.race([inbox.arrived, Bun.sleep(3_000)]);
  expect(inbox.frames.some((f) => f.message.content.includes(text))).toBe(true);
}, 30_000);
