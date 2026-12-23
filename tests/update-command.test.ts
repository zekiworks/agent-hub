// `agent-hub update` (Can #39267): the whole command, as a person or an agent runs it, against a stand-in for GitHub's
// releases and an installer that only notes how it was run. The real installer's --update: tests/installer-flow.test.ts;
// a whole update of a real Hub: tests/smoke/install-sh.sh.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { releaseServer } from "./support/release-server";

const REPO = path.join(import.meta.dir, "..");
/** The command with the stand-in as its source of releases. */
const FROM = path.join(REPO, "tests/support/update-from.ts");
let root = "";
let latest = "v1.4.0";
let server: ReturnType<typeof releaseServer>;
let releases = "";

beforeAll(() => {
  releases = mkdtempSync(path.join(tmpdir(), "update-releases-"));
  server = releaseServer(releases, () => latest);
});
afterAll(async () => {
  await server.stop(true);
  rmSync(releases, { recursive: true, force: true });
});

/** Publishes `tag`; its installer, which installs `pin`, notes its arguments and what it was given, then exits with `code`. */
function publish(tag: string, code = 0, sum?: string, pin = tag): void {
  // With a byte that is not UTF-8: what runs is what was published, byte for byte.
  const script = Buffer.from(`#!/bin/sh\n# \xff\nREF_DEFAULT="${pin}"\nprintf '%s\\n' "$*" "\${AGENT_HUB_REF-unset} \${AGENT_HUB_NAME-unset} \${AGENT_HUB_DIR-unset} \${AGENT_HUB_REPO-unset}" >"$HOME/ran"\necho "installer of ${tag}"\nexit ${code}\n`, "latin1");
  mkdirSync(path.join(releases, tag), { recursive: true });
  writeFileSync(path.join(releases, tag, "install.sh"), script);
  writeFileSync(path.join(releases, tag, "SHA256SUMS"), `${sum ?? new Bun.CryptoHasher("sha256").update(script).digest("hex")}  install.sh\n`);
  writeFileSync(path.join(releases, tag, "notes.md"), "# Notes\n\n## New\n\n- **Copy any file.** Every video too.\n- **Mail:** agents can mail you.\n\n## Fixed\n\n- **Not this one.** Fixed.\n");
}

const at = (file: string): string => path.join(root, file);
const ran = (): string[] | undefined => (existsSync(at("ran")) ? readFileSync(at("ran"), "utf8").trim().split("\n") : undefined);

beforeEach(() => {
  latest = "v1.4.0";
  publish("v1.4.0");
  root = mkdtempSync(path.join(tmpdir(), "update-home-"));
  mkdirSync(at("hub"));
  writeFileSync(at("hub/package.json"), JSON.stringify({ version: "1.3.0" }));
  mkdirSync(at(".local/state/agent-hub"), { recursive: true });
  writeFileSync(at(".local/state/agent-hub/checkout"), `${at("hub")}\n`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const env = (): Record<string, string> => ({
  PATH: process.env.PATH!,
  HOME: root,
  TERM: "xterm",
  // The caller's own, which are not this Hub's.
  AGENT_HUB_REF: "main",
  AGENT_HUB_NAME: "someone",
  AGENT_HUB_DIR: "/elsewhere",
  AGENT_HUB_REPO: "https://example.com/other.git",
  // Once a way to other releases (#39299): nothing in the environment may be one.
  AGENT_HUB_RELEASES: "http://127.0.0.1:1",
});

async function bun(...command: string[]): Promise<{ code: number; out: string }> {
  const run = Bun.spawn([process.execPath, ...command], { cwd: root, env: env(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out: out + err };
}
const update = (...args: string[]): Promise<{ code: number; out: string }> => bun(FROM, server.url.origin, "the-repo", ...args);

/** The same at a terminal, where `keys` are typed at the question. */
async function atTerminal(keys: string): Promise<{ code: number; out: string }> {
  let out = "";
  let typed = false;
  const run = Bun.spawn([process.execPath, FROM, server.url.origin, "the-repo"], {
    env: env(),
    terminal: {
      cols: 200,
      rows: 50,
      data(terminal, data) {
        out += new TextDecoder().decode(data);
        if (typed || !out.includes("Update now? [Y/n]")) return;
        typed = true;
        terminal.write(keys);
      },
    },
  });
  const code = await run.exited;
  run.terminal?.close();
  return { code, out };
}

test("--check says what the newest release is and what it brings, and changes nothing", async () => {
  const { code, out } = await update("--check");
  expect(code).toBe(0);
  expect(out).toContain("Agent Hub 1.3.0 → 1.4.0");
  expect(out).toContain("  - Copy any file\n  - Mail\n");
  expect(out).not.toContain("Not this one");
  expect(out).toContain("https://github.com/zekiworks/agent-hub/releases/tag/v1.4.0");
  expect(ran()).toBeUndefined();
});

test("--yes runs that release's installer with --update alone, without the caller's installer settings, and passes on how it ended", async () => {
  const done = await update("--yes");
  expect(done.code).toBe(0);
  expect(done.out).toContain("installer of v1.4.0");
  expect(ran()).toEqual(["--update", "unset unset unset the-repo"]);
  publish("v1.4.0", 3);
  const failed = await update("--yes");
  expect(failed.code).toBe(3);
  // How to go on without this command, should it not start.
  expect(failed.out).toContain(`curl -fsSL ${server.url.origin}/raw/v1.4.0/install.sh | sh -s -- --update`);
});

test("at a terminal it asks once: Enter updates, n and Ctrl-D do not", async () => {
  const no = await atTerminal("n\r");
  expect(no.code).toBe(1);
  expect(no.out).toContain("Nothing was changed.");
  const end = await atTerminal("\x04");
  expect(end.code).toBe(1);
  expect(ran()).toBeUndefined();
  expect((await atTerminal("\r")).code).toBe(0);
  expect(ran()?.[0]).toBe("--update");
});

test("without a terminal and without --yes nothing is changed, and it says how to", async () => {
  const { code, out } = await update();
  expect(code).toBe(1);
  expect(out).toContain("agent-hub update --yes");
  expect(ran()).toBeUndefined();
});

test("an installer that is not the published one is not run", async () => {
  publish("v1.4.0", 0, "0".repeat(64));
  const { code, out } = await update("--yes");
  expect(code).toBe(1);
  expect(out).toContain("is not the one published with it");
  // Published as this release, checksum and all, but it would install another one.
  publish("v1.4.0", 0, undefined, "v1.3.9");
  const other = await update("--yes");
  expect(other.code).toBe(1);
  expect(other.out).toContain("the installer of v1.4.0 installs v1.3.9, not v1.4.0");
  expect(ran()).toBeUndefined();
});

test("nothing to do on the newest release or a later one; an update that did not finish goes on", async () => {
  latest = "v1.3.0";
  publish("v1.3.0");
  const same = await update("--yes");
  expect(same).toEqual({ code: 0, out: "Agent Hub 1.3.0 is the newest version. Nothing to update.\n" });
  latest = "v1.2.9";
  expect((await update("--yes")).out).toContain("newer than the newest release (1.2.9)");
  expect(ran()).toBeUndefined();
  latest = "v1.3.0";
  writeFileSync(at(".local/state/agent-hub/upgrade-recovery"), "x\n");
  expect((await update("--yes")).out).toContain("An earlier update of this Hub did not finish.");
  expect(ran()?.[0]).toBe("--update");
  // The Hub is updated, the coding tools are not yet: said so, without a word of a backup or a restart.
  rmSync(at("ran"));
  rmSync(at(".local/state/agent-hub/upgrade-recovery"));
  writeFileSync(at(".local/state/agent-hub/update-unfinished"), "x\n");
  const tools = await update("--yes");
  expect(tools.out).toContain("the update did not finish with the coding tools. This finishes them.");
  expect(tools.out).not.toContain("backed up");
  expect(ran()?.[0]).toBe("--update");
});

test("--to takes a newer release by its version, never an older one", async () => {
  publish("v1.3.5");
  expect((await update("--yes", "--to", "1.3.5")).out).toContain("installer of v1.3.5");
  rmSync(at("ran"));
  const older = await update("--yes", "--to", "v1.2.3");
  expect(older.code).toBe(1);
  expect(older.out).toContain("v1.2.3 is older than this Hub's version (1.3.0)");
  expect((await update("--yes", "--to", "main")).code).toBe(1);
  expect(ran()).toBeUndefined();
});

test("a computer without a Hub of the installer's, and releases that cannot be reached, end with the reason", async () => {
  rmSync(at(".local/state"), { recursive: true });
  const none = await update("--yes");
  expect(none.code).toBe(1);
  expect(none.out).toContain("the installer set up no Hub on this computer");
  mkdirSync(at(".local/state/agent-hub"), { recursive: true });
  writeFileSync(at(".local/state/agent-hub/checkout"), `${at("hub")}\n`);
  latest = "nowhere";
  const lost = await update("--yes");
  expect(lost.code).toBe(1);
  expect(lost.out).toContain("did not lead to a release");
  expect(ran()).toBeUndefined();
});

test("an update that stopped halfway through the files, before the packages were installed, goes on", async () => {
  // Only the command's own files, no node_modules anywhere above, and a package.json cut short.
  for (const file of ["packages/cli/src/bin.ts", "packages/cli/src/update.ts", "packages/server/src/release.ts", "tests/support/update-from.ts"]) {
    mkdirSync(path.dirname(at(`hub/${file}`)), { recursive: true });
    copyFileSync(path.join(REPO, file), at(`hub/${file}`));
  }
  writeFileSync(at("hub/package.json"), '{ "version": "1.4');
  // The command itself, as typed: it gets as far as its options.
  expect(await bun(at("hub/packages/cli/src/bin.ts"), "update", "--to", "main")).toEqual({ code: 1, out: "agent-hub update: --to needs a release, for example --to v1.2.3\n" });
  const from = [at("hub/tests/support/update-from.ts"), server.url.origin, "the-repo", "--yes"];
  expect((await bun(...from)).out).toContain("which has no Agent Hub in it");
  writeFileSync(at(".local/state/agent-hub/upgrade-recovery"), "x\n");
  const done = await bun(...from);
  expect(done.code, done.out).toBe(0);
  expect(done.out).toContain("An earlier update of this Hub did not finish. This one goes on from it, to Agent Hub 1.4.0.");
  expect(ran()?.[0]).toBe("--update");
});
