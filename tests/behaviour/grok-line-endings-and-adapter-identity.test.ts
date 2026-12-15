// Grok config line endings survive install/uninstall per line, and doctor/uninstall judge the adapter the config actually runs.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function home(): string {
  const h = mkdtempSync(join(tmpdir(), "grok-endings-"));
  homes.push(h);
  return h;
}
async function run(h: string, args: string[]) {
  const { GROK_HOME: _, ...env } = process.env;
  const child = Bun.spawn([process.execPath, "run", "packages/cli/src/bin.ts", ...args], {
    cwd: repo, env: { ...env, HOME: h }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}
async function ok(h: string, ...args: string[]) {
  const r = await run(h, args);
  if (r.code !== 0) throw new Error(r.output);
  return r.output;
}
const INSTALL = ["install", "grok", "--url", "http://127.0.0.1:7800"];
const toml = (f: string) => Bun.TOML.parse(readFileSync(f, "utf8")) as Record<string, Record<string, unknown> | undefined>;

test("CRLF config plus one LF line: install+uninstall restores it byte for byte_case241", async () => {
  const h = home();
  const config = join(h, ".grok", "config.toml");
  const before = `[models]\r\ndefault = "dspark"\r\n`;
  await Bun.write(config, before);
  await ok(h, ...INSTALL, "--no-leader");
  writeFileSync(config, `# my note\n${readFileSync(config, "utf8")}`);
  await ok(h, "uninstall", "grok");
  expect(readFileSync(config, "utf8")).toBe(`# my note\n${before}`);
}, 30_000);

test("mixed-ending config: install --leader twice is idempotent, uninstall restores bytes_case241", async () => {
  const h = home();
  const config = join(h, ".grok", "config.toml");
  const before = `[models]\r\ndefault = "dspark"\n\n[cli]\r\nuse_leader = false\n`;
  await Bun.write(config, before);
  await ok(h, ...INSTALL, "--leader");
  expect(toml(config).cli?.use_leader).toBe(true);
  const installed = readFileSync(config, "utf8");
  await ok(h, ...INSTALL, "--leader");
  expect(readFileSync(config, "utf8")).toBe(installed);
  await ok(h, "uninstall", "grok");
  expect(readFileSync(config, "utf8")).toBe(before);
}, 30_000);

test("only Agent Hub's block saved CRLF in an LF file: reinstall works, uninstall removes it_case241", async () => {
  const h = home();
  const config = join(h, ".grok", "config.toml");
  await Bun.write(config, `[models]\ndefault = "dspark"\n`);
  await ok(h, ...INSTALL, "--no-leader");
  const crlfBlock = (t: string) => t.replace(/# agent-bus:grok begin\n[\s\S]*# agent-bus:grok end\n/, (b) => b.replaceAll("\n", "\r\n"));
  writeFileSync(config, crlfBlock(readFileSync(config, "utf8")));
  await ok(h, ...INSTALL, "--no-leader");
  expect(toml(config).mcp_servers?.["agent-hub"]).toBeDefined();
  writeFileSync(config, crlfBlock(readFileSync(config, "utf8")));
  await ok(h, "uninstall", "grok");
  expect(toml(config)).toEqual({ models: { default: "dspark" } });
}, 30_000);

for (const harness of ["qwen", "grok"] as const) {
  test(`doctor reports the default adapter as not configured when the config runs a --dir one (${harness})_case241`, async () => {
    const h = home();
    const config = join(h, harness === "qwen" ? ".qwen/settings.json" : ".grok/config.toml");
    const extra = harness === "grok" ? ["--no-leader"] : [];
    await ok(h, "install", harness, "--url", "http://127.0.0.1:7800", "--dir", join(h, "custom"), ...extra);
    await ok(h, "install", harness, "--url", "http://127.0.0.1:7800", "--build-only");
    const { output } = await run(h, ["doctor", "--url", "http://127.0.0.1:9"]);
    expect(output).toContain(`MCP entry missing from ${config}`);
  }, 30_000);
}

test("block with a deleted end marker: uninstall must not leave the config running a deleted server.mjs_case241", async () => {
  const h = home();
  const config = join(h, ".grok", "config.toml");
  await Bun.write(config, `[models]\r\ndefault = "dspark"\r\n`);
  await ok(h, ...INSTALL, "--no-leader");
  // The data folder is ~/.agent-bus on older Hubs and ~/.agent-hub on newer ones.
  const server = [".agent-bus", ".agent-hub"].map((d) => join(h, d, "adapters", "grok", "server.mjs")).find((f) => existsSync(f));
  if (!server) throw new Error("install grok left no adapter server.mjs");
  expect(readFileSync(config, "utf8")).toContain(server);
  writeFileSync(config, readFileSync(config, "utf8").replace("# agent-bus:grok end\r\n", ""));
  await run(h, ["uninstall", "grok"]);
  const stillRuns = readFileSync(config, "utf8").includes(server);
  expect(stillRuns && !existsSync(server)).toBe(false);
}, 30_000);
