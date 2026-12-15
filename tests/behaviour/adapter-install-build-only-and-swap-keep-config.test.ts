// Installing the Qwen or Grok adapter keeps the harness config consistent: --build-only touches only the build, an
// edit made while the adapter builds survives, and a swap that fails leaves the config matching the working adapter.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..", "..");
const homes: string[] = [];
const U1 = "http://127.0.0.1:7800";
const U2 = "http://127.0.0.1:7801";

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
  const { GROK_HOME: _, ...env } = process.env;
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

/** A preload that runs `after` (code with `readFileSync`, `writeFileSync`, `chmodSync` in scope) once Bun.build finishes. */
async function afterBuild(root: string, after: string): Promise<string> {
  const preload = join(root, "after-build.ts");
  await Bun.write(preload, [
    `import { chmodSync, readFileSync, writeFileSync } from "node:fs";`,
    `void chmodSync; void readFileSync; void writeFileSync;`,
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

describe("adapter install keeps the harness config consistent", () => {
  test("--build-only builds the adapter and leaves the config, leader mode and snapshot alone_case230", async () => {
    for (const h of harnesses) {
      const root = home();
      const config = join(root, h.relative);
      await Bun.write(config, h.before);

      const fresh = await run(root, ["install", h.name, "--url", U1, "--build-only"], { tty: "y\n" });
      expect(fresh.code).toBe(0);
      expect(`${fresh.stdout}${fresh.stderr}`).not.toContain("leader mode");
      expect(readFileSync(config, "utf8")).toBe(h.before);
      const adapter = join(adaptersOf(root), h.name);
      expect(existsSync(join(adapter, "server.mjs"))).toBe(true);
      expect(existsSync(join(adapter, "config-snapshot.json"))).toBe(false);

      await cli(root, "install", h.name, "--url", U1, ...leaderFlag(h, true));
      const installed = readFileSync(config, "utf8");
      const snapshotFile = join(adaptersOf(root), h.name, "config-snapshot.json");
      const snapshot: unknown = JSON.parse(readFileSync(snapshotFile, "utf8"));
      await cli(root, "install", h.name, "--url", U2, "--build-only", ...leaderFlag(h, false));
      expect(readFileSync(config, "utf8")).toBe(installed);
      expect(JSON.parse(readFileSync(snapshotFile, "utf8"))).toEqual(snapshot);
      expect((statSync(snapshotFile).mode & 0o777).toString(8)).toBe("600");
      await cli(root, "uninstall", h.name);
      expect(readFileSync(config, "utf8")).toBe(h.before);
    }
  }, 60_000);

  test("a config edit made while the adapter builds is kept_case230", async () => {
    for (const h of harnesses) {
      const root = home();
      const config = join(root, h.relative);
      await Bun.write(config, h.before);
      const edit = h.name === "qwen"
        ? `writeFileSync(${JSON.stringify(config)}, JSON.stringify({ ...JSON.parse(readFileSync(${JSON.stringify(config)}, "utf8")), editor: "vim" }, null, 2) + "\\n");`
        : `writeFileSync(${JSON.stringify(config)}, readFileSync(${JSON.stringify(config)}, "utf8") + "\\n[ui]\\ntheme = \\"dark\\"\\n");`;
      const preload = await afterBuild(root, edit);
      const result = await run(root, ["install", h.name, "--url", U1, ...leaderFlag(h, false)], { preload });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      if (h.name === "qwen") {
        const settings = JSON.parse(readFileSync(config, "utf8")) as { editor?: string; mcpServers?: Record<string, unknown> };
        expect(settings.editor).toBe("vim");
        expect(settings.mcpServers?.["agent-hub"]).toBeDefined();
      } else {
        const parsed = Bun.TOML.parse(readFileSync(config, "utf8")) as { ui?: unknown; mcp_servers?: Record<string, unknown> };
        expect(parsed.ui).toEqual({ theme: "dark" });
        expect(parsed.mcp_servers?.["agent-hub"]).toBeDefined();
      }
      await cli(root, "uninstall", h.name);
      if (h.name === "qwen") expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ theme: "dark", editor: "vim" });
      else {
        const parsed = Bun.TOML.parse(readFileSync(config, "utf8")) as { ui?: unknown; models?: unknown; mcp_servers?: Record<string, unknown> };
        expect(parsed.ui).toEqual({ theme: "dark" });
        expect(parsed.models).toEqual({ default: "dspark" });
        expect(parsed.mcp_servers?.["agent-hub"]).toBeUndefined();
      }
    }
  }, 60_000);

  test("a failed adapter swap leaves the config pointing at the working adapter, and a retry works_case230", async () => {
    if (process.getuid?.() === 0) return; // root ignores the read-only folder used to make the swap fail
    for (const h of harnesses) {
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
      chmodSync(adapters, 0o755);
      expect(failed.code).not.toBe(0);
      expect(readFileSync(config, "utf8")).toBe(installed);
      expect(readFileSync(join(adapter, "config-snapshot.json"), "utf8")).toBe(snapshot);
      expect(JSON.parse(readFileSync(join(adapter, "config.json"), "utf8")).busUrl).toBe(U1);

      await cli(root, "install", h.name, "--url", U2, ...leaderFlag(h, false));
      expect(readFileSync(config, "utf8")).toContain(U2);
      await cli(root, "uninstall", h.name);
      expect(readFileSync(config, "utf8")).toBe(h.before);
    }
  }, 60_000);
});
