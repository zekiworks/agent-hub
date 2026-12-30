// When `agent-bus install grok --leader` meets an inline `cli = { … }` table, it leaves the file alone and any line it
// suggests instead keeps every existing entry and only turns leader mode on.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BIN = join(REPO, "packages/cli/src/bin.ts");
const INSTALL = ["install", "grok", "--url", "http://127.0.0.1:7800", "--leader"];

type GrokConfig = { cli?: Record<string, unknown>; [table: string]: unknown };

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

async function agentBus(home: string, args: string[]): Promise<{ code: number; output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete env.GROK_HOME;
  const child = Bun.spawn([process.execPath, "run", BIN, ...args], { cwd: REPO, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: out + err };
}

const inputs: Record<string, string> = {
  "one other entry": `cli = { theme = "light" }`,
  "leader turned off": `cli = { use_leader = false }`,
  "empty table": `cli = {}`,
  "a string that mentions use_leader": `cli = { description = "use_leader = false", use_leader = false }`,
  "a nested setting": `cli = { ui = { use_leader = false }, theme = "light" }`,
  "an empty nested table": `cli = { env = {}, vim = true }`,
  "a setting in a comment": `cli = { theme = "light" } # use_leader = false`,
  "table spread over several lines": `cli = {\n  theme = "light",\n  vim = true\n}`,
  "leader on a later line": `cli = {\n  theme = "light",\n  use_leader = false\n}`,
};

const assignment = /(?<![\w.])(?:cli|"cli"|'cli')\s*=\s*\{/;
const setting = /(?:^|[^\w])((?:use_leader|"use_leader"|'use_leader')\s*=\s*true)\b/;

/** Read a proposed TOML edit, not the particular words introducing it. */
function suggestedEdit(output: string, input: string): string {
  const lines = input.split("\n");
  const numbered = /\bline\s+#?(\d+)\b/i.exec(output);
  const snippets = Array.from(output.matchAll(/```(?:toml)?\s*([\s\S]*?)```|`([^`]+)`/g), (match) => (match[1] ?? match[2])!.trim());
  // A numbered line can be a continuation with no `cli =` of its own.
  if (numbered) {
    const line = Number(numbered[1]) - 1;
    const change = snippets.find((snippet) => setting.test(snippet));
    if (change) return lines.with(line, change).join("\n");
  }

  const isExample = /^(?:cli|"cli"|'cli')\s*=\s*\{\s*(?:…|\.\.\.)\s*\}$/;
  let replacement = snippets.findLast((snippet) =>
    (assignment.test(snippet) && !isExample.test(snippet)) ||
    (/^(?:\{|\[cli\]\s*\n)/.test(snippet) && setting.test(snippet)));
  if (replacement?.startsWith("{")) replacement = `cli = ${replacement}`;
  if (!replacement) {
    // A plain (not Markdown-quoted) table may be followed by more prose.
    for (const match of output.matchAll(new RegExp(assignment, "g"))) {
      const text = output.slice(match.index);
      const line = text.split("\n", 1)[0]!;
      const end = line.lastIndexOf("}");
      const candidate = end < 0 ? (/^[\s\S]*?\n\s*\}/.exec(text)?.[0] ?? line.trimEnd()) : line.slice(0, end + 1);
      if (!isExample.test(candidate)) replacement = candidate;
    }
  }
  if (replacement) {
    // An opening line is not a replacement for the rest of a multi-line table.
    if (lines.length > 1 && assignment.test(replacement) &&
        (!replacement.includes("}") || /\b(?:that|this|first|opening) line\b/i.test(output))) {
      return lines.with(0, replacement).join("\n");
    }
    return replacement;
  }

  // Field-only advice: apply that assignment inside the original table, not
  // inside a nested value, string or comment which happens to mention it.
  const field = setting.exec(output)?.[1];
  expect(field).toBeDefined();
  if ((Bun.TOML.parse(input) as GrokConfig).cli?.use_leader === false) {
    return input.replace(/([,{]\s*)use_leader\s*=\s*false\b/, (_, prefix) => prefix + field);
  }
  return input.replace("{", input.endsWith("{}") ? `{ ${field} ` : `{ ${field},`);
}

for (const [name, input] of Object.entries(inputs)) {
  test(`Grok inline cli suggestion keeps every entry: ${name}_case223`, async () => {
    const home = mkdtempSync(join(tmpdir(), "grok-inline-cli-"));
    homes.push(home);
    const config = join(home, ".grok", "config.toml");
    const before = `${input}\n\n[models]\ndefault = "x"\n`;
    await Bun.write(config, before);
    const original = Bun.TOML.parse(before) as GrokConfig;

    const first = await agentBus(home, INSTALL);
    expect(first.code).not.toBe(0);
    expect(readFileSync(config, "utf8")).toBe(before);

    const after = suggestedEdit(first.output, input) + before.slice(input.length);
    expect(Bun.TOML.parse(after) as GrokConfig).toEqual({ ...original, cli: { ...original.cli, use_leader: true } });

    await Bun.write(config, after);
    const second = await agentBus(home, INSTALL);
    expect(second.code).toBe(0);
    const installed = Bun.TOML.parse(readFileSync(config, "utf8")) as GrokConfig;
    expect(installed.cli).toEqual({ ...original.cli, use_leader: true });
    expect(installed.models).toEqual(original.models);
    expect(installed.mcp_servers).toHaveProperty("agent-hub");
  }, 30_000);
}
