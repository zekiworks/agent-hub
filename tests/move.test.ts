// Moving a message into a thread (Ümit #24785): a person moves a message of a room they are in into
// another thread of its conversation; it goes on at the end of that thread, keeps its number, and open pages are told.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ForwardResponse, MessagesResponse, MoveMessageResponse, PostMessageResponse, ThreadsResponse, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { busFetch, getJson, postJson, startBus, startTaskExtension, viewerSocket } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
const closers: Array<() => void> = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-move-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

const move = (seq: number, from: string, intoThread: number): Promise<Response> => postJson(bus, `/api/messages/${seq}/move`, { from, intoThread });

async function moved(seq: number, from: string, intoThread: number): Promise<MoveMessageResponse> {
  const res = await move(seq, from, intoThread);
  if (!res.ok) throw new Error(`move ${res.status}: ${await res.text()}`);
  return (await res.json()) as MoveMessageResponse;
}

/** #lab with carol's titled thread (its first message and a reply) and a loose message of hers after it. */
async function lab(): Promise<{ id: string; root: number; reply: number; loose: PostMessageResponse }> {
  const opens = await send({ from: "carol", to: "#lab", text: "lab opens" });
  const id = opens.conversation.id;
  const root = await send({ from: "carol", conversationId: id, text: "voice testing" });
  expect((await postJson(bus, `/api/messages/${root.message.seq}/title`, { from: "carol", title: "Voice testing" })).status).toBe(200);
  const reply = await send({ from: "carol", replyToSeq: root.message.seq, text: "first try" });
  const loose = await send({ from: "carol", conversationId: id, text: "the phone page is back" });
  return { id, root: root.message.seq, reply: reply.message.seq, loose };
}

test("my own message goes on at the end of the thread, keeping its number, time and text; open pages are told", async () => {
  const { root, reply, loose } = await lab();
  const viewer = viewerSocket(bus, "carol");
  closers.push(() => viewer.close());
  // The frames up to the moved message's "changed" one: no new message, so nobody is told of one.
  const frames: ViewerServerFrame[] = [];
  const changed = Promise.withResolvers<ViewerServerFrame>();
  viewer.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as ViewerServerFrame;
    frames.push(frame);
    if (frame.type === "changed" && frame.message.seq === loose.message.seq) changed.resolve(frame);
  });
  const opened = Promise.withResolvers<void>();
  viewer.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
  const { message } = await moved(loose.message.seq, "carol", root);
  expect(message).toMatchObject({ seq: loose.message.seq, createdAt: loose.message.createdAt, text: "the phone page is back", quote: { seq: reply } });
  expect(await changed.promise).toMatchObject({ message: { quote: { seq: reply } } });
  expect(frames.some((f) => f.type === "message")).toBe(false);
  // Into another thread later: it leaves the first one.
  const other = await send({ from: "carol", conversationId: loose.conversation.id, text: "other topic" });
  await postJson(bus, `/api/messages/${other.message.seq}/title`, { from: "carol", title: "Other" });
  const late = await send({ from: "carol", conversationId: loose.conversation.id, text: "late" });
  expect((await moved(late.message.seq, "carol", root)).message.quote?.seq).toBe(loose.message.seq);
  expect((await moved(late.message.seq, "carol", other.message.seq)).message.quote?.seq).toBe(other.message.seq);
});

test("a copy I forwarded moves by me", async () => {
  const { id, root } = await lab();
  const original = await send({ from: "uma", conversationId: id, text: "uma's numbers" });
  const res = await postJson(bus, `/api/messages/${original.message.seq}/forward`, { from: "carol", to: "#lab" });
  const copy = (await res.json()) as ForwardResponse;
  expect(copy.message.forwarded?.seq).toBe(original.message.seq);
  expect((await moved(copy.message.seq, "carol", root)).message.forwarded?.seq).toBe(original.message.seq);
});

// A person moves an agent's message (Can #36411) and another person's (Can #40910) in a room they are in:
// people-delete-move-agents-messages.test.ts, move-answered.test.ts.
test("someone else's message in a room I am not in, and an agent moving: 403", async () => {
  const { root } = await lab();
  const garden = await send({ from: "uma", to: "#garden", text: "garden opens" });
  const hers = await send({ from: "uma", conversationId: garden.conversation.id, text: "mine, not carol's" });
  const res = await move(hers.message.seq, "carol", root);
  expect(res.status).toBe(403);
  expect(await res.text()).toContain("You are not in #garden: only its members move its messages");
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({ url: bus.url, host: "h1", harness: "omp", path: "/tmp/move/alpha", onJoined: (agent) => joined.resolve(agent), onDeliver: async () => {} });
  conn.connect();
  closers.push(() => conn.close());
  const alpha = await joined.promise;
  const its = await send({ from: alpha, to: "#lab", text: "an agent's note" });
  expect((await move(its.message.seq, alpha, root)).status).toBe(403);
});

test("a thread's first message with replies, a reply with replies, the thread it is in, itself: 400", async () => {
  const { id, root, reply, loose } = await lab();
  const other = await send({ from: "carol", conversationId: id, text: "another topic" });
  await postJson(bus, `/api/messages/${other.message.seq}/title`, { from: "carol", title: "Another" });
  const otherReply = await send({ from: "carol", replyToSeq: other.message.seq, text: "and on" });
  const starts = await move(root, "carol", other.message.seq);
  expect(starts.status).toBe(400);
  expect(await starts.text()).toContain("starts a thread");
  await send({ from: "carol", replyToSeq: reply, text: "second try" });
  const splits = await move(reply, "carol", other.message.seq);
  expect(splits.status).toBe(400);
  expect(await splits.text()).toContain("split");
  const already = await move(otherReply.message.seq, "carol", other.message.seq);
  expect(already.status).toBe(400);
  expect(await already.text()).toContain("already");
  expect((await move(loose.message.seq, "carol", loose.message.seq)).status).toBe(400);
  // Not a thread: the loose message's own room message, and a number that is no message.
  expect((await move(otherReply.message.seq, "carol", loose.message.seq)).status).toBe(400);
  expect((await move(loose.message.seq, "carol", 999_999)).status).toBe(400);
  // A thread that began after the message: a reply is always newer than what it answers.
  const later = await send({ from: "carol", conversationId: id, text: "later topic" });
  await postJson(bus, `/api/messages/${later.message.seq}/title`, { from: "carol", title: "Later" });
  const before = await move(loose.message.seq, "carol", later.message.seq);
  expect(before.status).toBe(400);
  expect(await before.text()).toContain("began");
});

test("a thread of another conversation: 400", async () => {
  const { root } = await lab();
  const elsewhere = await send({ from: "carol", to: "#garden", text: "in the garden" });
  const res = await move(elsewhere.message.seq, "carol", root);
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("another conversation");
});

// Ümit #36115: "moving a paragraph in to another room and another thread like moving a thread". One message of mine
// goes to another room I am in, as Move thread takes a thread there: into one of its threads, or into the room as it is.
const moveTo = (seq: number, from: string, toConversationId: string, intoThread?: number): Promise<Response> =>
  postJson(bus, `/api/messages/${seq}/move`, { from, toConversationId, ...(intoThread === undefined ? {} : { intoThread }) });

test("my own message goes to another room I am in, into one of its threads or into the room as it is; a note stays where it was (Ümit #36115)", async () => {
  // "Plans" begins before the message: a message goes only into a thread older than itself.
  const small = (await send({ from: "carol", to: "#small", text: "small opens" })).conversation.id;
  const plans = await send({ from: "carol", conversationId: small, text: "plans" });
  expect((await postJson(bus, `/api/messages/${plans.message.seq}/title`, { from: "carol", title: "Plans" })).status).toBe(200);
  const { id, root, loose } = await lab();
  const later = await send({ from: "carol", replyToSeq: root, text: "a reply that belongs elsewhere" });
  const viewer = viewerSocket(bus, "carol");
  closers.push(() => viewer.close());
  const arrived = Promise.withResolvers<ViewerServerFrame>();
  viewer.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as ViewerServerFrame;
    if (frame.type === "changed" && frame.message.seq === loose.message.seq && frame.conversation.id === small) arrived.resolve(frame);
  });
  const opened = Promise.withResolvers<void>();
  viewer.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;

  // Into "Plans" of #small: it goes on at its end there, number, time and text kept; open pages of #small take it.
  const into = await moveTo(loose.message.seq, "carol", small, plans.message.seq);
  expect(into.status).toBe(200);
  const body = (await into.json()) as MoveMessageResponse;
  expect(body.message).toMatchObject({ seq: loose.message.seq, conversationId: small, createdAt: loose.message.createdAt, text: "the phone page is back", quote: { seq: plans.message.seq } });
  expect(body.conversation.id).toBe(small);
  expect(await arrived.promise).toMatchObject({ message: { conversationId: small, threadId: plans.message.seq } });
  // A reply in a thread of #lab into #small as it is: it answers nothing there.
  const loose2 = await moveTo(later.message.seq, "carol", small);
  expect(loose2.status).toBe(200);
  const alone = ((await loose2.json()) as MoveMessageResponse).message;
  expect(alone.conversationId).toBe(small);
  expect(alone.quote).toBeUndefined();

  const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "carol")).messages.map((m) => m.seq);
  expect(there).toEqual(expect.arrayContaining([loose.message.seq, later.message.seq]));
  const here = (await getJson<MessagesResponse>(bus, `/api/conversations/${id}/messages`, "carol")).messages;
  expect(here.some((m) => m.seq === loose.message.seq || m.seq === later.message.seq)).toBe(false);
  // @system's notes where they were, naming the room, not the thread (Codex #34321), waking nobody.
  expect(here.filter((m) => m.systemSource === "moved").map((m) => [m.text, m.wake ?? []])).toEqual([
    [`moved> @carol moved the message #${loose.message.seq} to #small`, []],
    [`moved> @carol moved the message #${later.message.seq} to #small`, []],
  ]);
});

test("to another room: refused for a room I am not in, a reply others answer, a direct message, and its own room without a thread; nothing moves (Ümit #36115)", async () => {
  const { id, root, reply, loose } = await lab();
  const small = (await send({ from: "carol", to: "#small", text: "small opens" })).conversation.id;
  const garden = (await send({ from: "uma", to: "#garden", text: "garden opens" })).conversation.id;
  const notMember = await moveTo(loose.message.seq, "carol", garden);
  expect(notMember.status).toBe(403);
  expect(await notMember.text()).toContain("not a member");
  await send({ from: "uma", replyToSeq: reply, text: "answered" });
  const answered = await moveTo(reply, "carol", small);
  expect(answered.status).toBe(400);
  expect(await answered.text()).toContain("split");
  const starts = await moveTo(root, "carol", small);
  expect(starts.status).toBe(400);
  expect(await starts.text()).toContain("starts a thread");
  const dm = (await send({ from: "carol", to: "@uma", text: "hi" })).conversation.id;
  const toDm = await moveTo(loose.message.seq, "carol", dm);
  expect(toDm.status).toBe(400);
  expect(await toDm.text()).toContain("direct message");
  const same = await moveTo(loose.message.seq, "carol", id);
  expect(same.status).toBe(400);
  expect(await same.text()).toContain("already");
  // Another room's thread named with this room: not there.
  const plans = await send({ from: "carol", conversationId: small, text: "plans" });
  await postJson(bus, `/api/messages/${plans.message.seq}/title`, { from: "carol", title: "Plans" });
  const elsewhere = await moveTo(loose.message.seq, "carol", id, plans.message.seq);
  expect([elsewhere.status, await elsewhere.text()]).toEqual([400, expect.stringContaining("another conversation")]);
  // A thread whose first message was deleted: no longer one to go into.
  const gone = await send({ from: "carol", conversationId: small, text: "old plans" });
  await postJson(bus, `/api/messages/${gone.message.seq}/title`, { from: "carol", title: "Old plans" });
  expect((await postJson(bus, `/api/messages/${gone.message.seq}/delete`, { from: "carol" })).status).toBe(200);
  const intoGone = await moveTo(loose.message.seq, "carol", small, gone.message.seq);
  expect([intoGone.status, await intoGone.text()]).toEqual([400, expect.stringContaining("deleted")]);
  const here = (await getJson<MessagesResponse>(bus, `/api/conversations/${id}/messages`, "carol")).messages;
  expect(here.filter((m) => [root, reply, loose.message.seq].includes(m.seq)).map((m) => m.conversationId)).toEqual([id, id, id]);
  expect(here.some((m) => m.systemSource === "moved")).toBe(false);
});

test("a task of mine stays in its room: refused to another room, into a thread of its own room as before (Codex #36217)", async () => {
  // A Hub with the task extension: tasks need it.
  await bus.stop();
  const taskExt = await startTaskExtension(dataDir);
  closers.push(() => void taskExt.stop());
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"], taskExtension: taskExt.url });
  const { id, root } = await lab();
  await send({ from: "uma", to: "#lab", text: "here" });
  const small = (await send({ from: "carol", to: "#small", text: "small opens" })).conversation.id;
  const ask = await send({ from: "carol", conversationId: id, text: "@uma may I restart the queue?", task: { type: "approval" } });
  expect(ask.message.task).toBeDefined();
  const away = await moveTo(ask.message.seq, "carol", small);
  expect([away.status, await away.text()]).toEqual([400, expect.stringContaining(`#${ask.message.seq} is a task: it stays in its room`)]);
  // Its own room: into a thread there, as before.
  const here = await moved(ask.message.seq, "carol", root);
  expect(here.message).toMatchObject({ conversationId: id, threadId: root });
  const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "carol")).messages;
  expect(there.some((m) => m.seq === ask.message.seq)).toBe(false);
});

test("the threads a message may go into (before=SEQ): those begun before it, sub-threads too, ahead of many newer ones; deleted ones not (Codex #36217)", async () => {
  const small = (await send({ from: "carol", to: "#small", text: "small opens" })).conversation.id;
  const title = (seq: number, text: string, sub = false) => postJson(bus, `/api/messages/${seq}/title`, { from: "carol", title: text, ...(sub ? { sub: true } : {}) });
  const archive = await send({ from: "carol", conversationId: small, text: "the archive" });
  expect((await title(archive.message.seq, "Archive")).status).toBe(200);
  const side = await send({ from: "carol", replyToSeq: archive.message.seq, text: "the side topic" });
  expect((await title(side.message.seq, "Side", true)).status).toBe(200);
  const gone = await send({ from: "carol", conversationId: small, text: "gone" });
  expect((await title(gone.message.seq, "Gone")).status).toBe(200);
  expect((await postJson(bus, `/api/messages/${gone.message.seq}/delete`, { from: "carol" })).status).toBe(200);
  const { loose } = await lab();
  // 200 titled threads begun after the message, all more recently active: the list's whole limit.
  for (let i = 0; i < 200; i++) {
    const newer = await send({ from: "carol", conversationId: small, text: `newer ${i}` });
    await title(newer.message.seq, `Newer ${i}`);
  }
  const listed = (await getJson<ThreadsResponse>(bus, `/api/conversations/${small}/threads?before=${loose.message.seq}`, "carol")).threads;
  expect(listed.length).toBe(200);
  expect(listed.filter((t) => t.seq < loose.message.seq).map((t) => [t.seq, t.title, t.parent])).toEqual([
    [archive.message.seq, "Archive", undefined],
    [side.message.seq, "Side", archive.message.seq],
  ]);
  expect((await busFetch(bus, `/api/conversations/${small}/threads?before=x`, {}, "carol")).status).toBe(400);
  expect((await moveTo(loose.message.seq, "carol", small, side.message.seq)).status).toBe(200);
});

// Codex #49560: the task stays mine, where its message went to is not mine to know.
test("a message I took as a task and that moved where I can't read stays my task, without its new place", async () => {
  type Own = { seq: number; conversationId?: string };
  const { id, loose } = await lab();
  const other = await send({ from: "carol", conversationId: id, text: "one more" });
  const vault = (await send({ from: "carol", to: "@@vault", text: "vault opens" })).conversation.id;
  const cellar = (await send({ from: "carol", to: "@@cellar", text: "cellar opens" })).conversation.id;
  for (const room of [vault, cellar]) expect((await postJson(bus, `/api/conversations/${room}/project`, { from: "carol", visibility: "private" })).status).toBe(200);
  const take = async (seq: number, state: string): Promise<Own[]> => ((await (await postJson(bus, "/api/own-tasks", { from: "uma", seq, state })).json()) as { ownTasks: Own[] }).ownTasks;
  const place = (own: Own[], seq: number) => own.map((t) => (t.seq === seq ? [t.conversationId] : [])).flat();
  const stated = async (): Promise<Own[]> => (await getJson<{ ownTasks: Own[] }>(bus, "/api/state", "uma")).ownTasks;
  expect(place(await take(loose.message.seq, "open"), loose.message.seq)).toEqual([id]);
  expect(place(await stated(), loose.message.seq)).toEqual([id]);

  const viewer = viewerSocket(bus, "uma");
  closers.push(() => viewer.close());
  const told = Promise.withResolvers<Own[]>();
  viewer.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as { type: string; ownTasks?: Own[] };
    if (frame.type === "ownTasks") told.resolve(frame.ownTasks!);
  });
  await new Promise((resolve) => viewer.addEventListener("open", resolve, { once: true }));
  for (const to of [vault, cellar]) {
    expect((await moveTo(loose.message.seq, "carol", to)).status).toBe(200);
    expect(place(await stated(), loose.message.seq)).toEqual([undefined]);
  }
  const answered = await take(other.message.seq, "open");
  for (const own of [answered, await told.promise]) {
    expect(place(own, loose.message.seq)).toEqual([undefined]);
    expect(place(own, other.message.seq)).toEqual([id]);
  }
});
