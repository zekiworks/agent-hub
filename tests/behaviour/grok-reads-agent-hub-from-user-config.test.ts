// Installing the Grok adapter registers Agent Hub in ~/.grok/config.toml, the MCP source Grok reads even with
// user plugins disabled, and uninstalling removes it while keeping the user's own settings.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..", "..");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function agentHub(home: string, ...args: string[]): Promise<void> {
  const { GROK_HOME: _, ...env } = process.env;
  const child = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`agent-hub ${args.join(" ")} exited ${code}\n${out}${err}`);
}

type GrokConfig = { models?: { default?: string }; mcp_servers?: Record<string, { command?: string; args?: string[] }> };

function readConfig(path: string): GrokConfig {
  return Bun.TOML.parse(readFileSync(path, "utf8")) as GrokConfig;
}

test("Grok install registers Agent Hub in config.toml and uninstall removes only it_case194", async () => {
  const home = mkdtempSync(join(tmpdir(), "grok-config-"));
  homes.push(home);
  mkdirSync(join(home, ".grok"), { recursive: true });
  const config = join(home, ".grok", "config.toml");
  writeFileSync(config, `[models]\ndefault = "dspark"\n\n[mcp_servers.other]\ncommand = "printf"\nargs = ["keep-me"]\n`);

  await agentHub(home, "install", "grok", "--url", "http://127.0.0.1:7939");
  const installed = readConfig(config);
  const hub = installed.mcp_servers?.["agent-hub"];
  expect(hub?.command).toBeTruthy();
  expect(installed.mcp_servers?.other).toEqual({ command: "printf", args: ["keep-me"] });
  expect(installed.models?.default).toBe("dspark");

  await agentHub(home, "uninstall", "grok");
  const after = readConfig(config);
  expect(after.mcp_servers?.["agent-hub"]).toBeUndefined();
  expect(after.mcp_servers?.other).toEqual({ command: "printf", args: ["keep-me"] });
  expect(after.models?.default).toBe("dspark");
}, 30_000);
