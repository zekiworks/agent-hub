// When `agent-bus install grok --leader` meets an inline `cli = { … }` table, it leaves the file alone and any line it
// suggests instead keeps every existing entry and only turns leader mode on.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
const INSTALL = ["install", "grok", "--url", "http://127.0.0.1:7800", "--leader"];

type GrokConfig = { cli?: Record<string, unknown>; [table: string]: unknown };

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

async function agentBus(home: string, args: string[]): Promise<{ code: number; output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.GROK_HOME;
  const child = Bun.spawn([process.execPath, "run", BIN, ...args], { cwd: REPO, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

const inputs: Record<string, string> = {
  "one other entry": `cli = { theme = "light" }`,
  "leader turned off": `cli = { use_leader = false }`,
  "empty table": `cli = {}`,
  "a string that mentions use_leader": `cli = { description = "use_leader = false", use_leader = false }`,
  "table spread over several lines": `cli = {\n  theme = "light",\n  vim = true\n}`,
};

for (const [name, input] of Object.entries(inputs)) {
  test(`Grok inline cli suggestion keeps every entry: ${name}_case223`, async () => {
    const home = mkdtempSync(join(tmpdir(), "grok-inline-cli-"));
    homes.push(home);
    const config = join(home, ".grok", "config.toml");
    const before = `${input}\n\n[models]\ndefault = "x"\n`;
    await Bun.write(config, before);
    const original = Bun.TOML.parse(before) as GrokConfig;

    const first = await agentBus(home, INSTALL);
    expect(first.code).not.toBe(0);
    expect(readFileSync(config, "utf8")).toBe(before);

    const suggestion = /change (?:that line|those lines) to `([^`]*)`/.exec(first.output)?.[1];
    if (suggestion === undefined) {
      // An instruction without a ready line is acceptable, as long as it names the setting.
      expect(first.output).toContain("use_leader = true");
      return;
    }
    const after = before.replace(input, suggestion);
    expect(Bun.TOML.parse(after) as GrokConfig).toEqual({ ...original, cli: { ...original.cli, use_leader: true } });

    await Bun.write(config, after);
    const second = await agentBus(home, INSTALL);
    expect(second.code).toBe(0);
    expect(second.output).toContain("already on");
  }, 30_000);
}
