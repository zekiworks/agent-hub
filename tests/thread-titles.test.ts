// Thread titles (Can #17615, #17636): until a thread has a title, each delivery that wakes an agent in it asks that
// agent (one per message) to title it; the `message-bus` op=title sets it (on the thread's root); the website gets the
// root again in a "changed" frame.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse, PostMessageResponse, ThreadsResponse, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool, formatDelivery } from "../packages/client/src/tool";
import { busFetch, getJson, postJson, startBus, viewerSocket } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
const closers: Array<() => void> = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-thread-titles-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"] });
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** An agent on the bus through the shared client, as harnesses connect: its deliveries in order, and its tool. */
interface TestAgent {
  id: string;
  tool: BusTool;
  next: () => Promise<Delivery>;
}

async function agent(name: string): Promise<TestAgent> {
  const queue: Delivery[] = [];
  let waiting: ((delivery: Delivery) => void) | undefined;
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({
    url: bus.url,
    host: "h1",
    harness: "omp",
    path: `/tmp/threads/${name}`,
    onJoined: (id) => joined.resolve(id),
    onDeliver: async (delivery) => {
      if (waiting) {
        const resolve = waiting;
        waiting = undefined;
        resolve(delivery);
      } else queue.push(delivery);
    },
  });
  conn.connect();
  closers.push(() => conn.close());
  const id = await joined.promise;
  const next = (): Promise<Delivery> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    const { promise, resolve } = Promise.withResolvers<Delivery>();
    waiting = resolve;
    return promise;
  };
  return { id, tool: new BusTool(conn), next };
}

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

const title = (seq: number, from: string, text: string): Promise<Response> => postJson(bus, `/api/messages/${seq}/title`, { from, title: text });

/** carol's plan to alpha and beta, alpha's answer, carol's reply to it: a thread rooted at the plan. */
async function thread(alpha: TestAgent, beta: TestAgent): Promise<{ plan: PostMessageResponse; draft: PostMessageResponse }> {
  const plan = await send({ from: "carol", to: `@{${alpha.id},${beta.id}}`, text: "plan the release" });
  for (const delivery of [await alpha.next(), await beta.next()]) expect(delivery.titleThread).toBeUndefined();
  const draft = await send({ from: alpha.id, replyToSeq: plan.message.seq, text: "draft ready", wake: [] });
  // An agent answering is no thread yet: the person decides (Can #14532).
  expect((await beta.next()).titleThread).toBeUndefined();
  return { plan, draft };
}

test("woken agents are asked until the thread has a title; op=title names the thread on its root", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { plan, draft } = await thread(alpha, beta);
  const root = plan.message.seq;

  // carol's reply makes it a thread and wakes alpha (the agent it answers): alpha is asked; beta, quiet, is not.
  const reply = await send({ from: "carol", replyToSeq: draft.message.seq, text: "ship it after review" });
  const asked = await alpha.next();
  expect(asked.wake).toBe(true);
  expect(asked.titleThread).toBe(root);
  expect(formatDelivery(asked, [], alpha.id)).toContain(
    `(This thread has no title yet: give it one (3-6 words) with message-bus op=title, message_id ${root}, value "…".)`
  );
  const quiet = await beta.next();
  expect(quiet.wake).toBe(false);
  expect(quiet.titleThread).toBeUndefined();
  expect(formatDelivery(quiet, [], beta.id)).not.toContain("no title yet");

  // The ask was ignored: the next woken delivery in the still untitled thread asks again (Can #17636).
  const again = await send({ from: "carol", replyToSeq: reply.message.seq, text: "and tag it" });
  expect((await alpha.next()).titleThread).toBe(root);
  await beta.next();

  // The tool takes any message of the thread and titles its root; open pages get the root as it is now.
  const viewer = viewerSocket(bus, "carol");
  closers.push(() => viewer.close());
  const changed = Promise.withResolvers<Message>();
  viewer.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as ViewerServerFrame;
    if (frame.type === "changed") changed.resolve(frame.message);
  });
  const opened = Promise.withResolvers<void>();
  viewer.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
  expect(await alpha.tool.run({ op: "title", message_id: again.message.seq, value: "  Release review plan " }, "/tmp")).toBe(
    `Thread #${root} titled "Release review plan". (you are @${alpha.id})`
  );
  expect(await changed.promise).toMatchObject({ seq: root, threadTitle: "Release review plan" });
  const page = await getJson<MessagesResponse>(bus, `/api/conversations/${plan.conversation.id}/messages`, "carol");
  expect(page.messages.filter((m) => m.threadTitle).map((m) => [m.seq, m.threadTitle])).toEqual([[root, "Release review plan"]]);

  // A later title replaces it; a person may set it too.
  const res = await title(root, "carol", "Release: final review");
  expect(res.status).toBe(200);
  const body: { message: Message } = await res.json();
  expect(body.message).toMatchObject({ seq: root, threadTitle: "Release: final review" });

  // Titled: woken deliveries in the thread no longer ask.
  await send({ from: "carol", replyToSeq: again.message.seq, text: "one more thing" });
  const after = await alpha.next();
  expect(after.wake).toBe(true);
  expect(after.titleThread).toBeUndefined();
  expect(formatDelivery(after, [], alpha.id)).not.toContain("no title yet");
  await beta.next();
});

test("two agents woken by the same reply: only one is asked", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { draft } = await thread(alpha, beta);
  await send({ from: "carol", replyToSeq: draft.message.seq, text: `@${alpha.id} @${beta.id} both of you, please` });
  const deliveries = [await alpha.next(), await beta.next()];
  expect(deliveries.map((d) => d.wake)).toEqual([true, true]);
  expect(deliveries.filter((d) => d.titleThread !== undefined)).toHaveLength(1);
});

test("titles are checked: one line, at most 80 characters, in a thread, by someone who may read it", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const gamma = await agent("gamma");
  const { plan, draft } = await thread(alpha, beta);
  // Not a thread yet (only an agent answered): an agent cannot title it (a person can; next test).
  expect((await title(draft.message.seq, alpha.id, "Release plan")).status).toBe(409);
  await send({ from: "carol", replyToSeq: draft.message.seq, text: "ok" });
  expect((await title(plan.message.seq, alpha.id, "x".repeat(81))).status).toBe(400);
  expect((await title(plan.message.seq, alpha.id, "two\nlines")).status).toBe(400);
  expect((await title(plan.message.seq, alpha.id, "   ")).status).toBe(400);
  // gamma is not in the group DM: it cannot read the thread, so it cannot title it.
  expect((await title(plan.message.seq, gamma.id, "Release plan")).status).toBe(404);
  await expect(alpha.tool.run({ op: "title", message_id: plan.message.seq }, "/tmp")).rejects.toThrow("title needs `message_id`");
  expect((await title(plan.message.seq, alpha.id, "x".repeat(80))).status).toBe(200);
});

test("an agent names a thread once; only a person renames it (Can #29723)", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { plan, draft } = await thread(alpha, beta);
  await send({ from: "carol", replyToSeq: draft.message.seq, text: "ok" });
  expect((await title(plan.message.seq, alpha.id, "Release plan")).status).toBe(200);
  // Neither the agent that named it nor another may rename it; nothing changes.
  for (const who of [alpha.id, beta.id]) {
    const res = await title(draft.message.seq, who, "Something else");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain(`#${plan.message.seq} is titled already ("Release plan", by @${alpha.id})`);
  }
  await expect(beta.tool.run({ op: "title", message_id: plan.message.seq, value: "Other" }, "/tmp")).rejects.toThrow("only a person renames it");
  // A person renames it, and an agent still cannot change the person's title.
  expect((await title(plan.message.seq, "carol", "Release: final review")).status).toBe(200);
  expect((await title(plan.message.seq, alpha.id, "Release plan")).status).toBe(409);
  const { messages } = await getJson<MessagesResponse>(bus, `/api/conversations/${plan.message.conversationId}/messages`, "carol");
  expect(messages.find((m) => m.seq === plan.message.seq)?.threadTitle).toBe("Release: final review");
  // Each refused title left @system's note under the message the agent named, for the people (Can #29727); it went
  // to nobody and woke nobody.
  const notes = messages.filter((m) => m.systemSource === "thread");
  expect(notes.map((m) => [m.quote?.seq, m.text])).toEqual([
    [draft.message.seq, `thread> @${alpha.id} thinks this message belongs to a different thread: "Something else"`],
    [draft.message.seq, `thread> @${beta.id} thinks this message belongs to a different thread: "Something else"`],
    [plan.message.seq, `thread> @${beta.id} thinks this message belongs to a different thread: "Other"`],
    [plan.message.seq, `thread> @${alpha.id} thinks this message belongs to a different thread: "Release plan"`],
  ]);
  expect(notes.every((m) => m.from === "system" && m.receipts.length === 0 && (m.wake ?? []).length === 0)).toBe(true);
});

test("a conversation lists its titled threads with their replies, most recently active first (Ümit #18992)", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { plan, draft } = await thread(alpha, beta);
  const conversation = plan.conversation.id;
  const list = () => getJson<ThreadsResponse>(bus, `/api/conversations/${conversation}/threads`, "carol");
  expect((await list()).threads).toEqual([]);

  const reply = await send({ from: "carol", replyToSeq: draft.message.seq, text: "ship it after review" });
  await alpha.next();
  await beta.next();
  expect((await list()).threads).toEqual([]); // untitled threads are not listed

  expect((await title(plan.message.seq, "carol", "Release review")).status).toBe(200);
  // A second thread, titled later: listed after the one with the newer reply.
  const other = await send({ from: "carol", to: `@{${alpha.id},${beta.id}}`, text: "and the docs" });
  await alpha.next();
  await beta.next();
  const answer = await send({ from: alpha.id, replyToSeq: other.message.seq, text: "docs drafted", wake: [] });
  await beta.next();
  await send({ from: "carol", replyToSeq: answer.message.seq, text: "thanks" });
  await alpha.next();
  await beta.next();
  expect((await title(other.message.seq, "carol", "Docs")).status).toBe(200);
  await send({ from: "carol", replyToSeq: reply.message.seq, text: "tagged" });
  await alpha.next();
  await beta.next();

  const { threads } = await list();
  expect(threads.map((t) => [t.seq, t.title, t.replies])).toEqual([
    [plan.message.seq, "Release review", 3],
    [other.message.seq, "Docs", 2],
  ]);
  expect(threads[0]!.lastAt).toBeGreaterThanOrEqual(threads[1]!.lastAt);

  // ?q= finds threads by the words of their messages too, every word needed (Ümit #19056).
  const find = async (q: string) =>
    (await getJson<ThreadsResponse>(bus, `/api/conversations/${conversation}/threads?q=${encodeURIComponent(q)}`, "carol")).threads.map((t) => t.seq);
  expect(await find("drafted")).toEqual([other.message.seq]);
  expect(await find("REVIEW tagged")).toEqual([plan.message.seq]);
  expect(await find("docs ship")).toEqual([]);
});

test("a person's title makes a thread at once, before any reply (New thread…; Ümit #19573)", async () => {
  const alpha = await agent("alpha");
  const first = await send({ from: "carol", to: `@${alpha.id}`, text: "plan the launch" });
  await alpha.next();
  const conversation = first.conversation.id;
  const list = async () =>
    (await getJson<ThreadsResponse>(bus, `/api/conversations/${conversation}/threads`, "carol")).threads.map((t) => [t.seq, t.title, t.replies]);

  // A lone message is no thread: an agent cannot title it; the person who titles it starts one.
  expect((await title(first.message.seq, alpha.id, "Launch plan")).status).toBe(409);
  expect((await title(first.message.seq, "carol", "Launch plan")).status).toBe(200);
  expect(await list()).toEqual([[first.message.seq, "Launch plan", 0]]);

  // An agent's answer goes into it (no person's reply needed); the person's title stays: an agent does not rename it,
  // and @system's note of its other name goes into the thread under that answer (Can #29727).
  const answer = await send({ from: alpha.id, replyToSeq: first.message.seq, text: "on it", wake: [] });
  expect(await list()).toEqual([[first.message.seq, "Launch plan", 1]]);
  expect((await title(answer.message.seq, alpha.id, "Launch plan for Friday")).status).toBe(409);
  expect(await list()).toEqual([[first.message.seq, "Launch plan", 2]]);
});

test("an agent titles a chain it started, then opens a sub-thread under it (Ümit #25765, compactor #25829)", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const report = await send({ from: alpha.id, to: `@{carol,${beta.id}}`, text: "Graphs upgrade: smoke bank built", wake: [] });
  const smoke = await send({ from: alpha.id, replyToSeq: report.message.seq, text: "Small models: Bolt E4B 61%", wake: [] });
  // Only its writer may make it a thread; another agent still may not.
  expect((await title(report.message.seq, beta.id, "Graphs upgrade")).status).toBe(409);
  expect((await title(report.message.seq, alpha.id, "Graphs upgrade")).status).toBe(200);
  const sub = await postJson(bus, `/api/messages/${smoke.message.seq}/title`, { from: alpha.id, title: "Small models", sub: true });
  expect(sub.status).toBe(200);
  const { threads } = await getJson<ThreadsResponse>(bus, `/api/conversations/${report.conversation.id}/threads`, "carol");
  expect(threads.map((t) => [t.seq, t.title])).toContainEqual([report.message.seq, "Graphs upgrade"]);
});

test("a page of messages names the thread of a reply whose start is older than the page (Can #29795)", async () => {
  const root = await send({ from: "carol", to: "#launch", text: "launch plan" });
  expect((await title(root.message.seq, "carol", "Launch plan")).status).toBe(200);
  const replies: PostMessageResponse[] = [];
  let last = root;
  for (let i = 1; i <= 5; i++) {
    last = await send({ from: "carol", replyToSeq: last.message.seq, text: `step ${i}` });
    replies.push(last);
  }
  const other = await send({ from: "carol", conversationId: root.conversation.id, text: "unrelated room message" });
  const path = `/api/conversations/${root.conversation.id}/messages`;
  // The newest three: steps 4 and 5 and the room message. Step 4 answers step 3, outside the page.
  const page = await getJson<MessagesResponse>(bus, `${path}?limit=3`, "carol");
  expect(page.messages.map((m) => m.seq)).toEqual([replies[3]!.message.seq, replies[4]!.message.seq, other.message.seq]);
  expect(page.threads).toEqual([{ seq: root.message.seq, title: "Launch plan", replies: 5, lastSeq: replies[4]!.message.seq }]);
  expect(page.messages.map((m) => m.threadId)).toEqual([root.message.seq, root.message.seq, undefined]);
  // Everything loaded, nothing is left to name.
  expect((await getJson<MessagesResponse>(bus, path, "carol")).threads).toBeUndefined();
});

test("with items a room page holds each thread's first message and its bar, its replies when opened (Can #29928)", async () => {
  const alpha = await agent("alpha");
  const first = await send({ from: "carol", to: `@${alpha.id}`, text: "morning" });
  const room = first.conversation.id;
  const early = [first];
  for (const text of ["agenda", "coffee"]) early.push(await send({ from: "carol", conversationId: room, text }));
  const root = await send({ from: "carol", conversationId: room, text: "launch plan" });
  expect((await title(root.message.seq, "carol", "Launch plan")).status).toBe(200);
  const a = await send({ from: "carol", replyToSeq: root.message.seq, text: "step 1" });
  const b = await send({ from: alpha.id, replyToSeq: a.message.seq, text: "@carol checked", wake: [] });
  const c = await send({ from: "carol", replyToSeq: root.message.seq, text: "side topic" });
  expect((await postJson(bus, `/api/messages/${c.message.seq}/title`, { from: "carol", title: "Side", sub: true })).status).toBe(200);
  const d = await send({ from: alpha.id, replyToSeq: c.message.seq, text: "noted", wake: [] });
  const mark = (r: PostMessageResponse) => ({ seq: r.message.seq, from: r.message.from, at: r.message.createdAt });

  // The newest three things the room shows: the thread (active at its sub-thread's reply), "coffee", "agenda". Of the
  // thread only its first message, with what its bar and its sub-thread's say, for carol.
  const path = `/api/conversations/${room}/messages?items=3`;
  const page = await getJson<MessagesResponse>(bus, path, "carol");
  expect(page.messages.map((m) => m.seq)).toEqual([early[1]!.message.seq, early[2]!.message.seq, root.message.seq]);
  expect(page.threads).toEqual([
    { seq: root.message.seq, title: "Launch plan", replies: 3, lastSeq: c.message.seq, latest: mark(d), unread: mark(b), mention: mark(b) },
    { seq: c.message.seq, title: "Side", parent: root.message.seq, replies: 1, lastSeq: d.message.seq, latest: mark(d), unread: mark(d) },
  ]);
  expect(page.before).toBe(early[1]!.message.seq);
  // The page before it goes down to the room's start.
  const before = await getJson<MessagesResponse>(bus, `${path}&before=${page.before}`, "carol");
  expect(before.messages.map((m) => m.seq)).toEqual([first.message.seq]);
  expect(before.before).toBeUndefined();
  // Opened, from any of its messages: the whole reply chain, its sub-thread's included.
  const chain = [root, a, b, c, d].map((r) => r.message.seq);
  for (const seq of [root.message.seq, c.message.seq]) {
    const opened = await getJson<MessagesResponse>(bus, `/api/conversations/${room}/threads/${seq}/messages`, "carol");
    expect(opened.messages.map((m) => m.seq)).toEqual(chain);
  }
  expect((await busFetch(bus, `/api/conversations/${room}/threads/${first.message.seq + 10_000}/messages`, {}, "carol")).status).toBe(404);
});
