// Unusable Qwen settings stop an install before anything is built, doctor reports them and carries on, and uninstall
// leaves no empty servers object the person never had.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const homes: string[] = [];
const closedUrl = "http://127.0.0.1:9";

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Json = Record<string, unknown>;

function homeWithSettings(text: string): { home: string; settings: string } {
  const home = mkdtempSync(join(tmpdir(), "qwen-bad-settings-"));
  homes.push(home);
  mkdirSync(join(home, ".qwen"));
  const settings = join(home, ".qwen", "settings.json");
  writeFileSync(settings, text);
  return { home, settings };
}

async function cli(home: string, ...args: string[]): Promise<{ code: number; out: string }> {
  const { XDG_CONFIG_HOME: _x, GROK_HOME: _g, ...env } = process.env;
  const child = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out: stdout + stderr };
}

const install = (home: string) => cli(home, "install", "qwen", "--url", closedUrl);

async function mustInstall(home: string): Promise<void> {
  const r = await install(home);
  if (r.code !== 0) throw new Error(`install exited ${r.code}:\n${r.out}`);
}

const readJson = (file: string): Json => JSON.parse(readFileSync(file, "utf8")) as Json;

for (const [label, text] of [
  ["invalid JSON", `{ "theme": "dark", }\n`],
  ["a hand-written agent-hub server", `{ "mcpServers": { "agent-hub": { "command": "mine" } } }\n`],
] as const) {
  test(`install over ${label} in Qwen settings changes and builds nothing_case228`, async () => {
    const { home, settings } = homeWithSettings(text);
    const r = await install(home);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(settings);
    expect(readFileSync(settings, "utf8")).toBe(text);
    // The data folder was renamed from ~/.agent-bus to ~/.agent-hub; neither may gain an adapters folder.
    for (const data of [".agent-bus", ".agent-hub"]) expect(existsSync(join(home, data, "adapters"))).toBe(false);

    writeFileSync(settings, `{ "theme": "dark" }\n`);
    expect((await install(home)).code).toBe(0);
  }, 60_000);
}

test(`doctor reports broken Qwen settings and still checks the rest_case228`, async () => {
  const { home, settings } = homeWithSettings(`{ "theme": "dark" }\n`);
  await mustInstall(home);
  writeFileSync(settings, `{ "theme": "dark", oops }\n`);
  const { out } = await cli(home, "doctor", "--url", closedUrl);
  expect(out).toContain("qwen:");
  expect(out).toContain(settings);
  expect(out).toContain("grok:");
  expect(out).toContain("cli:");
  expect(out).not.toContain("MCP entry missing");
  expect(out).not.toContain("Inbox hook missing");
}, 60_000);

const firstHook = { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo first" }] }] };
for (const before of [
  { theme: "dark" },
  { theme: "dark", mcpServers: {} },
  { mcpServers: { other: { command: "x" } } },
  { hooks: firstHook },
] as Json[]) {
  test(`uninstall after an edit restores ${JSON.stringify(before)} plus the edit_case228`, async () => {
    const { home, settings } = homeWithSettings(`${JSON.stringify(before, null, 2)}\n`);
    await mustInstall(home);
    writeFileSync(settings, JSON.stringify({ ...readJson(settings), editor: "vim" }, null, 2));
    const u = await cli(home, "uninstall", "qwen");
    expect(u.code).toBe(0);
    expect(readJson(settings)).toEqual({ ...before, editor: "vim" });
  }, 60_000);
}

for (const reinstall of [false, true]) {
  test(`uninstall leaves no servers object when only Agent Hub's hook remains${reinstall ? " after a reinstall" : ""}_case228`, async () => {
    const { home, settings } = homeWithSettings(`{ "theme": "dark" }\n`);
    await mustInstall(home);
    writeFileSync(settings, JSON.stringify({ theme: "dark", hooks: readJson(settings).hooks }, null, 2));
    if (reinstall) await mustInstall(home);
    const u = await cli(home, "uninstall", "qwen");
    expect(u.code).toBe(0);
    expect(readJson(settings)).toEqual({ theme: "dark" });
  }, 60_000);
}
