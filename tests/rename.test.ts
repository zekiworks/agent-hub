// The rename from agent-bus to agent-hub (1.0.1, Ümit #18182) keeps what earlier installs and settings did working:
// the two command wrappers as a pair, loader files of both versions, both settings names, and the doctor's warning
// when a machine switched Hub folders.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { agentToken } from "../packages/client/src/connection";
import { installBusUrl, isOwnedFile, OWNED_MARK } from "../packages/client/src/install";
import { envBusUrl } from "../packages/client/src/runtime";
import { isScratchFolder } from "../packages/client/src/tool";
import { checkInstallerHub, hubFolderNote } from "../packages/cli/src/doctor";
import { harness } from "../packages/cli/src/harnesses";
import { startBus } from "./helpers";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mb-rename-test-"));
  spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const name of ["AGENT_HUB_URL", "AGENT_BUS_URL", "AGENT_HUB_JOIN_FROM_TMP", "AGENT_BUS_JOIN_FROM_TMP", "AGENT_HUB_HUMANS", "BUS_HUMANS"]) delete process.env[name];
});

const cli = harness("cli");
const foreign = "#!/bin/sh\necho someone else's\n";

for (const name of ["agent-hub", "agent-bus"]) {
  test(`a foreign ${name} stops the cli install before either wrapper is written`, async () => {
    writeFileSync(path.join(dir, name), foreign);
    await expect(cli.install({ dir })).rejects.toThrow("Nothing was changed");
    const other = name === "agent-hub" ? "agent-bus" : "agent-hub";
    expect(existsSync(path.join(dir, other))).toBe(false);
    expect(readFileSync(path.join(dir, name), "utf8")).toBe(foreign);
  });
}

test("the cli install writes both wrappers; uninstall removes the one it wrote and keeps a foreign one", async () => {
  await cli.install({ dir });
  for (const name of ["agent-hub", "agent-bus"]) expect(readFileSync(path.join(dir, name), "utf8")).toContain(OWNED_MARK);
  writeFileSync(path.join(dir, "agent-bus"), foreign);
  await cli.uninstall({ dir });
  expect(existsSync(path.join(dir, "agent-hub"))).toBe(false);
  expect(readFileSync(path.join(dir, "agent-bus"), "utf8")).toBe(foreign);
  await expect(cli.uninstall({ dir })).rejects.toThrow("not written by agent-hub");
});

/** Makes writing `file` fail at once: its lock and the lock's takeover guard were left by processes that are gone. */
function jamLock(file: string): void {
  const gone = "2147483646";
  writeFileSync(`${file}.agent-bus-lock`, gone);
  writeFileSync(`${file}.agent-bus-lock.takeover`, gone);
}

test("when the agent-bus wrapper cannot be written, our earlier agent-hub wrapper is put back byte for byte", async () => {
  const earlier = `#!/bin/sh\n# ${OWNED_MARK} cli: an earlier checkout\nexec true\n`;
  writeFileSync(path.join(dir, "agent-hub"), earlier);
  chmodSync(path.join(dir, "agent-hub"), 0o750); // exact, whatever umask another test left
  jamLock(path.join(dir, "agent-bus"));
  await expect(cli.install({ dir })).rejects.toThrow("was left by an agent-hub run");
  expect(readFileSync(path.join(dir, "agent-hub"), "utf8")).toBe(earlier);
  expect(statSync(path.join(dir, "agent-hub")).mode & 0o777).toBe(0o750);
  expect(existsSync(path.join(dir, "agent-bus"))).toBe(false);
});

test("with --force, a foreign agent-hub moved aside goes back when the agent-bus wrapper cannot be written", async () => {
  writeFileSync(path.join(dir, "agent-hub"), foreign);
  jamLock(path.join(dir, "agent-bus"));
  await expect(cli.install({ dir, force: true })).rejects.toThrow("was left by an agent-hub run");
  expect(readFileSync(path.join(dir, "agent-hub"), "utf8")).toBe(foreign);
  expect(readdirSync(dir).filter((name) => name.includes("before-agent-bus"))).toEqual([]);
  expect(existsSync(path.join(dir, "agent-bus"))).toBe(false);
});

test("a standalone install cli puts ~/.local/bin on PATH for new login shells, once", () => {
  const home = path.join(dir, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, ".bashrc"), "# mine\n");
  const env = { HOME: home, PATH: "/usr/bin:/bin" };
  const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
  const install = () => Bun.spawnSync([process.execPath, bin, "install", "cli"], { env });
  const first = install();
  expect(first.exitCode).toBe(0);
  expect(first.stdout.toString()).toContain("Added");
  expect(first.stdout.toString()).toContain("~/.profile, ~/.bashrc");
  const second = install();
  expect(second.exitCode).toBe(0);
  expect(second.stdout.toString()).toContain("is on PATH for new shells already");
  for (const name of [".profile", ".bashrc"]) {
    expect(readFileSync(path.join(home, name), "utf8").split("Added by the Agent Hub installer").length).toBe(2);
  }
  const login = Bun.spawnSync(["sh", "-lc", "command -v agent-hub && command -v agent-bus"], { env });
  expect(login.stdout.toString().trim().split("\n")).toEqual([path.join(home, ".local", "bin", "agent-hub"), path.join(home, ".local", "bin", "agent-bus")]);
  const uninstall = Bun.spawnSync([process.execPath, bin, "uninstall", "cli"], { env });
  expect(uninstall.exitCode).toBe(0);
  expect(uninstall.stdout.toString()).toContain(
    'Left the lines marked "# Added by the Agent Hub installer: ~/.local/bin (the agent-hub command) on PATH" in ~/.profile, ~/.bashrc'
  );
  expect(uninstall.stdout.toString()).toContain("(remove them if you no longer want ~/.local/bin on PATH)");
});

test("uninstall cli says nothing about PATH lines when no startup file holds them", () => {
  const home = path.join(dir, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, ".bashrc"), "# mine\n");
  const env = { HOME: home, PATH: `${path.join(home, ".local", "bin")}:/usr/bin:/bin` };
  const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
  expect(Bun.spawnSync([process.execPath, bin, "install", "cli"], { env }).exitCode).toBe(0);
  expect(existsSync(path.join(home, ".profile"))).toBe(false);
  const uninstall = Bun.spawnSync([process.execPath, bin, "uninstall", "cli"], { env });
  expect(uninstall.exitCode).toBe(0);
  expect(uninstall.stdout.toString()).toContain("Removed");
  expect(uninstall.stdout.toString()).not.toContain("Left the lines");
});

/** The URL each name has after the loader's settings lines run in a process with `env`. */
function loaderEnv(loader: string, env: Record<string, string>): { hub?: string; bus?: string } {
  const lines = readFileSync(loader, "utf8").split("\n").filter((line) => line.startsWith("process.env."));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^AGENT_(HUB|BUS)_URL$/.test(k)));
  const script = `${lines.join("\n")}\nconsole.log(JSON.stringify({ hub: process.env.AGENT_HUB_URL, bus: process.env.AGENT_BUS_URL }));`;
  const res = Bun.spawnSync([process.execPath, "-e", script], { env: { ...base, ...env } });
  expect(res.exitCode).toBe(0);
  return JSON.parse(res.stdout.toString());
}

test("an omp loader gives both names one URL: AGENT_HUB_URL, else AGENT_BUS_URL, else the installed one", async () => {
  const omp = harness("omp");
  await omp.install({ dir, url: "http://installed:7800/" });
  const loader = path.join(dir, "agent-bus.ts");
  expect(omp.status({ dir }).busUrl).toBe("http://installed:7800");
  expect(loaderEnv(loader, { AGENT_HUB_URL: "http://hub:1", AGENT_BUS_URL: "http://bus:2" })).toEqual({ hub: "http://hub:1", bus: "http://hub:1" });
  expect(loaderEnv(loader, { AGENT_BUS_URL: "http://bus:2" })).toEqual({ hub: "http://bus:2", bus: "http://bus:2" });
  expect(loaderEnv(loader, {})).toEqual({ hub: "http://installed:7800", bus: "http://installed:7800" });
  expect(loaderEnv(loader, { AGENT_HUB_URL: " ", AGENT_BUS_URL: "" })).toEqual({ hub: "http://installed:7800", bus: "http://installed:7800" });
  // A set AGENT_HUB_URL wins even when blank, as in the client (hubEnv): blank → the installed URL, not the older name's.
  expect(loaderEnv(loader, { AGENT_HUB_URL: "", AGENT_BUS_URL: "http://bus:2" })).toEqual({ hub: "http://installed:7800", bus: "http://installed:7800" });
});

test("a 1.0.0 loader's URL is still read, and installing again keeps it", async () => {
  const omp = harness("omp");
  const loader = path.join(dir, "agent-bus.ts");
  writeFileSync(loader, `// ${OWNED_MARK} omp: …\nconst entry = "/x/packages/omp-extension/src/index.ts";\nprocess.env.AGENT_BUS_URL ??= "http://old:7800";\n`);
  expect(omp.status({ dir }).busUrl).toBe("http://old:7800");
  await omp.install({ dir });
  expect(readFileSync(loader, "utf8")).toContain('process.env.AGENT_BUS_URL)?.trim() || "http://old:7800";');
  expect(omp.status({ dir }).busUrl).toBe("http://old:7800");
});

test("an empty AGENT_HUB_URL is no URL: installs fall back to the default", async () => {
  process.env.AGENT_HUB_URL = " ";
  expect(installBusUrl(path.join(dir, "none.json"))).toBe("http://127.0.0.1:7800");
  await harness("omp").install({ dir });
  expect(harness("omp").status({ dir }).busUrl).toBe("http://127.0.0.1:7800");
});

test("settings under their names before 1.0.1 still work alone", () => {
  process.env.AGENT_BUS_URL = "http://legacy:7800/";
  expect(envBusUrl()).toBe("http://legacy:7800");
  process.env.AGENT_HUB_URL = "http://new:7800";
  expect(envBusUrl()).toBe("http://new:7800");

  expect(isScratchFolder(tmpdir())).toBe(true);
  process.env.AGENT_BUS_JOIN_FROM_TMP = "1";
  expect(isScratchFolder(tmpdir())).toBe(false);

  const saved = { hub: process.env.AGENT_HUB_TOKEN_FILE, bus: process.env.AGENT_BUS_TOKEN_FILE };
  try {
    delete process.env.AGENT_HUB_TOKEN_FILE;
    process.env.AGENT_BUS_TOKEN_FILE = path.join(dir, "legacy-token");
    writeFileSync(process.env.AGENT_BUS_TOKEN_FILE, "legacy-token\n");
    expect(agentToken()).toBe("legacy-token");
  } finally {
    process.env.AGENT_HUB_TOKEN_FILE = saved.hub;
    process.env.AGENT_BUS_TOKEN_FILE = saved.bus;
  }
});

test("the Hub's humans: AGENT_HUB_HUMANS, else the older BUS_HUMANS", async () => {
  process.env.BUS_HUMANS = "bob";
  const legacy = startBus({ host: "127.0.0.1", port: 0, dataDir: path.join(dir, "legacy") });
  expect(() => legacy.signIn("bob")).not.toThrow();
  await legacy.stop();
  process.env.AGENT_HUB_HUMANS = "ann";
  const bus = startBus({ host: "127.0.0.1", port: 0, dataDir: path.join(dir, "new") });
  expect(() => bus.signIn("ann")).not.toThrow();
  expect(() => bus.signIn("bob")).toThrow("not a person on this Hub");
  await bus.stop();
});

test("doctor says which folder is used when both exist, and fails when this machine's token or data are in the unused one", () => {
  expect(hubFolderNote(dir)).toBeUndefined();
  mkdirSync(path.join(dir, ".agent-bus"));
  expect(hubFolderNote(dir)).toBeUndefined();
  mkdirSync(path.join(dir, ".agent-hub"));
  expect(hubFolderNote(dir)).toEqual({ bad: false, text: expect.stringContaining("Agent Hub uses ~/.agent-bus") });
  // A machine first set up with 1.0.1, then given a ~/.agent-bus (a 1.0.0 install during a rollback).
  writeFileSync(path.join(dir, ".agent-hub", "agent-token"), "t\n");
  expect(hubFolderNote(dir)).toEqual({ bad: true, text: expect.stringContaining("this machine's agent-token is in ~/.agent-hub") });
  // Its own token in ~/.agent-bus too: that is the one in use, nothing split.
  writeFileSync(path.join(dir, ".agent-bus", "agent-token"), "u\n");
  expect(hubFolderNote(dir)?.bad).toBe(false);
});

test("doctor with an agent token it cannot read reports it, keeps the rest of the report and fails", () => {
  const home = path.join(dir, "home");
  mkdirSync(home);
  const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
  const res = Bun.spawnSync([process.execPath, bin, "doctor"], { env: { HOME: home, PATH: "/usr/bin:/bin", AGENT_HUB_TOKEN_FILE: dir } });
  const out = res.stdout.toString();
  expect(res.exitCode).toBe(1);
  expect(out).toContain("Harnesses on");
  expect(out).toContain(`agent token ${dir} cannot be read (`);
  expect(out).toContain("No Hub URL known");
});

test("doctor on Linux says that Codex's background updates take its agent off the Hub, unless that server is off or not known", () => {
  const home = path.join(dir, "home");
  const manifest = path.join(home, ".agent-hub", "codex-marketplace", ".agents", "plugins");
  mkdirSync(manifest, { recursive: true });
  writeFileSync(path.join(manifest, "marketplace.json"), JSON.stringify({ name: "agent-bus" }));
  const tools = path.join(dir, "tools");
  mkdirSync(tools);
  const says = (features: string, codexHome?: string): string | undefined => {
    writeFileSync(path.join(tools, "codex"), `#!/bin/sh\n[ "$1" = plugin ] && echo message-bus && exit 0\n${features}\n`, { mode: 0o755 });
    const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
    const out = Bun.spawnSync([process.execPath, bin, "doctor"], { env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, ...(codexHome && { CODEX_HOME: codexHome }) } }).stdout.toString();
    expect(out).toContain("trust the plugin's hooks in Codex once");
    return /codex --no-daemon and set daemon_auto_start = false under \[features\] in (.*)/.exec(out)?.[1];
  };
  const linux = process.platform === "linux";
  const on = "echo 'daemon_auto_start    stable    true'";
  expect(says(on)).toBe(linux ? "~/.codex/config.toml" : undefined);
  // The file this Codex reads, not the one of another home (Codex #44690).
  expect(says(on, "/srv/codex")).toBe(linux ? "/srv/codex/config.toml" : undefined);
  expect(says("echo 'daemon_auto_start    stable    false'")).toBeUndefined();
  expect(says("echo daemon_auto_start; echo 'other    stable    true'")).toBeUndefined();
  // An older Codex, without that command, whatever it prints.
  expect(says(`${on} >&2; exit 2`)).toBeUndefined();
});

test("doctor right after a one-line install with no tool connected checks the installer's Hub, not 'no Hub URL known'", () => {
  const home = path.join(dir, "home");
  mkdirSync(path.join(home, ".local", "state", "agent-hub"), { recursive: true });
  writeFileSync(path.join(home, ".local", "state", "agent-hub", "hub-commit"), "abc1234\n");
  // This machine's token from an earlier Hub: the inferred Hub is checked without it (below, checkInstallerHub).
  mkdirSync(path.join(home, ".agent-hub"));
  writeFileSync(path.join(home, ".agent-hub", "agent-token"), "earlier-token\n", { mode: 0o600 });
  const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
  const res = Bun.spawnSync([process.execPath, bin, "doctor"], { env: { HOME: home, PATH: "/usr/bin:/bin" } });
  const out = res.stdout.toString();
  expect(out).toContain("Hub http://127.0.0.1:7800 (the one the installer started here): ");
  expect(out).not.toContain("No Hub URL known");
});

test("the installer's Hub, inferred from its state, passes doctor only on a Hub's own health answer, without the token", async () => {
  const seen: Array<string | null> = [];
  const listen = (answer: () => Response) =>
    Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req.headers.get("x-agent-token"));
        return answer();
      },
    });
  const check = async (answer: () => Response) => {
    const server = listen(answer);
    try {
      const url = `http://127.0.0.1:${server.port}`;
      return { url, ...(await checkInstallerHub(url)) };
    } finally {
      server.stop(true);
    }
  };
  // A Hub (Codex #37659: no token sent to an address only inferred from the installer's state).
  const hub = await check(() => Response.json({ ok: true, version: "2.0.0", uptimeMs: 1, lanUrls: [], instance: "x" }));
  expect(hub.failed).toBe(false);
  expect(hub.lines.join("\n")).toContain(`Hub ${hub.url} (the one the installer started here): answers`);
  // Anything else on the port (Codex #37662): a 404, a 503, a redirect, another service's JSON.
  for (const answer of [
    () => new Response("not found", { status: 404 }),
    () => Response.json({ ok: true, version: "2.0.0" }, { status: 503 }),
    () => new Response(null, { status: 302, headers: { Location: "https://example.com/api/health" } }),
    () => Response.json({ status: "up" }),
  ]) {
    const other = await check(answer);
    expect(other.failed).toBe(true);
    expect(other.lines.join("\n")).toContain(`Hub ${other.url} (the one the installer started here): `);
  }
  expect(seen.every((token) => token === null)).toBe(true);
  // A leftover state folder with nothing on the port any more.
  const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
  const gone = `http://127.0.0.1:${closed.port}`;
  closed.stop(true);
  const report = await checkInstallerHub(gone);
  expect(report.failed).toBe(true);
  expect(report.lines.join("\n")).toContain(`Hub ${gone} (the one the installer started here): unreachable`);
});

test("a startup file that cannot be written does not stop install cli: the others get the line, and it says how to run it", () => {
  const home = path.join(dir, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, ".bashrc"), "# mine\n");
  chmodSync(path.join(home, ".bashrc"), 0o444);
  const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
  const res = Bun.spawnSync([process.execPath, bin, "install", "cli"], { env: { HOME: home, PATH: "/usr/bin:/bin" } });
  const out = res.stdout.toString();
  expect(res.exitCode).toBe(0);
  expect(out).toContain("Added");
  expect(out).toContain("Could not add it in ~/.bashrc (");
  expect(out).toContain(`run it as ${path.join(home, ".local", "bin", "agent-hub")} there`);
  expect(readFileSync(path.join(home, ".profile"), "utf8")).toContain("Added by the Agent Hub installer");
  expect(readFileSync(path.join(home, ".bashrc"), "utf8")).toBe("# mine\n");
});

test("install cli counts ~/.local/bin/ on PATH with a trailing slash as on PATH", () => {
  const home = path.join(dir, "home");
  mkdirSync(home);
  const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
  const env = { HOME: home, PATH: `${path.join(home, ".local", "bin")}/:/usr/bin:/bin` };
  const res = Bun.spawnSync([process.execPath, bin, "install", "cli"], { env });
  expect(res.exitCode).toBe(0);
  expect(res.stdout.toString()).not.toContain("PATH");
  expect(existsSync(path.join(home, ".profile"))).toBe(false);
});

test("uninstall cli waits for the pair's lock: with it held, nothing is removed", async () => {
  await cli.install({ dir });
  jamLock(path.join(dir, ".agent-hub-cli"));
  await expect(cli.uninstall({ dir })).rejects.toThrow("was left by an agent-hub run");
  expect(existsSync(path.join(dir, "agent-hub"))).toBe(true);
  expect(existsSync(path.join(dir, "agent-bus"))).toBe(true);
});

test("status names the earlier name alone only when that agent-bus is ours", async () => {
  writeFileSync(path.join(dir, "agent-bus"), foreign);
  expect(cli.status({ dir }).notes).toEqual(["agent-bus not written by agent-hub install cli"]);
  writeFileSync(path.join(dir, "agent-bus"), `#!/bin/sh\n# ${OWNED_MARK} cli: earlier\n`);
  expect(cli.status({ dir }).notes).toEqual(["only its earlier name, agent-bus: run agent-bus install cli to add agent-hub"]);
});

test("isOwnedFile reads only the first 512 bytes, and a header with a NUL byte is not ours", () => {
  const file = path.join(dir, "f");
  writeFileSync(file, `#!/bin/sh\n# ${OWNED_MARK} cli\n${"x".repeat(100_000)}`);
  expect(isOwnedFile(file)).toBe(true);
  writeFileSync(file, Buffer.concat([Buffer.from(`# ${OWNED_MARK} cli\n`), Buffer.from([0, 1, 2])]));
  expect(isOwnedFile(file)).toBe(false);
  writeFileSync(file, `#!/bin/sh\n${"x".repeat(600)}\n# ${OWNED_MARK}\n`);
  expect(isOwnedFile(file)).toBe(false);
});

test("install claude moves a marketplace registered at the earlier Hub folder to the new one, keeping its Hub URL", async () => {
  const stub = path.join(dir, "stub");
  const old = path.join(dir, "old-marketplace");
  const target = path.join(dir, "new-marketplace");
  const log = path.join(dir, "claude.log");
  mkdirSync(stub);
  mkdirSync(path.join(old, "message-bus"), { recursive: true });
  writeFileSync(path.join(old, "message-bus", "config.json"), JSON.stringify({ busUrl: "http://old-hub:7800" }));
  const list = JSON.stringify([{ name: "agent-bus", source: "directory", path: old, installLocation: old }]);
  writeFileSync(
    path.join(stub, "claude"),
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\n[ "$*" = "plugin marketplace list --json" ] && printf '%s\\n' '${list}'\nexit 0\n`
  );
  chmodSync(path.join(stub, "claude"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${stub}:${savedPath}`;
  try {
    await harness("claude").install({ dir: target });
  } finally {
    process.env.PATH = savedPath;
  }
  const calls = readFileSync(log, "utf8").trim().split("\n");
  expect(calls).toContain("plugin marketplace remove agent-bus");
  expect(calls).toContain(`plugin marketplace add ${target}`);
  expect(calls).not.toContain("plugin marketplace update agent-bus");
  expect(JSON.parse(readFileSync(path.join(target, "message-bus", "config.json"), "utf8")).busUrl).toBe("http://old-hub:7800");
}, 60_000);

test("install codex keeps the Hub URL of the marketplace Codex has registered elsewhere; --url still wins", async () => {
  const stub = path.join(dir, "stub");
  const old = path.join(dir, "old-marketplace");
  const log = path.join(dir, "codex.log");
  mkdirSync(stub);
  mkdirSync(path.join(old, "plugins", "message-bus"), { recursive: true });
  writeFileSync(path.join(old, "plugins", "message-bus", "config.json"), JSON.stringify({ busUrl: "http://old-hub:7800" }));
  const list = JSON.stringify({ marketplaces: [{ name: "agent-bus", root: old, marketplaceSource: { sourceType: "local", source: old } }] });
  writeFileSync(
    path.join(stub, "codex"),
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\n[ "$*" = "plugin marketplace list --json" ] && printf '%s\\n' '${list}'\nexit 0\n`
  );
  chmodSync(path.join(stub, "codex"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${stub}:${savedPath}`;
  const config = (target: string) => JSON.parse(readFileSync(path.join(target, "plugins", "message-bus", "config.json"), "utf8")).busUrl;
  try {
    const target = path.join(dir, "new-marketplace");
    await harness("codex").install({ dir: target });
    expect(config(target)).toBe("http://old-hub:7800");
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toContain("plugin marketplace remove agent-bus");
    expect(calls).toContain(`plugin marketplace add ${target}`);
    const explicit = path.join(dir, "explicit-marketplace");
    await harness("codex").install({ dir: explicit, url: "http://chosen:7800" });
    expect(config(explicit)).toBe("http://chosen:7800");
  } finally {
    process.env.PATH = savedPath;
  }
}, 60_000);
