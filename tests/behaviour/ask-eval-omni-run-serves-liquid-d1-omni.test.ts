// The Omni run of the "Ask @agent" GPU comparison serves the LiquidAI d1 Omni model, not the Basal Omni model.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const dir = mkdtempSync(path.join(tmpdir(), "ask-eval-omni-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function stub(file: string, body: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

test("run-gpu.sh omni launches a LiquidAI d1 Omni checkpoint and no Basal model_case171", () => {
  const home = path.join(dir, "home");
  const evalDir = path.join(dir, "eval");
  const bin = path.join(dir, "bin");
  const log = path.join(dir, "launched");
  mkdirSync(home, { recursive: true });
  stub(path.join(bin, "nvidia-smi"), 'echo "Test GPU"');
  stub(path.join(bin, "curl"), "exit 7"); // nothing answers on any port
  // Every server binary the script might start records its argv and exits (no GPU, no model).
  const record = `echo "$0 $*" >> '${log}'\nexit 1`;
  for (const b of ["basal-venv/bin/basal-serve", "d1-venv/bin/python", "glide-venv/bin/python"]) {
    stub(path.join(evalDir, b), record);
  }

  const run = Bun.spawnSync(["bash", path.join(root, "packages/ask-ext/eval/run-gpu.sh"), "omni", "0"], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ASK_EVAL_DIR: evalDir, TMPDIR: dir },
    timeout: 20_000,
  });
  const launched = existsSync(log) ? readFileSync(log, "utf8") : "";
  expect(launched, `nothing launched; stderr: ${run.stderr.toString()}`).not.toBe("");
  expect(launched).toMatch(/liquidai\/d1-omni/i);
  expect(launched).not.toMatch(/basal/i);
}, 30_000);
