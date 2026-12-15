// A message addressed to an idle Qwen Code session reaches that session through the messaging socket Qwen gives the
// processes it starts, so the session takes a turn without anyone typing.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { post, startHub, type TestHub } from "../support/hub";

const SERVER = path.resolve(import.meta.dir, "../../packages/universal-mcp/src/server.ts");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

type Frame = { type?: string; token?: string; message?: { content?: unknown } };

/**
 * Stands in for an idle Qwen Code 0.28 session's messaging endpoint: a local socket that reads newline-delimited JSON
 * frames (an `auth` line with the session's token, then the frame) and closes the connection once it has a frame.
 * Resolves `received` with each authenticated user frame.
 */
function qwenInbox(socketPath: string, token: string): { server: Server; frames: Frame[]; next: Promise<Frame> } {
  const frames: Frame[] = [];
  const first = Promise.withResolvers<Frame>();
  const server = createServer((socket) => {
    let buffered = "";
    let authed = false;
    socket.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        let frame: Frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.type === "auth") {
          authed = frame.token === token;
          continue;
        }
        if (!authed) continue;
        frames.push(frame);
        first.resolve(frame);
        socket.end();
      }
    });
    socket.on("error", () => {});
  });
  server.listen(socketPath);
  return { server, frames, next: first.promise };
}

test("an idle Qwen session is woken with a message sent to it_case192", async () => {
  const hub: TestHub = startHub({ humans: ["carol"] });
  cleanups.push(() => hub.stop());
  const work = mkdtempSync(path.join(tmpdir(), "qwen-wake-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));

  const agentToken = `qwen-wake-${crypto.randomUUID()}`;
  hub.approveAgent(agentToken);
  const tokenFile = path.join(work, "agent-token");
  writeFileSync(tokenFile, `${agentToken}\n`, { mode: 0o600 });

  const sessionToken = `session-${crypto.randomUUID()}`;
  const inbox = qwenInbox(path.join(work, "qwen.sock"), sessionToken);
  cleanups.push(() => {
    const closed = Promise.withResolvers<void>();
    inbox.server.close(() => closed.resolve());
    return closed.promise;
  });

  // The Agent Hub MCP bridge, launched by the Qwen session with the messaging address and token Qwen exports.
  const bridge = Bun.spawn([process.execPath, SERVER, "--harness", "qwen", "--url", hub.url], {
    cwd: work,
    env: {
      ...process.env,
      HOME: work,
      AGENT_BUS_TOKEN_FILE: tokenFile,
      AGENT_HUB_TOKEN_FILE: tokenFile,
      AGENT_BUS_JOIN_FROM_TMP: "1",
      AGENT_HUB_JOIN_FROM_TMP: "1",
      QWEN_CODE_MESSAGING_SOCKET: path.join(work, "qwen.sock"),
      QWEN_CODE_MESSAGING_TOKEN: sessionToken,
    },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  cleanups.push(async () => {
    bridge.kill("SIGKILL");
    await bridge.exited;
  });

  let agent: string | undefined;
  for (let attempt = 0; attempt < 200 && !agent; attempt++) {
    const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") });
    const state = (await res.json()) as { participants: { id: string; kind: string; harness?: string }[] };
    agent = state.participants.find((p) => p.kind === "agent" && p.harness === "qwen")?.id;
    if (!agent) await Bun.sleep(25);
  }
  if (!agent) throw new Error(`the Qwen bridge never joined the Hub; stderr: ${await new Response(bridge.stderr).text()}`);

  await post(hub, "/api/messages", "carol", { from: "carol", to: `@${agent}`, text: "Check the schedule" });

  // Nothing signals "decided not to wake", so a deadline bounds the wait for a wake that never comes.
  const timer = setTimeout(() => inbox.frames.length === 0 && bridge.kill("SIGKILL"), 8000);
  const woke = await Promise.race([inbox.next, bridge.exited.then(() => undefined)]).finally(() => clearTimeout(timer));
  expect(woke, "the idle Qwen session was never handed the message").toBeDefined();
  expect(JSON.stringify(woke)).toContain("Check the schedule");
}, 20_000);
