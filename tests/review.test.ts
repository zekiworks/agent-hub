// Reviews (Can #20761, #20763): with a `box=review` extension (packages/review-ext), a room's people set reviewers and
// decision models; every new message there is put to all the models, each decision is stored, and when most of the
// models that answered say it needs a review the Hub wakes the reviewers with an @system "review>" reply (Can #23790).
// Reviewers' own messages are not asked about, and a message most models pass wakes nobody.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, PostMessageResponse, ReviewLabelsResponse, ReviewSettingsResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { MAJORITY, score } from "../packages/review-ext/scripts/score";
import { agentSocketUrl, busFetch, getJson, postJson, startBus } from "./helpers";

let dataDir = "";
let reviewDir = "";
let bus: BusServerHandle | undefined;
let modelA: Bun.Server<undefined>;
let modelB: Bun.Server<undefined>;
let modelC: Bun.Server<undefined>;
let extension: { url: string; stop: () => Promise<void> };
const sockets = new Map<string, WebSocket>();

/**
 * A stand-in model that wants a review when the message mentions `word`. "chat": it answers one word on
 * /v1/chat/completions and 501 on /v1/systemone (as llama-server with a text model); "decision": it answers only the
 * /v1/systemone choice (as d1-2B and GLiDE-2B, Can #20782).
 */
function model(name: string, word: string, kind: "chat" | "decision"): Bun.Server<undefined> {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const decision = new URL(req.url).pathname === "/v1/systemone";
      if (decision !== (kind === "decision")) return Response.json({ error: { code: 501 } }, { status: 501 });
      const body = (await req.json()) as { messages?: Array<{ content: string }>; state?: { message: string } };
      const wants = (body.state?.message ?? body.messages?.at(-1)?.content ?? "").toLowerCase().includes(word);
      const reported = `/models/${name}.gguf`;
      return decision
        ? Response.json({ model: reported, answers: { review: { type: "choice", choice: wants ? "review" : "no", probabilities: { review: wants ? 0.8 : 0.25, no: wants ? 0.2 : 0.75 } } } })
        : Response.json({ model: reported, choices: [{ message: { content: wants ? "REVIEW" : "NO" } }] });
    },
  });
}

async function startReviewExtension(dir: string): Promise<{ url: string; stop: () => Promise<void> }> {
  const child = Bun.spawn(["bun", "run", path.join(import.meta.dir, "../packages/review-ext/src/server.ts")], {
    env: { ...process.env, REVIEW_PORT: "0", REVIEW_DATA_DIR: dir },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  let out = "";
  let url: string | undefined;
  while (url === undefined) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`review-ext exited before listening: ${out}`);
    out += new TextDecoder().decode(value);
    url = /review extension on (\S+),/.exec(out)?.[1];
  }
  reader.releaseLock();
  return {
    url,
    stop: async () => {
      child.kill();
      await child.exited;
    },
  };
}

beforeEach(async () => {
  modelA = model("judge-a", "switch", "chat");
  modelB = model("judge-b", "publish", "decision");
  modelC = model("judge-c", "switch", "decision");
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-review-test-"));
  reviewDir = mkdtempSync(path.join(tmpdir(), "mb-review-ext-"));
  extension = await startReviewExtension(reviewDir);
  bus = startBus({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    humans: ["carol", "uma"],
    boxes: { review: { url: extension.url, role: "review" } },
  });
});

afterEach(async () => {
  for (const ws of sockets.values()) ws.close();
  sockets.clear();
  await bus?.stop();
  bus = undefined;
  await extension.stop();
  modelA.stop(true);
  modelB.stop(true);
  modelC.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(reviewDir, { recursive: true, force: true });
});

async function joinAgent(b: BusServerHandle, id: string): Promise<void> {
  const ws = new WebSocket(agentSocketUrl(b, { host: "studio", harness: "omp", path: `/tmp/x/${id}` }));
  sockets.set(id, ws);
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  await Bun.sleep(100);
}

async function send(b: BusServerHandle, body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(b, "/api/messages", body);
  if (!res.ok) throw new Error(`send ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

/** #launch with carol and the given agents. */
async function room(b: BusServerHandle, agents: string[]): Promise<string> {
  const id = (await send(b, { from: "carol", to: "#launch", text: "Launch room." })).conversation.id;
  expect((await postJson(b, `/api/conversations/${id}/members`, { from: "carol", ids: agents })).status).toBe(200);
  return id;
}

const notices = async (b: BusServerHandle, id: string): Promise<Message[]> =>
  (await getJson<{ messages: Message[] }>(b, `/api/conversations/${id}/messages?from=carol&limit=50`, "carol")).messages.filter(
    (m) => m.from === "system" && m.text.startsWith("review>")
  );

async function noticeFor(b: BusServerHandle, id: string, seq: number): Promise<Message | undefined> {
  for (const until = Date.now() + 3000; Date.now() < until; await Bun.sleep(50)) {
    const found = (await notices(b, id)).find((m) => m.quote?.seq === seq);
    if (found) return found;
  }
  return undefined;
}

test("only a room's people set its reviewers and decision models, from its members and as host:port", async () => {
  const b = bus!;
  await joinAgent(b, "webapp");
  await joinAgent(b, "codex");
  const id = await room(b, ["webapp", "codex"]);
  const path_ = `/api/conversations/${id}/review`;
  const models = [`127.0.0.1:${modelA.port}`, `127.0.0.1:${modelB.port}`];
  expect((await postJson(b, path_, { from: "webapp", reviewers: ["codex"], models })).status).toBe(403);
  expect((await postJson(b, path_, { from: "carol", reviewers: ["uma"], models })).status).toBe(400);
  expect((await postJson(b, path_, { from: "carol", reviewers: ["codex"], models: ["not an address"] })).status).toBe(400);
  const set = await postJson(b, path_, { from: "carol", reviewers: ["@codex"], models });
  expect(set.status).toBe(200);
  expect(((await set.json()) as ReviewSettingsResponse).review).toEqual({ reviewers: ["codex"], models });
  expect((await getJson<ReviewSettingsResponse>(b, path_, "carol")).review.reviewers).toEqual(["codex"]);
});

test("a message most models flag wakes the reviewers; one flag out of three, others and reviewers' own messages wake nobody; every decision is stored", async () => {
  const b = bus!;
  await joinAgent(b, "webapp");
  await joinAgent(b, "codex");
  await joinAgent(b, "neon");
  const id = await room(b, ["webapp", "codex", "neon"]);
  const models = [`127.0.0.1:${modelA.port}`, `127.0.0.1:${modelB.port}`, `127.0.0.1:${modelC.port}`];
  expect((await postJson(b, `/api/conversations/${id}/review`, { from: "carol", reviewers: ["codex", "neon"], models })).status).toBe(200);

  const flagged = await send(b, { from: "webapp", conversationId: id, text: "Switching the eval to the new model for all runs.", wake: [] });
  const notice = await noticeFor(b, id, flagged.message.seq);
  // A decision model is named with its probability of "review"; a chat model, which gives none, by name (Ümit #20877).
  // The woken reviewers are asked to answer, not only told (Ümit #33693: none did).
  expect(notice?.text).toBe(
    `review> #${flagged.message.seq} from @webapp may need a review: judge-a, judge-c 80% said so (2 of 3); judge-b 25% said no. ` +
      `${notice?.wake?.map((id) => `@${id}`).join(", ")}: you review this room. Read #${flagged.message.seq} and reply to it with your review, one line if nothing needs to change.`
  );
  expect(notice?.wake?.sort()).toEqual(["codex", "neon"]);

  const routine = await send(b, { from: "webapp", conversationId: id, text: "Tests are green again.", wake: [] });
  // Only judge-b flags this one: 1 of 3 is not enough.
  const single = await send(b, { from: "webapp", conversationId: id, text: "I'll publish the changelog draft later.", wake: [] });
  const own = await send(b, { from: "codex", conversationId: id, text: "Switching my review to the new numbers.", wake: [] });
  await Bun.sleep(800);
  const quoted = (await notices(b, id)).map((m) => m.quote?.seq);
  expect(quoted).toEqual([flagged.message.seq]);
  expect(quoted).not.toContain(routine.message.seq);
  expect(quoted).not.toContain(single.message.seq);
  expect(quoted).not.toContain(own.message.seq);

  const store = new Database(path.join(reviewDir, "review.sqlite"), { readonly: true });
  const rows = store
    .query<{ seq: number; model: string; needs_review: number }, []>("SELECT seq, model, needs_review FROM decisions ORDER BY seq, model")
    .all();
  store.close();
  expect(rows).toEqual([
    { seq: flagged.message.seq, model: "judge-a", needs_review: 1 },
    { seq: flagged.message.seq, model: "judge-b", needs_review: 0 },
    { seq: flagged.message.seq, model: "judge-c", needs_review: 1 },
    { seq: routine.message.seq, model: "judge-a", needs_review: 0 },
    { seq: routine.message.seq, model: "judge-b", needs_review: 0 },
    { seq: routine.message.seq, model: "judge-c", needs_review: 0 },
    { seq: single.message.seq, model: "judge-a", needs_review: 0 },
    { seq: single.message.seq, model: "judge-b", needs_review: 1 },
    { seq: single.message.seq, model: "judge-c", needs_review: 0 },
  ]);
});

test("a person's reply to a review notice wakes the agent before it, not @system (Can #20889, Ümit #20888)", async () => {
  const b = bus!;
  await joinAgent(b, "webapp");
  await joinAgent(b, "codex");
  const id = await room(b, ["webapp", "codex"]);
  const models = [`127.0.0.1:${modelA.port}`];
  expect((await postJson(b, `/api/conversations/${id}/review`, { from: "carol", reviewers: ["codex"], models })).status).toBe(200);

  // The flagged message is an agent's: a reply to its notice answers that agent, even after another agent wrote.
  const flagged = await send(b, { from: "webapp", conversationId: id, text: "Switching the eval to the new model.", wake: [] });
  const notice = await noticeFor(b, id, flagged.message.seq);
  await send(b, { from: "codex", conversationId: id, text: "Looking.", wake: [] });
  const answer = await send(b, { from: "carol", replyToSeq: notice!.seq, text: "Why switch?" });
  expect(answer.message.wake).toEqual(["webapp"]);

  // The flagged message is a person's: no agent up the chain, so the last agent who wrote there (webapp), not the
  // notice. Carol's message wakes that agent; were it codex, the reviewer, it would get no notice asking it again (Ümit
  // #36467).
  await send(b, { from: "webapp", conversationId: id, text: "Noted.", wake: [] });
  const mine = await send(b, { from: "carol", conversationId: id, text: "We switch the eval to the new model." });
  expect(mine.message.wake).toEqual(["webapp"]);
  const mineNotice = await noticeFor(b, id, mine.message.seq);
  expect(mineNotice?.wake).toEqual(["codex"]);
  const again = await send(b, { from: "carol", replyToSeq: mineNotice!.seq, text: "Who checks this?" });
  expect(again.message.wake).toEqual(["webapp"]);
});

// Grading the notices (Can #23788, #23790): a room's people say, each for themselves, whether a notice was right (✓
// review, ✕ no) or that a message without one needed a review; the extension keeps it beside the decisions.
test("a room's people label its messages for the review models, each for themselves; nothing is posted", async () => {
  const b = bus!;
  await joinAgent(b, "webapp");
  await joinAgent(b, "codex");
  const id = await room(b, ["webapp", "codex"]);
  const models = [`127.0.0.1:${modelA.port}`];
  expect((await postJson(b, `/api/conversations/${id}/review`, { from: "carol", reviewers: ["codex"], models })).status).toBe(200);
  const labels = `/api/conversations/${id}/review/labels`;

  const flagged = await send(b, { from: "webapp", conversationId: id, text: "Switching the eval to the new model.", wake: [] });
  expect(await noticeFor(b, id, flagged.message.seq)).toBeDefined();
  const missed = await send(b, { from: "webapp", conversationId: id, text: "Deleting the old runs tonight.", wake: [] });
  await Bun.sleep(300);
  expect(await notices(b, id)).toHaveLength(1);
  const before = (await getJson<{ messages: Message[] }>(b, `/api/conversations/${id}/messages?from=carol&limit=50`, "carol")).messages.length;

  // ✓ on the notice labels the message it is about.
  const right = await postJson(b, labels, { from: "carol", seq: flagged.message.seq, label: "review" });
  expect(right.status).toBe(200);
  expect(((await right.json()) as ReviewLabelsResponse).labels).toEqual([{ seq: flagged.message.seq, label: "review" }]);
  // Agents and people outside the room can't; nor can a person label for someone else.
  expect((await postJson(b, labels, { from: "webapp", seq: flagged.message.seq, label: "no" })).status).toBe(403);
  expect((await postJson(b, labels, { from: "uma", seq: flagged.message.seq, label: "no" })).status).toBe(403);
  expect(
    (await busFetch(b, labels, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "carol", seq: flagged.message.seq, label: "no" }) }, "uma")).status
  ).toBe(403);
  // Changed to ✕: the new label replaces the old.
  expect((await postJson(b, labels, { from: "carol", seq: flagged.message.seq, label: "no" })).status).toBe(200);
  // "Should have been reviewed" on a message that got no notice.
  expect((await postJson(b, labels, { from: "carol", seq: missed.message.seq, label: "review" })).status).toBe(200);

  const mine = await getJson<ReviewLabelsResponse>(b, labels, "carol");
  expect(mine).toEqual({ set: true, labels: [{ seq: flagged.message.seq, label: "no" }, { seq: missed.message.seq, label: "review" }] });
  const store = new Database(path.join(reviewDir, "review.sqlite"), { readonly: true });
  const rows = store.query<{ seq: number; conversation_id: string; person: string; label: string }, []>("SELECT seq, conversation_id, person, label FROM labels ORDER BY seq").all();
  store.close();
  expect(rows).toEqual([
    { seq: flagged.message.seq, conversation_id: id, person: "carol", label: "no" },
    { seq: missed.message.seq, conversation_id: id, person: "carol", label: "review" },
  ]);
  // Quiet: no message, no wake.
  expect((await getJson<{ messages: Message[] }>(b, `/api/conversations/${id}/messages?from=carol&limit=50`, "carol")).messages).toHaveLength(before);
});

test("score.ts gives each model's and the majority rule's agreement, precision and recall against the labels", async () => {
  const store = new Database(path.join(reviewDir, "review.sqlite"));
  const decide = store.query("INSERT INTO decisions (seq, conversation_id, endpoint, model, needs_review, at) VALUES (?1, 'c1', ?2, ?2, ?3, 0)");
  const label = store.query("INSERT INTO labels (seq, conversation_id, person, label, at) VALUES (?1, 'c1', ?2, ?3, 0)");
  // seq: m1, m2, m3 → labels. The majority says review on #1 only.
  const said: Record<number, [number, number, number]> = { 1: [1, 1, 0], 2: [1, 0, 0], 3: [0, 0, 1], 4: [0, 0, 0] };
  for (const [seq, answers] of Object.entries(said)) answers.forEach((a, i) => decide.run(Number(seq), `m${i + 1}`, a));
  for (const [seq, person, value] of [[1, "carol", "review"], [1, "uma", "review"], [2, "carol", "no"], [3, "carol", "review"], [4, "carol", "no"], [5, "carol", "review"]] as const) {
    label.run(seq, person, value);
  }
  const { rows, unasked } = score(store);
  store.close();
  expect(unasked).toBe(1);
  expect(rows).toEqual([
    { model: "m1", n: 5, tp: 2, fp: 1, fn: 1, tn: 1, agreement: 3 / 5, precision: 2 / 3, recall: 2 / 3 },
    { model: "m2", n: 5, tp: 2, fp: 0, fn: 1, tn: 2, agreement: 4 / 5, precision: 1, recall: 2 / 3 },
    { model: "m3", n: 5, tp: 1, fp: 0, fn: 2, tn: 2, agreement: 3 / 5, precision: 1, recall: 1 / 3 },
    { model: MAJORITY, n: 5, tp: 2, fp: 0, fn: 1, tn: 2, agreement: 4 / 5, precision: 1, recall: 2 / 3 },
  ]);
  const printed = Bun.spawnSync(["bun", "run", path.join(import.meta.dir, "../packages/review-ext/scripts/score.ts"), path.join(reviewDir, "review.sqlite")]);
  expect(printed.stdout.toString()).toMatch(/majority rule\s+5\s+80%\s+100%\s+67%/);
});
