// Installing Agent Hub into Grok again, or uninstalling it, never leaves ~/.grok/config.toml as invalid TOML: a step
// either succeeds with a file Grok can parse, or refuses and leaves the file exactly as it was.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
const INSTALL = ["install", "grok", "--url", "http://127.0.0.1:7800"];
const UNINSTALL = ["uninstall", "grok"];

type GrokConfig = { mcp_servers?: Record<string, unknown>; [table: string]: unknown };

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

/** A throwaway HOME whose ~/.grok/config.toml holds `initial`. */
async function grokHome(initial: string): Promise<{ home: string; config: string }> {
  const home = mkdtempSync(join(tmpdir(), "grok-valid-toml-"));
  homes.push(home);
  const config = join(home, ".grok", "config.toml");
  await Bun.write(config, initial);
  return { home, config };
}

/** Runs the checkout's CLI as a person would, without a terminal; resolves to its exit code and output. */
async function agentHub(home: string, args: string[]): Promise<{ code: number; output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.GROK_HOME;
  const child = Bun.spawn([process.execPath, "run", BIN, ...args], { cwd: REPO, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: `${out}${err}` };
}

async function ok(home: string, args: string[]): Promise<void> {
  const { code, output } = await agentHub(home, args);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}\n${output}`);
}

const read = (file: string): string => readFileSync(file, "utf8");

/** Grok's config as a strict TOML parser sees it; throws, naming the step and the text, when it is not valid TOML. */
function parse(file: string, step: string): GrokConfig {
  const text = read(file);
  try {
    return Bun.TOML.parse(text) as GrokConfig;
  } catch (error) {
    throw new Error(`config.toml is not valid TOML after ${step}: ${error}\n${text}`);
  }
}

for (const leader of ["--no-leader", "--leader"]) {
  test(`a table added right after Agent Hub's part of Grok's config stays valid through reinstall and uninstall (${leader})_case219`, async () => {
    const { home, config } = await grokHome(`[models]\ndefault = "dspark"\n`);
    await ok(home, [...INSTALL, leader]);
    // The person adds a table of their own at the end of the file, right after what Agent Hub wrote.
    await Bun.write(config, `${read(config)}[ui]\ntheme = "dark"\n`);

    await ok(home, INSTALL);
    const reinstalled = parse(config, "reinstall");
    expect(reinstalled.models).toEqual({ default: "dspark" });
    expect(reinstalled.ui).toEqual({ theme: "dark" });
    expect(reinstalled.mcp_servers?.["agent-hub"]).toBeDefined();

    await ok(home, UNINSTALL);
    const uninstalled = parse(config, "uninstall");
    expect(uninstalled.mcp_servers?.["agent-hub"]).toBeUndefined();
    expect(uninstalled.models).toEqual({ default: "dspark" });
    expect(uninstalled.ui).toEqual({ theme: "dark" });
  }, 30_000);
}

// Keys a person may already have, written in forms TOML allows, that Agent Hub must not write a second time.
const existing: Array<{ name: string; initial: string; second: string }> = [
  { name: `"use_leader" in double quotes`, initial: `[cli]\n"use_leader" = false\n`, second: "--leader" },
  { name: `'use_leader' in single quotes`, initial: `[cli]\n'use_leader' = false\n`, second: "--leader" },
  { name: `a dotted "cli".use_leader key`, initial: `"cli".use_leader = false\n\n[models]\ndefault = "dspark"\n`, second: "--leader" },
  { name: `the person's own "agent-hub" server`, initial: `[mcp_servers]\n"agent-hub" = { command = "mine" }\n`, second: "--no-leader" },
];

for (const { name, initial, second } of existing) {
  test(`Grok install, reinstall and uninstall over ${name} never leave invalid TOML_case219`, async () => {
    const { home, config } = await grokHome(initial);
    for (const args of [[...INSTALL, "--no-leader"], [...INSTALL, second], UNINSTALL]) {
      const step = args.join(" ");
      const before = read(config);
      const { code } = await agentHub(home, args);
      // Either the step went through and Grok can read the file, or it refused and left the file as it was.
      if (code === 0) parse(config, step);
      else expect(read(config), `${step} failed and changed config.toml`).toBe(before);
    }
  }, 30_000);
}
