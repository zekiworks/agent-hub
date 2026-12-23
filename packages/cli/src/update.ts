// `agent-hub update` (Can #39267): this computer's Hub on the newest release, with one question. The work is the new
// release's own installer (install.sh --update), which backs up the data, stops, updates and starts the Hub, checks that
// it answers, updates the connected coding tools, and says how to go back when it fails. It takes what the Hub runs with
// from the installer's saved state, so nothing is asked again. A Hub the installer did not set up is left alone.
// bin.ts loads this file without the rest of the command, and it imports no package: after an update that stopped before
// its `bun install` was done, it is what goes on.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { GITHUB, isReleaseTag, newestRelease, releaseHighlights, releaseInstaller, releasePage, type ReleaseSource } from "../../server/src/release";

const BY_HAND = `${GITHUB.site}/blob/stable/docs/operations.md#upgrade`;
const GO_BACK = `${GITHUB.site}/blob/stable/docs/operations.md#rollback`;
/** How many of a release's new things are named; the rest is on its page. */
const HIGHLIGHTS = 6;
/** What would change the run from outside: the Hub's own saved settings decide. */
const INSTALLER_ENV = ["AGENT_HUB_NAME", "AGENT_HUB_TOOLS", "AGENT_HUB_LIVE", "AGENT_HUB_DIR", "AGENT_HUB_REPO", "AGENT_HUB_REF", "AGENT_HUB_NO_SIGNIN_LINK"];

/** The answer typed on the terminal; undefined at the end of input or Ctrl-C. */
function ask(question: string): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  lines.question(question, (answer) => {
    resolve(answer.trim().toLowerCase());
    lines.close();
  });
  lines.once("close", () => resolve(undefined));
  return promise;
}

/** Runs `installer` on this terminal; its exit code. Ctrl-C is the installer's to handle: it says how to go on. */
async function install(installer: Uint8Array, repo: string | undefined): Promise<number> {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-hub-update-"));
  const ignore = (): void => undefined;
  process.on("SIGINT", ignore);
  try {
    const file = path.join(dir, "install.sh");
    writeFileSync(file, installer);
    const env = { ...process.env };
    for (const name of INSTALLER_ENV) delete env[name];
    if (repo) env.AGENT_HUB_REPO = repo;
    const run = Bun.spawn(["sh", file, "--update"], { cwd: homedir(), env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    await run.exited;
    return run.exitCode ?? 128 + (run.signalCode ? constants.signals[run.signalCode as NodeJS.Signals] : 0);
  } finally {
    process.off("SIGINT", ignore);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The version of the checkout, undefined when its package.json is missing or cut short. */
function versionAt(checkout: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(checkout, "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return undefined;
  }
}

async function update(args: string[], source: ReleaseSource): Promise<number> {
  let check = false;
  let yes = false;
  let to: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--check") check = true;
    else if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg === "--to") {
      to = args[++i] ?? "";
      if (/^\d/.test(to)) to = `v${to}`;
      if (!isReleaseTag(to)) throw new Error("--to needs a release, for example --to v1.2.3");
    } else throw new Error(`unknown option ${arg} (use --check, --yes or --to VERSION)`);
  }

  // The state install.sh keeps: which checkout this computer's Hub runs from.
  const state = path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "agent-hub");
  const saved = path.join(state, "checkout");
  const checkout = existsSync(saved) ? readFileSync(saved, "utf8").trim() : "";
  if (!checkout) {
    throw new Error(`the installer set up no Hub on this computer. A Hub started another way, or a computer that only joins a Hub elsewhere, is updated by hand: ${BY_HAND}`);
  }
  // What the installer leaves while an update is not done: the first until the Hub answers on the new release (the
  // checkout may hold the new version already, or half of it), the second until the coding tools are updated too.
  const unfinished = existsSync(path.join(state, "upgrade-recovery"));
  const toolsLeft = existsSync(path.join(state, "update-unfinished"));
  const current = versionAt(checkout);
  if (!current && !unfinished) throw new Error(`this computer's Hub runs from ${checkout}, which has no Agent Hub in it (moved, or a disk not mounted?). Nothing was changed.`);

  const tag = to ?? (await newestRelease(source));
  const version = tag.slice(1);
  const order = current ? Bun.semver.order(version, current) : 1;
  if (order < 0 && to) throw new Error(`${to} is older than this Hub's version (${current}). Going back needs a backup from before the update: ${GO_BACK}`);
  if (order < 0) {
    console.log(`This Hub runs Agent Hub ${current}, which is newer than the newest release (${version}). Nothing to update.`);
    return 0;
  }
  if (order === 0 && !unfinished && !toolsLeft) {
    console.log(to ? `This Hub already runs Agent Hub ${current}.` : `Agent Hub ${current} is the newest version. Nothing to update.`);
    return 0;
  }

  const onlyTools = order === 0 && !unfinished;
  if (unfinished) console.log(`An earlier update of this Hub did not finish. This one goes on from it, to Agent Hub ${version}.`);
  else if (onlyTools) console.log(`This Hub runs Agent Hub ${version}, but the update did not finish with the coding tools. This finishes them.`);
  else console.log(`Agent Hub ${current} → ${version}`);
  // The list is a courtesy: without it, the page still says it all.
  const news = await releaseHighlights(source, tag).catch(() => []);
  for (const item of news.slice(0, HIGHLIGHTS)) console.log(`  - ${item}`);
  console.log(`What changed: ${releasePage(tag)}`);
  if (check) {
    console.log("To update: agent-hub update");
    return 0;
  }
  if (!onlyTools) console.log("The Hub's data is backed up first. Then the Hub restarts, and agents reconnect by themselves.");
  if (!yes) {
    if (!process.stdin.isTTY) {
      console.log("Nothing was changed. To update without a question: agent-hub update --yes");
      return 1;
    }
    const answer = await ask("Update now? [Y/n] ");
    if (answer === undefined || !["", "y", "yes"].includes(answer)) {
      console.log("Nothing was changed.");
      return 1;
    }
  }
  const code = await install(await releaseInstaller(source, tag), source.repo);
  if (code !== 0) {
    console.error(`\nThe update is not done; the reason is above. To go on: agent-hub update\nIf that command does not start:\n  curl -fsSL ${source.raw}/${tag}/install.sh | sh -s -- --update`);
  }
  return code;
}

/** `agent-hub update ARGS`; its exit code. */
export async function runUpdate(args: string[], source: ReleaseSource = GITHUB): Promise<number> {
  try {
    return await update(args, source);
  } catch (error) {
    console.error(`agent-hub update: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
