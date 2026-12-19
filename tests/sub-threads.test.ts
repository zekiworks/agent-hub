// Sub-threads (Ümit #23979, #23985): POST /api/messages/:seq/title with `sub` (and the tool's op=title sub=true) makes a
// message inside a thread the start of a side topic; it and the replies under it belong to the sub-thread. One level.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse, PostMessageResponse, ThreadsResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool, formatDelivery } from "../packages/client/src/tool";
import { Database } from "bun:sqlite";
import { BusDatabase } from "../packages/server/src/db";
import { getJson, postJson, startBus, viewerSocket } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
const closers: Array<() => void> = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-sub-threads-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"] });
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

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
    path: `/tmp/sub-threads/${name}`,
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

const subTitle = (seq: number, from: string, title: string, sub: unknown = true): Promise<Response> =>
  postJson(bus, `/api/messages/${seq}/title`, { from, title, sub });

/** The bus's own database: which thread a message is in, as the Hub decides it. */
function threadRootOf(seq: number): number | null {
  const db = new BusDatabase(bus.dbPath, ["carol"]);
  try {
    return db.threadRootOf(seq);
  } finally {
    db.close();
  }
}

/**
 * carol's plan to alpha and beta, alpha's draft answering it, carol's reply to the draft: a thread rooted at the plan,
 * untitled (alpha was asked to title it).
 */
async function thread(alpha: TestAgent, beta: TestAgent): Promise<{ plan: Message; draft: Message; reply: Message }> {
  const plan = await send({ from: "carol", to: `@{${alpha.id},${beta.id}}`, text: "plan the release" });
  await alpha.next();
  await beta.next();
  const draft = await send({ from: alpha.id, replyToSeq: plan.message.seq, text: "draft ready", wake: [] });
  await beta.next();
  const reply = await send({ from: "carol", replyToSeq: draft.message.seq, text: "ship it after review" });
  expect((await alpha.next()).titleThread).toBe(plan.message.seq);
  await beta.next();
  return { plan: plan.message, draft: draft.message, reply: reply.message };
}

test("a message inside a thread starts a sub-thread: it and the replies under it leave the parent thread", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  // A conversation under way (so each thread's first message wakes alike), then two threads built the same way: the
  // second, left without a sub-thread, is the control for delivery and waking.
  await send({ from: "carol", to: `@{${alpha.id},${beta.id}}`, text: "morning" });
  await alpha.next();
  await beta.next();
  await send({ from: alpha.id, to: `@{${beta.id},carol}`, text: "morning", wake: [] });
  await beta.next();
  const { plan, draft, reply } = await thread(alpha, beta);
  const control = await thread(alpha, beta);

  const res = await subTitle(draft.seq, "carol", "Draft review");
  expect(res.status).toBe(200);
  const body: { message: Message } = await res.json();
  expect(body.message).toMatchObject({ seq: draft.seq, threadTitle: "Draft review", threadParent: plan.seq });
  // Pages and agents see the parent on the sub-thread's start.
  const page = await getJson<MessagesResponse>(bus, `/api/conversations/${plan.conversationId}/messages`, "carol");
  expect(page.messages.find((m) => m.seq === draft.seq)).toMatchObject({ threadTitle: "Draft review", threadParent: plan.seq });
  expect(page.messages.find((m) => m.seq === plan.seq)?.threadParent).toBeUndefined();
  // Each message carries its thread (Can #29812): the plan's chain, and from the sub-thread's start down, that start.
  const fields = (seq: number) => {
    const m = page.messages.find((x) => x.seq === seq);
    return [m?.threadId, m?.threadKnots];
  };
  expect(page.messages.map((m) => m.seq)).toContain(reply.seq);
  expect(fields(plan.seq)).toEqual([undefined, undefined]);
  expect(fields(draft.seq)).toEqual([plan.seq, [draft.seq]]);
  expect(fields(reply.seq)).toEqual([plan.seq, [draft.seq]]);

  // The Hub's thread of each message: the sub-thread's start for it and those under it, the parent's root for the rest.
  expect(threadRootOf(reply.seq)).toBe(draft.seq);
  expect(threadRootOf(draft.seq)).toBe(draft.seq);
  expect(threadRootOf(plan.seq)).toBe(plan.seq);

  // Delivery and waking as in the control thread: a person's reply on the parent wakes the same agents, and the woken
  // agent is asked to title the (still untitled) parent thread.
  const onParent = await send({ from: "carol", replyToSeq: plan.seq, text: `@${alpha.id} and the changelog?` });
  const parentDeliveries = [await alpha.next(), await beta.next()];
  const onControl = await send({ from: "carol", replyToSeq: control.plan.seq, text: `@${alpha.id} and the changelog?` });
  const controlDeliveries = [await alpha.next(), await beta.next()];
  expect(onParent.message.wake).toEqual(onControl.message.wake!);
  expect(parentDeliveries.map((d) => d.wake)).toEqual(controlDeliveries.map((d) => d.wake));
  expect(parentDeliveries[0]!.titleThread).toBe(plan.seq);
  expect(controlDeliveries[0]!.titleThread).toBe(control.plan.seq);
  expect(threadRootOf(onParent.message.seq)).toBe(plan.seq);

  // Inside the sub-thread: the same agents are woken as in the control's chain; the sub-thread has its title, so
  // nobody is asked for one.
  const inner = await send({ from: "carol", replyToSeq: reply.seq, text: "and a second look" });
  const innerDeliveries = [await alpha.next(), await beta.next()];
  const controlInner = await send({ from: "carol", replyToSeq: control.reply.seq, text: "and a second look" });
  const controlInnerDeliveries = [await alpha.next(), await beta.next()];
  expect(inner.message.wake).toEqual(controlInner.message.wake!);
  expect(innerDeliveries.map((d) => d.wake)).toEqual(controlInnerDeliveries.map((d) => d.wake));
  expect(innerDeliveries.map((d) => d.titleThread)).toEqual([undefined, undefined]);
  expect(threadRootOf(inner.message.seq)).toBe(draft.seq);

  // Threads… lists the sub-thread with its parent; the parent counts the sub-thread's start, not the messages under it,
  // and a message that goes on the parent answers its newest own message.
  expect((await postJson(bus, `/api/messages/${plan.seq}/title`, { from: "carol", title: "Release" })).status).toBe(200);
  const { threads } = await getJson<ThreadsResponse>(bus, `/api/conversations/${plan.conversationId}/threads`, "carol");
  expect(threads.map((t) => ({ seq: t.seq, title: t.title, replies: t.replies, lastSeq: t.lastSeq, parent: t.parent }))).toEqual([
    { seq: draft.seq, title: "Draft review", replies: 2, lastSeq: inner.message.seq, parent: plan.seq },
    { seq: plan.seq, title: "Release", replies: 2, lastSeq: onParent.message.seq, parent: undefined },
  ]);

  // Renaming the sub-thread (from any message in it, without `sub`) keeps it a sub-thread.
  const renamed = await postJson(bus, `/api/messages/${inner.message.seq}/title`, { from: "carol", title: "Draft: second look" });
  const renamedBody: { message: Message } = await renamed.json();
  expect(renamedBody.message).toMatchObject({ seq: draft.seq, threadTitle: "Draft: second look", threadParent: plan.seq });
});

test("a sub-thread starts only inside a thread, not at its first message, not inside a sub-thread", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { plan, draft, reply } = await thread(alpha, beta);
  const lone = await send({ from: "carol", to: `@${alpha.id}`, text: "a message in no thread" });
  await alpha.next();

  const refused = async (seq: number, why: string, sub: unknown = true): Promise<void> => {
    const res = await subTitle(seq, "carol", "Side topic", sub);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(why);
  };
  await refused(lone.message.seq, "is not inside a thread");
  await refused(plan.seq, "is a thread's first message");
  await refused(draft.seq, "sub must be true or false", "yes");
  expect((await subTitle(draft.seq, "carol", "Draft review")).status).toBe(200);
  await refused(draft.seq, "starts a sub-thread already");
  await refused(reply.seq, `is inside sub-thread #${draft.seq}`);
  // None of the refusals titled anything.
  const page = await getJson<MessagesResponse>(bus, `/api/conversations/${plan.conversationId}/messages`, "carol");
  expect(page.messages.filter((m) => m.threadTitle).map((m) => [m.seq, m.threadTitle, m.threadParent])).toEqual([[draft.seq, "Draft review", plan.seq]]);
});

test("an agent starts and names a sub-thread with op=title sub=true, once", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { plan, draft, reply } = await thread(alpha, beta);

  expect(await alpha.tool.run({ op: "title", message_id: reply.seq, value: " Review checklist ", sub: true }, "/tmp")).toBe(
    `Sub-thread #${reply.seq} of thread #${plan.seq} started, titled "Review checklist". (you are @${alpha.id})`
  );
  await expect(alpha.tool.run({ op: "title", message_id: plan.seq, value: "Nope", sub: true }, "/tmp")).rejects.toThrow("is a thread's first message");
  // The draft is above the sub-thread (it answers the draft): starting one there would put a sub-thread in a sub-thread.
  await expect(alpha.tool.run({ op: "title", message_id: draft.seq, value: "Nope", sub: true }, "/tmp")).rejects.toThrow(
    `Sub-thread #${reply.seq} starts below #${draft.seq}`
  );
  // Without sub, a message of the sub-thread points at the sub-thread, which keeps the name it was given.
  const under = await send({ from: alpha.id, replyToSeq: reply.seq, text: "checklist below", wake: [] });
  await beta.next();
  await expect(alpha.tool.run({ op: "title", message_id: under.message.seq, value: "Review checklist v2" }, "/tmp")).rejects.toThrow(
    `#${reply.seq} is titled already ("Review checklist", by @${alpha.id})`
  );
  expect(threadRootOf(under.message.seq)).toBe(reply.seq);
});

test("a message moved into a thread goes on at the thread's own end, not into its sub-thread", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { plan, draft, reply } = await thread(alpha, beta);
  expect((await subTitle(draft.seq, "carol", "Draft review")).status).toBe(200);
  // The sub-thread's newest message is newer than the parent's own newest (its root): a walk down every chain would
  // land a moved message in the sub-thread.
  const inner = await send({ from: "carol", replyToSeq: reply.seq, text: "and a second look" });
  await alpha.next();
  await beta.next();
  const loose = await send({ from: "carol", conversationId: plan.conversationId, text: "the changelog too", wake: [] });
  await alpha.next();
  const move = (seq: number, intoThread: number): Promise<Response> => postJson(bus, `/api/messages/${seq}/move`, { from: "carol", intoThread });

  const intoParent = await move(loose.message.seq, plan.seq);
  expect(intoParent.status).toBe(200);
  expect(((await intoParent.json()) as { message: Message }).message.quote?.seq).toBe(plan.seq);
  expect(threadRootOf(loose.message.seq)).toBe(plan.seq);

  // Into the sub-thread: at its end.
  const intoSub = await move(loose.message.seq, draft.seq);
  expect(intoSub.status).toBe(200);
  expect(((await intoSub.json()) as { message: Message }).message.quote?.seq).toBe(inner.message.seq);
  expect(threadRootOf(loose.message.seq)).toBe(draft.seq);
});

test("a database from before stored threads gets each message's thread worked out once, at start (Can #29812)", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const { plan, draft, reply } = await thread(alpha, beta);
  expect((await subTitle(draft.seq, "carol", "Draft review")).status).toBe(200);
  const inner = await send({ from: "carol", replyToSeq: reply.seq, text: "and a second look" });
  const path = `/api/conversations/${plan.conversationId}/messages`;
  const before = (await getJson<MessagesResponse>(bus, path, "carol")).messages.map((m) => [m.seq, m.threadId, m.threadKnots]);
  expect(before).toContainEqual([inner.message.seq, plan.seq, [draft.seq]]);
  // As an older Hub left it: no thread fields. Opening it works them out again from the replies and sub-threads.
  const raw = new Database(bus.dbPath);
  raw.exec("UPDATE messages SET thread_id = NULL, thread_knots = NULL");
  raw.close();
  new BusDatabase(bus.dbPath, ["carol"]).close();
  expect((await getJson<MessagesResponse>(bus, path, "carol")).messages.map((m) => [m.seq, m.threadId, m.threadKnots])).toEqual(before);
});

// Ümit #31966: an agent answered a message in a thread without knowing the room's or the thread's subject.
test("a delivery names the project, room, thread and sub-thread it is in, with their titles; one in none names nothing more", async () => {
  const alpha = await agent("alpha");
  const action = async (id: string, what: string, body: Record<string, unknown>) => {
    const res = await postJson(bus, `/api/conversations/${id}/${what}`, { from: "carol", ...body });
    if (!res.ok) throw new Error(`${what} ${res.status}: ${await res.text()}`);
  };
  const project = (await send({ from: "carol", to: "@@web", text: "The web app." })).conversation.id;
  await action(project, "project", { title: "Web app" });
  const room = (await send({ from: "carol", to: "#ui", text: "Pages and banners." })).conversation.id;
  await action(room, "parent", { parent: project });
  await action(room, "project", { title: "UI work" });
  await action(room, "members", { ids: [alpha.id] });

  const root = await send({ from: "carol", conversationId: room, text: "Plan for the release." });
  expect((await postJson(bus, `/api/messages/${root.message.seq}/title`, { from: "carol", title: "Release plan" })).status).toBe(200);
  const inThread = await send({ from: "carol", replyToSeq: root.message.seq, text: "What does the banner say?" });
  const side = await send({ from: "carol", replyToSeq: inThread.message.seq, text: "Banner wording, separately." });
  expect((await subTitle(side.message.seq, "carol", "Banner text")).status).toBe(200);

  const asked = await send({ from: "carol", replyToSeq: side.message.seq, text: `@${alpha.id} shorter, please.` });
  let got = await alpha.next();
  while (got.message.seq !== asked.message.seq) got = await alpha.next();
  expect(got.where).toEqual({
    project: { name: "web", title: "Web app" },
    thread: { root: root.message.seq, title: "Release plan" },
    subThread: { root: side.message.seq, title: "Banner text" },
  });
  expect(formatDelivery(got, [], alpha.id).split("\n")[1]).toBe(
    `(In @@web ("Web app") › #ui ("UI work") › thread #${root.message.seq} "Release plan" › sub-thread #${side.message.seq} "Banner text".)`
  );

  // Straight in the thread, no sub-thread: the thread only.
  const plain = await send({ from: "carol", replyToSeq: root.message.seq, text: `@${alpha.id} and the date?` });
  got = await alpha.next();
  while (got.message.seq !== plain.message.seq) got = await alpha.next();
  expect(got.where).toEqual({ project: { name: "web", title: "Web app" }, thread: { root: root.message.seq, title: "Release plan" } });

  // A DM with no project and no thread: the header names the conversation; nothing more.
  const dm = await send({ from: "carol", to: `@${alpha.id}`, text: "Hello." });
  got = await alpha.next();
  while (got.message.seq !== dm.message.seq) got = await alpha.next();
  expect(got.where).toBeUndefined();
  expect(formatDelivery(got, [], alpha.id)).not.toContain("(In ");
});

test("a message in a named sub-thread reaches agents and the website with the same path: room, thread, sub-thread (Ümit #35065)", async () => {
  const alpha = await agent("alpha");
  const room = (await send({ from: "carol", to: "#decisions", text: "Weights." })).conversation.id;
  expect((await postJson(bus, `/api/conversations/${room}/project`, { from: "carol", title: "decision models_new" })).status).toBe(200);
  expect((await postJson(bus, `/api/conversations/${room}/members`, { from: "carol", ids: [alpha.id] })).status).toBe(200);
  const root = await send({ from: "carol", conversationId: room, text: "The v3 plan." });
  expect((await postJson(bus, `/api/messages/${root.message.seq}/title`, { from: "carol", title: "v3" })).status).toBe(200);
  const agreed = await send({ from: "carol", replyToSeq: root.message.seq, text: "Weights agreed." });
  const side = await send({ from: "carol", replyToSeq: agreed.message.seq, text: "Big models separately." });
  expect((await subTitle(side.message.seq, "carol", "big models")).status).toBe(200);

  const viewer = viewerSocket(bus, "carol");
  closers.push(() => viewer.close());
  const places = new Map<number, unknown>();
  let arrived: (() => void) | undefined;
  viewer.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as { type: string; message?: Message; where?: unknown };
    if (frame.type !== "message" || !frame.message) return;
    places.set(frame.message.seq, frame.where);
    arrived?.();
  });
  const opened = Promise.withResolvers<unknown>();
  viewer.addEventListener("open", opened.resolve, { once: true });
  await opened.promise;
  const asked = await send({ from: "carol", replyToSeq: side.message.seq, text: `@${alpha.id} Opus or Qwen?` });
  let got = await alpha.next();
  while (got.message.seq !== asked.message.seq) got = await alpha.next();
  const place = { thread: { root: root.message.seq, title: "v3" }, subThread: { root: side.message.seq, title: "big models" } };
  expect(got.where).toEqual(place);
  expect(formatDelivery(got, [], alpha.id).split("\n")[1]).toBe(
    `(In #decisions ("decision models_new") › thread #${root.message.seq} "v3" › sub-thread #${side.message.seq} "big models".)`
  );
  while (!places.has(asked.message.seq)) {
    const next = Promise.withResolvers<void>();
    arrived = next.resolve;
    await next.promise;
  }
  expect(places.get(asked.message.seq)).toEqual(place);
});
