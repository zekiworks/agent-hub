import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Install, doctor and `--leader` read Grok's leader mode the way a TOML parser does: text inside strings is not a setting.
const repo = resolve(import.meta.dir, "../..");
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });
function home(): string { const h = mkdtempSync(join(tmpdir(), "bb221-")); homes.push(h); return h; }
async function run(h: string, args: string[]) {
  const { GROK_HOME: _, ...env } = process.env;
  const c = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", ...args], { cwd: repo, env: { ...env, HOME: h }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, o, e] = await Promise.all([c.exited, new Response(c.stdout).text(), new Response(c.stderr).text()]);
  return { code, output: o + e };
}
const INSTALL = ["install", "grok", "--url", "http://127.0.0.1:7800"];
type Cfg = { cli?: Record<string, unknown>; [table: string]: unknown };
const parse = (f: string): Cfg => { try { return Bun.TOML.parse(readFileSync(f, "utf8")) as Cfg; } catch (e) { return { unparsable: String(e) }; } };
const without = (c: Cfg): Cfg => { const x = structuredClone(c); delete x.mcp_servers; if (x.cli) { delete x.cli.use_leader; if (!Object.keys(x.cli).length) delete x.cli; } return x; };

const ON_IN_STRING = [
  `[cli]\ndescription = """\nuse_leader = false\n"""\n\n[models]\ndefault = "dspark"\n`,
  `[cli]\ndescription = '''\nuse_leader = false\n'''\n\n[models]\ndefault = "dspark"\n`,
  `notes = """\n[cli]\nuse_leader = true\n"""\n\n[models]\ndefault = "dspark"\n`,
];

describe("Grok leader mode", () => {
  test("--leader turns on the setting TOML reads, changes nothing else, and uninstall restores the file_case221", async () => {
    const problems: string[] = [];
    for (const before of ON_IN_STRING) {
      const h = home(); const f = join(h, ".grok", "config.toml");
      await Bun.write(f, before);
      const r = await run(h, [...INSTALL, "--leader"]);
      const after = parse(f);
      const u = await run(h, ["uninstall", "grok"]);
      const restored = readFileSync(f, "utf8") === before;
      if (r.code !== 0 || after.cli?.use_leader !== true || !Bun.deepEquals(without(after), without(Bun.TOML.parse(before) as Cfg)) || u.code !== 0 || !restored) problems.push(before);
    }
    expect(problems).toEqual([]);
  }, 120_000);

  const REPORT: Array<[string, boolean]> = [
    [`[cli]\nuse_leader = true\nnotes = """\nuse_leader = false\n"""\n`, true],
    [`[cli]\nuse_leader = true\nnotes = '''\nuse_leader = false\n'''\n`, true],
    [`notes = """\n[cli]\nuse_leader = true\n"""\n`, false],
    [`cli = { theme = "a, use_leader = true" }\n`, false],
    [`[cli]\n"use_leader" = true\n`, true],
    [`'cli'.'use_leader' = true\n`, true],
  ];
  test("install and doctor report leader mode as TOML reads it_case221", async () => {
    const problems: string[] = [];
    for (const [before, on] of REPORT) {
      expect((Bun.TOML.parse(before) as Cfg).cli?.use_leader === true).toBe(on);
      const h = home(); const f = join(h, ".grok", "config.toml");
      await Bun.write(f, before);
      const r = await run(h, INSTALL);
      const d = await run(h, ["doctor", "--url", "http://127.0.0.1:9"]);
      if (r.code !== 0 || r.output.includes("already on") !== on || d.output.includes("leader mode off") !== !on) problems.push(before);
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
