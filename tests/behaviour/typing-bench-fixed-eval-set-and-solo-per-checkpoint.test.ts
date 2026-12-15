// The weekly typing-suggestion bench tests every model on the same messages even while people keep typing, and times
// every evaluated checkpoint alone (fine-tuned ones included) with that checkpoint's own GGUF.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const home = mkdtempSync(path.join(tmpdir(), "typing-bench-"));
afterAll(() => {
  Bun.spawnSync(["pkill", "-f", "--", `${home}/`]);
  rmSync(home, { recursive: true, force: true });
});

const UNTRAINED = ["LFM3-1.7B", "Qwen3.5-2B", "MiniCPM5-2B", "Granite-4.2-3B"];
const TUNED = ["Qwen3.5-2B", "MiniCPM5-2B", "Granite-4.2-3B"];
const SEEDED = 20;
const CUTOFF_MS = 1_700_000_000_000;

function script(file: string, body: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

/** A home with the Hub's messages and fake GPU tools: every completion stands for someone typing a new message. */
function setup() {
  const hub = path.join(home, ".agent-bus");
  mkdirSync(path.join(hub, "models"), { recursive: true });
  for (const m of UNTRAINED) writeFileSync(path.join(hub, "models", `${m}-BF16.gguf`), m);
  writeFileSync(path.join(home, "live.gguf"), "live");
  mkdirSync(path.join(home, "week/data"), { recursive: true });
  writeFileSync(path.join(home, "week/data/stats.json"), JSON.stringify({ cutoff_ms: CUTOFF_MS }));

  const db = new Database(path.join(hub, "message-bus.sqlite"));
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE conversations (id TEXT PRIMARY KEY, kind TEXT, name TEXT, title TEXT)");
  db.run("CREATE TABLE conversation_members (conversation_id TEXT, participant_id TEXT)");
  db.run("CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, from_id TEXT, text TEXT, created_at INTEGER, deleted_at INTEGER)");
  db.run("INSERT INTO conversations VALUES ('c1','room','all',null)");
  for (const p of ["can", "umit"]) db.run("INSERT INTO conversation_members VALUES ('c1',?)", [p]);
  for (let i = 0; i < SEEDED; i++) {
    db.run("INSERT INTO messages (conversation_id,from_id,text,created_at) VALUES ('c1',?,?,?)", [
      i % 2 ? "can" : "umit", `message number ${i} has several plain words in it`, CUTOFF_MS + i * 60_000,
    ]);
  }
  db.close();

  const fake = path.join(home, "fake-llama.ts");
  writeFileSync(fake, `
import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";
const a = process.argv; const model = a[a.indexOf("-m") + 1]; const port = Number(a[a.indexOf("--port") + 1]);
const live = new Database(${JSON.stringify(path.join(hub, "message-bus.sqlite"))}); live.run("PRAGMA busy_timeout = 10000");
Bun.serve({ port, hostname: "127.0.0.1", async fetch(req) {
  if (new URL(req.url).pathname === "/health") return Response.json({ status: "ok" });
  appendFileSync(${JSON.stringify(path.join(home, "calls"))}, port + " " + model + "\\n");
  live.run("INSERT INTO messages (conversation_id, from_id, text, created_at) VALUES ('c1','can','new words typed during the bench run',?)", [Date.now()]);
  return Response.json({ content: " the", completion_probabilities: [{ token: " the", logprob: -0.1 }] });
}});
`);
  script(path.join(hub, "ask-eval/llama.cpp-cuda/build/bin/llama-server"), `#!/bin/sh\nexec ${process.execPath} ${fake} "$@"\n`);
  script(path.join(hub, "ask-eval/glide-venv/bin/python"),
    `#!/bin/sh\ncase "$1" in *convert_hf_to_gguf.py) while [ $# -gt 0 ]; do [ "$1" = --outfile ] && echo tuned > "$2"; shift; done;; esac\nexit 0\n`);
  script(path.join(home, ".local/bin/agent-hub"), `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n`);
  script(path.join(home, "bin/nvidia-smi"), `#!/bin/sh\ncase "$*" in *memory.free*) echo 20000;; esac\n`);
  // bench.sh stops its servers with `pkill -f -- "--port 998x "`, which would also hit a real bench run on this
  // machine. The bench runs in a session of its own (setsid below) and this pkill acts only inside it.
  const pkill = Bun.which("pkill", { PATH: "/usr/bin:/bin" });
  if (!pkill) throw new Error("pkill not found");
  script(path.join(home, "bin/pkill"), `#!/bin/sh\nexec ${pkill} -s 0 "$@"\n`);
}

/** Ports of bench.sh's fixed servers that something else on this machine already holds. */
function busyBenchPorts(): number[] {
  return [9981, 9982, 9983].filter((port) => {
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
      return false;
    } catch {
      return true;
    }
  });
}

// The fake servers take bench.sh's fixed ports; with another server on them the bench would talk to that one instead.
const busyAtStart = busyBenchPorts();
if (busyAtStart.length) console.warn(`typing bench test skipped: ports ${busyAtStart.join(", ")} are in use`);

test.skipIf(busyAtStart.length > 0)("every bench test uses the same messages and each checkpoint is timed alone with its own GGUF_case269", () => {
  setup();
  const busy = busyBenchPorts();
  if (busy.length) throw new Error(`ports ${busy.join(", ")} were taken while the test started; run it again when they are free`);
  const run = Bun.spawnSync(
    ["setsid", "-w", "timeout", "200", "bash", "packages/complete-ext/finetune/bench.sh", path.join(home, "week"), path.join(home, "live.gguf")],
    {
      cwd: root,
      env: { HOME: home, QUICK: "1", PATH: `${home}/bin:${path.dirname(process.execPath)}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const log = run.stdout.toString() + run.stderr.toString();
  expect(run.exitCode, log).toBe(0);

  const out = path.join(home, "week/bench-quick");
  const evals = readdirSync(out).filter((d) => d.startsWith("eval-")).sort();
  expect(evals.length).toBe(UNTRAINED.length + TUNED.length);
  const sets = evals.map((d) => {
    const lines = readFileSync(path.join(out, d, "results.jsonl"), "utf8").split("\n").filter(Boolean);
    const rows = lines.map((l) => JSON.parse(l) as { seq: number; draft: string });
    for (const r of rows) expect(r.seq).toBeLessThanOrEqual(SEEDED);
    return rows.map((r) => JSON.stringify([r.seq, r.draft])).sort().join("\n");
  });
  expect(sets[0]?.length).toBeGreaterThan(0);
  for (let i = 1; i < sets.length; i++) expect({ test: evals[i], set: sets[i] }).toEqual({ test: evals[i], set: sets[0] });

  // Timed alone: completions on the solo port, per GGUF served.
  const calls = existsSync(path.join(home, "calls")) ? readFileSync(path.join(home, "calls"), "utf8") : "";
  const solo = new Set(calls.split("\n").filter((l) => l.startsWith("9983 ")).map((l) => path.basename(l.slice(5))));
  const want = [...UNTRAINED.map((m) => `${m}-BF16.gguf`), ...TUNED.map((m) => `${m}-tuned-BF16.gguf`), "live.gguf"];
  for (const g of want) expect(solo.has(g), `${g} timed alone`).toBe(true);

  const table = readFileSync(path.join(out, "table.md"), "utf8").split("\n");
  for (const m of TUNED) {
    const row = table.find((l) => l.startsWith(`| ${m}-tuned |`));
    expect(row, `${m}-tuned row`).toBeDefined();
    const msAlone = row?.split("|")[6]?.trim();
    expect(msAlone, `${m}-tuned ms alone`).toMatch(/\d/);
  }
}, 240_000);
