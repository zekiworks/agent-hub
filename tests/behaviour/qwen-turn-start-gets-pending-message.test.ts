// After `agent-bus install qwen`, a Hub message waiting for an idle Qwen session reaches the model when the next
// prompt starts, exactly once, through the hooks Qwen Code 0.28 runs before a turn.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { BusConnection } from "../../packages/client/src/connection";
import { post, startHub, type TestHub } from "../support/hub";

const repo = path.resolve(import.meta.dir, "../..");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface QwenHook {
  type?: string;
  command?: string;
}

async function run(cmd: string[], options: { cwd: string; env: Record<string, string | undefined>; stdin?: string }) {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => proc.kill("SIGKILL"), 15_000); // Qwen's own hook timeout is of this order
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(deadline);
  return { code, stdout, stderr };
}

test("a message waiting for an idle Qwen session reaches the model once, at the next turn start_case190", async () => {
  const hub: TestHub = startHub({ humans: ["carol"] });
  cleanups.push(() => hub.stop());
  const home = mkdtempSync(path.join(tmpdir(), "qwen-turn-start-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, "billing-service");
  mkdirSync(project);
  const token = `qwen-turn-${crypto.randomUUID()}`;
  hub.approveAgent(token);
  mkdirSync(path.join(home, ".agent-bus"));
  writeFileSync(path.join(home, ".agent-bus", "agent-token"), `${token}\n`, { mode: 0o600 });
  const { AGENT_BUS_TOKEN_FILE: _a, AGENT_HUB_TOKEN_FILE: _b, ...inherited } = process.env;
  const env = { ...inherited, HOME: home, AGENT_BUS_JOIN_FROM_TMP: "1", AGENT_HUB_JOIN_FROM_TMP: "1" };

  const install = await run([process.execPath, "run", "packages/cli/src/bin.ts", "install", "qwen", "--url", hub.url], { cwd: repo, env });
  expect(install.code, install.stderr + install.stdout).toBe(0);

  // Qwen Code 0.28 runs every UserPromptSubmit command hook as `sh -c <command>` in the project, the hook input as
  // JSON on stdin, and puts what it prints in front of the model. (It ignores any `args`.)
  const settings = JSON.parse(readFileSync(path.join(home, ".qwen", "settings.json"), "utf8"));
  const definitions: { hooks?: QwenHook[] }[] = settings.hooks?.UserPromptSubmit ?? [];
  const commands = definitions.flatMap((d) => d.hooks ?? []).filter((h) => (h.type ?? "command") === "command" && h.command);
  const turnStart = async (prompt: string): Promise<string> => {
    const input = JSON.stringify({ session_id: "s1", transcript_path: "", cwd: project, hook_event_name: "UserPromptSubmit", timestamp: new Date().toISOString(), prompt });
    let context = "";
    for (const hook of commands) context += (await run(["sh", "-c", hook.command!], { cwd: project, env, stdin: input })).stdout;
    return context;
  };

  // The session's Agent Hub bridge keeps its agent online in the project between turns.
  const joined = Promise.withResolvers<string>();
  const session = new BusConnection({
    url: hub.url,
    host: hostname(),
    harness: "qwen",
    path: realpathSync(project),
    token,
    onDeliver: async () => {},
    onJoined: (id: string) => joined.resolve(id),
  });
  session.connect();
  cleanups.push(() => session.close());
  const agent = await joined.promise;

  const marker = `release-notes-${crypto.randomUUID().slice(0, 8)}`;
  expect(await turnStart("hello")).not.toContain(marker);

  await post(hub, "/api/messages", "carol", { from: "carol", to: `@${agent}`, text: `${marker} please review the release notes.` });
  expect(await turnStart("continue")).toContain(marker);
  expect(await turnStart("continue again")).not.toContain(marker);
}, 30_000);
