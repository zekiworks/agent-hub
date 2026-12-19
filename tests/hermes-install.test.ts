// `agent-hub install hermes` (Ümit #34016): the plugin copied into Hermes's plugins folder and set with Hermes's own
// commands; a folder that is not the plugin is left alone; doctor's notes say what is still missing.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const BIN = path.join(import.meta.dir, "../packages/cli/src/bin.ts");
let root = "";
let env: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "hermes-install-"));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  // A stand-in for the hermes CLI: it records each call, one per line.
  writeFileSync(path.join(bin, "hermes"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${path.join(root, "calls")}"\n`);
  chmodSync(path.join(bin, "hermes"), 0o755);
  env = { ...process.env, HERMES_HOME: path.join(root, "home"), PATH: `${bin}:${process.env.PATH}`, AGENT_HUB_URL: undefined, AGENT_BUS_URL: undefined };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cli = (...args: string[]) => {
  const run = Bun.spawnSync([process.execPath, "run", BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
};
const calls = (): string[] => (existsSync(path.join(root, "calls")) ? readFileSync(path.join(root, "calls"), "utf8").trim().split("\n") : []);
const plugin = () => path.join(root, "home", "plugins", "message-bus");

test("install hermes copies the plugin and sets it with Hermes's commands; again it keeps the name it had", () => {
  const first = cli("install", "hermes", "--url", "https://hub.example.ts.net/", "--name", "helper", "--session-key", "agent:main:discord:dm:1");
  expect(first.code).toBe(0);
  expect(existsSync(path.join(plugin(), "__init__.py"))).toBe(true);
  expect(existsSync(path.join(plugin(), "live_view.py"))).toBe(true);
  // Only the plugin in Hermes's plugins folder: no copy left beside it for Hermes to find.
  expect(readdirSync(path.join(root, "home", "plugins"))).toEqual(["message-bus"]);
  expect(calls()).toEqual([
    "plugins enable message-bus",
    "config set plugins.entries.message-bus.allow_gateway_injection true",
    "config set plugins.entries.message-bus.settings.url https://hub.example.ts.net",
    "config set plugins.entries.message-bus.settings.name helper",
    "config set plugins.entries.message-bus.settings.session_key agent:main:discord:dm:1",
  ]);

  // As Hermes wrote it; a second install without --name or --url keeps both.
  writeFileSync(
    path.join(root, "home", "config.yaml"),
    "plugins:\n  enabled: [message-bus]\n  entries:\n    message-bus:\n      allow_gateway_injection: true\n      settings:\n        url: https://hub.example.ts.net\n        name: helper\n"
  );
  rmSync(path.join(root, "calls"));
  expect(cli("install", "hermes").code).toBe(0);
  expect(calls()).toContain("config set plugins.entries.message-bus.settings.name helper");
  expect(calls()).toContain("config set plugins.entries.message-bus.settings.url https://hub.example.ts.net");
  // No session_key yet: doctor says so, with the chats Hermes knows.
  mkdirSync(path.join(root, "home", "sessions"));
  writeFileSync(path.join(root, "home", "sessions", "sessions.json"), JSON.stringify({ "agent:main:telegram:dm:7": { session_id: "s1" } }));
  const doctor = cli("doctor", "--url", "http://127.0.0.1:1");
  expect(doctor.out).toContain(`hermes: ${plugin()} → https://hub.example.ts.net`);
  expect(doctor.out).toContain("session_key not set");
  expect(doctor.out).toContain("Hermes knows: agent:main:telegram:dm:7");
});

test("a plugins/message-bus that is not the Agent Hub plugin is not touched without --force, and uninstall leaves it", () => {
  for (const author of ["someone else", "other-agent-hub-fork", "agent-hub (github.com/zekiworks/agent-hub, packages/hermes-plugin) fork"]) {
    mkdirSync(plugin(), { recursive: true });
    writeFileSync(path.join(plugin(), "plugin.yaml"), `name: message-bus\nauthor: ${JSON.stringify(author)}\n`);
    writeFileSync(path.join(plugin(), "sentinel"), author);
    const refused = cli("install", "hermes");
    expect([author, refused.code]).toEqual([author, 1]);
    expect(refused.out).toContain("not the Agent Hub plugin");
    expect(cli("uninstall", "hermes").code).toBe(1);
    expect(readFileSync(path.join(plugin(), "sentinel"), "utf8")).toBe(author);
    expect(calls()).toEqual([]);
    rmSync(plugin(), { recursive: true });
  }
  // A copy made by hand from the repository before it was public is the plugin: replaced.
  mkdirSync(plugin(), { recursive: true });
  writeFileSync(path.join(plugin(), "plugin.yaml"), 'name: message-bus\nauthor: "message-bus (~/code/message-bus/packages/hermes-plugin)"\n');
  expect(cli("install", "hermes").code).toBe(0);
  expect(readFileSync(path.join(plugin(), "plugin.yaml"), "utf8")).toContain("github.com/zekiworks/agent-hub");
  rmSync(plugin(), { recursive: true });
  rmSync(path.join(root, "calls"));

  mkdirSync(plugin(), { recursive: true });
  writeFileSync(path.join(plugin(), "plugin.yaml"), "name: message-bus\nauthor: someone else\n");

  expect(cli("install", "hermes", "--force").code).toBe(0);
  expect(readdirSync(path.join(root, "home", "plugins"))).toEqual(["message-bus"]);
  expect(readFileSync(path.join(plugin(), "plugin.yaml"), "utf8")).toContain("agent-hub");
  expect(cli("uninstall", "hermes").code).toBe(0);
  expect(existsSync(plugin())).toBe(false);
  expect(calls().at(-1)).toBe("plugins disable message-bus");
});

test("install hermes without Hermes on PATH stops before writing anything", () => {
  env.PATH = path.dirname(process.execPath);
  const run = cli("install", "hermes");
  expect(run.code).toBe(1);
  expect(run.out).toContain("hermes is not on PATH");
  expect(existsSync(plugin())).toBe(false);
});

// Root writes through a read-only folder.
test.skipIf(process.getuid?.() === 0)("a plugins folder nothing can be written in: install fails at its copy, the plugin that was there stays, nothing is set", () => {
  expect(cli("install", "hermes", "--name", "helper").code).toBe(0);
  writeFileSync(path.join(plugin(), "sentinel"), "the plugin as it was");
  rmSync(path.join(root, "calls"));
  // Nothing can be written in the plugins folder: no copy can be made there (it fails before anything moves).
  chmodSync(path.join(root, "home", "plugins"), 0o555);
  try {
    expect(cli("install", "hermes").code).not.toBe(0);
  } finally {
    chmodSync(path.join(root, "home", "plugins"), 0o755);
  }
  expect(readFileSync(path.join(plugin(), "sentinel"), "utf8")).toBe("the plugin as it was");
  expect(readdirSync(path.join(root, "home", "plugins"))).toEqual(["message-bus"]);
  expect(calls()).toEqual([]);
});

// Needs a second filesystem: /dev/shm, where there is one (Linux) and it is not the temporary folder's.
const otherFs = existsSync("/dev/shm") && statSync("/dev/shm").dev !== statSync(tmpdir()).dev;
test.skipIf(!otherFs)("plugins/ on another filesystem: the plugin is replaced in place, nothing left beside it", () => {
  const elsewhere = mkdtempSync(path.join("/dev/shm", "hermes-plugins-"));
  try {
    mkdirSync(path.join(root, "home"), { recursive: true });
    symlinkSync(elsewhere, path.join(root, "home", "plugins"));
    expect(cli("install", "hermes", "--name", "helper").code).toBe(0);
    writeFileSync(path.join(plugin(), "sentinel"), "old copy");
    const again = cli("install", "hermes");
    expect(again.code).toBe(0);
    expect(existsSync(path.join(plugin(), "sentinel"))).toBe(false);
    expect(existsSync(path.join(plugin(), "__init__.py"))).toBe(true);
    expect(readdirSync(elsewhere)).toEqual(["message-bus"]);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
