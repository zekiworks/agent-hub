// Agents waking each other in an endless loop (i11; Ümit #34407, #34925): in each conversation the Hub counts the wakes
// agents get from agents' messages and @system's notices since a person last wrote there. Past the budget (10) such a
// message is still delivered but wakes nobody, its writer is warned, and @system tells the conversation's people once;
// a person's message there lets the agents go on. Also: an agent's message without a wake list wakes only the agent it
// answers (G1), and a message is handed on at most twice, never back (G2).
import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { startTaskExtension } from "./helpers";
import { post, startHub, type TestHub } from "./support/hub";

const TOKEN = `wake-budget-${crypto.randomUUID()}`;
const REFUSED = "agents here paused waking each other when their wakes would have exceeded 10 since a person last wrote; a person's message there resumes";
/** The writer's warning when its wakes of `ids` were held: they get a delayed turn instead (Can #36486). */
const warning = (...ids: string[]): string =>
  `queued: ${ids.map((id) => `@${id}`).join(", ")} ${ids.length === 1 ? "gets" : "get"} a delayed turn, released slowly, as ${REFUSED}`;
const PAUSED =
  "wakes> Agents paused waking each other here, as their wakes would exceed 10 since a person last wrote: their wakes are queued and released slowly; write here to let them continue.";

interface Agent {
  id: string;
  connection: BusConnection;
  tool: BusTool;
  received: Delivery[];
}

interface World {
  hub: TestHub;
  dataDir: string;
}

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Hub with carol as its person (and the Tasks service, `tasks`); `options` as the server's. */
async function world(options: Record<string, unknown> = {}, tasks = false): Promise<World> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "wake-budget-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const taskExt = tasks ? await startTaskExtension(dataDir) : undefined;
  if (taskExt) cleanups.push(() => taskExt.stop());
  const hub = startHub({ humans: ["carol"], dataDir, ...(taskExt ? { taskExtension: taskExt.url } : {}), ...options });
  cleanups.push(() => hub.stop());
  hub.approveAgent(TOKEN);
  return { hub, dataDir };
}

async function agent(on: World, name: string): Promise<Agent> {
  const received: Delivery[] = [];
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: on.hub.url,
    host: "test-host",
    harness: "test",
    name,
    token: TOKEN,
    // Handed to "the model" at once, as a harness does: the tool's result waits for that receipt.
    onDeliver: async (delivery) => {
      received.push(delivery);
      connection.markSeen(delivery.message.seq);
    },
    onJoined: (id) => joined.resolve(id),
  });
  connection.connect();
  cleanups.push(() => connection.close());
  return { id: await joined.promise, connection, tool: new BusTool(connection), received };
}

/** How `who` got the first message `match` picks: woken or not; waits for it. */
async function delivered(who: Agent, match: (message: Message) => boolean): Promise<Delivery> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = who.received.find((d) => match(d.message));
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`@${who.id} got no such message`);
    await Bun.sleep(20);
  }
}

const carolWrites = (on: World, body: Record<string, unknown>): Promise<PostMessageResponse> => post(on.hub, "/api/messages", "carol", { from: "carol", ...body });

/** Conversation `id` as carol's page shows it, oldest first. */
async function page(on: World, id: string): Promise<Message[]> {
  const res = await fetch(`${on.hub.url}/api/conversations/${id}/messages?limit=500`, { headers: on.hub.as("carol") });
  return ((await res.json()) as MessagesResponse).messages.sort((x, y) => x.seq - y.seq);
}

const pausedNotices = async (on: World, id: string): Promise<Message[]> => (await page(on, id)).filter((m) => m.systemSource === "wakes");

interface ReviewBox {
  url: string;
  /** Resolves once the box has answered for message `seq`, and the Hub has had a moment to act on the answer. */
  answered(seq: number): Promise<void>;
}

/**
 * A review extension that wants each message reviewed by `reviewers(text)`, answering once `hold(text)` resolves. It
 * records each answer it gives, as a message's review runs on its own (Codex #36485: a later message's notice says
 * nothing about an earlier one's).
 */
function reviewBox(reviewers: (text: string) => string[], hold: (text: string) => Promise<void> = async () => {}): ReviewBox {
  const answers = new Map<number, { promise: Promise<void>; resolve: () => void }>();
  const answer = (seq: number) => answers.get(seq) ?? answers.set(seq, Promise.withResolvers<void>()).get(seq)!;
  const box = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { message } = (await req.json()) as { message: { seq: number; text: string } };
      await hold(message.text);
      const ids = reviewers(message.text);
      answer(message.seq).resolve();
      return Response.json(ids.length > 0 ? { reviewers: ids, text: "May need a review." } : { reviewers: [] });
    },
  });
  cleanups.push(() => box.stop(true));
  // A review that posts nothing shows nothing to wait for: the Hub gets a moment to act on the answer instead.
  return { url: `http://127.0.0.1:${box.port}`, answered: (seq) => answer(seq).promise.then(() => Bun.sleep(200)) };
}

const reviewNotice = (seq: number) => (m: Message) => m.systemSource === "review" && m.quote?.seq === seq;

/** `count` answers, `a` first, each replying to the one before (the first to `seq`) and waking the other agent. */
async function pingPong(a: Agent, b: Agent, seq: number, count: number): Promise<PostMessageResponse[]> {
  const sent: PostMessageResponse[] = [];
  for (let i = 0; i < count; i++) {
    const [writer, other] = i % 2 === 0 ? [a, b] : [b, a];
    sent.push(await writer.connection.write({ replyToSeq: sent.at(-1)?.message.seq ?? seq }, `Round ${i + 1}.`, { wake: [other.id] }));
  }
  return sent;
}

test("two agents answering each other wake each other 10 times; the 11th answer reaches the other unwoken, its writer is warned, and @system tells the people once", async () => {
  const on = await world();
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id}}`, text: "Review each other's patches until both are happy." });
  const rounds = await pingPong(a, b, start.message.seq, 10);
  expect(rounds.map((r) => r.message.wake)).toEqual(rounds.map((_, i) => [i % 2 === 0 ? b.id : a.id]));
  expect(rounds.some((r) => r.warnings)).toBe(false);

  // The 11th, through the agents' tool: sent, read by beta at its next turn, and the writer told why.
  const said = await a.tool.run({ op: "reply", message_id: rounds.at(-1)!.message.seq, message: "Round 11." }, "/tmp");
  expect(said).toContain("; woke nobody (its agents read it at their next turn).");
  expect(said).toContain(`\nWARNING: ${warning(b.id)}.`);
  const eleventh = await delivered(b, (m) => m.text === "Round 11.");
  expect(eleventh.wake).toBe(false);
  expect(eleventh.message.wake).toEqual([]);

  // Still paused for the next one; @system said so once, to carol, a reply to the 11th, and to no agent.
  const twelfth = await b.connection.write({ replyToSeq: eleventh.message.seq }, "Round 12.", { wake: [a.id] });
  expect(twelfth.message.wake).toEqual([]);
  expect(twelfth.warnings).toEqual([warning(a.id)]);
  const notices = await pausedNotices(on, start.conversation.id);
  expect(notices.map((m) => m.text)).toEqual([`${PAUSED} @carol`]);
  expect(notices[0]!.quote?.seq).toBe(eleventh.message.seq);
  expect(notices[0]!.receipts).toEqual([]);
  expect(notices[0]!.wake).toEqual([]);
});

test("a person's message there lets the agents wake each other again: in a room it answers the agent who wrote last, in their DM it is an answer to it", async () => {
  const on = await world();
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id}}`, text: "Keep going." });
  const rounds = await pingPong(a, b, start.message.seq, 11);
  expect(rounds[10]!.message.wake).toEqual([]);

  // carol names nobody: her message wakes alpha, who wrote last (not @system, whose notice came after it).
  const go = await carolWrites(on, { conversationId: start.conversation.id, text: "Fine, go on." });
  expect(go.message.wake).toEqual([a.id]);
  // Ten more wakes from there, then paused again: a second notice for the second stretch.
  const more = await pingPong(b, a, go.message.seq, 11);
  expect(more.slice(0, 10).every((r) => r.message.wake?.length === 1)).toBe(true);
  expect(more[10]!.message.wake).toEqual([]);
  expect((await pausedNotices(on, start.conversation.id)).length).toBe(2);

  // Their DM, which no person is in: paused alike (the notice names nobody), and carol's answer to it (which goes to
  // the group DM with her) lets them go on there too.
  const dm = await a.connection.write({ to: `@${b.id}` }, "Between us: one more pass?", { wake: [b.id] });
  const quiet = await pingPong(b, a, dm.message.seq, 10);
  expect(quiet[9]!.message.wake).toEqual([]);
  expect((await pausedNotices(on, dm.conversation.id)).map((m) => m.text)).toEqual([PAUSED]);
  const answer = await carolWrites(on, { replyToSeq: quiet[9]!.message.seq, text: "Fine, finish it." });
  expect(answer.conversation.id).not.toBe(dm.conversation.id);
  const again = await b.connection.write({ replyToSeq: quiet[9]!.message.seq }, "Last pass.", { wake: [a.id] });
  expect(again.conversation.id).toBe(dm.conversation.id);
  expect(again.message.wake).toEqual([a.id]);
});

test("a message waking several agents counts each of them", async () => {
  const on = await world();
  const lead = await agent(on, "lead");
  const x = await agent(on, "x");
  const y = await agent(on, "y");
  const z = await agent(on, "z");
  const start = await carolWrites(on, { to: `@{${lead.id},${x.id},${y.id},${z.id}}`, text: "Split the work." });
  const fan = (to: Agent[]): Promise<PostMessageResponse> =>
    lead.connection.write({ replyToSeq: start.message.seq }, `Over to ${to.map((t) => t.id).join(", ")}.`, { wake: to.map((t) => t.id) });
  for (let i = 0; i < 3; i++) expect((await fan([x, y, z])).message.wake).toEqual([x.id, y.id, z.id]);
  // Nine wakes so far: two more would be eleven, so this one wakes nobody, and neither does one wake after it. Ten were
  // never reached: the texts say "would exceed" (Codex #35131).
  const over = await fan([x, y]);
  expect(over.message.wake).toEqual([]);
  expect(over.warnings).toEqual([warning(x.id, y.id)]);
  expect((await delivered(x, (m) => m.seq === over.message.seq)).wake).toBe(false);
  expect((await fan([x])).message.wake).toEqual([]);
  expect((await pausedNotices(on, start.conversation.id)).map((m) => m.text)).toEqual([`${PAUSED} @carol`]);
});

test("an agent that muted the conversation counts like any other, so a wake list past the budget never keeps it", async () => {
  const on = await world();
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const c = await agent(on, "gamma");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id},${c.id}}`, text: "Work it out between you." });
  await c.connection.conversationAction(start.conversation.id, "notify", { level: "none" });
  for (let i = 1; i <= 5; i++) {
    expect((await a.connection.write({ replyToSeq: start.message.seq }, `Round ${i}.`, { wake: [b.id, c.id] })).message.wake).toEqual([b.id, c.id]);
  }
  // Ten wakes, muted gamma's five among them: one more, for gamma alone, would exceed the budget. Kept on the list, it
  // would wake gamma if it unmuted before a held copy reached it (Codex #35131).
  const later = await a.connection.write({ replyToSeq: start.message.seq }, "Gamma, when you are back.", { wake: [c.id] });
  expect(later.message.wake).toEqual([]);
  expect(later.warnings).toEqual([warning(c.id)]);
});

test("an agent's steps on a bug count: its reporter and assignee reopening and fixing it in turn stop waking each other after 10", async () => {
  const on = await world({}, true);
  const reporter = await agent(on, "reporter");
  const fixer = await agent(on, "fixer");
  const project = (await reporter.connection.write({ to: "@@shop" }, "here", { wake: [] })).conversation.id;
  await fixer.connection.write({ to: "@@shop" }, "here too", { wake: [] });
  const bug = (await reporter.connection.write({ to: "@@shop" }, "Cart total off by a cent", { wake: [], task: { type: "bug", assignees: [fixer.id] } })).message;
  expect(bug.wake).toEqual([fixer.id]);
  for (let step = 1; step <= 10; step++) {
    if (step % 2 === 1) await fixer.connection.extensionAction("task", bug.seq, "fixed");
    else await reporter.connection.extensionAction("task", bug.seq, "reopen", { reason: "Still off." });
  }
  const steps = (await page(on, project)).filter((m) => m.systemSource === "task" && m.quote?.seq === bug.seq);
  expect(steps.map((m) => m.text.split(" ").slice(0, 2).join(" "))).toEqual(
    Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? "task> ✓" : "task> Reopened"))
  );
  // The bug woke the fixer (1), nine steps one agent each (10): the tenth step wakes nobody.
  expect(steps.map((m) => m.wake)).toEqual([...Array.from({ length: 9 }, (_, i) => [i % 2 === 0 ? reporter.id : fixer.id]), []]);
  expect((await pausedNotices(on, project)).map((m) => m.text)).toEqual([PAUSED]);
}, 30_000);

test("an approval asked where agents are paused still goes to its person, its agent wakes counted; its decision and GPU booking notices are never counted", async () => {
  const gpudash = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 404 }) });
  cleanups.push(() => gpudash.stop(true));
  const on = await world({ gpudash: `http://127.0.0.1:${gpudash.port}`, gpudashSchedule: true }, true);
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id}}`, text: "Ship it when ready." });
  expect((await pingPong(a, b, start.message.seq, 11))[10]!.message.wake).toEqual([]);
  // The approval goes to carol as ever; beta, an agent it would also wake, is counted like any wake (Codex #35131).
  const asked = await a.connection.write({ replyToSeq: start.message.seq }, "May I deploy?", { wake: [b.id], task: { type: "approval", assignees: ["carol"] } });
  expect(asked.message.task).toMatchObject({ type: "approval", assignees: [{ id: "carol", state: "open" }] });
  expect(asked.message.wake).toEqual([]);
  expect(asked.warnings).toEqual([warning(b.id)]);
  await post(on.hub, "/api/ext/task/actions/done", "carol", { from: "carol", message_id: asked.message.seq });
  expect((await delivered(a, (m) => m.systemSource === "task" && m.quote?.seq === asked.message.seq)).wake).toBe(true);

  // gpudash's notices to alpha, more than the budget: each wakes it.
  const secret = readFileSync(path.join(on.dataDir, "gpudash-extension.secret"), "utf8").trim();
  for (let i = 1; i <= 12; i++) {
    const body = JSON.stringify({ v: 1, holder: a.id, text: `your hold on gpu-1 ends in ${i} min` });
    const signature = createHmac("sha256", secret).update(body).digest("base64url");
    const res = await fetch(`${on.hub.url}/api/extensions/gpudash/notice`, { method: "POST", body, headers: { "X-Bus-Signature": signature } });
    expect(res.status).toBe(200);
  }
  const notices = await Promise.all(Array.from({ length: 12 }, (_, i) => delivered(a, (m) => m.text === `resources> your hold on gpu-1 ends in ${i + 1} min`)));
  expect(notices.map((d) => d.wake)).toEqual(Array(12).fill(true));
}, 30_000);

test("@system's review> notices and an extension's notices count like agents' messages", async () => {
  let reviewerId = "";
  // A review extension that wants every patch reviewed by the reviewer.
  const box = reviewBox((text) => (text.startsWith("Patch") ? [reviewerId] : []));
  const on = await world({ boxes: { review: { url: box.url, role: "review" } }, extensionNotices: { demos: "all" } });
  const coder = await agent(on, "coder");
  const reviewer = await agent(on, "reviewer");
  reviewerId = reviewer.id;
  const start = await carolWrites(on, { to: `@{${coder.id},${reviewer.id}}`, text: "Send your work for review." });
  const reviews: Array<{ wake: boolean; text: string }> = [];
  for (let i = 1; i <= 11; i++) {
    const patch = await coder.connection.write({ replyToSeq: start.message.seq }, `Patch ${i}.`, { wake: [] });
    const d = await delivered(reviewer, reviewNotice(patch.message.seq));
    reviews.push({ wake: d.wake, text: d.message.text });
  }
  expect(reviews.map((r) => r.wake)).toEqual([...Array(10).fill(true), false]);
  // Woken, it is asked for its review; held by the budget, it is told so, not asked as if it had a turn (Ümit #36467).
  expect(reviews[0]!.text).toContain(`@${reviewer.id}: you review this room.`);
  expect(reviews[10]!.text).toContain(`@${reviewer.id}: not woken, as agents here have used their wakes since a person last wrote`);
  expect(reviews[10]!.text).not.toContain("you review this room");
  expect((await pausedNotices(on, start.conversation.id)).length).toBe(1);

  // A person writes, so wakes resume. A patch that wakes the reviewer itself gets no notice asking it again; one that
  // only names it (no wake) still does (Ümit #36467, Codex #36473: who it woke, not whom it names).
  await carolWrites(on, { replyToSeq: start.message.seq, text: "Carry on." });
  const asking = await coder.connection.write({ replyToSeq: start.message.seq }, `Patch 12, @${reviewer.id} please look.`, { wake: [reviewer.id] });
  expect(asking.message.wake).toEqual([reviewer.id]);
  const naming = await coder.connection.write({ replyToSeq: start.message.seq }, `Patch 13, for @${reviewer.id} later.`, { wake: [] });
  expect((await delivered(reviewer, reviewNotice(naming.message.seq))).wake).toBe(true);
  // Patch 12's review runs apart from Patch 13's, so it is waited for before its missing notice says anything.
  await box.answered(asking.message.seq);
  expect(reviewer.received.some((d) => reviewNotice(asking.message.seq)(d.message))).toBe(false);

  // The demos page's service, posting into @all and waking the coder each time.
  const secret = readFileSync(path.join(on.dataDir, "demos-extension.secret"), "utf8").trim();
  for (let i = 1; i <= 11; i++) {
    const body = JSON.stringify({ v: 1, text: `Demo ${i} is ready.`, wake: [coder.id] });
    const signature = createHmac("sha256", secret).update(body).digest("base64url");
    expect((await fetch(`${on.hub.url}/api/extensions/demos/notice`, { method: "POST", body, headers: { "X-Bus-Signature": signature } })).status).toBe(200);
  }
  const demos = await Promise.all(Array.from({ length: 11 }, (_, i) => delivered(coder, (m) => m.text === `demos> Demo ${i + 1} is ready.`)));
  expect(demos.map((d) => d.wake)).toEqual([...Array(10).fill(true), false]);
  expect((await pausedNotices(on, "all")).map((m) => m.text)).toEqual([`${PAUSED} @carol`]);
});

test("a reviewer a message was handed to, or that handed it on, while the review extension decided gets no review notice waking it; another reviewer does", async () => {
  let reviewers: string[] = [];
  const release = Promise.withResolvers<void>();
  // The patch's answer waits until the handoff is done, as a slow extension's would (up to 120 s; Codex #36485).
  const box = reviewBox(
    (text) => (text.startsWith("Patch") ? reviewers : []),
    (text) => (text.startsWith("Patch") ? release.promise : Promise.resolve())
  );
  const on = await world({ boxes: { review: { url: box.url, role: "review" } } });
  const coder = await agent(on, "coder");
  const helper = await agent(on, "helper");
  const b = await agent(on, "beta");
  const c = await agent(on, "gamma");
  reviewers = [helper.id, b.id, c.id];
  const start = await carolWrites(on, { to: `@{${coder.id},${helper.id},${b.id},${c.id}}`, text: "Send your work for review." });
  const patch = await coder.connection.write({ replyToSeq: start.message.seq }, "Patch 1.", { wake: [helper.id] });
  const seq = patch.message.seq;
  await helper.tool.run({ op: "handoff", message_id: seq, wake: [b.id] }, "/tmp");
  release.resolve();
  const toC = await delivered(c, reviewNotice(seq));
  expect(toC.wake).toBe(true);
  expect(toC.message.text).toBe(
    `review> May need a review. @${c.id}: you review this room. Read #${seq} and reply to it with your review, one line if nothing needs to change.`
  );
  expect((await delivered(b, reviewNotice(seq))).wake).toBe(false);
  expect((await delivered(helper, reviewNotice(seq))).wake).toBe(false);
});

test("a message deleted while the review extension decided gets no review notice", async () => {
  let reviewerId = "";
  const release = Promise.withResolvers<void>();
  const box = reviewBox(
    (text) => (text.startsWith("Patch") ? [reviewerId] : []),
    (text) => (text.startsWith("Patch") ? release.promise : Promise.resolve())
  );
  const on = await world({ boxes: { review: { url: box.url, role: "review" } } });
  const coder = await agent(on, "coder");
  const reviewer = await agent(on, "reviewer");
  reviewerId = reviewer.id;
  const start = await carolWrites(on, { to: `@{${coder.id},${reviewer.id}}`, text: "Send your work for review." });
  // Carol's message answers the coder, who wrote last, so the reviewer it does not wake would be asked to review it.
  await coder.connection.write({ replyToSeq: start.message.seq }, "Ready.", { wake: [] });
  const patch = await carolWrites(on, { conversationId: start.conversation.id, text: "Patch 1, by hand." });
  expect(patch.message.wake).toEqual([coder.id]);
  const seq = patch.message.seq;
  await post(on.hub, `/api/messages/${seq}/delete`, "carol", { from: "carol" });
  release.resolve();
  await box.answered(seq);
  expect((await page(on, start.conversation.id)).some(reviewNotice(seq))).toBe(false);
  expect(reviewer.received.some((d) => reviewNotice(seq)(d.message))).toBe(false);
});

test("agents writing at the same moment never get past the budget together", async () => {
  const on = await world();
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id}}`, text: "Both of you, report." });
  const sent = await Promise.all(
    Array.from({ length: 16 }, (_, i) => {
      const [writer, other] = i % 2 === 0 ? [a, b] : [b, a];
      return writer.connection.write({ replyToSeq: start.message.seq }, `Report ${i}.`, { wake: [other.id] });
    })
  );
  expect(sent.filter((r) => r.message.wake?.length === 1).length).toBe(10);
  expect(sent.filter((r) => r.message.wake?.length === 0 && [warning(a.id), warning(b.id)].includes(r.warnings?.[0] ?? "")).length).toBe(6);
  expect((await pausedNotices(on, start.conversation.id)).length).toBe(1);
});

test("past the budget an agent's comment on a file wakes nobody and a handoff is refused; the budget is the Hub's wakeBudget", async () => {
  const on = await world({ wakeBudget: 2 });
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const c = await agent(on, "gamma");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id},${c.id}}`, text: `@${a.id} look at the chart first.` });
  expect(start.message.wake).toEqual([a.id]);
  const file = path.join(on.dataDir, "chart.png");
  writeFileSync(file, "png bytes");
  const ref = await a.connection.uploadFile(file);
  await a.connection.write({ replyToSeq: start.message.seq }, "Here it is.", { wake: [], fileIds: [ref.id] });
  expect((await a.connection.write({ replyToSeq: start.message.seq }, "Both of you, have a look.", { wake: [b.id, c.id] })).message.wake).toEqual([b.id, c.id]);
  // The comment would wake alpha, who shared the file: a third wake.
  const commented = await b.connection.commentSharedFile(start.conversation.id, ref.id, `@${a.id} the axis is off`);
  expect(commented.notice.wake).toEqual([]);
  await expect(a.tool.run({ op: "handoff", message_id: start.message.seq, wake: [c.id] }, "/tmp")).rejects.toThrow(
    "Not handed on: agents here paused waking each other when their wakes would have exceeded 2 since a person last wrote; a person's message there resumes. Nothing was changed."
  );
  expect((await pausedNotices(on, start.conversation.id)).map((m) => m.text)).toEqual([
    "wakes> Agents paused waking each other here, as their wakes would exceed 2 since a person last wrote: their wakes are queued and released slowly; write here to let them continue. @carol",
  ]);
});

test("with wakeBudget 0 agents wake each other without a limit; a budget that is no whole number is refused", async () => {
  const on = await world({ wakeBudget: 0 });
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id}}`, text: "Go." });
  expect((await pingPong(a, b, start.message.seq, 12)).every((r) => r.message.wake?.length === 1)).toBe(true);
  for (const wakeBudget of [-1, 2.5, Number.NaN]) expect(() => startHub({ humans: ["carol"], wakeBudget })).toThrow(/wakeBudget must be/);
});

test("an agent's message without a wake list wakes only the agent it answers, not every agent of the room", async () => {
  const on = await world();
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const c = await agent(on, "gamma");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id},${c.id}}`, text: "Plan the release." });
  const plan = await c.connection.write({ replyToSeq: start.message.seq }, "Draft plan attached.", { wake: [] });
  const raw = (body: Record<string, unknown>): Promise<PostMessageResponse> =>
    fetch(`${on.hub.url}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
      body: JSON.stringify({ from: a.id, ...body }),
    }).then((res) => res.json() as Promise<PostMessageResponse>);
  const answer = await raw({ replyToSeq: plan.message.seq, text: "Looks right." });
  expect(answer.message.wake).toEqual([c.id]);
  expect((await delivered(b, (m) => m.seq === answer.message.seq)).wake).toBe(false);
  const note = await raw({ conversationId: start.conversation.id, text: "Tagging tonight." });
  expect(note.message.wake).toEqual([]);
  expect((await delivered(c, (m) => m.seq === note.message.seq)).wake).toBe(false);
});

test("a message is handed on at most twice, and never back to an agent that handed it on", async () => {
  const on = await world();
  const a = await agent(on, "alpha");
  const b = await agent(on, "beta");
  const c = await agent(on, "gamma");
  const d = await agent(on, "delta");
  const start = await carolWrites(on, { to: `@{${a.id},${b.id},${c.id},${d.id}}`, text: `@${a.id} the login page is broken.` });
  const seq = start.message.seq;
  expect(start.message.wake).toEqual([a.id]);
  await a.tool.run({ op: "handoff", message_id: seq, wake: [b.id] }, "/tmp");
  await expect(b.tool.run({ op: "handoff", message_id: seq, wake: [a.id] }, "/tmp")).rejects.toThrow(
    `@${a.id} handed #${seq} on already: a message is not handed back; reply with \`wake\` instead. Nothing was changed.`
  );
  await b.tool.run({ op: "handoff", message_id: seq, wake: [c.id] }, "/tmp");
  await expect(c.tool.run({ op: "handoff", message_id: seq, wake: [d.id] }, "/tmp")).rejects.toThrow(
    `#${seq} was handed on 2 times already; reply with \`wake\` instead. Nothing was changed.`
  );
  expect((await page(on, start.conversation.id)).find((m) => m.seq === seq)?.wake).toEqual([c.id]);
});
