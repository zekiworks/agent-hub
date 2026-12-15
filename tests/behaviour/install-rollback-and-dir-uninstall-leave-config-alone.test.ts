// A failed reinstall leaves a harness config the person saved while it ran (earlier bytes still kept for them), and
// `agent-bus uninstall <harness> --dir <folder>` with no adapter of its own there leaves the working installation's
// config and adapter alone.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "agent-hub-install-scope-"));
  homes.push(home);
  return home;
}

/** Runs the Agent Hub CLI with `home` as the home folder, optionally with a Bun preload; returns exit code and output. */
async function run(home: string, args: string[], preload?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  for (const key of Object.keys(env)) {
    if (key === "GROK_HOME" || key === "XDG_CONFIG_HOME" || key.startsWith("AGENT_HUB_") || key.startsWith("AGENT_BUS_")) delete env[key];
  }
  const child = Bun.spawn([process.execPath, "run", ...(preload ? ["--preload", preload] : []), "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

async function cli(home: string, ...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await run(home, args);
  if (code !== 0) throw new Error(`agent-bus ${args.join(" ")} exited ${code}:\n${stdout}${stderr}`);
  return `${stdout}${stderr}`;
}

/** The folder holding installed adapters (`~/.agent-hub/adapters`, `~/.agent-bus/adapters` on older or migrated setups). */
function adaptersDir(home: string, harness: string): string {
  const found = [".agent-hub", ".agent-bus"].map((dir) => join(home, dir, "adapters")).find((dir) => existsSync(join(dir, harness)));
  if (!found) throw new Error("install left no adapter folder");
  return found;
}

/** Every file below `dir` with its contents, to see whether an installation was touched. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const file = join(dir, entry);
    if (statSync(file).isFile()) out[entry] = readFileSync(file, "base64");
  }
  return out;
}

const HARNESSES = [
  {
    harness: "qwen",
    relative: join(".qwen", "settings.json"),
    before: `{\n  "theme": "dark"\n}\n`,
    // What the harness does when it saves its settings: rewrites the file with a new setting in it.
    save: `fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), editor: "vim" }, null, 2) + "\\n");`,
    saved: `"editor": "vim"`,
    flags: [] as string[],
  },
  {
    harness: "grok",
    relative: join(".grok", "config.toml"),
    before: `[models]\ndefault = "dspark"\n`,
    save: `fs.writeFileSync(file, fs.readFileSync(file, "utf8") + "\\n[ui]\\ntheme = \\"dark\\"\\n");`,
    saved: `[ui]\ntheme = "dark"`,
    flags: ["--no-leader"],
  },
] as const;

for (const { harness, relative, before, save, saved, flags } of HARNESSES) {
  test(`${harness}: a failed reinstall leaves the config the person saved meanwhile_case237`, async () => {
    const home = tempHome();
    const config = join(home, relative);
    await Bun.write(config, before);
    await cli(home, "install", harness, "--url", "http://127.0.0.1:7800", ...flags);
    const adapters = adaptersDir(home, harness);
    const adapter = join(adapters, harness);
    const installed = readFileSync(config);

    // The reinstall's new adapter cannot be put in place (the first move into the adapter folder fails; putting the
    // previous one back works), and just before that the harness saves its config.
    const preload = join(home, "save-then-fail.js");
    await Bun.write(preload, [
      `const fs = require("node:fs");`,
      `const path = require("node:path");`,
      `const file = ${JSON.stringify(config)};`,
      `const adapter = ${JSON.stringify(adapter)};`,
      `const rename = fs.renameSync;`,
      `let failed = false;`,
      `fs.renameSync = (from, to) => {`,
      `  if (!failed && path.resolve(String(to)) === adapter) { failed = true; ${save} throw new Error("putting the adapter in place failed"); }`,
      `  return rename(from, to);`,
      `};`,
    ].join("\n"));
    const failed = await run(home, ["install", harness, "--url", "http://127.0.0.1:7801", ...flags], preload);
    expect(failed.code).not.toBe(0);
    expect(`${failed.stdout}${failed.stderr}`).toContain("putting the adapter in place failed");

    // The config the person saved stays as saved: not rolled back over their change.
    const now = readFileSync(config, "utf8");
    expect(now).toContain(saved);
    expect(now).toContain("http://127.0.0.1:7801");
    // The config as it was before that install is still on disk for the person (as is, or base64 in a record).
    const earlier = installed.toString("base64");
    expect(Object.values(tree(home)).some((b64) => b64 === earlier || Buffer.from(b64, "base64").toString("utf8").includes(earlier))).toBe(true);
    // The adapter that worked before is still the one in place.
    expect(JSON.parse(readFileSync(join(adapter, "config.json"), "utf8")).busUrl).toBe("http://127.0.0.1:7800");
  }, 60_000);

  test(`${harness}: uninstall --dir of a folder without that adapter leaves the working installation alone_case237`, async () => {
    const home = tempHome();
    const config = join(home, relative);
    await Bun.write(config, before);
    await cli(home, "install", harness, "--url", "http://127.0.0.1:7800", ...flags);
    const adapter = join(adaptersDir(home, harness), harness);
    const installed = readFileSync(config, "utf8");
    const adapterFiles = tree(adapter);

    // A folder where nothing was installed.
    await run(home, ["uninstall", harness, "--dir", join(home, "elsewhere")]);
    expect(readFileSync(config, "utf8")).toBe(installed);
    expect(tree(adapter)).toEqual(adapterFiles);

    // A folder of the person's own that is not an adapter.
    const theirs = join(home, "theirs");
    mkdirSync(theirs);
    await Bun.write(join(theirs, "notes.txt"), "mine\n");
    await run(home, ["uninstall", harness, "--dir", theirs]);
    expect(readFileSync(config, "utf8")).toBe(installed);
    expect(tree(adapter)).toEqual(adapterFiles);
    expect(readFileSync(join(theirs, "notes.txt"), "utf8")).toBe("mine\n");

    // The real installation still uninstalls cleanly.
    await cli(home, "uninstall", harness);
    expect(readFileSync(config, "utf8")).toBe(before);
  }, 60_000);
}
