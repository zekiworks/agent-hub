// Overlapping Qwen/Grok installs record the person's real config, writers taking over a stale lock never overlap, and a
// person's own files beside the config survive install and uninstall while a killed install's leftovers do not.
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
async function agentBus(home: string, args: string[], wrap: string[] = []) {
  const { GROK_HOME: _g, XDG_CONFIG_HOME: _x, ...env } = process.env;
  const child = Bun.spawn([...wrap, process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, signal: child.signalCode, output: stdout + stderr };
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

// Locate the config swap in a dry run. strace counts each syscall separately per thread;
// renameat and renameat2 may name the destination relative to a directory fd (-yy).
async function interruptReplacement(home: string, file: string, args: string[]): Promise<void> {
  const dry = folder("killed-install-dry-");
  cpSync(home, dry, { recursive: true });
  const target = join(dry, relative(home, file));
  const log = join(dry, "renames.log");
  const trace = ["strace", "-f", "-q", "-yy", "-s", "4096", "-e", "trace=rename,renameat,renameat2", "-o", log];
  const run = await agentBus(dry, args, trace);
  if (run.code !== 0) throw new Error(`Dry install failed: ${run.output}`);
  const seen = new Map<string, number>();
  const destination = (line: string) => {
    const to = [...line.matchAll(/(?:<([^>]*)>, )?"([^"]*)"/g)][1];
    return to && resolve(to[1] ?? repo, to[2]!);
  };
  const swaps = readFileSync(log, "utf8");
  for (const line of swaps.split("\n")) {
    const call = /^(\d+)\s+(rename(?:at2?)?)\(/.exec(line);
    if (!call) continue;
    const key = call[0];
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (destination(line) !== target) continue;
    // Suppress the swap so SIGKILL takes effect with the new bytes still staged.
    const { code, signal, output } = await agentBus(home, args, [
      ...trace, "-e", `inject=${call[2]}:when=${count}:error=EINTR:signal=SIGKILL`,
    ]);
    const interrupted = readFileSync(log, "utf8");
    // The launcher can propagate SIGKILL as a shell exit status (128 + 9).
    if ((signal !== "SIGKILL" && code !== 137) || !interrupted.split("\n").some((line) => destination(line) === file)) {
      throw new Error(`Did not interrupt config replacement (${code}, ${signal}): ${output}\n${interrupted}`);
    }
    return;
  }
  throw new Error(`No replacement of ${target} in ${swaps}`);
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
    for (const path of theirs) expect(readFileSync(path, "utf8")).toBe("mine\n");
    await mustRun(home, "uninstall", harness);
    expect(readFileSync(file, "utf8")).toBe(before);
    for (const path of theirs) expect(readFileSync(path, "utf8")).toBe("mine\n");
  }, 30_000);

  test(`${harness} recovery before temp creation preserves a person's copy of the original config_case236`, async () => {
    const home = folder("interrupted-snapshot-");
    const file = join(home, config);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, before);
    await mustRun(home, ...installArgs(harness));

    // Recreate the on-disk transaction after staging the uninstall snapshot but before creating
    // a config temp. The person's backup matches the rollback bytes, not the writer's PID.
    const adapter = join(home, ".agent-hub", "adapters", harness);
    const tx = mkdtempSync(`${adapter}.agent-hub-tx-`);
    writeFileSync(join(tx, ".agent-hub-tx"), "2147483645");
    renameSync(adapter, join(tx, "new"));
    writeFileSync(join(tx, "settings-before.json"), JSON.stringify({ file, existed: true, bytes: Buffer.from(before).toString("base64") }));
    writeFileSync(file, before);
    const backup = `${file}.agent-hub-tmp-2147483646`;
    writeFileSync(backup, before);

    await mustRun(home, ...installArgs(harness));
    expect(readFileSync(file, "utf8")).toContain("agent-hub");
    expect(readFileSync(backup, "utf8")).toBe(before);
    await mustRun(home, "uninstall", harness);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readFileSync(backup, "utf8")).toBe(before);
  }, 30_000);

  test(`an install of ${harness} killed as it replaces the config leaves nothing beside it after the next install_case236`, async () => {
    const home = folder("killed-install-");
    const file = join(home, config);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, before);
    await interruptReplacement(home, file, installArgs(harness));
    expect(readFileSync(file, "utf8")).toBe(before);
    await mustRun(home, ...installArgs(harness));
    expect(readFileSync(file, "utf8")).toContain("agent-hub");
    expect(readdirSync(dirname(file))).toEqual([basename(file)]);
    await mustRun(home, "uninstall", harness);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(dirname(file))).toEqual([basename(file)]);
  }, 30_000);
}
