// Shared by the harness installers (`agent-hub install <harness>`, packages/cli/src/harnesses.ts). Runs on Bun
// (`Bun.build`, `Bun.which`); the bundled plugin code never imports it.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { hubEnv } from "../../protocol/src/home";

/** What `agent-hub install <harness>` passes to a harness's installer. */
export interface InstallOptions {
  /** The bus URL (`--url`). */
  url?: string;
  /** Where to install instead of the harness's default (`--dir`). */
  dir?: string;
  /** Write the plugin files without registering them with the harness (`--build-only`). */
  buildOnly?: boolean;
  /** Replace a file at the install path that agent-hub did not write (`--force`; it is moved aside). */
  force?: boolean;
}

/** One harness's install, as `agent-hub doctor` reports it. */
export interface InstallStatus {
  installed: boolean;
  /** The file or folder the install lives in. */
  where: string;
  /** The bus URL it joins (absent: not installed, or the install does not say). */
  busUrl?: string;
  /** Anything else worth knowing (not registered with the harness, installed by something else, …). */
  notes: string[];
}

export const DEFAULT_INSTALL_URL = "http://127.0.0.1:7800";

/**
 * The bus the plugin joins: --url, else the URL of the install being replaced (so installing again only updates),
 * else AGENT_HUB_URL (or AGENT_BUS_URL), else local; an empty or blank one counts as not given. The variable comes
 * after the old install's URL because agent sessions export it to every command they run: an update run from an
 * agent's shell must not move the install to that agent's bus.
 */
export function installBusUrl(previousConfig: string, url?: string): string {
  return (url?.trim() || configBusUrl(previousConfig)?.trim() || hubEnv("URL")?.trim() || DEFAULT_INSTALL_URL).replace(/\/+$/, "");
}

/** `busUrl` of an installed plugin's config.json, if there is one. */
export function configBusUrl(configFile: string): string | undefined {
  if (!existsSync(configFile)) return undefined;
  try {
    return (JSON.parse(readFileSync(configFile, "utf8")) as { busUrl?: string }).busUrl;
  } catch {
    return undefined;
  }
}

/**
 * The JS runtime the harness should start: node if installed (absolute: a GUI app's PATH may lack it), else bun.
 * `bun run` puts a temporary `node` shim (/tmp/bun-node-…) first on PATH on machines without Node; it resolves to bun
 * itself and vanishes with /tmp, so it counts as no node (clean-container installer test, 26 Nov).
 */
export function jsRuntime(): string {
  const node = Bun.which("node");
  if (!node) return process.execPath;
  try {
    if (realpathSync(node) === realpathSync(process.execPath) || /\/bun-node-[^/]*\//.test(node)) return process.execPath;
  } catch {
    return process.execPath;
  }
  return node;
}

/**
 * Bundles each `[entry, name]` (entry relative to `root`) into a self-contained `<outdir>/<name>.mjs` for Node;
 * `external` modules are left as imports (the harness provides them).
 */
export async function bundleForNode(
  root: string,
  outdir: string,
  entries: ReadonlyArray<readonly [entry: string, name: string]>,
  external: string[] = []
): Promise<void> {
  for (const [entry, name] of entries) {
    const result = await Bun.build({
      entrypoints: [path.join(root, entry)],
      outdir,
      target: "node",
      format: "esm",
      naming: `${name}.mjs`,
      external,
    });
    if (!result.success) throw new AggregateError(result.logs, `Building ${entry} failed`);
  }
}

/** Writes `file` in place: an existing file (a harness's own config, which may be 0600) keeps its mode and owner. */
export function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Writes `file` readable by its owner only (0600), whatever the umask, and atomically: the content appears under the
 * name only once it is complete and private. For copies of a person's config, which may hold other tools' secrets.
 */
export function writePrivateJson(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`;
  rmSync(temp, { force: true });
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}

/** The `name` in a JSON manifest, if the file is there and readable. */
export function manifestName(manifest: string): string | undefined {
  if (!existsSync(manifest)) return undefined;
  try {
    return (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name;
  } catch {
    return undefined;
  }
}

/**
 * Removes an earlier install at `dir`, only one agent-bus wrote: its `manifest` (a JSON file in it) names `name`.
 * Anything else stops the install.
 */
export function removeOwnedDir(dir: string, manifest: string, name: string, kind: "marketplace" | "plugin"): void {
  if (!existsSync(dir)) return;
  if (manifestName(manifest) !== name) throw new Error(`${dir} exists and is not the ${name} ${kind}; not touching it.`);
  rmSync(dir, { recursive: true });
}

/**
 * In the first comment line of every single file agent-hub writes (extension loaders, the CLI wrapper): marks it ours.
 * It keeps the command's name before 1.0.1 so files written by earlier installs and by this one carry the same mark.
 */
export const OWNED_MARK = "agent-bus install";

/**
 * Writes `file` (`mode` for executables), replacing an earlier one agent-bus wrote. Anything else there (a file or link
 * someone else put there) stops the install, unless `force`: then it is moved aside to `<file>.before-agent-bus`, or
 * `.before-agent-bus.1`, `.2`, … when that is taken, so an earlier backup is never replaced. Installs writing the same
 * file take turns (a lock file beside it), so two never pick the same backup name. If the new file cannot be written,
 * what was there is put back (the moved-aside file, or our earlier file's bytes and mode). Returns the backup's path
 * when something was moved aside.
 */
export function writeOwnedFile(file: string, content: string, force = false, mode = 0o644): string | undefined {
  mkdirSync(path.dirname(file), { recursive: true });
  const release = acquireLock(`${file}.agent-bus-lock`, `writing ${file}`, 30_000);
  try {
    let present = false;
    try {
      lstatSync(file);
      present = true;
    } catch {
      // Not there yet.
    }
    let backup: string | undefined;
    let earlier: { bytes: Buffer; mode: number } | undefined;
    if (present && !isOwnedFile(file)) {
      if (!force) throw new Error(`${file} exists and was not written by agent-hub; not touching it (--force moves it aside).`);
      backup = freeBackupName(`${file}.before-agent-bus`);
      renameSync(file, backup);
      console.log(`Moved the existing ${file} to ${backup}.`);
    } else if (present) {
      earlier = { bytes: readFileSync(file), mode: lstatSync(file).mode & 0o7777 };
      rmSync(file);
    }
    try {
      writeFileSync(file, content, { mode });
    } catch (error) {
      restoreFile(file, backup ? { backup } : earlier);
      throw error;
    }
    return backup;
  } finally {
    release();
  }
}

/** What was at a path before a write: absent (undefined), a file moved aside to `backup`, or a file's bytes and mode. */
export type EarlierFile = { backup: string } | { bytes: Buffer; mode: number } | undefined;

/** Puts `earlier` back at `file`, removing whatever is there now. */
export function restoreFile(file: string, earlier: EarlierFile): void {
  rmSync(file, { force: true });
  if (earlier === undefined) return;
  if ("backup" in earlier) {
    renameSync(earlier.backup, file);
    return;
  }
  writeFileSync(file, earlier.bytes, { mode: earlier.mode });
  chmodSync(file, earlier.mode);
}

/** Whether process `pid` runs (one of another user's counts). */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Makes `lock` hold this process's id, only if nothing is there: the id is written first, then linked into place. */
function publishLock(lock: string): boolean {
  const temp = `${lock}.${process.pid}.${randomUUID()}`;
  writeFileSync(temp, String(process.pid), { flag: "wx" });
  try {
    linkSync(temp, lock);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The process id in a lock ("" when empty or unreadable as one); undefined when there is no lock. */
function lockHolder(lock: string): string | undefined {
  try {
    return readFileSync(lock, "utf8").trim();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "";
  }
}

/**
 * Takes `lock` for this process and returns its release. A lock's id is published whole (linked into place), so an
 * empty lock was left by a killed run, as is one whose process is gone: such a lock is taken over, under a second lock
 * (`<lock>.takeover`) and only if it is still the same dead one, so two waiters never take over at once and a live
 * run's lock is never removed. A live lock is waited for, up to `waitMs`.
 */
export function acquireLock(lock: string, what: string, waitMs: number): () => void {
  const guard = `${lock}.takeover`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (publishLock(lock)) break;
    const holder = lockHolder(lock);
    if (holder === undefined) continue; // Released meanwhile.
    if (!alive(Number(holder))) {
      if (publishLock(guard)) {
        try {
          if (lockHolder(lock) === holder) rmSync(lock, { force: true });
        } finally {
          rmSync(guard, { force: true });
        }
        continue;
      }
      const guardHolder = lockHolder(guard);
      if (guardHolder !== undefined && !alive(Number(guardHolder))) {
        throw new Error(`${guard} was left by an agent-hub run that ended while taking over ${lock}; remove both, then run this again. Nothing was changed.`);
      }
    } else if (Date.now() > deadline) {
      throw new Error(`Another agent-hub run (process ${holder}) is ${what}; try again when it is done. Nothing was changed.`);
    }
    Bun.sleepSync(20);
  }
  return () => {
    if (lockHolder(lock) === String(process.pid)) rmSync(lock, { force: true });
  };
}

/** `base`, or `base.1`, `base.2`, …: the first name with nothing there, not even a dangling link. */
function freeBackupName(base: string): string {
  for (let n = 0; ; n++) {
    const name = n === 0 ? base : `${base}.${n}`;
    try {
      lstatSync(name);
    } catch {
      return name;
    }
  }
}

/**
 * Whether `file` is a regular file agent-bus wrote: the mark in its first line, or its second after a `#!` line,
 * within its first 512 bytes (as install.sh's check reads it). A header holding a NUL byte (a binary) is not ours, nor
 * is a link: it points at someone else's file.
 */
export function isOwnedFile(file: string): boolean {
  try {
    if (!lstatSync(file).isFile()) return false;
    const header = Buffer.alloc(512);
    const fd = openSync(file, "r");
    let size: number;
    try {
      size = readSync(fd, header, 0, header.length, 0);
    } finally {
      closeSync(fd);
    }
    const head = header.subarray(0, size);
    if (head.includes(0)) return false;
    const [first = "", second = ""] = head.toString("utf8").split("\n", 2);
    return (first.startsWith("#!") ? second : first).includes(OWNED_MARK);
  } catch {
    return false;
  }
}

export interface Cli {
  /** Whether the CLI is on PATH. */
  readonly present: boolean;
  /** Runs the CLI; a failure is returned, not thrown. */
  run(...args: string[]): { ok: boolean; out: string };
  /**
   * Runs the CLI for a read-only check (`doctor`), given up after 10 s instead of waiting forever: `codex plugin list`
   * hung with no output on 25 Nov and `agent-bus doctor` with it (Can #16765).
   */
  query(...args: string[]): { ok: boolean; out: string; timedOut: boolean };
  /** Runs the CLI; a failure throws with its output. */
  must(...args: string[]): void;
}

/** The harness's CLI (`claude`, `codex`); `product` names it when it is not installed. */
export function harnessCli(command: string, product: string): Cli {
  const run = (...args: string[]): { ok: boolean; out: string } => {
    // `codex plugin list` prints the whole remote catalogue (2.7 MB on 18 Nov), past spawnSync's 1 MB default.
    const res = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (res.error) throw new Error(`Could not run ${command} (${res.error.message}); is ${product} installed?`);
    return { ok: res.status === 0, out: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim() };
  };
  return {
    get present() {
      // The PATH `run` spawns with: Bun.which alone searches the PATH the process started with, so a tool put on
      // PATH later counted as absent (the rename tests passed only where the real tool was installed).
      return Bun.which(command, { PATH: process.env.PATH ?? "" }) !== null;
    },
    run,
    query(...args) {
      const res = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
      const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
      if (res.error && !timedOut) throw new Error(`Could not run ${command} (${res.error.message}); is ${product} installed?`);
      return { ok: !timedOut && res.status === 0, out: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim(), timedOut };
    },
    must(...args) {
      const res = run(...args);
      if (!res.ok) throw new Error(`${command} ${args.join(" ")} failed:\n${res.out}`);
    },
  };
}

/** METADATA for a folder an installer creates (team rule: every created folder says who made it and why). */
export function writeMetadata(dir: string, harness: string, reason: string): void {
  writeFileSync(
    path.join(dir, "METADATA"),
    `created by: agent-hub install ${harness}\ncreated: ${new Date().toISOString()}\nreason: ${reason}\n` +
      `delete: with agent-hub uninstall ${harness}\n`
  );
}
