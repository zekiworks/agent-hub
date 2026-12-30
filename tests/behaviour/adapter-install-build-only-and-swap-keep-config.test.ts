// Installing the Qwen or Grok adapter keeps the harness config consistent: --build-only touches only the build, an
// edit made while the adapter builds survives, and a swap that fails leaves the config matching the working adapter.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..", "..");
const homes: string[] = [];
// Neither is the address an install falls back to (port 7800), so one that forgot its own is seen (Codex #49036).
const U1 = "http://127.0.0.1:17800";
const U2 = "http://127.0.0.1:17801";

type Harness = { name: "qwen" | "grok"; relative: string; before: string };
const harnesses: Harness[] = [
  { name: "qwen", relative: join(".qwen", "settings.json"), before: `{\n  "theme": "dark"\n}\n` },
  { name: "grok", relative: join(".grok", "config.toml"), before: `[models]\ndefault = "dspark"\n` },
];

function home(): string {
  const value = mkdtempSync(join(tmpdir(), "agent-hub-adapter-swap-"));
  homes.push(value);
  return value;
}

afterEach(() => {
  for (const value of homes.splice(0)) {
    for (const dir of [".agent-hub", ".agent-bus"]) {
      const adapters = join(value, dir, "adapters");
      if (existsSync(adapters)) chmodSync(adapters, 0o755);
    }
    rmSync(value, { recursive: true, force: true });
  }
});

/** The folder the CLI keeps adapters in (its name differs between versions). */
function adaptersOf(root: string): string {
  const current = join(root, ".agent-hub", "adapters");
  return existsSync(current) ? current : join(root, ".agent-bus", "adapters");
}

/** Runs the agent-bus CLI with HOME=root; with `tty`, inside a pseudo-terminal that types `tty`. */
async function run(root: string, args: string[], opts: { tty?: string; preload?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const command = [process.execPath, "run", ...(opts.preload ? ["--preload", opts.preload] : []), "packages/cli/src/bin.ts", ...args];
  const { GROK_HOME: _g, AGENT_HUB_URL: _h, AGENT_BUS_URL: _b, ...env } = process.env;
  const child = Bun.spawn(
    opts.tty === undefined ? command : ["script", "-qec", command.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" "), "/dev/null"],
    { cwd: repo, env: { ...env, HOME: root }, stdin: opts.tty === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" },
  );
  if (opts.tty !== undefined && child.stdin) {
    child.stdin.write(opts.tty);
    child.stdin.end();
  }
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

async function cli(root: string, ...args: string[]): Promise<void> {
  const result = await run(root, args);
  if (result.code !== 0) throw new Error(`${result.stdout}${result.stderr}`);
}

/** Inject an edit or make the adapter parent read-only after bundling, before publication. */
async function afterBuild(root: string, after: string): Promise<string> {
  const preload = join(root, "after-build.ts");
  await Bun.write(preload, [
    `import { chmodSync, writeFileSync } from "node:fs";`,
    `const build = Bun.build;`,
    `(Bun as { build: unknown }).build = async (options: Parameters<typeof build>[0]) => {`,
    `  const result = await build(options);`,
    `  ${after}`,
    `  return result;`,
    `};`,
  ].join("\n"));
  return preload;
}

const leaderFlag = (h: Harness, on: boolean): string[] => (h.name === "grok" ? [on ? "--leader" : "--no-leader"] : []);

function checkInstallation(root: string, h: Harness, url: string): void {
  const config = readFileSync(join(root, h.relative), "utf8");
  const servers = h.name === "qwen" ? JSON.parse(config).mcpServers : (Bun.TOML.parse(config) as { mcp_servers?: unknown }).mcp_servers;
  const args: string[] = servers["agent-hub"].args;
  expect(args).toContain("--url");
  expect(args[args.indexOf("--url") + 1]).toBe(url);
  const adapter = join(adaptersOf(root), h.name);
  expect(args).toContain(join(adapter, "server.mjs"));
  expect(statSync(join(adapter, "server.mjs")).size).toBeGreaterThan(0);
}

describe("adapter install keeps the harness config consistent", () => {
  for (const h of harnesses) {
    test(`--build-only builds ${h.name} without prompting or changing the installation_case230`, async () => {
      const root = home();
      const config = join(root, h.relative);
      await Bun.write(config, h.before);

      const fresh = await run(root, ["install", h.name, "--url", U1, "--build-only"], { tty: "y\n" });
      expect(fresh.code).toBe(0);
      expect(`${fresh.stdout}${fresh.stderr}`).not.toMatch(/\b(?:y(?:es)?\s*\/\s*n(?:o)?|n(?:o)?\s*\/\s*y(?:es)?)\b|(?:leader mode|use_leader)[^\r\n]*\?/i);
      expect(readFileSync(config, "utf8")).toBe(h.before);
      const scan = { cwd: root, dot: true };
      const servers = [...new Bun.Glob("**/server.mjs").scanSync(scan)];
      expect(servers.some((file) => statSync(join(root, file)).size > 0)).toBe(true);
      expect([...new Bun.Glob("**/config-snapshot.json").scanSync(scan)]).toEqual([]);

      await cli(root, "install", h.name, "--url", U1, ...leaderFlag(h, true));
      checkInstallation(root, h, U1);
      const installed = readFileSync(config, "utf8");
      const adapter = join(adaptersOf(root), h.name);
      const snapshotFile = join(adapter, "config-snapshot.json");
      const snapshot: unknown = JSON.parse(readFileSync(snapshotFile, "utf8"));
      await cli(root, "install", h.name, "--url", U2, "--build-only", ...leaderFlag(h, false));
      expect(readFileSync(config, "utf8")).toBe(installed);
      expect(JSON.parse(readFileSync(snapshotFile, "utf8"))).toEqual(snapshot);
      expect((statSync(snapshotFile).mode & 0o777).toString(8)).toBe("600");
      checkInstallation(root, h, U1);
      // An update without --url stays with the Hub the tool uses, not the one last built for.
      await cli(root, "install", h.name, ...leaderFlag(h, true));
      checkInstallation(root, h, U1);
      await cli(root, "uninstall", h.name);
      expect(readFileSync(config, "utf8")).toBe(h.before);
    }, 60_000);

    const concurrentEdit = async (reinstall: boolean) => {
      const root = home();
      const config = join(root, h.relative);
      await Bun.write(config, h.before);
      if (reinstall) await cli(root, "install", h.name, "--url", U1, ...leaderFlag(h, false));
      const before = readFileSync(config, "utf8");
      const snapshot = reinstall ? readFileSync(join(adaptersOf(root), h.name, "config-snapshot.json"), "utf8") : undefined;
      const edited = h.name === "qwen"
        ? JSON.stringify({ ...JSON.parse(before), editor: "vim" }, null, 2) + "\n"
        : before + "\n[ui]\ntheme = \"dark\"\n";
      const preload = await afterBuild(root, `writeFileSync(${JSON.stringify(config)}, ${JSON.stringify(edited)});`);
      const args = ["install", h.name, "--url", U2, ...leaderFlag(h, false)];
      const result = await run(root, args, { preload });
      if (result.code !== 0) {
        // An explicit conflict is safe too, provided it committed neither half and a plain retry works.
        expect(result.stdout + result.stderr).toMatch(/\b(?:changed|conflict|modified|concurrent|retry|again)\b/i);
        expect(readFileSync(config, "utf8")).toBe(edited);
        const adapter = join(adaptersOf(root), h.name);
        if (reinstall) {
          checkInstallation(root, h, U1);
          expect(readFileSync(join(adapter, "config-snapshot.json"), "utf8")).toBe(snapshot!);
        } else {
          expect(existsSync(join(adapter, "server.mjs"))).toBe(false);
          expect(existsSync(join(adapter, "config-snapshot.json"))).toBe(false);
        }
        await cli(root, ...args);
      }
      checkInstallation(root, h, U2);
      if (h.name === "qwen") expect(JSON.parse(readFileSync(config, "utf8")).editor).toBe("vim");
      else expect((Bun.TOML.parse(readFileSync(config, "utf8")) as { ui?: unknown }).ui).toEqual({ theme: "dark" });
      await cli(root, "uninstall", h.name);
      if (h.name === "qwen") expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ theme: "dark", editor: "vim" });
      else {
        const parsed = Bun.TOML.parse(readFileSync(config, "utf8")) as { ui?: unknown; models?: unknown; mcp_servers?: Record<string, unknown> };
        expect(parsed.ui).toEqual({ theme: "dark" });
        expect(parsed.models).toEqual({ default: "dspark" });
        expect(parsed.mcp_servers?.["agent-hub"]).toBeUndefined();
      }
    };
    test(`a ${h.name} config edit during first install survives the build_case230`, () => concurrentEdit(false), 60_000);
    test(`a ${h.name} config edit during reinstall survives the build_case230`, () => concurrentEdit(true), 60_000);

    test(`a failed ${h.name} swap leaves the config pointing at the working adapter, and a retry works_case230`, async () => {
      const root = home();
      const config = join(root, h.relative);
      await Bun.write(config, h.before);
      await cli(root, "install", h.name, "--url", U1, ...leaderFlag(h, false));
      const adapters = adaptersOf(root);
      const adapter = join(adapters, h.name);
      const installed = readFileSync(config, "utf8");
      const snapshot = readFileSync(join(adapter, "config-snapshot.json"), "utf8");

      const preload = await afterBuild(root, `chmodSync(${JSON.stringify(adapters)}, 0o555);`);
      const failed = await run(root, ["install", h.name, "--url", U2, ...leaderFlag(h, false)], { preload });
      expect(statSync(adapters).mode & 0o777).toBe(0o555);
      chmodSync(adapters, 0o755);
      expect(failed.code).not.toBe(0);
      expect(readFileSync(config, "utf8")).toBe(installed);
      expect(readFileSync(join(adapter, "config-snapshot.json"), "utf8")).toBe(snapshot);
      checkInstallation(root, h, U1);

      await cli(root, "install", h.name, "--url", U2, ...leaderFlag(h, false));
      checkInstallation(root, h, U2);
      await cli(root, "uninstall", h.name);
      expect(readFileSync(config, "utf8")).toBe(h.before);
    }, 60_000);
  }
});
