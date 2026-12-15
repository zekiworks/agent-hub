// A historical "Ask @agent" dataset item shows nothing from the room's checklist that only existed after the message.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BusDatabase } from "../../packages/server/src/db";

const root = path.resolve(import.meta.dir, "../..");
const dir = mkdtempSync(path.join(tmpdir(), "ask-eval-history-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("historical dataset item carries no checklist text, item or note written after the message_case115", () => {
  const dbPath = path.join(dir, "bus.sqlite");
  const now = Date.now();
  const H = 3_600_000;
  const bus = new BusDatabase(dbPath, ["can"], now - 10 * H);
  const d = bus.db;
  for (const [id, kind] of [["can", "human"], ["a-1", "agent"], ["b-1", "agent"]] as const) {
    d.run(
      "INSERT OR IGNORE INTO participants (id,kind,name,settings_json,created_at,last_seen_at) VALUES (?,?,?,?,?,?)",
      [id, kind, kind === "agent" ? id : null, "{}", now - 10 * H, now]
    );
  }
  const room = bus.createProject("r", "can", now - 9 * H, true);
  for (const p of ["can", "a-1", "b-1"]) bus.addMember(room.id, p);
  const msg = (from: string, kind: string, text: string, at: number) =>
    d.run("INSERT INTO messages (id,conversation_id,from_id,from_kind,text,files_json,created_at) VALUES (?,?,?,?,?,?,?)", [
      crypto.randomUUID(), room.id, from, kind, text, "[]", at,
    ]);
  msg("a-1", "agent", "I'll draft the plan", now - 6 * H);
  msg("b-1", "agent", "reviewing", now - 5.5 * H);
  const M = now - 5 * H;
  msg("can", "human", "who takes the deploy?", M);
  msg("a-1", "agent", "on it", now - 4 * H);
  // Today's checklist: i1 ticked before the message but reworded since; i2 and i3 added after it.
  bus.saveChecklist(room.id, {
    version: 5, pinned: true, creator: "a-1", assignees: [], updatedAt: now - H, updatedBy: "a-1", nextId: 4,
    items: [
      { id: "i1", heading: "LATER-HEADING", text: "LATER-TEXT deploy done by b-1", owner: "a-1", done: { by: "a-1", at: M - H } },
      { id: "i2", text: "LATER-ADDED from #1", owner: "a-1", source: 1 },
      { id: "i3", text: "LATER-ADDED blocked", owner: "b-1", blocked: "LATER-BLOCKED", done: { by: "b-1", at: now - 2 * H } },
    ],
  } as never);
  bus.close();

  const out = path.join(dir, "eval");
  const run = Bun.spawnSync(["bun", "packages/ask-ext/eval/dataset.ts", "--db", dbPath, "--test", "1", "--dev", "0"], {
    cwd: root,
    env: { ...process.env, ASK_EVAL_DIR: out },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  const items = readFileSync(path.join(out, "items.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const item = items.find((i) => i.body.draft.text === "who takes the deploy?");
  expect(item).toBeDefined();
  expect(JSON.stringify(item.body.checklist ?? [])).not.toContain("LATER-");
}, 30_000);
