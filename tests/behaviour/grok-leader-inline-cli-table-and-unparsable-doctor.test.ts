// `agent-bus install grok --leader` on a config whose cli is an inline table never reports success with leader mode
// still off, and `agent-bus doctor` on a Grok config Bun cannot parse names it without claiming a leader-mode state.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
const INSTALL = ["install", "grok", "--url", "http://127.0.0.1:7800"];

type GrokConfig = { cli?: { use_leader?: unknown } };

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function tempHome(): string {
  const h = mkdtempSync(join(tmpdir(), "grok-inline-cli-"));
  homes.push(h);
  return h;
}

async function agentBus(home: string, ...args: string[]): Promise<{ code: number; output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.GROK_HOME;
  const child = Bun.spawn([process.execPath, "run", BIN, ...args], { cwd: REPO, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

function leaderOn(file: string): boolean {
  try {
    return (Bun.TOML.parse(readFileSync(file, "utf8")) as GrokConfig).cli?.use_leader === true;
  } catch {
    return false;
  }
}

for (const line of [`cli = { use_leader = false }`, `cli = { theme = "light" }`, `cli = {}`]) {
  test(`install grok --leader with ${line} never succeeds with leader mode off_case222`, async () => {
    const home = tempHome();
    const config = join(home, ".grok", "config.toml");
    const before = `${line}\n\n[models]\ndefault = "dspark"\n`;
    await Bun.write(config, before);
    const result = await agentBus(home, ...INSTALL, "--leader");
    if (result.code === 0) {
      expect(leaderOn(config)).toBe(true);
    } else {
      expect(readFileSync(config, "utf8")).toBe(before);
      for (const dir of [".agent-bus", ".agent-hub"]) expect(existsSync(join(home, dir, "adapters", "grok"))).toBe(false);
    }
  }, 30_000);
}

test("doctor on a Grok config Bun cannot parse names it and claims no leader-mode state_case222", async () => {
  const home = tempHome();
  const config = join(home, ".grok", "config.toml");
  await Bun.write(config, `[models]\ndefault = "dspark"\n`);
  const install = await agentBus(home, ...INSTALL, "--no-leader");
  expect(install.code, install.output).toBe(0);
  await Bun.write(config, readFileSync(config, "utf8") + "broken = = toml\n");
  const doctor = await agentBus(home, "doctor", "--url", "http://127.0.0.1:9");
  expect(doctor.output).toContain(config);
  expect(doctor.output).not.toMatch(/leader mode (on|off)/i);
}, 30_000);
