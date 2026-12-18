// Live for Qwen Code (Ümit #33501, #33599; Codex's notes on #33597, #33774, #33775): the agent's prompts, replies and
// tool calls as the website's Live shows them, read from the session's own transcript
// (<Qwen runtime dir>/projects/<project>/chats/<session>.jsonl, one JSON record per line, append-only). Which session
// is this bridge's: its Qwen process's current one, as the Inbox hook (UserPromptSubmit) finds it in its input and
// records for that process (pid and start time, so a later process with the same pid is not taken for it); the bridge,
// a child of the same process, reads it, and only from its own project's chats. Only that session's records are shown,
// and never the model's thoughts (`thought` parts, whatever they hold).
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ActivityEvent } from "../../protocol/src/types";
import { hubHome } from "../../protocol/src/home";
import { ActivityLog } from "../../client/src/activity";
import { LineTail } from "../../client/src/tail";

const POLL_MS = 400;
/** On start, only this much of the end of a long transcript is read (Live keeps its last 60 entries anyway). */
const START_BYTES = 512 * 1024;
/** Qwen's own check for a session id in a transcript name is stricter; this keeps any path out of it. */
const SESSION_ID = /^[A-Za-z0-9-]{8,100}$/;

function sessionsDir(): string {
  return path.join(hubHome(), "run", "qwen-sessions");
}

/** Where the session of Qwen process `pid` is recorded. */
export function sessionFileOf(pid: number): string {
  return path.join(sessionsDir(), `${pid}.json`);
}

/**
 * When process `pid` started, as an opaque string that a later process with the same pid does not share: on Linux its
 * start time in clock ticks since boot (/proc/<pid>/stat field 22), elsewhere `ps -o lstart=`. Undefined once it is gone.
 */
export function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return `proc:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
  } catch {
    // Not Linux (macOS), or gone.
  }
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const start = ps.status === 0 ? ps.stdout.trim() : "";
  return start ? `ps:${start}` : undefined;
}

interface Binding {
  session: string;
  pid: number;
  start: string;
}

/** Qwen's folder for project `cwd`'s sessions, as it names it (sanitizeCwd). */
function projectDirName(cwd: string): string {
  return (process.platform === "win32" ? cwd.toLowerCase() : cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * The transcript of `session` in project `cwd`, where Qwen keeps it ($QWEN_RUNTIME_DIR, else $QWEN_HOME, else ~/.qwen;
 * a runtime dir set only in Qwen's settings is not followed, so Live stays empty there): a regular file reached without
 * a symlink below the projects dir. Else undefined.
 */
export function transcriptOf(session: string, cwd: string): string | undefined {
  if (!SESSION_ID.test(session)) return undefined;
  const base = process.env.QWEN_RUNTIME_DIR || process.env.QWEN_HOME || path.join(homedir(), ".qwen");
  try {
    const expected = path.join(realpathSync(path.join(base, "projects")), projectDirName(cwd), "chats", `${session}.jsonl`);
    return realpathSync(expected) === expected && statSync(expected).isFile() ? expected : undefined;
  } catch {
    return undefined;
  }
}

/** The process that runs this one, and its arguments; undefined at the top or where it cannot be told. */
function parentOf(pid: number): { pid: number; argv: string[] } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const argv = readFileSync(`/proc/${ppid}/cmdline`, "utf8").split("\0");
    return ppid > 1 ? { pid: ppid, argv } : undefined;
  } catch {
    // Not Linux (macOS): ps says (arguments split at spaces: enough for the first two).
  }
  const ps = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  const ppid = Number(ps.stdout?.trim());
  if (!Number.isSafeInteger(ppid) || ppid <= 1) return undefined;
  const cmd = spawnSync("ps", ["-o", "command=", "-p", String(ppid)], { encoding: "utf8" });
  return { pid: ppid, argv: (cmd.stdout ?? "").trim().split(/\s+/) };
}

/** Qwen itself: `qwen`, or node running Qwen's script; not a shell or hook whose arguments merely say "qwen". */
function isQwen(argv: string[]): boolean {
  return argv.slice(0, 2).some((arg) => path.basename(arg) === "qwen" || arg.includes("/@qwen-code/qwen-code/"));
}

/** The recorded binding in `file`, if it is one; anything else is no binding. */
function readBinding(file: string): Binding | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<Binding>;
    return typeof value.session === "string" && typeof value.pid === "number" && typeof value.start === "string" ? (value as Binding) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Inbox hook's part: records the session in its input (`session_id`) for the Qwen process that runs the hook (the
 * nearest ancestor whose command is Qwen's), with that process's start, where its bridge reads it; removes the records
 * of Qwen processes that are gone. Live only: a failure is reported, never thrown, so the Inbox still runs.
 */
export function recordSession(input: unknown): void {
  const session = (input as { session_id?: unknown } | null)?.session_id;
  if (typeof session !== "string" || !SESSION_ID.test(session)) return;
  let at = process.pid;
  for (let depth = 0; depth < 4; depth++) {
    const parent = parentOf(at);
    if (!parent) return;
    if (isQwen(parent.argv)) {
      const start = processStart(parent.pid);
      if (!start) return;
      const dir = sessionsDir();
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = sessionFileOf(parent.pid);
        const binding: Binding = { session, pid: parent.pid, start };
        writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(binding), { mode: 0o600 });
        renameSync(`${file}.${process.pid}.tmp`, file);
      } catch (error) {
        process.stderr.write(`[agent-hub] Live cannot record this Qwen session: ${(error as Error).message}\n`);
        return;
      }
      // Then the records of Qwen processes that are gone, each on its own (another hook may remove one first); a folder
      // that cannot be listed is left as it is.
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const old = path.join(dir, name);
        const binding = readBinding(old);
        try {
          if (binding && processStart(binding.pid) !== binding.start) unlinkSync(old);
        } catch {
          // Already gone (another hook removed it).
        }
      }
      return;
    }
    at = parent.pid;
  }
}

/** A Qwen transcript record, as far as Live reads it. */
interface QwenRecord {
  type?: string;
  subtype?: string | null;
  sessionId?: string;
  uuid?: string;
  timestamp?: string;
  message?: { role?: string; parts?: Array<{ text?: unknown; thought?: unknown; functionCall?: { id?: unknown; name?: unknown; args?: unknown } }> };
  toolCallResult?: { callId?: unknown; status?: unknown; resultDisplay?: unknown };
}

/** What a tool's result shows: its text, or a shell result's output and exit code. */
function resultText(display: unknown): string {
  if (typeof display === "string") return display;
  if (display && typeof display === "object") {
    const shell = display as { output?: unknown; exitCode?: unknown };
    const output = typeof shell.output === "string" ? shell.output : "";
    return typeof shell.exitCode === "number" && shell.exitCode !== 0 ? `${output}\n(exit code ${shell.exitCode})`.trim() : output;
  }
  return "";
}

export class QwenLive {
  private readonly tail = new LineTail((line) => this.line(line));
  private log?: ActivityLog;
  private timer?: ReturnType<typeof setInterval>;
  /** The session shown now; undefined while none is (Live then shows nothing). */
  private session?: string;
  private readonly start?: string;

  /**
   * `qwenPid`: this bridge's Qwen process (process.ppid); `cwd`: its project folder. A recorded session counts only
   * for that process as it started (not a later one with its pid) and is read only from that project's chats.
   */
  constructor(
    private readonly send: (events: ActivityEvent[], replay: boolean) => void,
    private readonly qwenPid: number,
    private readonly cwd: string,
    private readonly bindingFile = sessionFileOf(qwenPid)
  ) {
    this.start = processStart(qwenPid);
  }

  /** Someone started (true) or stopped (false) watching: the transcript is read only while someone watches. */
  watch(on: boolean): void {
    if (!on) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.log?.dispose();
      this.log = undefined;
      this.session = undefined;
      return;
    }
    this.log ??= new ActivityLog(this.send);
    this.poll();
    this.timer ??= setInterval(() => this.poll(), POLL_MS);
    this.log.setWatching(true);
  }

  /** The session as recorded now (another one after /resume or /clear, or none: starts over), then what was appended. */
  private poll(): void {
    if (!this.log) return;
    const binding = readBinding(this.bindingFile);
    const valid = binding && this.start && binding.pid === this.qwenPid && binding.start === this.start ? binding : undefined;
    const transcript = valid ? transcriptOf(valid.session, this.cwd) : undefined;
    const session = transcript ? valid?.session : undefined;
    if (session !== this.session) {
      // Another session, or none any more: nothing of the old one stays, for viewers now or later.
      this.session = session;
      this.log.dispose();
      this.log = new ActivityLog(this.send);
      this.log.setWatching(true);
      if (transcript) this.tail.open(transcript, START_BYTES);
      return;
    }
    if (session) this.tail.read();
  }

  private line(line: string): void {
    let record: QwenRecord;
    try {
      record = JSON.parse(line) as QwenRecord;
    } catch {
      return;
    }
    const log = this.log;
    // Only this session's records (a transcript is one session's; a record of another is not shown).
    if (!log || !this.session || record.sessionId !== this.session) return;
    const at = Date.parse(record.timestamp ?? "") || Date.now();
    const id = record.uuid ?? `${at}`;
    // Never the model's thoughts (Codex #33774): a thought part is dropped whole, a call in it too.
    const parts = (record.message?.parts ?? []).filter((p) => p && p.thought !== true);
    const text = parts.filter((p) => typeof p.text === "string").map((p) => p.text as string).join("\n");
    if (record.type === "user" && !record.subtype && record.message?.role === "user") {
      if (text.trim()) log.user(at, text, `u:${id}`);
    } else if (record.type === "assistant") {
      if (text.trim()) log.assistant(at, text, "", true, `a:${id}`);
      for (const part of parts) {
        const call = part.functionCall;
        if (!call || typeof call.id !== "string" || typeof call.name !== "string") continue;
        log.toolStart(call.id, call.name, call.args ?? {}, undefined, at);
      }
    } else if (record.type === "tool_result") {
      const result = record.toolCallResult;
      if (result && typeof result.callId === "string") {
        log.toolOutput(result.callId, resultText(result.resultDisplay), result.status === "success" ? "done" : "error");
      }
    }
  }
}

