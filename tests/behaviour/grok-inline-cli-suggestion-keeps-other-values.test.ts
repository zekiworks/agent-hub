// When `agent-bus install grok --leader` refuses to edit an inline `cli = { … }` table and suggests a line to write,
// that line changes only `use_leader` and keeps every other value exactly as the person wrote it.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
const REST = `\n\n[models]\ndefault = "dspark"\n`;

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

async function installLeader(home: string): Promise<{ code: number; output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.GROK_HOME;
  const child = Bun.spawn([process.execPath, "run", BIN, "install", "grok", "--url", "http://127.0.0.1:7800", "--leader"], {
    cwd: REPO,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

/** Splits a TOML line `prefix{ a = 1, b = { … } }suffix` into prefix, top-level pairs (key → value text) and suffix. */
function splitInline(line: string): { prefix: string; pairs: Map<string, string>; suffix: string } {
  const open = line.indexOf("{");
  let depth = 0;
  let close = -1;
  const cuts: number[] = [];
  for (let i = open; i < line.length && close < 0; i++) {
    const c = line[i];
    if (c === '"' || c === "'") {
      for (i++; i < line.length && line[i] !== c; i++) if (c === '"' && line[i] === "\\") i++;
    } else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) close = i;
    } else if (c === "," && depth === 1) cuts.push(i);
  }
  const pairs = new Map<string, string>();
  let start = open + 1;
  for (const end of [...cuts, close]) {
    const part = line.slice(start, end);
    start = end + 1;
    if (part.trim() === "") continue;
    const eq = part.indexOf("=");
    pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return { prefix: line.slice(0, open).trim(), pairs, suffix: line.slice(close + 1).trim() };
}

const lines: Array<{ line: string; mustSuggest?: boolean }> = [
  { line: `cli = { scale = 1.0, use_leader = false }` },
  { line: `cli = { size = 1e3, use_leader = false }` },
  { line: `cli = { mask = 0xff, use_leader = false }` },
  { line: `cli = { n = -nan, use_leader = false }` },
  { line: `cli = { path = 'C:\\dir', use_leader = false }` },
  { line: `cli = { port = 80, use_leader = false }`, mustSuggest: true },
  { line: `cli = { theme = "light" }`, mustSuggest: true },
  { line: `cli = { note = 'a, b }', ui = { use_leader = false }, use_leader = false } # mine` },
];

for (const { line, mustSuggest } of lines) {
  test(`Grok's suggested inline cli line keeps other values as written: ${line}_case224`, async () => {
    const home = mkdtempSync(join(tmpdir(), "grok-inline-cli-"));
    homes.push(home);
    const config = join(home, ".grok", "config.toml");
    const before = `${line}${REST}`;
    await Bun.write(config, before);

    const { code, output } = await installLeader(home);
    expect(code).not.toBe(0);
    expect(readFileSync(config, "utf8")).toBe(before);

    const suggested = /change that line to `([^`\n]*)`/.exec(output)?.[1];
    if (mustSuggest) expect(suggested).toBeDefined();
    if (suggested === undefined) {
      expect(output).toContain("use_leader = true");
      return;
    }

    const was = splitInline(line);
    const now = splitInline(suggested);
    expect(now.prefix).toBe(was.prefix);
    expect(now.suffix).toBe(was.suffix);
    expect(now.pairs.get("use_leader")).toBe("true");

    now.pairs.delete("use_leader");
    was.pairs.delete("use_leader");
    expect(Object.fromEntries(now.pairs)).toEqual(Object.fromEntries(was.pairs));
    const written = Bun.TOML.parse(`${suggested}${REST}`) as { cli?: { use_leader?: unknown } };
    expect(written.cli?.use_leader).toBe(true);
  }, 30_000);
}
