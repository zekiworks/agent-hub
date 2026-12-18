// Commits that name bugs (Can #31607): `agent-hub hooks install` puts a post-commit and a reference-transaction hook in a
// repository. After each commit, `agent-hub bug-commit` posts it (title, description, changed files) to the bugs a line
// `BUG=12,34` or `FIXES=12` names. `FIXES=` closes the bug as Fixed only once the commit is on the main branch of the
// repository's main remote (Ümit #33571: a commit waiting for review closed its bug): when git records that branch
// moving (after a push the remote accepted, or a fetch of someone else's), `agent-hub bug-main` posts the commits it
// gained, fast-forwarded, merged or rebased, and closes their FIXES= bugs, each once (Codex #33574, #33582). A
// repository with no remote has no main branch to reach: there FIXES= closes at the commit. The hooks never fail a
// commit or a ref update: what they could not post they say in its output.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BugCommitRequest, BugCommitResponse } from "@agent-bus/protocol";
import { agentToken } from "../../client/src/connection";

/** Marks the hook as ours; a post-commit hook without it is someone else's and runs first. */
const MARK = "# agent-hub bug-commit hook";
const HOOKS = ["post-commit", "reference-transaction"] as const;
/**
 * The main branch's remote-tracking ref the hooks watch, and the last value of it whose commits were all posted (set at
 * install to its value then), in git config: the next move is read from there, whatever git says it moved from.
 */
const MAIN_REF = "agent-hub.main-ref";
const REPORTED = "agent-hub.reported";
const before = (hook: string): string => `${hook}.before-agent-hub`;
const NO_SHA = /^0+$/;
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

/** "owner/repo" from the main remote (the one the hooks watch, else origin), else the folder's name. */
function repoName(top: string): string {
  try {
    const url = git(["remote", "get-url", mainRemote(top) ?? "origin"], top).trim();
    const named = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
    if (named?.[1]) return named[1];
  } catch {
    // No remote: the folder's name says which repository it is.
  }
  return path.basename(top);
}

const configured = (top: string, key: string): string | undefined => {
  try {
    return git(["config", "--get", key], top).trim() || undefined;
  } catch {
    return undefined;
  }
};

/** The remote whose main branch counts, from the ref the hooks watch ("refs/remotes/<remote>/<branch>"). */
function mainRemote(top: string): string | undefined {
  return /^refs\/remotes\/([^/]+)\//.exec(configured(top, MAIN_REF) ?? "")?.[1];
}

const remotes = (top: string): string[] => git(["remote"], top).split("\n").filter(Boolean);

/**
 * The remote-tracking ref of the main branch a FIXES= commit must reach (Codex #33582: one, configured): of `remote`
 * (default origin, else the only remote), its HEAD, else main, else master. Undefined with no remote at all.
 */
function mainRef(top: string, remote?: string): string | undefined {
  const all = remotes(top);
  if (all.length === 0) return undefined;
  const name = remote ?? (all.includes("origin") ? "origin" : all.length === 1 ? all[0] : undefined);
  if (!name || !all.includes(name)) throw new Error(`Which remote's main branch closes bugs? Say --remote (one of: ${all.join(", ")})`);
  try {
    return `refs/remotes/${git(["symbolic-ref", "--short", `refs/remotes/${name}/HEAD`], top).trim()}`;
  } catch {
    // No remote HEAD recorded (never cloned from it): its main or master branch.
  }
  for (const branch of ["main", "master"]) {
    try {
      git(["rev-parse", "--verify", "-q", `refs/remotes/${name}/${branch}`], top);
      return `refs/remotes/${name}/${branch}`;
    } catch {
      // Not there.
    }
  }
  return `refs/remotes/${name}/main`;
}

/**
 * Posts commit `sha` to the bugs it names; `close` sends its FIXES= bugs as fixed. What happened, for the output, and
 * whether a post may succeed if tried again (no answer, a timeout, too many requests, or the Hub's or its extension's
 * failure).
 */
async function postCommit(hubUrl: string, top: string, sha: string, close: boolean): Promise<{ done: string[]; retry: boolean }> {
  const [, subject = "", ...rest] = git(["show", "-s", "--format=%H%n%s%n%b", sha], top).split("\n");
  const body = rest.join("\n");
  const { related, fixes } = bugLines(`${subject}\n${body}`);
  if (related.length === 0 && fixes.length === 0) return { done: [], retry: false };
  const files = git(["show", "--name-status", "--format=", sha], top)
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
  let retry = false;
  for (const [seq, fixing] of [...related.map((n) => [n, false] as const), ...fixes.map((n) => [n, true] as const)]) {
    try {
      const request: BugCommitRequest = { sha, subject, body: details, files, repo, path: top, fixes: fixing && close };
      const res = await fetch(`${hubUrl}/api/bugs/${seq}/commits`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-Token": agentToken() },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const error = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`;
        console.error(`agent-hub: not posted to bug #${seq}: ${error}`);
        retry ||= res.status >= 500 || res.status === 408 || res.status === 429;
        continue;
      }
      const answer = (await res.json()) as BugCommitResponse;
      const waits = fixing && !close ? " (closes it once on the main branch)" : "";
      done.push(answer.closed ? `closed bug #${seq}` : answer.posted ? `posted to bug #${seq}${waits}` : `already on bug #${seq}${waits}`);
    } catch (error) {
      console.error(`agent-hub: not posted to bug #${seq}: ${error instanceof Error ? error.message : String(error)}`);
      retry = true;
    }
  }
  return { done, retry };
}

/**
 * The post-commit hook: posts the last commit to the bugs it names; its FIXES= bugs close only in a repository with no
 * remote (bug-main closes them when the commit is on the main branch). Always 0: a hook must not fail the commit.
 */
export async function bugCommit(hubUrl: string, cwd = process.cwd()): Promise<number> {
  try {
    const top = git(["rev-parse", "--show-toplevel"], cwd).trim();
    const { done } = await postCommit(hubUrl, top, git(["rev-parse", "HEAD"], top).trim(), remotes(top).length === 0);
    if (done.length > 0) console.error(`agent-hub: ${done.join("; ")}`);
  } catch (error) {
    console.error(`agent-hub bug-commit: ${error instanceof Error ? error.message : String(error)}`);
  }
  return 0;
}

/**
 * The reference-transaction hook, once a ref update is committed (its lines "<old> <new> <ref>" on stdin; none when run
 * by hand): when the main branch's remote-tracking ref moved (git moves it only after the remote accepted a push, or on
 * a fetch), every commit it gained since the last value whose commits were all posted (Codex #33614: not git's old
 * value, which may be unspecified) is posted to the bugs it names and closes its FIXES= bugs, oldest first. A main
 * branch that was not there at install is read whole. When a post fails it can succeed later, the next move (or
 * `agent-hub bug-main` run by hand) reads from the same place again; the Hub keeps each commit's posts once.
 * Always 0: a hook must not fail a ref update.
 */
export async function bugMain(hubUrl: string, updates: string, cwd = process.cwd()): Promise<number> {
  try {
    const top = git(["rev-parse", "--show-toplevel"], cwd).trim();
    const ref = configured(top, MAIN_REF);
    if (!ref) {
      console.error("agent-hub bug-main: no main branch configured here: run agent-hub hooks install");
      return 0;
    }
    const given = updates
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([, , name]) => name === ref)
      .at(-1)?.[1];
    let now = given;
    if (!now) {
      try {
        now = git(["rev-parse", "--verify", "-q", ref], top).trim();
      } catch {
        return 0;
      }
    }
    if (NO_SHA.test(now)) return 0;
    const from = configured(top, REPORTED);
    const named = ["-E", "-i", "--grep=^[[:space:]]*(BUG|FIXES)[[:space:]]*="];
    const commits = git(["rev-list", "--reverse", ...named, now, ...(from ? [`^${from}`] : [])], top).split("\n").filter(Boolean);
    const done: string[] = [];
    let retry = false;
    for (const sha of commits) {
      const posted = await postCommit(hubUrl, top, sha, true);
      done.push(...posted.done);
      retry ||= posted.retry;
    }
    if (done.length > 0) console.error(`agent-hub: ${done.join("; ")}`);
    if (retry) console.error(`agent-hub: not all posted; tried again when ${ref.replace(/^refs\/remotes\//, "")} next moves, or now with: agent-hub bug-main --url ${hubUrl}`);
    else git(["config", REPORTED, now], top);
  } catch (error) {
    console.error(`agent-hub bug-main: ${error instanceof Error ? error.message : String(error)}`);
  }
  return 0;
}

const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/** The repository's hooks folder (core.hooksPath respected). */
function hooksDir(dir: string): string {
  return path.resolve(dir, git(["rev-parse", "--git-path", "hooks"], dir).trim());
}

/**
 * Puts the post-commit and reference-transaction hooks in the repository at `dir`, running this checkout's agent-hub
 * against `hubUrl`, and records which ref is the main branch (of `remote`, default origin) and where it is now. Hooks
 * that were there keep running, first; a reference-transaction hook of its own can still refuse an update.
 */
export function installHook(dir: string, hubUrl: string, remote?: string): { files: string[]; main?: string } {
  const top = git(["rev-parse", "--show-toplevel"], dir).trim();
  const main = mainRef(top, remote);
  if (main) {
    // Installed again on the same main branch: what is still to post stays so, read whole too if never posted (Codex
    // #33643: a first main whose posts failed).
    const kept = configured(top, MAIN_REF) === main;
    git(["config", MAIN_REF, main], top);
    let at = "";
    try {
      at = git(["rev-parse", "--verify", "-q", main], top).trim();
    } catch {
      // Not there yet: read whole when it comes.
    }
    if (kept) {
      // Left as it was.
    } else if (at) git(["config", REPORTED, at], top);
    else spawnSync("git", ["config", "--unset", REPORTED], { cwd: top });
  }
  const hooks = hooksDir(dir);
  mkdirSync(hooks, { recursive: true });
  const agentHub = [process.execPath, path.join(import.meta.dir, "bin.ts")].map(quote).join(" ");
  const url = quote(hubUrl);
  const files: string[] = [];
  for (const hook of HOOKS) {
    const file = path.join(hooks, hook);
    if (existsSync(file) && !readFileSync(file, "utf8").includes(MARK)) {
      if (existsSync(path.join(hooks, before(hook)))) throw new Error(`${file} is not agent-hub's and ${before(hook)} is taken: join them by hand`);
      renameSync(file, path.join(hooks, before(hook)));
    }
    const lines =
      hook === "post-commit"
        ? [`if [ -x "$here/${before(hook)}" ]; then "$here/${before(hook)}" "$@"; fi`, `${agentHub} bug-commit --url ${url} || true`]
        : [
            // Every ref update passes here: the hook that was here sees them all (and may refuse one); ours only a
            // committed move of the main branch's ref, and starts nothing for any other.
            "updates=$(cat)",
            `if [ -x "$here/${before(hook)}" ]; then printf '%s\\n' "$updates" | "$here/${before(hook)}" "$@" || exit $?; fi`,
            '[ "$1" = committed ] || exit 0',
            `main=$(git config --get ${MAIN_REF}) || exit 0`,
            'moved=$(printf \'%s\\n\' "$updates" | grep " $main$") || exit 0',
            `printf '%s\\n' "$moved" | ${agentHub} bug-main --url ${url} || true`,
          ];
    writeFileSync(
      file,
      ["#!/bin/sh", `${MARK}: posts commits with BUG= or FIXES= lines to those bugs (docs/bugs.md). Remove: agent-hub hooks uninstall`, 'here=$(dirname "$0")', ...lines, ""].join("\n")
    );
    chmodSync(file, 0o755);
    files.push(file);
  }
  return { files, ...(main ? { main } : {}) };
}

/** Takes the hooks out again, and puts back the ones they ran first. */
export function uninstallHook(dir: string): string[] {
  const hooks = hooksDir(dir);
  const removed: string[] = [];
  for (const hook of HOOKS) {
    const file = path.join(hooks, hook);
    if (!existsSync(file) || !readFileSync(file, "utf8").includes(MARK)) continue;
    rmSync(file);
    if (existsSync(path.join(hooks, before(hook)))) renameSync(path.join(hooks, before(hook)), file);
    removed.push(file);
  }
  return removed;
}
