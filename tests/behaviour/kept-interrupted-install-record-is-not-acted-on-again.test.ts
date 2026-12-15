// When recovery finds a config changed after an interrupted install and keeps the earlier bytes for the person, later
// runs neither report it again nor act on it: the earlier bytes stay where the first run said they were.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Runs the Agent Hub CLI with `home` as the home folder; throws if it fails, else returns what it printed. */
async function cli(home: string, ...args: string[]): Promise<string> {
  const { XDG_CONFIG_HOME: _x, GROK_HOME: _g, ...env } = process.env;
  const child = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}:\n${stdout}${stderr}`);
  return `${stdout}${stderr}`;
}

const cases = [
  ["qwen", join(".qwen", "settings.json"), `{\n  "theme": "dark"\n}\n`, (text: string) => text.replace('"theme"', '"editor": "vim",\n  "theme"'), `"editor": "vim"`],
  ["grok", join(".grok", "config.toml"), `[models]\ndefault = "dspark"\n`, (text: string) => `${text}\n[ui]\ntheme = "dark"\n`, `[ui]\ntheme = "dark"`],
] as const;

for (const [harness, relative, before, edit, personal] of cases) {
  test(`${harness}: a kept interrupted-install record is reported once and never acted on again_case235`, async () => {
    const home = mkdtempSync(join(tmpdir(), "agent-hub-kept-tx-"));
    homes.push(home);
    const config = join(home, relative);
    await Bun.write(config, before);
    const install = ["install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--no-leader"] : [])];
    await cli(home, ...install);
    // The installed adapter's folder (`~/.agent-hub`, `~/.agent-bus` before the data folder was renamed).
    const adapters = [".agent-hub", ".agent-bus"].map((dir) => join(home, dir, "adapters")).find((dir) => existsSync(join(dir, harness)));
    if (!adapters) throw new Error("install left no adapter folder");

    // What a second install killed right after editing the config leaves on disk: its open transaction folder.
    const tx = join(adapters, `${harness}.agent-hub-tx-Ee3Rr4`);
    const record = join(tx, "settings-before.json");
    mkdirSync(tx);
    writeFileSync(join(tx, ".agent-hub-tx"), "2147483646");
    renameSync(join(adapters, harness), join(tx, "new"));
    const earlier = JSON.stringify({ file: config, existed: true, bytes: Buffer.from(before).toString("base64") });
    writeFileSync(record, earlier);
    const installed = readFileSync(config, "utf8");
    // The person then edits the config, so recovery must leave it and keep the earlier bytes for them.
    writeFileSync(config, edit(installed));

    const first = await cli(home, "uninstall", harness);
    expect(first).toContain(config);
    expect(first).toContain(record);
    expect(readFileSync(config, "utf8")).toContain(personal);
    expect(readFileSync(record, "utf8")).toBe(earlier);

    // Later runs, even with the config back to what that install wrote, leave the kept bytes alone and stay quiet.
    writeFileSync(config, installed);
    const second = await cli(home, "uninstall", harness);
    expect(second).not.toContain(record);
    expect(existsSync(record)).toBe(true);
    expect(readFileSync(record, "utf8")).toBe(earlier);
    const third = await cli(home, "uninstall", harness);
    expect(third).not.toContain(record);
    expect(readFileSync(record, "utf8")).toBe(earlier);
  }, 60_000);
}
