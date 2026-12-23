// `agent-hub update` (Can #39267): this computer's Hub on the newest release, with one question. The work is the new
// release's own installer (install.sh --update), which backs up the data, stops, updates and starts the Hub, checks that
// it answers, updates the connected coding tools, and says how to go back when it fails. It takes what the Hub runs with
// from the installer's saved state, so nothing is asked again. A Hub the installer did not set up is left alone.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { isReleaseTag, newestRelease, releaseHighlights, releaseInstaller, releasePage, RELEASES_SITE } from "../../server/src/release";

const BY_HAND = `${RELEASES_SITE}/blob/main/docs/operations.md#upgrade`;
const GO_BACK = `${RELEASES_SITE}/blob/main/docs/operations.md#rollback`;
/** How many of a release's new things are named; the rest is on its page. */
const HIGHLIGHTS = 6;
/** What would change the run from outside: the Hub's own saved settings decide. */
const INSTALLER_ENV = ["AGENT_HUB_NAME", "AGENT_HUB_TOOLS", "AGENT_HUB_LIVE", "AGENT_HUB_DIR", "AGENT_HUB_REF", "AGENT_HUB_NO_SIGNIN_LINK"];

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
async function install(installer: string): Promise<number> {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-hub-update-"));
  const ignore = (): void => undefined;
  process.on("SIGINT", ignore);
  try {
    const file = path.join(dir, "install.sh");
    writeFileSync(file, installer);
    const env = { ...process.env };
    for (const name of INSTALLER_ENV) delete env[name];
    const run = Bun.spawn(["sh", file, "--update"], { cwd: homedir(), env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    await run.exited;
    return run.exitCode ?? 128 + (run.signalCode ? constants.signals[run.signalCode as NodeJS.Signals] : 0);
  } finally {
    process.off("SIGINT", ignore);
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runUpdate(args: string[]): Promise<number> {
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
  const manifest = path.join(checkout, "package.json");
  if (!existsSync(manifest)) throw new Error(`this computer's Hub runs from ${checkout}, which is not there (moved, or a disk not mounted?). Nothing was changed.`);
  const current = (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
  // An update that did not finish may have left the new version there: the installer goes on from it.
  const unfinished = existsSync(path.join(state, "upgrade-recovery"));

  const tag = to ?? (await newestRelease());
  const version = tag.slice(1);
  const order = Bun.semver.order(version, current);
  if (order < 0 && to) throw new Error(`${to} is older than this Hub's version (${current}). Going back needs a backup from before the update: ${GO_BACK}`);
  if (order < 0) {
    console.log(`This Hub runs Agent Hub ${current}, which is newer than the newest release (${version}). Nothing to update.`);
    return 0;
  }
  if (order === 0 && !unfinished) {
    console.log(to ? `This Hub already runs Agent Hub ${current}.` : `Agent Hub ${current} is the newest version. Nothing to update.`);
    return 0;
  }

  console.log(unfinished ? `An earlier update of this Hub did not finish. This one goes on from it, to Agent Hub ${version}.` : `Agent Hub ${current} → ${version}`);
  // The list is a courtesy: without it, the page still says it all.
  const news = await releaseHighlights(tag).catch(() => []);
  for (const item of news.slice(0, HIGHLIGHTS)) console.log(`  - ${item}`);
  console.log(`What changed: ${releasePage(tag)}`);
  if (check) {
    console.log("To update: agent-hub update");
    return 0;
  }
  console.log("The Hub's data is backed up first. Then the Hub restarts, and agents reconnect by themselves.");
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
  return install(await releaseInstaller(tag));
}
