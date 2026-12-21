// Overlapping `install cli --force` runs never lose the person's file or an earlier backup, and an install or
// uninstall killed while writing the Qwen or Grok settings, or while deleting the adapter, never leaves a partial,
// unparsable config, an adapter folder the next install refuses, or a copy of the config beside it.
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
// Deleting files too: an uninstall killed while deleting the adapter folder left it half-deleted, without its
// package.json, and the next install refused it as not Agent Hub's.
const KILL_POINTS = [
  { syscalls: "ftruncate,truncate", replacesConfig: true },
  { syscalls: "rename,renameat,renameat2", replacesConfig: true },
  { syscalls: "unlink,unlinkat,rmdir", replacesConfig: false },
];

for (const h of HARNESSES) {
  for (const step of ["install", "uninstall"] as const) {
    test.skipIf(!STRACE)(`${step} ${h.name} killed while writing its config or deleting its adapter leaves a whole config, and the next install succeeds and leaves nothing of its own beside it_case234`, async () => {
      for (const { syscalls, replacesConfig } of KILL_POINTS) {
        let finished = false;
        let midReplace = false;
        for (let n = 1; n <= 20 && !finished; n++) {
          const home = tempDir(`settings-kill-${h.name}-`);
          const config = join(home, h.file);
          mkdirSync(resolve(config, ".."), { recursive: true });
          writeFileSync(config, h.before);
          // The person's own files named like the installer's temporary files: no cleanup may take them (Codex #37161).
          const theirs = [`${basename(config)}.agent-hub-tmp-notes`, `${basename(config)}.agent-hub-tmp-2147483646`];
          for (const name of theirs) writeFileSync(join(dirname(config), name), "mine\n");
          if (step === "uninstall") await cli(home, "install", h.name, "--url", URL, ...h.flags);
          const args = step === "install" ? ["install", h.name, "--url", URL, ...h.flags] : ["uninstall", h.name];
          const r = await run(
            [STRACE!, "-f", "-qq", "-o", "/dev/null", "-e", `trace=${syscalls}`, "-e", `inject=${syscalls}:signal=KILL:when=${n}`, process.execPath, "run", BIN, ...args],
            home,
          );
          finished = r.code === 0;
          const where = `${step} ${h.name} killed at ${syscalls} call ${n} (exit ${r.code})`;
          // Not finished means killed there (SIGKILL: 128 + 9), not failed for some other reason.
          if (!finished) expect(r.code, `${where}:\n${r.output}`).toBe(137);
          expect(existsSync(config), where).toBe(true);
          // The installer's own temporary copy (`<config>.agent-hub-tmp-<pid>-<uuid>`, replaceFile), not the person's
          // lookalikes planted above (Codex #37256).
          const ours = new RegExp(`^${basename(config).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.agent-hub-tmp-\\d+-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`);
          midReplace ||= !finished && readdirSync(dirname(config)).some((name) => ours.test(name));
          const text = readFileSync(config, "utf8");
          expect(() => h.parse(text), `${where}:\n${text}`).not.toThrow();

          await cli(home, "install", h.name, "--url", URL, ...h.flags);
          const after = readFileSync(config, "utf8");
          expect(() => h.parse(after), `${where}, then install:\n${after}`).not.toThrow();
          expect(after, where).toContain("agent-hub");
          // The next install removes the temporary copy of the config a killed run left beside it, and only that.
          expect(readdirSync(dirname(config)).sort(), `${where}, then install`).toEqual([basename(config), ...theirs].sort());
          for (const name of theirs) expect(readFileSync(join(dirname(config), name), "utf8"), `${where}, then install`).toBe("mine\n");
          rmSync(home, { recursive: true, force: true });
        }
        expect(finished, `${step} ${h.name} was still being killed after 20 ${syscalls} calls`).toBe(true);
        if (replacesConfig) expect(midReplace, `${step} ${h.name}: no ${syscalls} kill landed while its config was being replaced`).toBe(true);
      }
    }, 60_000);
  }
}
if (!STRACE) console.warn("strace not found: skipping the interrupted-settings tests");
