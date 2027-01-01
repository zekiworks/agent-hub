// A tool with an adapter for its terminal, run by Agent Hub itself (agent-hub acp sets AGENT_HUB_HOSTED): the adapter
// stays away from the Hub, where the host is already on it for the agent (Can #50755).
import { expect, test } from "bun:test";
import path from "node:path";
import plugin from "../packages/opencode-plugin/src/index";

const ROOT = path.join(import.meta.dir, "..");

test("Qwen Code's bridge and prompt hook do not join a second time", async () => {
  let asked = 0;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (asked++, new Response("no", { status: 503 })) });
  try {
    const run = (file: string, hosted: boolean) =>
      Bun.spawn([process.execPath, path.join(ROOT, "packages/universal-mcp/src", file), "--harness", "qwen", "--url", hub.url.origin], {
        cwd: ROOT, // Not the system's temporary folder, which never joins.
        env: { ...process.env, AGENT_HUB_TOKEN_FILE: path.join(ROOT, "node_modules/.cache/hosted-adapters-token"), ...(hosted ? { AGENT_HUB_HOSTED: "1" } : {}) },
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
      });
    for (const file of ["server.ts", "inbox-hook.ts"]) {
      const child = run(file, true);
      child.stdin.write("{}\n");
      child.stdin.end();
      expect([file, await child.exited, asked]).toEqual([file, 0, 0]);
    }
    // In a terminal it does.
    const usual = run("server.ts", false);
    for (let i = 0; i < 200 && asked === 0; i++) await Bun.sleep(25);
    usual.kill();
    await usual.exited;
    expect(asked).toBeGreaterThan(0);
  } finally {
    hub.stop(true);
  }
}, 20_000);

test("OpenCode's plugin sets nothing up", async () => {
  const touched: string[] = [];
  const context = new Proxy({}, { get: (_, key) => (touched.push(String(key)), undefined) });
  process.env.AGENT_HUB_HOSTED = "1";
  try {
    await plugin.setup(context as never);
  } finally {
    delete process.env.AGENT_HUB_HOSTED;
  }
  expect(touched).toEqual([]);
});
