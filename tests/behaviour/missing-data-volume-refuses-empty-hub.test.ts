// A Hub started the way an installed service starts it (`serve --data-dir DIR`, plus `--existing-data` where the CLI has
// it) refuses to start, and writes nothing, while its data volume is not mounted, and serves the existing Hub with the
// same command once it is.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Started = { url: string; stop: () => Promise<void> };
type Stopped = { code: number; output: string };

let serviceFlags: Promise<string[]> | undefined;

/** What an installed service adds to `serve --data-dir DIR`: `--existing-data` where this CLI's usage offers it. */
function serviceStartFlags(): Promise<string[]> {
  serviceFlags ??= (async () => {
    const help = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", "--help"], {
      cwd: repo,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const usage = (await new Response(help.stdout).text()) + (await new Response(help.stderr).text());
    await help.exited;
    return usage.includes("--existing-data") ? ["--existing-data"] : [];
  })();
  return serviceFlags;
}

/** Runs `agent-hub serve` on a free port; resolves once it listens (with a way to stop it) or once it has exited. */
async function serve(home: string, dataDir: string, ...extra: string[]): Promise<Started | Stopped> {
  const { AGENT_BUS_DATA_DIR: _d, AGENT_HUB_DATA_DIR: _h, BUS_HUMANS: _b, ...env } = process.env;
  const child = Bun.spawn(
    [process.execPath, "run", "packages/cli/src/bin.ts", "serve", "--host", "127.0.0.1", "--port", "0", "--humans", "carol", "--data-dir", dataDir, ...extra],
    { cwd: repo, env: { ...env, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    output += decoder.decode(value, { stream: true });
    const url = /listening on (http\S+)/.exec(output)?.[1];
    if (url) {
      void (async () => {
        while (!(await reader.read()).done);
      })(); // keep the pipe drained
      return {
        url,
        stop: async () => {
          child.kill("SIGTERM");
          await child.exited;
        },
      };
    }
  }
  const code = await child.exited;
  return { code, output: output + (await stderr) };
}

/** A Hub that has been used: created by a plain first `serve` in `dataDir`, then stopped. */
async function existingHub(home: string, dataDir: string): Promise<void> {
  const hub = await serve(home, dataDir);
  if (!("url" in hub)) throw new Error(`the first start failed (${hub.code}):\n${hub.output}`);
  await hub.stop();
}

/** The installed service's start must not come up on missing data, and must leave `untouched` as it found it. */
async function expectRefused(home: string, dataDir: string, untouched: string): Promise<void> {
  const before = existsSync(untouched) ? readdirSync(untouched, { recursive: true }) : null;
  const hub = await serve(home, dataDir, ...(await serviceStartFlags()));
  if ("url" in hub) {
    await hub.stop();
    throw new Error(`a Hub started on ${dataDir} while its data volume was not mounted`);
  }
  expect(hub.code).not.toBe(0);
  expect(existsSync(untouched) ? readdirSync(untouched, { recursive: true }) : null).toEqual(before);
}

/** The same start, with the volume mounted, serves the existing Hub. */
async function expectServed(home: string, dataDir: string): Promise<void> {
  const hub = await serve(home, dataDir, ...(await serviceStartFlags()));
  if (!("url" in hub)) throw new Error(`the existing Hub did not start (${hub.code}):\n${hub.output}`);
  try {
    expect((await fetch(hub.url)).ok).toBe(true);
  } finally {
    await hub.stop();
  }
}

function scratch(): { home: string; volume: string; mount: string } {
  const root = mkdtempSync(join(tmpdir(), "agent-hub-volume-"));
  roots.push(root);
  const home = join(root, "home");
  const volume = join(root, "volume"); // the data volume's contents, which `mount` shows once mounted
  mkdirSync(home);
  mkdirSync(volume);
  return { home, volume, mount: join(root, "mnt") };
}

test("an unmounted volume whose mount point is the data folder starts no empty Hub_case229", async () => {
  const { home, volume, mount } = scratch();
  await existingHub(home, volume);
  mkdirSync(mount); // the mount point, empty while the volume is not mounted

  await expectRefused(home, mount, mount);

  rmdirSync(mount);
  renameSync(volume, mount); // the volume is mounted
  await expectServed(home, mount);
}, 30_000);

test("a data folder on an unmounted volume with an empty mount point starts no empty Hub_case229", async () => {
  const { home, volume, mount } = scratch();
  await existingHub(home, join(volume, "hub"));
  mkdirSync(mount);

  await expectRefused(home, join(mount, "hub"), mount);

  rmdirSync(mount);
  renameSync(volume, mount);
  await expectServed(home, join(mount, "hub"));
}, 30_000);

test("a data folder on a volume whose mount point is gone starts no empty Hub_case229", async () => {
  const { home, volume, mount } = scratch();
  await existingHub(home, join(volume, "hub"));

  await expectRefused(home, join(mount, "hub"), mount);

  renameSync(volume, mount);
  await expectServed(home, join(mount, "hub"));
}, 30_000);
