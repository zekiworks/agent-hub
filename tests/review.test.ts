// Reviews (Can #20761, #20763): with a `box=review` extension (packages/review-ext), a room's people set reviewers and
// decision models; every new message there is put to all the models, each decision is stored, and when most of the
// models that answered say it needs a review the Hub wakes the reviewers with an @system "review>" reply (Can #23790).
// Reviewers' own messages are not asked about, and a message most models pass wakes nobody.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, PostMessageResponse, ReviewSettingsResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { agentSocketUrl, getJson, postJson, startBus } from "./helpers";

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
  expect(notice?.text).toBe(`review> #${flagged.message.seq} from @webapp may need a review: judge-a, judge-c 80% said so (2 of 3); judge-b 25% said no.`);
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

  // The flagged message is a person's: no agent up the chain, so the last agent who wrote there (codex), not the notice.
  const mine = await send(b, { from: "carol", conversationId: id, text: "We switch the eval to the new model." });
  const mineNotice = await noticeFor(b, id, mine.message.seq);
  const again = await send(b, { from: "carol", replyToSeq: mineNotice!.seq, text: "Who checks this?" });
  expect(again.message.wake).toEqual(["codex"]);
});
