// Live from a harness's own session transcript, for the MCP bridge's harnesses (Qwen Code, Grok Build; Ümit #33501,
// #33599): the file is read only while someone watches, from its last 512 KB, then as it grows. Which transcript is the
// subclass's to say, on every poll; when that changes (another session, or none any more), nothing of the old one
// stays, for viewers now or later.
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { ActivityEvent } from "../../protocol/src/types";
import { ActivityLog } from "../../client/src/activity";
import { LineTail } from "../../client/src/tail";

const POLL_MS = 400;
/** On start, only this much of the end of a long transcript is read (Live keeps its last 60 entries anyway). */
const START_BYTES = 512 * 1024;
/** A session id as a file or folder name: the harnesses' own checks are stricter; this keeps any path out of it. */
export const SESSION_ID = /^[A-Za-z0-9-]{8,100}$/;

/**
 * `root`/`below…` when it is a regular file reached without a symlink anywhere below `root` (so not another session's
 * or project's file under this name); else undefined.
 */
export function fileBelow(root: string, ...below: string[]): string | undefined {
  try {
    const expected = path.join(realpathSync(root), ...below);
    return realpathSync(expected) === expected && statSync(expected).isFile() ? expected : undefined;
  } catch {
    return undefined;
  }
}

/** The transcript to show: `key` names what it is (a session), `file` where it is. */
export interface Followed {
  key: string;
  file: string;
}

export abstract class TranscriptLive {
  private readonly tail = new LineTail((line) => this.line(line));
  private log?: ActivityLog;
  private timer?: ReturnType<typeof setInterval>;
  /** What is shown now; undefined while nothing is (Live then shows nothing). */
  private followed?: Followed;

  constructor(private readonly send: (events: ActivityEvent[], replay: boolean) => void) {}

  /** The transcript to show now, or none. */
  protected abstract current(): Followed | undefined;

  /** One complete line of transcript `key`, into `log`. */
  protected abstract record(line: string, key: string, log: ActivityLog): void;

  /** Another transcript starts, or none, or nobody watches: forget what was read of the last one. */
  protected restart(): void {}

  /** Someone started (true) or stopped (false) watching: the transcript is read only while someone watches. */
  watch(on: boolean): void {
    if (!on) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.log?.dispose();
      this.log = undefined;
      this.followed = undefined;
      this.restart();
      return;
    }
    this.log ??= new ActivityLog(this.send);
    this.poll();
    this.timer ??= setInterval(() => this.poll(), POLL_MS);
    this.log.setWatching(true);
  }

  private poll(): void {
    if (!this.log) return;
    const followed = this.current();
    // Another session, or the same one in another file (Codex #33787), or none any more: start over.
    if (followed?.key !== this.followed?.key || followed?.file !== this.followed?.file) {
      this.followed = followed;
      this.restart();
      this.log.dispose();
      this.log = new ActivityLog(this.send);
      this.log.setWatching(true);
      if (followed) this.tail.open(followed.file, START_BYTES);
      return;
    }
    if (followed) this.tail.read();
  }

  private line(line: string): void {
    if (this.log && this.followed) this.record(line, this.followed.key, this.log);
  }
}
