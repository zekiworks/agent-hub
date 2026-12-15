// Installing Agent Hub into Qwen Code twice and uninstalling it leaves the person's own settings.json exactly as it was.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Json = Record<string, unknown>;

/** A scratch home holding `~/.qwen/settings.json` with exactly `text`; returns the settings path and the home. */
function homeWithSettings(text: string): { home: string; settings: string } {
  const home = mkdtempSync(join(tmpdir(), "qwen-settings-"));
  homes.push(home);
  mkdirSync(join(home, ".qwen"));
  const settings = join(home, ".qwen", "settings.json");
  writeFileSync(settings, text);
  return { home, settings };
}

/** Runs the Agent Hub CLI as a person would, with `home` as their home folder; throws if it fails. */
async function cli(home: string, ...args: string[]): Promise<void> {
  const { XDG_CONFIG_HOME: _x, GROK_HOME: _g, ...env } = process.env;
  const child = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo,
    env: { ...env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}:\n${stdout}${stderr}`);
}

const install = (home: string): Promise<void> => cli(home, "install", "qwen", "--url", "http://127.0.0.1:7800");

const servers = (config: Json): Json => (config.mcpServers ?? {}) as Json;

/** While installed: Agent Hub's server is there and every setting and server the person had is unchanged. */
function expectInstalledAlongside(settings: string, before: Json): void {
  const now = JSON.parse(readFileSync(settings, "utf8")) as Json;
  expect(servers(now)["agent-hub"]).toBeDefined();
  for (const [key, value] of Object.entries(before)) {
    if (key !== "mcpServers") expect(now[key]).toEqual(value);
  }
  for (const [name, server] of Object.entries(servers(before))) expect(servers(now)[name]).toEqual(server);
}

async function expectRoundTripUnchanged(text: string): Promise<void> {
  const { home, settings } = homeWithSettings(text);
  const before = JSON.parse(text) as Json;
  await install(home);
  expectInstalledAlongside(settings, before);
  await install(home);
  expectInstalledAlongside(settings, before);
  await cli(home, "uninstall", "qwen");
  expect(readFileSync(settings, "utf8")).toBe(text);
}

test("reinstall and uninstall leave 2-space settings with an inline array byte for byte_case189", async () => {
  await expectRoundTripUnchanged(`{
  "theme": "dark",
  "mcpServers": {
    "existing-tool": {
      "command": "printf",
      "args": ["keep-me"]
    }
  }
}
`);
}, 60_000);

test("reinstall and uninstall leave compact one-line settings byte for byte_case189", async () => {
  await expectRoundTripUnchanged(`{"theme":"dark","mcpServers":{"x":{"command":"a"}}}`);
}, 60_000);

test("reinstall and uninstall leave 4-space settings without servers or final newline byte for byte_case189", async () => {
  await expectRoundTripUnchanged(`{
    "theme": "dark",
    "fontScale": 1.50,
    "editor": {
        "tabSize": 4
    }
}`);
}, 60_000);

test("uninstall keeps a setting the person changed while Agent Hub was installed_case189", async () => {
  const { home, settings } = homeWithSettings(`{\n  "theme": "dark",\n  "editor": "vim"\n}\n`);
  await install(home);
  await install(home);
  writeFileSync(settings, readFileSync(settings, "utf8").replace(`"dark"`, `"light"`));
  await cli(home, "uninstall", "qwen");
  const after = JSON.parse(readFileSync(settings, "utf8")) as Json;
  expect(after.theme).toBe("light");
  expect(after.editor).toBe("vim");
  expect(servers(after)["agent-hub"]).toBeUndefined();
}, 60_000);
