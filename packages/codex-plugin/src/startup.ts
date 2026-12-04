// Joining before the first turn (Can #23751, #23757). Codex fires the plugin's hooks only when a turn starts, so a chat
// reopened after a restart stayed off the Hub until someone typed in it. The adapter Codex starts for a chat in a
// project folder now joins at once: one copy per folder (Codex can start two there within 0.1 s), waking the folder's
// last chat until a hook names its own. Codex's threadless tool discovery runs the adapter in Codex's own folder
// (app-server: `fallback_cwd(codex_home)`); those copies stay offline. On macOS the presence worker (reopen.ts)
// brings a reopened chat back instead.
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { realFolder } from "../../client/src/runtime";
import { isThreadId } from "./live-output";
import { codexHome, locksDir } from "./reopen";

/** `<dir>/<hash of the real folder>.<kind>`: the folder's startup lock, or the chat bound last in it. */
const folderFile = (dir: string, folder: string, kind: "lock" | "json"): string =>
  path.join(dir, `${createHash("sha256").update(folder).digest("hex").slice(0, 24)}.${kind}`);

/** Whether an adapter started in project folder `folder` joins before its first hook. */
export function joinsAtStartup(folder: string): boolean {
  return process.platform !== "darwin" && folder !== realFolder(codexHome());
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Puts this process's pid in `file` only if there is none: written whole first, then linked into place. */
function publish(file: string): boolean {
  const temp = `${file}.${process.pid}.${randomUUID()}`;
  writeFileSync(temp, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The pid text in a lock file; undefined when there is none. */
function holder(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "";
  }
}

/**
 * Takes `folder`'s startup lock in `dir` for this process: false while another live copy holds it. A dead holder's
 * lock is taken over under a guard (`<lock>.takeover`) and only while it still names the same dead process, so two
 * copies starting together never both take it.
 */
export function takeJoinLock(dir: string, folder: string): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = folderFile(dir, folder, "lock");
  const guard = `${lock}.takeover`;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (publish(lock)) return true;
    const pid = holder(lock);
    if (pid === undefined) continue; // Released meanwhile.
    if (alive(Number(pid))) return false;
    if (!publish(guard)) {
      // Another copy is taking it over. A guard whose copy died mid-takeover is cleared for the next start.
      const taker = holder(guard);
      if (taker !== undefined && !alive(Number(taker))) rmSync(guard, { force: true });
      return false;
    }
    try {
      if (holder(lock) === pid) rmSync(lock, { force: true });
    } finally {
      rmSync(guard, { force: true });
    }
  }
  return false;
}

export function releaseJoinLock(dir: string, folder: string): void {
  const lock = folderFile(dir, folder, "lock");
  if (holder(lock) === String(process.pid)) rmSync(lock, { force: true });
}

/** The chat a hook bound last in `folder`. */
export function lastThread(dir: string, folder: string): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(folderFile(dir, folder, "json"), "utf8"));
    if (saved?.folder === folder && typeof saved.thread === "string" && isThreadId(saved.thread)) return saved.thread;
  } catch {
    // None yet, or unreadable.
  }
  return undefined;
}

export function rememberThread(dir: string, folder: string, thread: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = folderFile(dir, folder, "json");
  const temp = `${file}.${randomUUID()}`;
  writeFileSync(temp, JSON.stringify({ folder, thread }), { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

/**
 * Whether Codex has chat `id` loaded now: a live process holds its writer lock (`thread-writer-locks/<id>.lock`, an
 * flock that /proc/locks lists while it is held). `codex queue` cannot tell: it also queues into a closed chat, which
 * then starts a turn when someone reopens it. Unknown outside Linux, so false there.
 */
export async function threadOpen(id: string): Promise<boolean> {
  if (process.platform !== "linux" || !isThreadId(id)) return false;
  try {
    const { dev, ino } = statSync(path.join(locksDir(), `${id}.lock`), { bigint: true });
    // The kernel's device number encoding, as /proc/locks prints it (major:minor in hex).
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
    const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
    for (const line of (await readFile("/proc/locks", "utf8")).split("\n")) {
      if (line.includes("->")) continue; // A process waiting for the lock, not holding it.
      const at = / ([0-9a-f]+):([0-9a-f]+):(\d+) /.exec(line);
      if (at && BigInt(`0x${at[1]}`) === major && BigInt(`0x${at[2]}`) === minor && BigInt(at[3]!) === ino) return true;
    }
  } catch {
    // No lock file: not loaded.
  }
  return false;
}
