// When rebuilding the Qwen or Grok adapter fails, the previously installed adapter, its snapshot and the harness config stay intact, and a retry works.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Runs the Agent Hub CLI with `home` as HOME; extra Bun flags (e.g. a preload) go before the script. */
async function cli(home: string, bunFlags: string[], args: string[]): Promise<{ code: number; output: string }> {
  const { XDG_CONFIG_HOME: _x, GROK_HOME: _g, QWEN_HOME: _q, ...env } = process.env;
  const child = Bun.spawn([process.execPath, "run", ...bunFlags, "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: stdout + stderr };
}

async function ok(home: string, ...args: string[]): Promise<void> {
  const { code, output } = await cli(home, [], args);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}:\n${output}`);
}

const mode = (file: string): string => (statSync(file).mode & 0o777).toString(8);

function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const file = join(dir, name);
    if (statSync(file).isFile()) out[name] = readFileSync(file, "utf8");
  }
  return out;
}

async function check(harness: "qwen" | "grok", relative: string, before: string, files: string[]): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), `rebuild-${harness}-`));
  homes.push(home);
  const config = join(home, relative);
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, before);
  const install = ["install", harness, "--url", "http://127.0.0.1:7800", ...(harness === "grok" ? ["--no-leader"] : [])];

  await ok(home, ...install);
  // The data folder is ~/.agent-hub on newer trees, ~/.agent-bus on older ones.
  const adapters = [".agent-hub", ".agent-bus"].map((dir) => join(home, dir, "adapters")).find((dir) => existsSync(join(dir, harness))) ?? "";
  const adapter = join(adapters, harness);
  const snapshot = join(adapter, "config-snapshot.json");
  expect(existsSync(snapshot)).toBe(true);
  const installedConfig = readFileSync(config, "utf8");
  const installedFiles = contents(adapter);
  expect(installedFiles["config-snapshot.json"]).toBeDefined();

  // The bundler fails, as with a broken checkout or a full disk.
  const preload = join(home, "fail-build.ts");
  writeFileSync(preload, `(Bun as { build: unknown }).build = async () => { throw new Error("injected bundle failure"); };\n`);
  const failed = await cli(home, ["--preload", preload], [...install, "--url", "http://127.0.0.1:7801"]);
  expect(failed.code).not.toBe(0);
  expect(failed.output).toContain("injected bundle failure");
  expect(readdirSync(adapters)).toEqual([harness]);
  for (const file of files) expect(existsSync(join(adapter, file))).toBe(true);
  expect(contents(adapter)).toEqual(installedFiles);
  expect(mode(snapshot)).toBe("600");
  expect(readFileSync(config, "utf8")).toBe(installedConfig);

  // A plain retry works and uninstall still restores the original config.
  await ok(home, ...install);
  expect(readdirSync(adapters)).toEqual([harness]);
  expect(mode(snapshot)).toBe("600");
  await ok(home, "uninstall", harness);
  expect(readFileSync(config, "utf8")).toBe(before);
}

test("a failed Qwen adapter rebuild keeps the working adapter and a retry works_case227", async () => {
  await check("qwen", join(".qwen", "settings.json"), `{\n  "theme": "dark"\n}\n`, ["package.json", "server.mjs", "inbox-hook.mjs"]);
}, 30_000);

test("a failed Grok adapter rebuild keeps the working adapter and a retry works_case227", async () => {
  await check("grok", join(".grok", "config.toml"), `[models]\ndefault = "dspark"\n`, ["package.json", "server.mjs"]);
}, 30_000);
