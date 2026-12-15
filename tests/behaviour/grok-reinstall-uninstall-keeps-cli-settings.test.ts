// A person's own edits to Grok's [cli] settings, made after `agent-bus install grok --leader`, survive a later
// reinstall and `agent-bus uninstall grok`; uninstall takes away only what Agent Hub added.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
const BEFORE = `[models]\ndefault = "dspark"\n`;
const INSTALL = ["install", "grok", "--url", "http://127.0.0.1:7800"];
const LEADER_LINE = /^use_leader = true.*$/m;

type GrokConfig = { cli?: Record<string, unknown>; mcp_servers?: Record<string, unknown>; [table: string]: unknown };

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function tempHome(): string {
  const h = mkdtempSync(join(tmpdir(), "grok-cli-settings-"));
  homes.push(h);
  return h;
}

async function agentBus(home: string, ...args: string[]): Promise<void> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.GROK_HOME;
  const child = Bun.spawn([process.execPath, "run", BIN, ...args], { cwd: REPO, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`agent-bus ${args.join(" ")} exited ${code}\n${out}${err}`);
}

const parse = (file: string): GrokConfig => Bun.TOML.parse(readFileSync(file, "utf8")) as GrokConfig;

type Scenario = { name: string; edit: (leaderLine: string) => string; reinstall: boolean; cli: Record<string, unknown> };
const scenarios: Scenario[] = [
  { name: "leader turned off and a key added, then reinstall", edit: () => `use_leader = false\ntheme = "light"`, reinstall: true, cli: { use_leader: false, theme: "light" } },
  { name: "leader turned off, then reinstall", edit: () => "use_leader = false", reinstall: true, cli: { use_leader: false } },
  { name: "leader turned off and a key added", edit: () => `use_leader = false\ntheme = "light"`, reinstall: false, cli: { use_leader: false, theme: "light" } },
  { name: "a key added beside the leader setting", edit: (line) => `${line}\ntheme = "light"`, reinstall: false, cli: { theme: "light" } },
];

for (const s of scenarios) {
  test(`Grok keeps the person's [cli] settings through reinstall and uninstall: ${s.name}_case218`, async () => {
    const home = tempHome();
    const config = join(home, ".grok", "config.toml");
    await Bun.write(config, BEFORE);
    await agentBus(home, ...INSTALL, "--leader");
    expect(parse(config).cli?.use_leader).toBe(true);

    // The person edits the leader line the install wrote, wherever it is.
    const text = readFileSync(config, "utf8");
    const line = text.match(LEADER_LINE)?.[0];
    expect(line).toBeDefined();
    await Bun.write(config, text.replace(LEADER_LINE, s.edit(line!)));

    if (s.reinstall) {
      await agentBus(home, ...INSTALL, "--no-leader");
      const after = parse(config);
      expect(after.cli).toEqual(s.cli);
      expect(after.mcp_servers?.["agent-hub"]).toBeDefined();
    }

    await agentBus(home, "uninstall", "grok");
    expect(readFileSync(config, "utf8")).not.toContain("agent-hub");
    expect(parse(config)).toEqual({ models: { default: "dspark" }, cli: s.cli });
  }, 30_000);
}
