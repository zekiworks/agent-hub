// Overlapping Qwen/Grok installs record the person's real config, writers taking over a stale lock never overlap, and a
// person's own files beside the config survive install and uninstall while a killed install's leftovers do not.
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
// A closed port: installs only write it into configs, and must never reach a real Hub.
const hubUrl = "http://127.0.0.1:9";
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(prefix: string): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  folders.push(made);
  return made;
}

/** Runs `agent-bus <args>` with `home` as HOME, optionally under `wrap` (a command prefix such as strace). */
async function agentBus(home: string, args: string[], wrap: string[] = []): Promise<{ code: number; output: string }> {
  const { GROK_HOME: _g, XDG_CONFIG_HOME: _x, ...env } = process.env;
  const child = Bun.spawn([...wrap, process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: stdout + stderr };
}

async function mustRun(home: string, ...args: string[]): Promise<void> {
  const { code, output } = await agentBus(home, args);
  if (code !== 0) throw new Error(`agent-bus ${args.join(" ")} exited ${code}:\n${output}`);
}

const installArgs = (harness: "qwen" | "grok") => ["install", harness, "--url", hubUrl, ...(harness === "grok" ? ["--no-leader"] : [])];

const harnesses = [
  { harness: "qwen", config: join(".qwen", "settings.json"), mine: `{\n\t"theme":   "dark"\n}\n` },
  { harness: "grok", config: join(".grok", "config.toml"), mine: `[cli]\n# off on purpose\nuse_leader = false\n` },
] as const;

test("three overlapping first installs, then one uninstall, give back the config exactly as it was_case236", async () => {
  const wrong: string[] = [];
  for (const { harness, config, mine } of harnesses) {
    for (const before of [undefined, mine]) {
      const home = folder("overlapping-installs-");
      const file = join(home, config);
      if (before !== undefined) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, before);
      }
      const label = `${harness} ${before === undefined ? "without a config" : "with the person's config"}`;
      const runs = await Promise.all([1, 2, 3].map(() => agentBus(home, installArgs(harness))));
      const failed = runs.filter((run) => run.code !== 0);
      if (failed.length) wrong.push(`${label}: ${failed.length} install(s) failed: ${failed[0]!.output.trim()}`);
      else if (!readFileSync(file, "utf8").includes("agent-hub")) wrong.push(`${label}: no Agent Hub entry after the installs`);
      await mustRun(home, "uninstall", harness);
      if (before === undefined && existsSync(file)) wrong.push(`${label}: left ${JSON.stringify(readFileSync(file, "utf8"))}`);
      if (before !== undefined && readFileSync(file, "utf8") !== before) wrong.push(`${label}: came back as ${JSON.stringify(readFileSync(file, "utf8"))}`);
    }
  }
  expect(wrong).toEqual([]);
}, 60_000);

test("writers released together over a lock left by a finished run take turns, so the person's file is kept_case236", async () => {
  const root = folder("stale-lock-takeover-");
  const child = join(root, "writer.ts");
  writeFileSync(child, [
    `import { existsSync } from "node:fs";`,
    `import { writeOwnedFile } from ${JSON.stringify(join(repo, "packages/client/src/install"))};`,
    `const [file, go, n] = process.argv.slice(2);`,
    `process.stdout.write("ready\\n");`,
    `while (!existsSync(go)) Bun.sleepSync(1);`,
    `writeOwnedFile(file, "# agent-bus install " + n + "\\n", true);`,
  ].join("\n"));
  const writers = 8;
  const bad: string[] = [];
  for (let round = 0; round < 30; round++) {
    const dir = join(root, `round-${round}`);
    mkdirSync(dir);
    const file = join(dir, "agent-bus");
    const go = join(dir, "go");
    writeFileSync(file, "the person's own agent-bus\n");
    // The lock of an `agent-bus install --force` whose process is gone.
    writeFileSync(`${file}.agent-bus-lock`, "2147483646");
    const children = Array.from({ length: writers }, (_, n) =>
      Bun.spawn([process.execPath, child, file, go, String(n)], { stdout: "pipe", stderr: "pipe" }),
    );
    await Promise.all(children.map((c) => c.stdout.getReader().read()));
    writeFileSync(go, "");
    const codes = await Promise.all(children.map((c) => c.exited));
    const names = readdirSync(dir);
    const backups = names.filter((name) => name.startsWith("agent-bus.before-agent-bus")).map((name) => readFileSync(join(dir, name), "utf8"));
    const problems = [
      ...(codes.some((code) => code !== 0) ? [`exit codes ${codes.join(",")}`] : []),
      ...(JSON.stringify(backups) !== JSON.stringify(["the person's own agent-bus\n"]) ? [`backups ${JSON.stringify(backups)}`] : []),
      ...(!readFileSync(file, "utf8").startsWith("# agent-bus install ") ? ["file not installed"] : []),
      ...(names.some((name) => name.includes("lock")) ? [`left ${names.filter((name) => name.includes("lock")).join(",")}`] : []),
    ];
    if (problems.length) bad.push(`round ${round}: ${problems.join("; ")}`);
  }
  expect(bad).toEqual([]);
}, 60_000);

const strace = Bun.which("strace");

/**
 * Runs `agent-bus <args>` SIGKILLed at its rename(2) onto `file` (strace fault injection). Which of the process's
 * renames that is comes from a dry run in a copy of `home`; returns the killed run's exit code.
 */
async function killedAtRenameOnto(home: string, file: string, args: string[]): Promise<number> {
  const dry = folder("killed-install-dry-");
  cpSync(home, dry, { recursive: true });
  const log = join(dry, "renames.log");
  await agentBus(dry, args, [strace!, "-f", "-qq", "-o", log, "-e", "trace=rename"]);
  const target = join(dry, relative(home, file));
  const seen = new Map<string, number>();
  let index: number | undefined;
  // Older strace (6.8, Ubuntu 24.04 and GitHub's runners) pads the pid with spaces; newer prints one (Can #31854).
  for (const [, tid, to] of readFileSync(log, "utf8").matchAll(/^(\d+)\s+rename\("[^"]*", "([^"]*)"/gm)) {
    seen.set(tid!, (seen.get(tid!) ?? 0) + 1);
    if (to === target) {
      index = seen.get(tid!);
      break;
    }
  }
  if (index === undefined) throw new Error(`agent-bus ${args.join(" ")} never renamed anything onto ${target}`);
  const killed = await agentBus(home, args, [strace!, "-f", "-qq", "-o", "/dev/null", "-e", "trace=rename", "-e", `inject=rename:signal=SIGKILL:when=${index}`]);
  return killed.code;
}

for (const { harness, config, before } of [
  { harness: "qwen", config: join(".qwen", "settings.json"), before: `{ "theme": "dark" }\n` },
  { harness: "grok", config: join(".grok", "config.toml"), before: `[models]\ndefault = "dspark"\n` },
] as const) {
  test(`the person's ${harness} files named like temporary files beside the config survive install and uninstall_case236`, async () => {
    const home = folder("lookalike-temps-");
    const file = join(home, config);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, before);
    const theirs = [`${file}.agent-hub-tmp-notes`, `${file}.agent-hub-tmp-2147483646`];
    for (const path of theirs) writeFileSync(path, "mine\n");
    await mustRun(home, ...installArgs(harness));
    await mustRun(home, "uninstall", harness);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(theirs.filter((path) => !existsSync(path) || readFileSync(path, "utf8") !== "mine\n").map((path) => basename(path))).toEqual([]);
  }, 30_000);

  test(`an install of ${harness} killed as it replaces the config leaves nothing beside it after the next install_case236`, async () => {
    if (!strace) {
      console.warn("strace not found: skipping the killed-install check");
      return;
    }
    const home = folder("killed-install-");
    const file = join(home, config);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, before);
    expect(await killedAtRenameOnto(home, file, installArgs(harness))).not.toBe(0);
    await mustRun(home, ...installArgs(harness));
    await mustRun(home, "uninstall", harness);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(dirname(file))).toEqual([basename(file)]);
  }, 30_000);
}
