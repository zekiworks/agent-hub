// Reviews (Can #20761, #20763): with a `box=review` extension (packages/review-ext), a room's people set reviewers and
// decision models; every new message there is put to all the models, each decision is stored, and when most of the
// models that answered say it needs a review the Hub wakes the reviewers with an @system "review>" reply (Can #23790).
// Reviewers' own messages are not asked about, and a message most models pass wakes nobody.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { requestCheck, verdictOf, type Message, type PostMessageResponse, type ReviewLabelsResponse, type ReviewSettingsResponse, type TasksResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { MAJORITY, score } from "../packages/review-ext/scripts/score";
import { agentSocketUrl, busFetch, getJson, postJson, startBus, startTaskExtension, type TaskExtension } from "./helpers";

let dataDir = "";
let reviewDir = "";
let bus: BusServerHandle | undefined;
let modelA: Bun.Server<undefined>;
let modelB: Bun.Server<undefined>;
let modelC: Bun.Server<undefined>;
let extension: { url: string; stop: () => Promise<void> };
let tasks: TaskExtension;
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

async function startReviewExtension(dir: string, env: Record<string, string> = {}): Promise<{ url: string; stop: () => Promise<void> }> {
  const child = Bun.spawn(["bun", "run", path.join(import.meta.dir, "../packages/review-ext/src/server.ts")], {
    env: { ...process.env, REVIEW_PORT: "0", REVIEW_DATA_DIR: dir, ...env },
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
  tasks = await startTaskExtension(dataDir);
  bus = startBus({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    humans: ["carol", "uma"],
    taskExtension: tasks.url,
    boxes: { review: { url: extension.url, role: "review" } },
  });
});

afterEach(async () => {
  for (const ws of sockets.values()) ws.close();
  sockets.clear();
  await bus?.stop();
  bus = undefined;
  await extension.stop();
  await tasks.stop();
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

/** An approval `from` files for carol there (only such a one is a request for a yes; Can #50555): its number. */
const file = async (b: BusServerHandle, body: Record<string, unknown>): Promise<number> => (await send(b, { wake: [], ...body, task: { type: "approval" } })).message.seq;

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
  expect(((await set.json()) as ReviewSettingsResponse).review).toEqual({ reviewers: ["codex"], models, checkers: [] });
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

/** Message `seq` as the room shows it, once `ok`. */
async function shown(b: BusServerHandle, id: string, seq: number, ok: (m: Message) => boolean): Promise<Message> {
  let found: Message | undefined;
  for (const until = Date.now() + 3000; Date.now() < until; await Bun.sleep(30)) {
    const { messages } = await getJson<{ messages: Message[] }>(b, `/api/conversations/${id}/messages?from=carol&limit=50`, "carol");
    found = messages.find((m) => m.seq === seq);
    if (found && ok(found)) return found;
  }
  throw new Error(`#${seq} never got there: ${JSON.stringify(found?.ext)}`);
}
const verdicts = (m: Message) => requestCheck(m)?.reviews.map((r) => [r.by, r.verdict, r.text]);
const reviewed = (n: number) => (m: Message) => requestCheck(m)?.reviews.length === n;

test("a request for a yes is checked by the first checker there, whatever the models say; its verdict stands on the request; neither it nor the person's Approved is checked (Ümit #50046)", async () => {
  const b = bus!;
  for (const agent of ["webapp", "zeki", "codex"]) await joinAgent(b, agent);
  const id = await room(b, ["webapp", "zeki", "codex"]);
  const set = (body: Record<string, unknown>) => postJson(b, `/api/conversations/${id}/review`, { from: "carol", reviewers: [], models: [], ...body });
  expect((await set({ checkers: ["uma"] })).status).toBe(400);
  expect((await set({ checkers: ["zeki", "codex"] })).status).toBe(200);
  // An open page from before that knows nothing of them does not take them away.
  expect(((await (await set({})).json()) as ReviewSettingsResponse).review.checkers).toEqual(["zeki", "codex"]);

  const ask = await file(b, { from: "webapp", conversationId: id, text: "@carol the page is ready. May I put it live tonight?" });
  const notice = (await noticeFor(b, id, ask))!;
  expect(notice.wake).toEqual(["zeki"]);
  expect(notice.text).toStartWith(`review> @webapp asks carol for a yes. @zeki: check #${ask} first. Reply to this message, beginning with`);
  expect(requestCheck(await shown(b, id, ask, (m) => !!requestCheck(m)))).toEqual({ checkers: ["zeki", "codex"], asked: "zeki", notice: notice.seq, room: id, revision: 0, reviews: [] });

  // Its answer, which asks for a yes in passing, starts no check of its own.
  const first = (await send(b, { from: "zeki", replyToSeq: ask, text: "✕ Changes needed: the date is wrong.\n\n@carol please approve only after that.", wake: [] })).message.seq;
  expect(verdicts(await shown(b, id, ask, reviewed(1)))).toEqual([["zeki", "changes", "the date is wrong."]]);
  // To the notice, too; what it says later without a verdict does not take one away.
  await send(b, { from: "zeki", replyToSeq: notice.seq, text: "**✓ Review approved.** The date is right now.", wake: [] });
  await shown(b, id, ask, (m) => requestCheck(m)?.reviews[0]?.verdict === "approved");
  await send(b, { from: "zeki", replyToSeq: ask, text: "I looked at the phone as well.", wake: [] });
  // The other checker's word stands beside it; anyone else's and the asker's own do not count.
  await send(b, { from: "webapp", replyToSeq: ask, text: "✓ Review approved by me", wake: [] });
  const second = (await send(b, { from: "codex", replyToSeq: ask, text: "Review approved", wake: [] })).message.seq;
  expect(verdicts(await shown(b, id, ask, reviewed(2)))).toEqual([["codex", "approved", ""], ["zeki", "approved", "The date is right now."]]);

  await send(b, { from: "carol", replyToSeq: ask, text: "Approved." });
  await Bun.sleep(500);
  expect((await notices(b, id)).map((m) => m.seq)).toEqual([notice.seq]);

  // Changed so that it asks for a yes itself, it still starts no check.
  expect((await postJson(b, `/api/messages/${first}/edit`, { from: "zeki", text: "✕ Changes needed: the date.\n\n@carol may I tell them?" })).status).toBe(200);
  await Bun.sleep(300);
  expect((await notices(b, id)).length).toBe(1);

  // A verdict taken back is gone.
  expect((await postJson(b, `/api/messages/${second}/delete`, { from: "codex" })).status).toBe(200);
  await shown(b, id, ask, reviewed(1));

  // The first in the list does not check its own request.
  const own = await file(b, { from: "zeki", conversationId: id, text: "@carol shall I send the letter?" });
  expect((await noticeFor(b, id, own))!.wake).toEqual(["codex"]);
  // A question in words is no request, whatever it says (Can #50555).
  await send(b, { from: "webapp", conversationId: id, text: "@carol may I restart it? I need your approval.", wake: [] });
  await Bun.sleep(500);
  expect((await notices(b, id)).length).toBe(2);
});

test("a room that chose nothing has the Hub's own checkers; with none of them in the room the request says so (Codex #50048)", async () => {
  await extension.stop();
  extension = await startReviewExtension(reviewDir, { REVIEW_CHECKERS: "codex, @zeki" });
  await bus!.stop();
  sockets.clear();
  const b = (bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"], taskExtension: tasks.url, boxes: { review: { url: extension.url, role: "review" } } }));
  for (const agent of ["webapp", "codex"]) await joinAgent(b, agent);
  // Nobody chose anything here: the Hub's own checkers.
  const id = await room(b, ["webapp", "codex"]);
  const ask = await file(b, { from: "webapp", conversationId: id, text: "@carol may I spend $5?", wake: ["codex"] });
  // Woken by the request itself too: that turn knew nothing of the verdict (antigravity-benchmark #50089).
  expect((await noticeFor(b, id, ask))!.wake).toEqual(["codex"]);
  await send(b, { from: "codex", replyToSeq: ask, text: "✓ Review approved: within the budget.", wake: [] });
  await shown(b, id, ask, reviewed(1));
  // In the Inbox's list too, whose messages are the Tasks service's copies.
  const listed = await getJson<{ messages: Message[] }>(b, "/api/tasks?box=mine&state=open", "carol");
  expect(listed.messages.map((m) => [m.seq, verdicts(m)])).toEqual([[ask, [["codex", "approved", "within the budget."]]]]);

  const apart = (await send(b, { from: "carol", to: "#apart", text: "Just us." })).conversation.id;
  await postJson(b, `/api/conversations/${apart}/members`, { from: "carol", ids: ["webapp"] });
  const alone = await file(b, { from: "webapp", conversationId: apart, text: "@carol may I tell them the secret plan?" });
  expect((await noticeFor(b, apart, alone))!).toMatchObject({ wake: [], text: expect.stringContaining("Nobody could check it first: @codex or @zeki is not in this conversation.") });
  expect(requestCheck(await shown(b, apart, alone, (m) => !!requestCheck(m)))).toEqual({ checkers: ["codex", "zeki"], room: apart, revision: 0, reviews: [] });
  expect((await notices(b, id)).some((m) => m.text.includes("secret"))).toBe(false);
});

test("only an explicit approval is one: not a tick, a quote, a condition, or one with a refusal after it (Codex #50088)", () => {
  const verdicts: Array<[string, string, string]> = [
    ["✓ Review approved: it prints cleanly.\nMore.", "approved", "it prints cleanly."],
    ["**✓ Review approved.**\n\nThe price is right.", "approved", "The price is right."],
    ["Review approved", "approved", ""],
    ["> ✓ Review approved.\n\nChanges needed: the price is wrong.", "changes", "the price is wrong."],
    ["✓ Review approved.\n\n✕ Changes needed: the price.", "changes", "the price."],
    ["✕ Changes needed: the date", "changes", "the date"],
    ["Not approved: too dear", "changes", "too dear"],
    ["✓ Tests pass, but not approved.", "said", "✓ Tests pass, but not approved."],
    ["✓ Review approved once the price is right", "said", "✓ Review approved once the price is right"],
    ["✓ Review approved, but only for ten", "said", "✓ Review approved, but only for ten"],
    ["Review approved\nonly if the price is reduced.", "said", "Review approved"],
    ["✓ Review approved:\n\n- once the date is right", "said", "✓ Review approved:"],
    ["Review approved? No.", "said", "Review approved? No."],
    ["Review approved: no.", "said", "Review approved: no."],
    ["Review approved: no changes needed.", "approved", "no changes needed."],
    ["LGTM", "said", "LGTM"],
    ["I am looking at it.", "said", "I am looking at it."],
  ];
  expect(verdicts.map(([text]) => [text, verdictOf(text).verdict, verdictOf(text).text])).toEqual(verdicts);
});

test("a verdict that moved to another room leaves its request; a whole thread keeps both (Codex #50088)", async () => {
  const b = bus!;
  for (const agent of ["webapp", "codex"]) await joinAgent(b, agent);
  const id = await room(b, ["webapp", "codex"]);
  const other = (await send(b, { from: "carol", to: "#printing", text: "Printing." })).conversation.id;
  await postJson(b, `/api/conversations/${other}/members`, { from: "carol", ids: ["webapp", "codex", "uma"] });
  for (const place of [id, other]) await postJson(b, `/api/conversations/${place}/review`, { from: "carol", reviewers: [], models: [], checkers: ["codex"] });
  const approve = async (seq: number) => (await send(b, { from: "codex", replyToSeq: seq, text: "✓ Review approved: SECRET supplier agrees.", wake: [] })).message.seq;

  const left = await file(b, { from: "webapp", conversationId: id, text: "@carol may I print ten?" });
  expect(await noticeFor(b, id, left)).toBeDefined();
  const gone = await approve(left);
  await shown(b, id, left, reviewed(1));
  expect((await postJson(b, `/api/messages/${gone}/move`, { from: "carol", toConversationId: other, withAnswers: false })).status).toBe(200);
  expect(requestCheck(await shown(b, id, left, reviewed(0)))!.asked).toBe("codex");

  // A thread goes with all that is in it.
  const start = (await send(b, { from: "carol", conversationId: id, text: "Posters, please." })).message.seq;
  const both = await file(b, { from: "webapp", replyToSeq: start, text: "@carol may I print ten?" });
  expect(await noticeFor(b, id, both)).toBeDefined();
  await approve(both);
  await shown(b, id, both, reviewed(1));
  const before = (await notices(b, other)).length;
  const thread = await postJson(b, `/api/messages/${start}/move-thread`, { from: "carol", toConversationId: other });
  expect([thread.status, await thread.text()]).toEqual([200, expect.anything()]);
  expect(verdicts(await shown(b, other, both, reviewed(1)))).toEqual([["codex", "approved", "SECRET supplier agrees."]]);
  await Bun.sleep(300);
  // Its own notice came along; no other was written.
  expect((await notices(b, other)).length).toBe(before + 1);
}, 20_000);

test("an approval one of two gave moves with its thread: the other's Inbox has it there, and only the other is still asked (Codex #50580)", async () => {
  const b = bus!;
  for (const agent of ["webapp", "codex"]) await joinAgent(b, agent);
  const id = await room(b, ["webapp", "codex"]);
  const make = async (name: string, ids: string[]): Promise<string> => {
    const made = (await send(b, { from: "carol", to: name, text: "Here." })).conversation.id;
    await postJson(b, `/api/conversations/${made}/members`, { from: "carol", ids });
    await postJson(b, `/api/conversations/${made}/review`, { from: "carol", reviewers: [], models: [], checkers: ["codex"] });
    return made;
  };
  const other = await make("#presses", ["webapp", "codex", "uma"]);
  const closed = await make("#safe", ["webapp", "codex"]);
  expect((await postJson(b, `/api/conversations/${closed}/project`, { from: "carol", visibility: "private" })).status).toBe(200);
  await postJson(b, `/api/conversations/${id}/members`, { from: "carol", ids: ["uma"] });
  await postJson(b, `/api/conversations/${id}/review`, { from: "carol", reviewers: [], models: [], checkers: ["codex"] });
  const mine = (who: string) => getJson<TasksResponse>(b, "/api/tasks?box=mine&state=open", who);
  const numbers = async () => {
    const both = await Promise.all(["mine", "assigned"].map((box) => getJson<TasksResponse>(b, `/api/tasks?box=${box}&state=open`, "uma")));
    return both.map(({ open, unread }) => [open, unread]);
  };
  const before = await numbers();

  for (const reviewedFirst of [false, true]) {
    const start = (await send(b, { from: "carol", conversationId: id, text: "Posters, please." })).message.seq;
    const ask = await file(b, { from: "webapp", replyToSeq: start, text: "@carol @uma Print five." });
    expect((await noticeFor(b, id, ask))!.text).toContain("carol or uma still decides");
    if (reviewedFirst) {
      await send(b, { from: "codex", replyToSeq: ask, text: "✓ Review approved: five is right.", wake: [] });
      await shown(b, id, ask, reviewed(1));
    }
    expect((await postJson(b, `/api/tasks/${ask}/done`, { from: "carol" })).status).toBe(200);
    expect((await postJson(b, `/api/messages/${start}/move-thread`, { from: "carol", toConversationId: other })).status).toBe(200);
    const moved = await shown(b, other, ask, (m) => !!requestCheck(m));
    if (reviewedFirst) expect(verdicts(moved)).toEqual([["codex", "approved", "five is right."]]);
    else {
      let again: Message | undefined;
      for (let i = 0; i < 100 && !again; i++) {
        again = (await notices(b, other)).find((m) => m.quote?.seq === ask && !m.text.includes("carol"));
        if (!again) await Bun.sleep(30);
      }
      expect(again!.text).toContain("asks uma for a yes");
      expect(again!.text).toEndWith("uma still decides.");
    }
    const inbox = await mine("uma");
    const listed = inbox.messages.find((m) => m.seq === ask)!;
    expect([listed.conversationId, requestCheck(listed)?.room, listed.task!.assignees.map((a) => a.state)]).toEqual([other, other, ["done", "open"]]);
    expect(inbox.conversations.some((c) => c.id === other && c.members.includes("uma"))).toBe(true);
    expect((await mine("carol")).messages.some((m) => m.seq === ask)).toBe(false);

    // On to where uma may not read: gone from her Inbox, and from its number.
    expect(await numbers()).toEqual(before.map(([open, unread]) => [open! + 1, unread! + 1]));
    expect((await postJson(b, `/api/messages/${start}/move-thread`, { from: "carol", toConversationId: closed })).status).toBe(200);
    const left = await mine("uma");
    expect([left.messages.some((m) => m.seq === ask), left.conversations.some((c) => c.id === closed)]).toEqual([false, false]);
    expect(await numbers()).toEqual(before);
  }
}, 30_000);

test("a person's plain answer to a request goes to no model either (Codex #50090)", async () => {
  const b = bus!;
  const judge = model("judge-approve", "approved", "decision");
  try {
    for (const agent of ["webapp", "codex", "neon"]) await joinAgent(b, agent);
    const id = await room(b, ["webapp", "codex", "neon"]);
    const set = { from: "carol", reviewers: ["neon"], models: [`127.0.0.1:${judge.port}`], checkers: ["codex"] };
    expect((await postJson(b, `/api/conversations/${id}/review`, set)).status).toBe(200);
    const ask = await file(b, { from: "webapp", conversationId: id, text: "@carol may I print ten?" });
    const notice = (await noticeFor(b, id, ask))!;
    await send(b, { from: "carol", replyToSeq: ask, text: "Approved." });
    // Said on its own it is a message like any other.
    const other = (await send(b, { from: "carol", conversationId: id, text: "The budget is approved for all of us." })).message.seq;
    expect((await noticeFor(b, id, other))!.wake).toEqual(["neon"]);
    expect((await notices(b, id)).map((m) => m.seq)).toHaveLength(2);
    expect(notice.wake).toEqual(["codex"]);
  } finally {
    judge.stop(true);
  }
});
