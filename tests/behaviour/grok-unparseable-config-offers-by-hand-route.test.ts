// When `agent-bus install grok` meets a config.toml that Grok reads but Bun's TOML parser rejects, it refuses without
// touching anything, names the file, quotes the parser's error, and tells the person which block to add by hand.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
// A non-ASCII bare key: TOML 1.1 allows it and Grok reads it; Bun's parser does not.
const CONFIG = `[models]\ndefault = "dspark"\nmodèle = "grok-4"\n`;

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

async function agentBus(home: string, ...args: string[]): Promise<{ code: number; output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.GROK_HOME;
  const child = Bun.spawn([process.execPath, "run", BIN, ...args], { cwd: REPO, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: `${out}${err}` };
}

function bunParseError(text: string): string {
  try {
    Bun.TOML.parse(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Bun parsed the config; the test needs one it rejects");
}

test("Grok install refuses a config Bun cannot parse with the file, the parser error and a by-hand route_case220", async () => {
  const home = mkdtempSync(join(tmpdir(), "grok-unparseable-"));
  homes.push(home);
  const config = join(home, ".grok", "config.toml");
  await Bun.write(config, CONFIG);

  const { code, output } = await agentBus(home, "install", "grok", "--url", "http://127.0.0.1:7800", "--leader");

  expect(code).not.toBe(0);
  expect(readFileSync(config, "utf8")).toBe(CONFIG);
  // No Grok adapter installed, under the state folder of either name (.agent-bus, later .agent-hub).
  for (const state of [".agent-bus", ".agent-hub"]) expect(existsSync(join(home, state, "adapters", "grok"))).toBe(false);
  expect(output).toContain(config);
  expect(output).toContain(bunParseError(CONFIG));
  // The way forward that works when Grok reads the file fine: the block to add by hand.
  expect(output).toContain("[mcp_servers.agent-hub]");
}, 30_000);
