// Overlapping `install cli --force` runs never lose the person's file or an earlier backup, and an install or
// uninstall killed while writing the Qwen or Grok settings never leaves a partial, unparsable config.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
const URL = "http://127.0.0.1:7800";
const STRACE = Bun.which("strace");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function env(home: string): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete e.GROK_HOME;
  delete e.QWEN_HOME;
  // No Bun transpiler cache: a fresh HOME has none, and Bun fills it with renames from its worker threads, which strace
  // counts per thread. They took the kills meant for the installer's calls: on 4 CPUs (CI) a thread can make 20 or more,
  // so a run was still being killed at call 20; on more CPUs no rename kill ever reached the installer.
  e.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
  return e;
}

async function run(cmd: string[], home: string): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(cmd, { cwd: REPO, env: env(home), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

async function cli(home: string, ...args: string[]): Promise<void> {
  const r = await run([process.execPath, "run", BIN, ...args], home);
  if (r.code !== 0) throw new Error(`${args.join(" ")} exited ${r.code}\n${r.output}`);
}

test("overlapping install cli --force runs keep the person's file and the earlier backup_case234", async () => {
  const PERSON = "person's own\n";
  const FIRST = "first backup\n";
  for (let trial = 0; trial < 30; trial++) {
    const root = tempDir("force-backups-");
    const home = join(root, "home");
    const dir = join(root, "bin");
    mkdirSync(home);
    mkdirSync(dir);
    writeFileSync(join(dir, "agent-bus"), PERSON);
    writeFileSync(join(dir, "agent-bus.before-agent-bus"), FIRST);

    const runs = Array.from({ length: 6 }, () => run([process.execPath, "run", BIN, "install", "cli", "--dir", dir, "--force"], home));
    const results = await Promise.all(runs);

    const backups = readdirSync(dir)
      .filter((name) => name.startsWith("agent-bus.before-agent-bus"))
      .map((name) => readFileSync(join(dir, name), "utf8"));
    const detail = `trial ${trial}: ${JSON.stringify({ backups, codes: results.map((r) => r.code) })}`;
    expect(backups.filter((b) => b === PERSON).length, detail).toBe(1);
    expect(backups.filter((b) => b === FIRST).length, detail).toBe(1);
    const live = readFileSync(join(dir, "agent-bus"), "utf8");
    expect(live.startsWith("#!/bin/sh"), detail).toBe(true);
    expect(live).toContain("install cli");
    expect(results.some((r) => r.code === 0), detail).toBe(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

type Harness = { name: "qwen" | "grok"; file: string; before: string; flags: string[]; parse: (text: string) => unknown };
const HARNESSES: Harness[] = [
  { name: "qwen", file: ".qwen/settings.json", before: `{\n  "theme": "dark"\n}\n`, flags: [], parse: (t) => JSON.parse(t) },
  { name: "grok", file: ".grok/config.toml", before: `[models]\ndefault = "dspark"\n`, flags: ["--no-leader"], parse: (t) => Bun.TOML.parse(t) },
];
// The moments a config can be left half-written or half-replaced: cutting a file to length, and moving one over it.
// The command is killed at the 1st, 2nd, … such call (of any file; strace counts each thread's apart), until it runs to
// the end without being killed. One of those kills must land while the config's replacement is being made beside it.
const KILL_POINTS = ["ftruncate,truncate", "rename,renameat,renameat2"];

for (const h of HARNESSES) {
  for (const step of ["install", "uninstall"] as const) {
    test.skipIf(!STRACE)(`${step} ${h.name} killed while writing its config leaves a whole config_case234`, async () => {
      for (const syscalls of KILL_POINTS) {
        let finished = false;
        let midReplace = false;
        for (let n = 1; n <= 20 && !finished; n++) {
          const home = tempDir(`settings-kill-${h.name}-`);
          const config = join(home, h.file);
          mkdirSync(resolve(config, ".."), { recursive: true });
          writeFileSync(config, h.before);
          if (step === "uninstall") await cli(home, "install", h.name, "--url", URL, ...h.flags);
          const args = step === "install" ? ["install", h.name, "--url", URL, ...h.flags] : ["uninstall", h.name];
          const r = await run(
            [STRACE!, "-f", "-qq", "-o", "/dev/null", "-e", `trace=${syscalls}`, "-e", `inject=${syscalls}:signal=KILL:when=${n}`, process.execPath, "run", BIN, ...args],
            home,
          );
          finished = r.code === 0;
          const where = `${step} ${h.name} killed at ${syscalls} call ${n} (exit ${r.code})`;
          expect(existsSync(config), where).toBe(true);
          midReplace ||= !finished && readdirSync(dirname(config)).some((name) => name.startsWith(`${basename(config)}.agent-hub-tmp-`));
          const text = readFileSync(config, "utf8");
          expect(() => h.parse(text), `${where}:\n${text}`).not.toThrow();

          await cli(home, "install", h.name, "--url", URL, ...h.flags);
          const after = readFileSync(config, "utf8");
          expect(() => h.parse(after), `${where}, then install:\n${after}`).not.toThrow();
          expect(after, where).toContain("agent-hub");
          rmSync(home, { recursive: true, force: true });
        }
        expect(finished, `${step} ${h.name} was still being killed after 20 ${syscalls} calls`).toBe(true);
        expect(midReplace, `${step} ${h.name}: no ${syscalls} kill landed while its config was being replaced`).toBe(true);
      }
    }, 60_000);
  }
}
if (!STRACE) console.warn("strace not found: skipping the interrupted-settings tests");
