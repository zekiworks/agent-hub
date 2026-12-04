// How well the review decision models do against people's labels (Can #23788, #23790): the ✓ / ✕ on review notices
// and "Should have been reviewed" on messages that got none, joined with every model's stored decision on the same
// message. Per model, at its own threshold (the decision it gave): agreement, precision and recall of "needs a review";
// plus "majority rule", the notice rule (most of the models that answered said so). Each person's label is one example.
//
//   bun run packages/review-ext/scripts/score.ts ~/.agent-bus/review/review.sqlite [--conversation ID]
//
// Labels on messages no model was asked about (a reviewer's own, before Review was set up) are counted apart.
import { Database } from "bun:sqlite";

export interface ScoreRow {
  model: string;
  /** Labels with a decision of this model. */
  n: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  /** (tp + tn) / n */
  agreement: number;
  /** tp / (tp + fp); null when it never said "review". */
  precision: number | null;
  /** tp / (tp + fn); null when no labelled message needed a review. */
  recall: number | null;
}

export const MAJORITY = "majority rule";

export function score(db: Database, conversationId?: string): { rows: ScoreRow[]; unasked: number } {
  const where = conversationId === undefined ? "" : "WHERE l.conversation_id = ?1";
  const args = conversationId === undefined ? [] : [conversationId];
  const pairs = db
    .query<{ model: string; said: number; label: string }, string[]>(
      `SELECT d.model AS model, d.needs_review AS said, l.label AS label
       FROM labels l JOIN decisions d ON d.seq = l.seq AND d.conversation_id = l.conversation_id ${where}`
    )
    .all(...args);
  const majority = db
    .query<{ said: number; label: string }, string[]>(
      `SELECT CASE WHEN 2 * SUM(d.needs_review) > COUNT(*) THEN 1 ELSE 0 END AS said, l.label AS label
       FROM labels l JOIN decisions d ON d.seq = l.seq AND d.conversation_id = l.conversation_id ${where}
       GROUP BY l.seq, l.person`
    )
    .all(...args);
  const unasked =
    db
      .query<{ n: number }, string[]>(
        `SELECT COUNT(*) AS n FROM labels l ${where ? `${where} AND` : "WHERE"}
         NOT EXISTS (SELECT 1 FROM decisions d WHERE d.seq = l.seq AND d.conversation_id = l.conversation_id)`
      )
      .get(...args)?.n ?? 0;
  const byModel = new Map<string, Array<{ said: number; label: string }>>();
  for (const p of pairs) byModel.set(p.model, [...(byModel.get(p.model) ?? []), p]);
  const rows = [...byModel.keys()].sort().map((model) => row(model, byModel.get(model)!));
  if (majority.length > 0) rows.push(row(MAJORITY, majority));
  return { rows, unasked };
}

function row(model: string, pairs: Array<{ said: number; label: string }>): ScoreRow {
  const count = (said: number, label: string) => pairs.filter((p) => p.said === said && p.label === label).length;
  const tp = count(1, "review");
  const fp = count(1, "no");
  const fn = count(0, "review");
  const tn = count(0, "no");
  return {
    model,
    n: pairs.length,
    tp,
    fp,
    fn,
    tn,
    agreement: (tp + tn) / pairs.length,
    precision: tp + fp > 0 ? tp / (tp + fp) : null,
    recall: tp + fn > 0 ? tp / (tp + fn) : null,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--conversation");
  const conversationId = at >= 0 ? args[at + 1] : undefined;
  const file = args.find((a, i) => !a.startsWith("--") && (at < 0 || i !== at + 1));
  if (!file || (at >= 0 && !conversationId)) {
    console.error("usage: bun run packages/review-ext/scripts/score.ts path/to/review.sqlite [--conversation ID]");
    process.exit(2);
  }
  const db = new Database(file, { readonly: true });
  const { rows, unasked } = score(db, conversationId);
  db.close();
  const pct = (v: number | null) => (v === null ? "–" : `${Math.round(v * 100)}%`);
  const table = [
    ["model", "labels", "agreement", "precision", "recall", "tp", "fp", "fn", "tn"],
    ...rows.map((r) => [r.model, String(r.n), pct(r.agreement), pct(r.precision), pct(r.recall), String(r.tp), String(r.fp), String(r.fn), String(r.tn)]),
  ];
  const widths = table[0]!.map((_, c) => Math.max(...table.map((line) => line[c]!.length)));
  for (const line of table) console.log(line.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]!) : cell.padStart(widths[c]!))).join("  "));
  if (rows.length === 0) console.log("No labels on messages the models were asked about yet.");
  if (unasked > 0) console.log(`${unasked} label(s) on messages no model was asked about are left out.`);
}
