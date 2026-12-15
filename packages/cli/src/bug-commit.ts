// Commits that name bugs (Can #31607): `agent-hub hooks install` puts a post-commit hook in a repository, and after each
// commit it runs `agent-hub bug-commit`. A commit message line `BUG=12,34` posts the commit (title, description, changed
// files) to those bugs; `FIXES=12` does the same and closes the bug as Fixed. The hook never fails a commit: what it
// could not post it says in the commit's output.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BugCommitRequest, BugCommitResponse } from "@agent-bus/protocol";
import { agentToken } from "../../client/src/connection";

/** Marks the hook as ours; a post-commit hook without it is someone else's and runs first. */
const MARK = "# agent-hub bug-commit hook";
const BEFORE = "post-commit.before-agent-hub";
const LINE = /^\s*(BUG|FIXES)\s*=\s*([#\d,\s]+?)\s*$/i;

function git(args: string[], cwd: string): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${(run.stderr || run.error?.message || "failed").trim()}`);
  return run.stdout;
}

/** The bugs a commit message names, each on a line of its own: BUG= relates the commit, FIXES= also closes the bug. */
export function bugLines(message: string): { related: number[]; fixes: number[] } {
  const related = new Set<number>();
  const fixes = new Set<number>();
  for (const line of message.split("\n")) {
    const named = LINE.exec(line);
    if (!named) continue;
    for (const word of named[2]!.split(/[\s,]+/)) {
      const seq = Number(word.replace(/^#/, ""));
      if (word && Number.isSafeInteger(seq) && seq > 0) (named[1]!.toUpperCase() === "FIXES" ? fixes : related).add(seq);
    }
  }
  for (const seq of fixes) related.delete(seq);
  return { related: [...related], fixes: [...fixes] };
}

/** "owner/repo" from the origin remote, else the folder's name. */
function repoName(top: string): string {
  try {
    const url = git(["remote", "get-url", "origin"], top).trim();
    const named = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
    if (named?.[1]) return named[1];
  } catch {
    // No origin: the folder's name says which repository it is.
  }
  return path.basename(top);
}

/** Posts the last commit to the bugs it names. Always 0: a hook must not fail the commit. */
export async function bugCommit(hubUrl: string, cwd = process.cwd()): Promise<number> {
  try {
    const top = git(["rev-parse", "--show-toplevel"], cwd).trim();
    const [sha = "", subject = "", ...rest] = git(["log", "-1", "--format=%H%n%s%n%b"], top).split("\n");
    const body = rest.join("\n");
    const { related, fixes } = bugLines(`${subject}\n${body}`);
    if (related.length === 0 && fixes.length === 0) return 0;
    const files = git(["show", "--name-status", "--format=", "HEAD"], top)
      .split("\n")
      .map((line) => line.replace(/\t/g, " ").trim())
      .filter(Boolean);
    const details = body
      .split("\n")
      .filter((line) => !LINE.test(line))
      .join("\n")
      .trim();
    const repo = repoName(top);
    const done: string[] = [];
    for (const [seq, fix] of [...related.map((n) => [n, false] as const), ...fixes.map((n) => [n, true] as const)]) {
      try {
        const request: BugCommitRequest = { sha, subject, body: details, files, repo, path: top, fixes: fix };
        const res = await fetch(`${hubUrl}/api/bugs/${seq}/commits`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Agent-Token": agentToken() },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          const error = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`;
          console.error(`agent-hub: not posted to bug #${seq}: ${error}`);
          continue;
        }
        const answer = (await res.json()) as BugCommitResponse;
        done.push(answer.closed ? `closed bug #${seq}` : answer.posted ? `posted to bug #${seq}` : `already on bug #${seq}`);
      } catch (error) {
        console.error(`agent-hub: not posted to bug #${seq}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (done.length > 0) console.error(`agent-hub: ${done.join("; ")}`);
  } catch (error) {
    console.error(`agent-hub bug-commit: ${error instanceof Error ? error.message : String(error)}`);
  }
  return 0;
}

const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/** The repository's hooks folder (core.hooksPath respected). */
function hooksDir(dir: string): string {
  return path.resolve(dir, git(["rev-parse", "--git-path", "hooks"], dir).trim());
}

/**
 * Puts the post-commit hook in the repository at `dir`, running this checkout's agent-hub against `hubUrl`. A
 * post-commit hook that was there already keeps running, first.
 */
export function installHook(dir: string, hubUrl: string): string {
  const hooks = hooksDir(dir);
  mkdirSync(hooks, { recursive: true });
  const file = path.join(hooks, "post-commit");
  if (existsSync(file) && !readFileSync(file, "utf8").includes(MARK)) {
    if (existsSync(path.join(hooks, BEFORE))) throw new Error(`${file} is not agent-hub's and ${BEFORE} is taken: join them by hand`);
    renameSync(file, path.join(hooks, BEFORE));
  }
  const command = [process.execPath, path.join(import.meta.dir, "bin.ts"), "bug-commit", "--url", hubUrl].map(quote).join(" ");
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      `${MARK}: posts commits with BUG= or FIXES= lines to those bugs (docs/bugs.md). Remove: agent-hub hooks uninstall`,
      'here=$(dirname "$0")',
      `if [ -x "$here/${BEFORE}" ]; then "$here/${BEFORE}" "$@"; fi`,
      `${command} || true`,
      "",
    ].join("\n")
  );
  chmodSync(file, 0o755);
  return file;
}

/** Takes the hook out again, and puts back the one it ran first. */
export function uninstallHook(dir: string): string | undefined {
  const hooks = hooksDir(dir);
  const file = path.join(hooks, "post-commit");
  if (!existsSync(file) || !readFileSync(file, "utf8").includes(MARK)) return undefined;
  rmSync(file);
  if (existsSync(path.join(hooks, BEFORE))) renameSync(path.join(hooks, BEFORE), file);
  return file;
}
