// One model alone on the GPU (codex #19043, Ümit #19036): the bench's paired test runs two servers on one GPU and eight
// cut points at a time, so it cannot say what one model costs. This replays the first --n cut points of an earlier
// test (its results.jsonl) against one server, one request at a time, with the production request, and reports the
// median latency and the GPU cost per 1,000 suggestions (elapsed GPU time × --rate $/GPU-hour / suggestions × 1,000).
//
//   bun run solo.ts http://127.0.0.1:9983 --results DIR/results.jsonl --db FILE [--n 200] [--rate 2.49] [--out FILE]
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { BoxCompleteBody } from "@agent-bus/protocol";
import { promptOf } from "../src/server.ts";

const { values: opts, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    results: { type: "string" },
    db: { type: "string" },
    n: { type: "string", default: "200" },
    rate: { type: "string", default: "2.49" },
    out: { type: "string" },
  },
});
const url = positionals[0];
if (!url || !opts.results || !opts.db) throw new Error("usage: bun run solo.ts URL --results FILE --db FILE [--n 200] [--rate 2.49] [--out FILE]");
const N = Number(opts.n);
const RATE = Number(opts.rate);
const CONTEXT_MESSAGES = 20; // as eval.ts

const clean = (text: string) => text.replace(/^🎤 /u, "");
const db = new Database(opts.db, { readonly: true });
const messageOf = db.query<{ conversation_id: string; from_id: string }, [number]>("SELECT conversation_id, from_id FROM messages WHERE seq = ?1");
const conversation = db.query<{ id: string; kind: string; name: string | null; title: string | null }, [string]>(
  "SELECT id, kind, name, title FROM conversations WHERE id = ?1",
);
const members = db.query<{ participant_id: string }, [string]>(
  "SELECT participant_id FROM conversation_members WHERE conversation_id = ?1 ORDER BY participant_id",
);
const before = db.query<{ seq: number; from_id: string; text: string; created_at: number; deleted_at: number | null }, [string, number, number]>(
  "SELECT seq, from_id, text, created_at, deleted_at FROM messages WHERE conversation_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3",
);

function bodyOf(seq: number, draft: string): BoxCompleteBody {
  const m = messageOf.get(seq)!;
  const c = conversation.get(m.conversation_id)!;
  const messages = before
    .all(m.conversation_id, seq, CONTEXT_MESSAGES)
    .filter((b) => b.deleted_at === null)
    .reverse()
    .map((b) => ({ seq: b.seq, from: b.from_id, text: clean(b.text), createdAt: b.created_at }));
  return {
    v: 1,
    kind: "complete",
    me: m.from_id,
    conversation: {
      id: c.id,
      kind: c.kind as BoxCompleteBody["conversation"]["kind"],
      ...(c.name ? { name: c.name } : {}),
      ...(c.title ? { title: c.title } : {}),
      members: members.all(c.id).map((x) => x.participant_id),
    },
    messages,
    draft: { text: draft },
  };
}

const cuts = (await Bun.file(opts.results).text())
  .trim()
  .split("\n")
  .slice(0, N)
  .map((l) => JSON.parse(l) as { seq: number; draft: string });

const ms: number[] = [];
const started = performance.now();
for (const cut of cuts) {
  const body = bodyOf(cut.seq, cut.draft);
  const t = performance.now();
  // As eval.ts and complete() in server.ts send it.
  const res = await fetch(`${url}/completion`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: promptOf(body, body.draft.text),
      n_predict: 12,
      n_probs: 1,
      temperature: 0,
      stop: ["\n"],
      cache_prompt: true,
      repeat_penalty: 1.3,
      repeat_last_n: 32,
    }),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${await res.text()}`);
  await res.json();
  ms.push(performance.now() - t);
}
const elapsed = (performance.now() - started) / 1000;
ms.sort((a, b) => a - b);
const summary = {
  n: ms.length,
  elapsedS: Math.round(elapsed * 10) / 10,
  medianMs: Math.round(ms[Math.floor(ms.length / 2)]!),
  ratePerGpuHour: RATE,
  costPer1000: Math.round(((elapsed * RATE) / 3600 / ms.length) * 1000 * 1000) / 1000,
};
console.log(JSON.stringify(summary));
if (opts.out) writeFileSync(opts.out, JSON.stringify(summary) + "\n");
