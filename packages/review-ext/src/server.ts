// Agent Hub's review extension (Can #20761, #20763). It keeps each room's reviewers and decision models and, for every
// new message there, asks all the room's models at once whether the message needs a review: a design decision, an
// impactful claim, or an impactful decision (stop work, switch model, …). Every model's decision is stored (message
// number, model, decision). When most of the models that answered say it needs a review (2 of 3, 2 of 2, 1 of 1), the
// answer names the reviewers and the Hub wakes them with an @system "review>" reply to the message.
// It also keeps people's labels of those decisions (Can #23788, #23790): ✓ / ✕ on a notice, "Should have been
// reviewed" on a message that got none; scripts/score.ts measures each model against them.
//
//   REVIEW_PORT=7836 REVIEW_MODELS=d1-2B=127.0.0.1:9963,GLiDE-2B=127.0.0.1:9966 \
//     bun run packages/review-ext/src/server.ts
//   agent-hub serve … --ext review=http://127.0.0.1:7836,box=review
//
// It also keeps who checks a request for a person's yes (Ümit #50046): REVIEW_CHECKERS=codex,zeki for every room that
// did not choose its own. The Hub asks the first of them who is there and did not write it; no model is asked.
//
// Its data is in REVIEW_DATA_DIR, else review/ in the Hub's data folder (AGENT_HUB_DATA_DIR, else hubHome()).
//
// A decision model is a llama-server (or any OpenAI-style chat server) at host:port. Messages written by a reviewer
// are not asked about, so two reviewers never wake each other in turn.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { BoxReviewBody, BoxReviewResponse, ReviewLabel, ReviewLabelsResponse, ReviewModel, ReviewSettings } from "@agent-bus/protocol";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { endWithHub } from "../../protocol/src/parent";
import { askModel } from "./decide";

const PORT = Number(process.env.REVIEW_PORT ?? 7836);
const DATA_DIR = process.env.REVIEW_DATA_DIR ?? path.join(hubEnv("DATA_DIR") ?? hubHome(), "review");

/**
 * The decision models offered by name in a room's Review section (Ümit #20811, #20816): REVIEW_MODELS, "name=host:port"
 * pairs separated by commas, e.g. "d1-2B=127.0.0.1:9963,GLiDE-2B=127.0.0.1:9966". A room can still add another
 * host:port by hand; it shows under its address.
 */
const OFFERED = (process.env.REVIEW_MODELS ?? "")
  .split(",")
  .map((pair) => pair.trim().split("="))
  .filter((p): p is [string, string] => p.length === 2 && Boolean(p[0]?.trim()) && Boolean(p[1]?.trim()))
  .map(([name, address]) => ({ name: name.trim(), address: address.trim() }));

/** Who checks requests for a yes where the room did not choose: REVIEW_CHECKERS, ids separated by commas. */
const CHECKERS = (process.env.REVIEW_CHECKERS ?? "")
  .split(",")
  .map((id) => id.trim().replace(/^@/, "").toLowerCase())
  .filter(Boolean);

/** Whether a model answers now: llama-server's /health, or /v1/models for servers without it. */
async function answers(address: string): Promise<boolean> {
  for (const probe of ["/health", "/v1/models"]) {
    const ok = await fetch(`http://${address}${probe}`, { signal: AbortSignal.timeout(1500) }).then(
      (res) => res.ok,
      () => false
    );
    if (ok) return true;
  }
  return false;
}

/** The name a decision is stored and shown under: the offered name (as in the Review section), else what it reports. */
function nameOf(reported: unknown, endpoint: string): string {
  return OFFERED.find((m) => m.address === endpoint)?.name ?? modelName(reported, endpoint);
}

async function available(): Promise<ReviewModel[]> {
  return Promise.all(OFFERED.map(async (m) => ({ ...m, online: await answers(m.address) })));
}

mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, "review.sqlite"));
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    conversation_id TEXT PRIMARY KEY,
    reviewers TEXT NOT NULL,
    models TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS decisions (
    seq INTEGER NOT NULL,
    conversation_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    model TEXT NOT NULL,
    needs_review INTEGER NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (seq, endpoint)
  );
`);
// The decision model's probability of "needs a review" (Ümit #20877); null for a chat model's one-word answer.
if (!db.query<{ name: string }, []>("PRAGMA table_info(decisions)").all().some((c) => c.name === "p")) db.exec("ALTER TABLE decisions ADD COLUMN p REAL");
// Who checks requests for a yes there (Ümit #50046); null: not chosen, so CHECKERS.
if (!db.query<{ name: string }, []>("PRAGMA table_info(settings)").all().some((c) => c.name === "checkers")) db.exec("ALTER TABLE settings ADD COLUMN checkers TEXT");
// People's grades of the decisions (Can #23788, #23790), beside them so the models can be measured and fine-tuned
// (scripts/score.ts): one per person and message, "review" (it needed one) or "no"; a new one replaces the old.
db.exec(`
  CREATE TABLE IF NOT EXISTS labels (
    seq INTEGER NOT NULL,
    conversation_id TEXT NOT NULL,
    person TEXT NOT NULL,
    label TEXT NOT NULL CHECK (label IN ('review', 'no')),
    at INTEGER NOT NULL,
    PRIMARY KEY (seq, person)
  );
`);

export function settingsOf(conversationId: string): ReviewSettings {
  const row = db
    .query<{ reviewers: string; models: string; checkers: string | null }, [string]>("SELECT reviewers, models, checkers FROM settings WHERE conversation_id = ?1")
    .get(conversationId);
  const list = (json: string | null | undefined, otherwise: string[]): string[] => (json ? (JSON.parse(json) as string[]) : otherwise);
  return { reviewers: list(row?.reviewers, []), models: list(row?.models, []), checkers: list(row?.checkers, CHECKERS) };
}

function saveSettings(conversationId: string, settings: Omit<ReviewSettings, "checkers"> & { checkers?: string[] }, by: string): void {
  db.query(
    `INSERT INTO settings (conversation_id, reviewers, models, updated_by, updated_at, checkers) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(conversation_id) DO UPDATE SET reviewers = ?2, models = ?3, updated_by = ?4, updated_at = ?5, checkers = COALESCE(?6, checkers)`
  ).run(conversationId, JSON.stringify(settings.reviewers), JSON.stringify(settings.models), by, Date.now(), settings.checkers ? JSON.stringify(settings.checkers) : null);
}

/** Whether a room's messages are put to its models, and `person`'s labels there. */
function labelsOf(conversationId: string, person: string): ReviewLabelsResponse {
  const { reviewers, models } = settingsOf(conversationId);
  const labels = db
    .query<{ seq: number; label: ReviewLabel }, [string, string]>("SELECT seq, label FROM labels WHERE conversation_id = ?1 AND person = ?2 ORDER BY seq")
    .all(conversationId, person);
  return { set: reviewers.length > 0 && models.length > 0, labels };
}

/** The Hub has checked that `person` is a member writing for themselves; null takes their label back. */
function saveLabel(conversationId: string, seq: number, person: string, label: ReviewLabel | null): void {
  if (label === null) db.query("DELETE FROM labels WHERE seq = ?1 AND person = ?2").run(seq, person);
  else {
    db.query(
      `INSERT INTO labels (seq, conversation_id, person, label, at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(seq, person) DO UPDATE SET conversation_id = ?2, label = ?4, at = ?5`
    ).run(seq, conversationId, person, label, Date.now());
  }
}

/** A model's short name: the file or id it reports, without its folder and ".gguf"; else its address. */
function modelName(reported: unknown, endpoint: string): string {
  if (typeof reported !== "string" || !reported.trim()) return endpoint;
  return path.basename(reported.trim()).replace(/\.gguf$/i, "");
}

/** One model's stored decision. */
interface Decision {
  endpoint: string;
  model: string;
  needsReview: boolean;
  /** A decision model's probability of "review", 0–1; a chat model gives none. */
  p?: number;
}

async function ask(endpoint: string, from: string, text: string): Promise<Decision | undefined> {
  try {
    const answer = await askModel(endpoint, from, text);
    if (!answer) return undefined;
    const { reported, ...decision } = answer;
    return { endpoint, model: nameOf(reported, endpoint), ...decision };
  } catch (error) {
    console.error(`review: ${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function review(body: BoxReviewBody): Promise<BoxReviewResponse> {
  if (body.v !== 1 || body.kind !== "review") return { reviewers: [] };
  const { reviewers, models, checkers } = settingsOf(body.conversation.id);
  if (body.asks?.length && checkers.length > 0) return { reviewers: [], checkers };
  const from = body.message.from;
  const targets = reviewers.filter((id) => id !== from && body.conversation.members.includes(id));
  if (models.length === 0 || targets.length === 0 || reviewers.includes(from) || !body.message.text.trim()) return { reviewers: [] };
  const decisions = (await Promise.all(models.map((endpoint) => ask(endpoint, from, body.message.text)))).filter((d) => d !== undefined);
  const at = Date.now();
  const store = db.query(
    "INSERT OR REPLACE INTO decisions (seq, conversation_id, endpoint, model, needs_review, at, p) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
  );
  for (const d of decisions) store.run(body.message.seq, body.conversation.id, d.endpoint, d.model, d.needsReview ? 1 : 0, at, d.p ?? null);
  const yes = decisions.filter((d) => d.needsReview);
  // Most of the models that answered must agree: with one yes out of three, half of a week's notices on our Hub were
  // noise, from each model in turn (Can #23785, #23790).
  if (yes.length * 2 <= decisions.length) return { reviewers: [] };
  // Each model with how sure it was that the message needs a review, where it says (Ümit #20877).
  const named = (d: Decision) => (d.p === undefined ? d.model : `${d.model} ${Math.round(d.p * 100)}%`);
  const no = decisions.filter((d) => !d.needsReview);
  return {
    reviewers: targets,
    text:
      `#${body.message.seq} from @${from} may need a review: ${yes.map(named).join(", ")} said so (${yes.length} of ${decisions.length})` +
      (no.length > 0 ? `; ${no.map(named).join(", ")} said no.` : "."),
  };
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

if (import.meta.main) {
  const server = Bun.serve({
    port: PORT,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      try {
        if (req.method === "GET" && url.pathname === "/settings") {
          const id = url.searchParams.get("conversation") ?? "";
          return json({ ...settingsOf(id), available: await available() });
        }
        if (req.method === "POST" && url.pathname === "/settings") {
          const body = (await req.json()) as Partial<ReviewSettings> & { conversationId?: string; by?: string };
          if (typeof body.conversationId !== "string" || !Array.isArray(body.reviewers) || !Array.isArray(body.models)) {
            return json({ error: "conversationId, reviewers and models are needed" }, 400);
          }
          saveSettings(body.conversationId, { reviewers: body.reviewers, models: body.models, checkers: Array.isArray(body.checkers) ? body.checkers : undefined }, String(body.by ?? ""));
          return json({ ...settingsOf(body.conversationId), available: await available() });
        }
        if (req.method === "GET" && url.pathname === "/labels") {
          return json(labelsOf(url.searchParams.get("conversation") ?? "", url.searchParams.get("person") ?? ""));
        }
        if (req.method === "POST" && url.pathname === "/labels") {
          const { conversationId, seq, person, label } = (await req.json()) as { conversationId?: unknown; seq?: unknown; person?: unknown; label?: unknown };
          if (typeof conversationId !== "string" || typeof person !== "string" || !person || typeof seq !== "number" || !Number.isSafeInteger(seq)) {
            return json({ error: "conversationId, seq and person are needed" }, 400);
          }
          if (label !== "review" && label !== "no" && label !== null) return json({ error: 'label is "review", "no" or null' }, 400);
          saveLabel(conversationId, seq, person, label);
          return json(labelsOf(conversationId, person));
        }
        if (req.method === "POST" && url.pathname === "/review") return json(await review((await req.json()) as BoxReviewBody));
        return json({ error: "GET /settings, POST /settings, GET /labels, POST /labels or POST /review" }, 404);
      } catch (error) {
        console.error(`review: ${url.pathname}: ${error instanceof Error ? error.message : String(error)}`);
        return json({ error: "the review extension failed" }, 500);
      }
    },
  });
  console.log(`review extension on http://127.0.0.1:${server.port}, data in ${DATA_DIR}`);
  endWithHub();
}
