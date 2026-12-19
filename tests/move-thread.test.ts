// Moving a whole thread to another room (Ümit #25686): a person in both rooms moves a thread's first message and every
// reply to a room, project or group; numbers, times and files stay, the title goes with it, and @system leaves a note
// where it was.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FileRef, MessagesResponse, MoveThreadResponse, PostMessageResponse, SharedFilesResponse, ThreadsResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { nestedThreads } from "../packages/server/ui/nestedthreads";
import { busFetch, getJson, postJson, startBus, viewerSocket } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-move-thread-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma", "dan"] });
});

afterEach(async () => {
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

const move = (seq: number, from: string, toConversationId: string): Promise<Response> =>
  postJson(bus, `/api/messages/${seq}/move-thread`, { from, toConversationId });

/**
 * #lab (carol, uma) with carol's titled thread "Voice testing": its first message, a reply with a picture, and uma's
 * answer to that; #small (carol, dan) to move it to.
 */
async function rooms(): Promise<{ lab: string; small: string; root: PostMessageResponse; replies: PostMessageResponse[]; file: FileRef }> {
  const lab = (await send({ from: "carol", to: "#lab", text: "lab opens" })).conversation.id;
  await send({ from: "uma", to: "#lab", text: "here" });
  const small = (await send({ from: "dan", to: "#small", text: "small opens" })).conversation.id;
  await send({ from: "carol", to: "#small", text: "me too" });
  const root = await send({ from: "carol", conversationId: lab, text: "voice testing" });
  expect((await postJson(bus, `/api/messages/${root.message.seq}/title`, { from: "carol", title: "Voice testing" })).status).toBe(200);
  const upload = await busFetch(bus, "/api/files?from=carol&name=shot.png", { method: "POST", headers: { "Content-Type": "image/png" }, body: "png bytes" }, "carol");
  const { file } = (await upload.json()) as { file: FileRef };
  const first = await send({ from: "carol", replyToSeq: root.message.seq, text: "first try", fileIds: [file.id] });
  const second = await send({ from: "uma", replyToSeq: first.message.seq, text: "sounds fine" });
  return { lab, small, root, replies: [first, second], file };
}

test("the first message and its replies move with their numbers, times, quotes and title; a note stays behind", async () => {
  const { lab, small, root, replies } = await rooms();
  const loose = await send({ from: "carol", conversationId: lab, text: "not in the thread" });
  const res = await move(root.message.seq, "carol", small);
  expect(res.status).toBe(200);
  const body = (await res.json()) as MoveThreadResponse;
  expect(body.moved).toBe(3);
  expect(body.conversation.id).toBe(small);
  expect(body.message).toMatchObject({ seq: root.message.seq, conversationId: small, threadTitle: "Voice testing" });

  const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "carol")).messages;
  const moved = there.filter((m) => [root, ...replies].some((r) => r.message.seq === m.seq));
  expect(moved.map((m) => [m.seq, m.createdAt, m.text, m.quote?.seq])).toEqual([
    [root.message.seq, root.message.createdAt, "voice testing", undefined],
    [replies[0]!.message.seq, replies[0]!.message.createdAt, "first try", root.message.seq],
    [replies[1]!.message.seq, replies[1]!.message.createdAt, "sounds fine", replies[0]!.message.seq],
  ]);
  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${small}/threads`, "carol")).threads;
  expect(threads.map((t) => [t.seq, t.title, t.replies])).toEqual([[root.message.seq, "Voice testing", 2]]);
  expect((await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads).toEqual([]);

  const here = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages;
  expect(here.some((m) => [root, ...replies].some((r) => r.message.seq === m.seq))).toBe(false);
  expect(here.some((m) => m.seq === loose.message.seq)).toBe(true);
  const note = here.at(-1)!;
  expect(note).toMatchObject({ from: "system", systemSource: "moved", seq: body.note.seq, receipts: [] });
  expect(note.text).toBe(`moved> @carol moved the thread "Voice testing" #${root.message.seq} (3 messages) to #small`);
  expect(note.wake ?? []).toEqual([]);
});

test("its files are shared in the new room and still open for its members", async () => {
  const { lab, small, root, file } = await rooms();
  expect((await move(root.message.seq, "carol", small)).status).toBe(200);
  const there = await getJson<SharedFilesResponse>(bus, `/api/conversations/${small}/files`, "dan");
  expect(there.files.map((f) => f.file.id)).toEqual([file.id]);
  expect((await getJson<SharedFilesResponse>(bus, `/api/conversations/${lab}/files`, "carol")).files).toEqual([]);
  const read = await busFetch(bus, `/api/files/${file.id}`, {}, "dan");
  expect(read.status).toBe(200);
  expect(await read.text()).toBe("png bytes");
});

test("a target room I am not in: 403", async () => {
  const { root } = await rooms();
  const garden = (await send({ from: "uma", to: "#garden", text: "garden opens" })).conversation.id;
  const res = await move(root.message.seq, "carol", garden);
  expect(res.status).toBe(403);
  expect(await res.text()).toContain("not a member");
});

test("not a thread's first message, the same room, a DM: 400", async () => {
  const { lab, small, root, replies } = await rooms();
  const reply = await move(replies[0]!.message.seq, "carol", small);
  expect(reply.status).toBe(400);
  expect(await reply.text()).toContain("not the first message of a thread");
  const loose = await send({ from: "carol", conversationId: lab, text: "alone" });
  expect((await move(loose.message.seq, "carol", small)).status).toBe(400);
  const same = await move(root.message.seq, "carol", lab);
  expect(same.status).toBe(400);
  expect(await same.text()).toContain("already");
  const dm = (await send({ from: "carol", to: "@uma", text: "hi" })).conversation.id;
  const toDm = await move(root.message.seq, "carol", dm);
  expect(toDm.status).toBe(400);
  expect(await toDm.text()).toContain("direct message");
  // Nothing moved.
  expect((await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads.map((t) => t.seq)).toEqual([root.message.seq]);
});

test("a thread's sub-threads move with it, still under it", async () => {
  const { lab, small, root } = await rooms();
  const side = await send({ from: "carol", replyToSeq: root.message.seq, text: "which mic?" });
  expect((await postJson(bus, `/api/messages/${side.message.seq}/title`, { from: "carol", title: "Mic setup", sub: true })).status).toBe(200);
  const under = await send({ from: "uma", replyToSeq: side.message.seq, text: "the usb one" });

  const res = await move(root.message.seq, "carol", small);
  expect(res.status).toBe(200);
  const body = (await res.json()) as MoveThreadResponse;
  expect(body.moved).toBe(5);
  expect(body.note.text).toBe(`moved> @carol moved the thread "Voice testing" #${root.message.seq} (5 messages) to #small`);

  const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "dan")).messages;
  expect(there.find((m) => m.seq === side.message.seq)).toMatchObject({ conversationId: small, threadTitle: "Mic setup", threadParent: root.message.seq });
  expect(there.find((m) => m.seq === under.message.seq)).toMatchObject({ conversationId: small, quote: { seq: side.message.seq } });
  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${small}/threads`, "dan")).threads;
  // Threads… of the new room: the sub-thread right under its thread, indented.
  expect(nestedThreads(threads).map(({ thread, sub }) => [thread.seq, thread.title, sub])).toEqual([
    [root.message.seq, "Voice testing", false],
    [side.message.seq, "Mic setup", true],
  ]);
  expect(threads.find((t) => t.seq === side.message.seq)).toMatchObject({ parent: root.message.seq, replies: 1 });
  expect((await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads).toEqual([]);
  const here = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages;
  expect(here.some((m) => m.seq === side.message.seq || m.seq === under.message.seq)).toBe(false);
});

/** #lab's "Voice testing" with carol's sub-thread "Mic setup" (its start and uma's answer) and a later reply in the thread. */
async function withSub(): Promise<{ lab: string; small: string; root: number; side: number; under: number; later: number }> {
  const { lab, small, root, replies } = await rooms();
  const side = await send({ from: "carol", replyToSeq: root.message.seq, text: "which mic?" });
  expect((await postJson(bus, `/api/messages/${side.message.seq}/title`, { from: "carol", title: "Mic setup", sub: true })).status).toBe(200);
  const under = await send({ from: "uma", replyToSeq: side.message.seq, text: "the usb one" });
  const later = await send({ from: "uma", replyToSeq: replies[1]!.message.seq, text: "back to voices" });
  return { lab, small, root: root.message.seq, side: side.message.seq, under: under.message.seq, later: later.message.seq };
}

test("a sub-thread made a thread of its own: same room, name and numbers, no longer under its thread (Ümit #27583)", async () => {
  const { lab, root, side, under, later } = await withSub();
  expect((await postJson(bus, `/api/messages/${side}/own-thread`, { from: "uma" })).status).toBe(200);

  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads;
  expect(threads.find((t) => t.seq === side)).toMatchObject({ title: "Mic setup", replies: 1 });
  expect(threads.find((t) => t.seq === side)?.parent).toBeUndefined();
  // The thread it left keeps its own replies, the later one included.
  expect(threads.find((t) => t.seq === root)).toMatchObject({ title: "Voice testing", lastSeq: later });
  const messages = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages;
  const start = messages.find((m) => m.seq === side)!;
  expect(start.threadParent).toBeUndefined();
  expect(start.quote).toBeUndefined();
  expect(messages.find((m) => m.seq === under)?.quote?.seq).toBe(side);
  // Its stored thread follows (Can #29812): a chain of its own, no knot, for it and everything under it.
  expect([start.threadId, start.threadKnots]).toEqual([undefined, undefined]);
  expect(messages.find((m) => m.seq === under)).toMatchObject({ threadId: side });
  expect(messages.find((m) => m.seq === under)?.threadKnots).toBeUndefined();
  expect(messages.find((m) => m.seq === later)).toMatchObject({ threadId: root });
  expect(messages.at(-1)?.text).toBe(`moved> @uma made the sub-thread "Mic setup" #${side} a thread of its own`);

  // Once a thread, it is no sub-thread to make into one again; a thread's own first message never was.
  for (const seq of [side, root]) {
    const again = await postJson(bus, `/api/messages/${seq}/own-thread`, { from: "carol" });
    expect(again.status).toBe(400);
  }
  // dan may read the open room but is not in it: only its members change its threads.
  expect((await postJson(bus, `/api/messages/${side}/own-thread`, { from: "dan" })).status).toBe(403);
});

test("a sub-thread alone moves to another room as a thread of its own, without its old room's quote", async () => {
  const { lab, small, root, side, under, later } = await withSub();
  const res = await move(side, "carol", small);
  expect(res.status).toBe(200);
  const body = (await res.json()) as MoveThreadResponse;
  expect(body.moved).toBe(2);
  expect(body.note.text).toBe(`moved> @carol moved the sub-thread "Mic setup" #${side} (2 messages) to #small`);

  const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "dan")).messages;
  const start = there.find((m) => m.seq === side)!;
  expect(start).toMatchObject({ conversationId: small, threadTitle: "Mic setup" });
  expect(start.threadParent).toBeUndefined();
  expect(start.quote).toBeUndefined();
  expect(there.find((m) => m.seq === under)?.quote?.seq).toBe(side);
  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${small}/threads`, "dan")).threads;
  expect(threads.map((t) => [t.seq, t.title, t.parent])).toEqual([[side, "Mic setup", undefined]]);
  // The thread stays in #lab with the rest of its replies.
  const here = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages.map((m) => m.seq);
  expect(here).toContain(root);
  expect(here).toContain(later);
  expect(here).not.toContain(side);
  expect(here).not.toContain(under);
});

// ---- Into another thread (Ümit #34192) ----

const moveInto = (seq: number, from: string, toConversationId: string, intoThread: number): Promise<Response> =>
  postJson(bus, `/api/messages/${seq}/move-thread`, { from, toConversationId, intoThread });

/** #small's first message, titled "Plan" by dan: a thread older than #lab's "Voice testing". */
async function plan(small: string): Promise<number> {
  const first = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "dan")).messages.find((m) => m.text === "small opens")!;
  expect((await postJson(bus, `/api/messages/${first.seq}/title`, { from: "dan", title: "Plan" })).status).toBe(200);
  return first.seq;
}

test("a titled thread moved into another room's thread becomes its sub-thread there, its replies with it", async () => {
  const { lab, small, root, replies } = await rooms();
  // #small private (uma may not read it), its first message titled "Plan", older than "Voice testing".
  expect((await postJson(bus, `/api/conversations/${small}/project`, { from: "dan", visibility: "private" })).status).toBe(200);
  const target = await plan(small);
  // uma reads #lab, not #small: what she is sent of the move says nothing of the thread it went into (Codex #34321).
  const uma = viewerSocket(bus, "uma");
  const frames: string[] = [];
  uma.addEventListener("message", (event) => frames.push(String(event.data)));
  await new Promise((resolve) => uma.addEventListener("open", resolve, { once: true }));
  const res = await moveInto(root.message.seq, "carol", small, target);
  expect(res.status).toBe(200);
  const body = (await res.json()) as MoveThreadResponse;
  expect(body.moved).toBe(3);
  expect(body.note.text).toBe(`moved> @carol moved the thread "Voice testing" #${root.message.seq} (3 messages) to #small`);
  await Bun.sleep(300);
  uma.close();
  const changed = frames.map((f) => JSON.parse(f) as { type: string; message?: { seq: number } }).filter((f) => f.type === "changed");
  expect(changed.map((f) => f.message?.seq).sort()).toEqual([root.message.seq, ...replies.map((r) => r.message.seq)].sort());
  for (const frame of frames) {
    expect(frame).not.toContain("Plan");
    expect(frame).not.toContain("small opens");
    expect(frame).not.toContain(`"threadParent":${target}`);
  }
  const labNow = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "uma")).messages;
  expect(JSON.stringify(labNow)).not.toContain("Plan");
  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${small}/threads`, "dan")).threads;
  expect(nestedThreads(threads).map(({ thread, sub }) => [thread.seq, thread.title, sub])).toEqual([
    [target, "Plan", false],
    [root.message.seq, "Voice testing", true],
  ]);
  expect(threads.find((t) => t.seq === root.message.seq)).toMatchObject({ parent: target, replies: 2 });
  const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "dan")).messages;
  // It goes on at the end of "Plan": its first message answers the thread's newest message written before it.
  const planLast = there.filter((m) => m.seq < root.message.seq && (m.seq === target || m.threadId === target)).at(-1)!.seq;
  expect(there.find((m) => m.seq === root.message.seq)).toMatchObject({ threadParent: target, quote: { seq: planLast } });
  expect(there.find((m) => m.seq === replies[1]!.message.seq)).toMatchObject({ conversationId: small, quote: { seq: replies[0]!.message.seq } });
  expect((await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads).toEqual([]);
});

test("into a thread of the same room; an untitled thread's messages become that thread's replies", async () => {
  const lab = (await send({ from: "carol", to: "#lab", text: "older plan" })).conversation.id;
  await send({ from: "uma", to: "#lab", text: "here" });
  const target = (await send({ from: "carol", conversationId: lab, text: "Roadmap" })).message.seq;
  expect((await postJson(bus, `/api/messages/${target}/title`, { from: "carol", title: "Roadmap" })).status).toBe(200);
  // An untitled thread: a message a person answered.
  const loose = (await send({ from: "carol", conversationId: lab, text: "what about prices?" })).message.seq;
  const answer = (await send({ from: "uma", replyToSeq: loose, text: "later" })).message.seq;
  const before = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads.find((t) => t.seq === target)!.replies;
  const res = await moveInto(loose, "uma", lab, target);
  expect(res.status).toBe(200);
  expect(((await res.json()) as MoveThreadResponse).note.text).toBe(`moved> @uma moved the thread #${loose} (2 messages) into the thread "Roadmap" #${target}`);
  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads;
  expect(threads.map((t) => t.seq)).toEqual([target]);
  expect(threads[0]!.replies).toBe(before + 2);
  const messages = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages;
  expect(messages.find((m) => m.seq === loose)).toMatchObject({ threadId: target, quote: { seq: target } });
  expect(messages.find((m) => m.seq === answer)).toMatchObject({ threadId: target, quote: { seq: loose } });
});

test("into a thread: refused for a newer thread, a sub-thread, a titled thread with sub-threads, or no titled thread", async () => {
  const { lab, small, root } = await rooms();
  const target = await plan(small);
  // Newer than "Voice testing": a thread goes only into an older one.
  const newer = (await send({ from: "dan", conversationId: small, text: "Budget" })).message.seq;
  expect((await postJson(bus, `/api/messages/${newer}/title`, { from: "dan", title: "Budget" })).status).toBe(200);
  const late = await moveInto(root.message.seq, "carol", small, newer);
  expect([late.status, ((await late.json()) as { error: string }).error]).toEqual([400, `"Voice testing" #${root.message.seq} began before the thread "Budget" #${newer}: a thread goes only into an older one`]);
  // A sub-thread of "Plan", and a message that is no thread.
  const side = (await send({ from: "dan", replyToSeq: target, text: "dates" })).message.seq;
  expect((await postJson(bus, `/api/messages/${side}/title`, { from: "dan", title: "Dates", sub: true })).status).toBe(200);
  for (const into of [side, root.message.seq + 1000, root.message.seq]) {
    expect((await moveInto(root.message.seq, "carol", small, into)).status).toBe(400);
  }
  // A sub-thread into the thread it is under already.
  const again = await moveInto(side, "dan", small, target);
  expect([again.status, ((await again.json()) as { error: string }).error]).toEqual([400, `"Dates" #${side} is a sub-thread of "Plan" #${target} already`]);
  // "Voice testing" with a sub-thread of its own: one level of sub-threads.
  const mic = (await send({ from: "carol", replyToSeq: root.message.seq, text: "which mic?" })).message.seq;
  expect((await postJson(bus, `/api/messages/${mic}/title`, { from: "carol", title: "Mic setup", sub: true })).status).toBe(200);
  const nested = await moveInto(root.message.seq, "carol", small, target);
  expect(nested.status).toBe(400);
  expect(((await nested.json()) as { error: string }).error).toContain("has sub-threads");
  // Nothing moved.
  expect((await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages.some((m) => m.seq === root.message.seq)).toBe(true);
});

test("the threads a thread may go into (movable=SEQ): older titled top-level ones, not deleted, chosen before the limit", async () => {
  const lab = (await send({ from: "carol", to: "#lab", text: "lab opens" })).conversation.id;
  await send({ from: "uma", to: "#lab", text: "here" });
  const titled = async (text: string, from = "carol"): Promise<number> => {
    const seq = (await send({ from, conversationId: lab, text })).message.seq;
    expect((await postJson(bus, `/api/messages/${seq}/title`, { from, title: text })).status).toBe(200);
    return seq;
  };
  const older = await titled("Older plan");
  const side = (await send({ from: "uma", replyToSeq: older, text: "a side topic" })).message.seq;
  expect((await postJson(bus, `/api/messages/${side}/title`, { from: "uma", title: "Side topic", sub: true })).status).toBe(200);
  // A thread whose first message was deleted, its reply still there.
  const gone = await titled("Gone plan");
  await send({ from: "uma", replyToSeq: gone, text: "still here" });
  expect((await postJson(bus, `/api/messages/${gone}/delete`, { from: "carol" })).status).toBe(200);
  const moving = await titled("Moving thread");
  // 201 newer threads, each more recently active: the plain list's 200 leave "Older plan" out.
  for (let i = 0; i < 201; i++) await titled(`Newer ${i}`);
  const plain = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads;
  expect(plain.some((t) => t.seq === older)).toBe(false);
  const movable = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads?movable=${moving}`, "carol")).threads;
  expect(movable.map((t) => t.seq)).toEqual([older]);
}, 30_000);
