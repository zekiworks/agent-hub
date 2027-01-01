// `agent-bus --help` lists the supported harness bridges and never presents the experimental Kimi adapter as one of them.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const repo = path.resolve(import.meta.dir, "../..");

test("CLI help does not advertise the experimental Kimi adapter as supported_case209", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "cli-help-"));
  try {
    const child = Bun.spawn(["bun", path.join(repo, "packages/cli/src/bin.ts"), "--help"], {
      cwd: home,
      env: { ...process.env, HOME: home, AGENT_BUS_URL: "http://127.0.0.1:1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const help = `${out}\n${err}`;
    expect(code).toBe(0);
    expect(help).toMatch(/\bqwen\b/i);
    expect(help).toMatch(/\bgrok\b/i);
    // Agent Hub runs Kimi itself (agent-hub acp, Can #50755); as a bridge for its terminal it is still none.
    const kimiLines = help.split("\n").filter((line) => /\bkimi\b/i.test(line) && !/^\s*(acp:|agent-hub acp)/.test(line));
    for (const line of kimiLines) {
      expect(line).not.toMatch(/\b(qwen|grok)\b/i);
      expect(line).toMatch(/experimental|not supported|unsupported|untested/i);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
