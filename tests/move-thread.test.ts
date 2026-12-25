// Moving a whole thread to another room (Ümit #25686): a person in both rooms moves a thread's first message and every
// reply to a room, project or group; numbers, times and files stay, the title goes with it, and @system leaves a note
// where it was.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FileRef, MessagesResponse, MoveThreadResponse, MoveThreadSummary, PostMessageResponse, SharedFilesResponse, ThreadsResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { nestedThreads } from "../packages/server/ui/nestedthreads";
import { BusDatabase } from "../packages/server/src/db";
import { agentSocketUrl, busFetch, getJson, postJson, startBus, viewerSocket } from "./helpers";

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

test("out of a direct message or a group DM no thread takes another person's words along; one's own goes, and the page is told before (Can #41918)", async () => {
  const small = (await send({ from: "carol", to: "#small", text: "small opens" })).conversation.id;
  await send({ from: "uma", to: "#small", text: "me too" });
  const group = (await send({ from: "carol", to: "@{uma,dan}", text: "the three of us" })).conversation;
  expect(group.kind).toBe("group");
  const dm = (await send({ from: "carol", to: "@uma", text: "the two of us" })).conversation;
  for (const { id: conversationId } of [dm, group]) {
    const mine = await send({ from: "carol", conversationId, text: "a plan" });
    const own = await send({ from: "carol", replyToSeq: mine.message.seq, text: "and more of it" });
    const summary = () => getJson<MoveThreadSummary>(bus, `/api/messages/${mine.message.seq}/move-thread`, "carol");
    expect((await summary()).refused).toBeUndefined();
    const theirs = await send({ from: "uma", replyToSeq: own.message.seq, text: "between us, please" });
    const why = `The thread #${mine.message.seq} would take #${theirs.message.seq} along, and #${theirs.message.seq} is @uma's, in a direct message: there you move only your own and agents' messages`;
    expect((await summary()).refused).toBe(why);
    const res = await move(mine.message.seq, "carol", small);
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([403, why]);
    // The thread uma began, which carol only answered.
    const begun = await send({ from: "uma", conversationId, text: "a word in private" });
    await send({ from: "carol", replyToSeq: begun.message.seq, text: "sure" });
    expect((await move(begun.message.seq, "carol", small)).status).toBe(403);
    // Taken back, it is nobody's words any more.
    expect((await postJson(bus, `/api/messages/${theirs.message.seq}/delete`, { from: "uma" })).status).toBe(200);
    expect((await move(mine.message.seq, "carol", small)).status).toBe(200);
  }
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

test("into a thread: refused for an untitled thread into a newer one, a sub-thread, a titled thread with sub-threads, or no titled thread", async () => {
  const { lab, small, root } = await rooms();
  const target = await plan(small);
  // An untitled thread (a message uma answered), older than "Budget": its messages would answer newer ones, so it goes
  // only into an older thread; a title makes it a sub-thread instead (Ümit #34609).
  const loose = (await send({ from: "carol", conversationId: lab, text: "what about prices?" })).message.seq;
  await send({ from: "uma", replyToSeq: loose, text: "later" });
  const newer = (await send({ from: "dan", conversationId: small, text: "Budget" })).message.seq;
  expect((await postJson(bus, `/api/messages/${newer}/title`, { from: "dan", title: "Budget" })).status).toBe(200);
  const late = await moveInto(loose, "carol", small, newer);
  expect([late.status, ((await late.json()) as { error: string }).error]).toEqual([
    400,
    `#${loose} began before the thread "Budget" #${newer}: an untitled thread goes only into an older one; give it a title to move it into a newer one`,
  ]);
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
  const labNow = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages;
  expect(labNow.some((m) => m.seq === root.message.seq)).toBe(true);
  expect(labNow.some((m) => m.seq === loose)).toBe(true);
});

test("the threads a thread may go into (movable=SEQ): titled top-level ones but itself, not deleted; an untitled one's older ones chosen before the limit", async () => {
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
  // An untitled thread, then a titled one, then a later one.
  const loose = (await send({ from: "carol", conversationId: lab, text: "what about prices?" })).message.seq;
  await send({ from: "uma", replyToSeq: loose, text: "later" });
  const moving = await titled("Moving thread");
  const later = await titled("Later plan");
  const movable = async (seq: number) =>
    (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads?movable=${seq}`, "carol")).threads.map((t) => t.seq);
  // A titled thread goes into newer threads too (Ümit #34609), most recently active first; the untitled one lists them
  // all, the newer ones for the website to show as not to be picked.
  expect(await movable(moving)).toEqual([later, older]);
  expect(await movable(loose)).toEqual([later, moving, older]);
  // 201 newer threads, each more recently active: the plain list's 200 leave "Older plan" out, the untitled thread's
  // keeps it, the only one it may go into (Codex #34328), last as the least recently active.
  for (let i = 0; i < 201; i++) await titled(`Newer ${i}`);
  const plain = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads;
  expect(plain.some((t) => t.seq === older)).toBe(false);
  const untitled = await movable(loose);
  expect(untitled.length).toBe(200);
  expect(untitled.at(-1)).toBe(older);
  expect(untitled.slice(0, -1)).toEqual(plain.slice(0, 199).map((t) => t.seq));
}, 30_000);

// ---- Into a newer thread (Ümit #34609) ----

/** #small's "Budget" by dan, with an answer: a thread begun after #lab's "Voice testing". */
async function budget(small: string): Promise<{ newer: number; answer: number }> {
  const newer = (await send({ from: "dan", conversationId: small, text: "Budget" })).message.seq;
  expect((await postJson(bus, `/api/messages/${newer}/title`, { from: "dan", title: "Budget" })).status).toBe(200);
  const answer = (await send({ from: "carol", replyToSeq: newer, text: "ten thousand" })).message.seq;
  return { newer, answer };
}

test("a titled thread moved into a newer thread is its sub-thread there, numbers kept, answering nothing written after it", async () => {
  const { lab, small, root, replies } = await rooms();
  const { newer, answer } = await budget(small);
  const res = await moveInto(root.message.seq, "carol", small, newer);
  expect(res.status).toBe(200);
  const body = (await res.json()) as MoveThreadResponse;
  expect(body.moved).toBe(3);
  expect(body.note.text).toBe(`moved> @carol moved the thread "Voice testing" #${root.message.seq} (3 messages) to #small`);

  const check = async (): Promise<void> => {
    const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "dan")).messages;
    // Its first message answers nothing (a reply is never older than what it answers); it is in "Budget" all the same,
    // as a sub-thread, its replies under it with their quotes.
    const start = there.find((m) => m.seq === root.message.seq)!;
    expect(start).toMatchObject({ conversationId: small, threadTitle: "Voice testing", threadParent: newer, threadId: newer, threadKnots: [root.message.seq] });
    expect(start.quote).toBeUndefined();
    expect(there.find((m) => m.seq === replies[0]!.message.seq)).toMatchObject({ threadId: newer, threadKnots: [root.message.seq], quote: { seq: root.message.seq } });
    expect(there.find((m) => m.seq === replies[1]!.message.seq)).toMatchObject({ threadId: newer, threadKnots: [root.message.seq], quote: { seq: replies[0]!.message.seq } });
    // Threads…: under "Budget", which counts its start as a reply, as for any sub-thread.
    const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${small}/threads`, "dan")).threads;
    expect(nestedThreads(threads).map(({ thread, sub }) => [thread.seq, thread.title, sub])).toEqual([
      [newer, "Budget", false],
      [root.message.seq, "Voice testing", true],
    ]);
    expect(threads.find((t) => t.seq === root.message.seq)).toMatchObject({ parent: newer, replies: 2 });
    expect(threads.find((t) => t.seq === newer)).toMatchObject({ replies: 2, lastSeq: answer });
    // Opening "Budget" loads it with its sub-thread.
    const chain = (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/threads/${newer}/messages`, "dan")).messages.map((m) => m.seq);
    expect(chain).toEqual([root.message.seq, ...replies.map((r) => r.message.seq), newer, answer].sort((a, b) => a - b));
  };
  await check();
  expect((await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "carol")).threads).toEqual([]);
  // The same after a restart: it is stored so.
  await bus.stop();
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma", "dan"] });
  await check();
  // An answer to its first message goes on in the sub-thread.
  const more = (await send({ from: "dan", replyToSeq: root.message.seq, text: "and the mic?" })).message;
  expect(more).toMatchObject({ conversationId: small, threadId: newer, threadKnots: [root.message.seq] });
});

test("a thread with a sub-thread from before it began takes it along to another room, goes into no thread, and lets it go", async () => {
  const { lab, small, root, replies } = await rooms();
  const { newer } = await budget(small);
  expect((await moveInto(root.message.seq, "carol", small, newer)).status).toBe(200);
  // One level of sub-threads: "Budget" holds one now, so it goes into no other thread.
  const target = await plan(small);
  const nested = await moveInto(newer, "carol", small, target);
  expect(nested.status).toBe(400);
  expect(((await nested.json()) as { error: string }).error).toContain("has sub-threads");
  // To another room, its sub-thread goes with it, still under it.
  const res = await move(newer, "carol", lab);
  expect(res.status).toBe(200);
  expect(((await res.json()) as MoveThreadResponse).moved).toBe(5);
  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "uma")).threads;
  expect(nestedThreads(threads).map(({ thread, sub }) => [thread.seq, thread.title, sub])).toEqual([
    [newer, "Budget", false],
    [root.message.seq, "Voice testing", true],
  ]);
  // Made a thread of its own again: its own chain, its replies with it.
  expect((await postJson(bus, `/api/messages/${root.message.seq}/own-thread`, { from: "uma" })).status).toBe(200);
  const messages = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "uma")).messages;
  const start = messages.find((m) => m.seq === root.message.seq)!;
  expect([start.threadParent, start.threadId, start.threadKnots]).toEqual([undefined, undefined, undefined]);
  expect(messages.find((m) => m.seq === replies[1]!.message.seq)).toMatchObject({ threadId: root.message.seq });
  const after = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "uma")).threads;
  expect(after.map((t) => [t.seq, t.parent])).toEqual([
    [newer, undefined],
    [root.message.seq, undefined],
  ]);
});

test("a thread that took in a sub-thread from before it began is active at its own first message, the sub-thread's reply counted and unread as ever", async () => {
  // Codex #34735, as it was put: "Old plan" and its last reply, a note in the room, then "New plan" with no reply of its
  // own; "Old plan" goes into "New plan".
  const lab = (await send({ from: "carol", to: "#lab", text: "lab opens" })).conversation.id;
  await send({ from: "uma", to: "#lab", text: "here" });
  const old = (await send({ from: "carol", conversationId: lab, text: "Old plan" })).message.seq;
  expect((await postJson(bus, `/api/messages/${old}/title`, { from: "carol", title: "Old plan" })).status).toBe(200);
  const reply = (await send({ from: "uma", replyToSeq: old, text: "Old plan reply" })).message.seq;
  const note = (await send({ from: "uma", conversationId: lab, text: "A room note between them" })).message.seq;
  const plan = (await send({ from: "carol", conversationId: lab, text: "New plan" })).message.seq;
  expect((await postJson(bus, `/api/messages/${plan}/title`, { from: "carol", title: "New plan" })).status).toBe(200);
  expect((await moveInto(old, "carol", lab, plan)).status).toBe(200);

  const bars = async (reader: string) => {
    const res = await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages?items=30`, reader);
    expect(res.messages.map((m) => m.seq)).toContain(note);
    return new Map((res.threads ?? []).map((t) => [t.seq, t]));
  };
  // Where the room puts it: at "New plan" itself, after the note, not at the older reply; one reply, the sub-thread's
  // start, and that unread for uma (carol wrote it).
  const forCarol = await bars("carol");
  expect(forCarol.get(plan)).toMatchObject({ replies: 1, lastSeq: plan, latest: { seq: plan, from: "carol" } });
  expect(forCarol.get(plan)?.unread).toBeUndefined();
  expect(forCarol.get(old)).toMatchObject({ parent: plan, replies: 1, lastSeq: reply, latest: { seq: reply }, unread: { seq: reply } });
  expect((await bars("uma")).get(plan)).toMatchObject({ latest: { seq: plan }, unread: { seq: old } });
  const db = new BusDatabase(bus.dbPath, ["carol", "uma", "dan"]);
  try {
    expect(db.threadSize(plan)).toEqual({ replies: 1, lastSeq: plan });
  } finally {
    db.close();
  }
});

test("a sub-thread moved into a newer thread of its room stays there when the thread it left moves away", async () => {
  // @antigravity-benchmark #34734: its start answered a message of "Voice testing"; kept, that thread's chain would
  // still take it along.
  const { lab, small, root, side, under, later } = await withSub();
  const newer = (await send({ from: "uma", conversationId: lab, text: "Hardware" })).message.seq;
  expect((await postJson(bus, `/api/messages/${newer}/title`, { from: "uma", title: "Hardware" })).status).toBe(200);
  expect((await moveInto(side, "carol", lab, newer)).status).toBe(200);
  const start = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "uma")).messages.find((m) => m.seq === side)!;
  expect(start).toMatchObject({ threadParent: newer, threadId: newer });
  expect(start.quote).toBeUndefined();

  const res = await move(root, "carol", small);
  expect(res.status).toBe(200);
  // "Voice testing", its two replies and the later one; not "Mic setup".
  expect(((await res.json()) as MoveThreadResponse).moved).toBe(4);
  const here = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "uma")).messages;
  expect(here.filter((m) => [newer, side, under].includes(m.seq)).map((m) => [m.seq, m.threadId])).toEqual([
    [side, newer],
    [under, newer],
    [newer, undefined],
  ]);
  expect(here.some((m) => m.seq === root || m.seq === later)).toBe(false);
  const threads = (await getJson<ThreadsResponse>(bus, `/api/conversations/${lab}/threads`, "uma")).threads;
  expect(nestedThreads(threads).map(({ thread, sub }) => [thread.seq, sub])).toEqual([
    [newer, false],
    [side, true],
  ]);
  expect((await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/threads/${newer}/messages`, "uma")).messages.map((m) => m.seq)).toEqual([side, under, newer]);
});

test("no loop of threads: a thread goes neither into itself nor into its sub-thread, and a loop in stored titles is walked once", async () => {
  // @antigravity-benchmark #34734.
  const { lab, root, side, under } = await withSub();
  for (const into of [root, side]) {
    const res = await moveInto(root, "carol", lab, into);
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, `#${into} is not the first message of a titled thread of #lab`]);
  }
  // A sub-thread moved into a newer thread: that thread goes into it neither (a sub-thread holds none).
  const newer = (await send({ from: "uma", conversationId: lab, text: "Hardware" })).message.seq;
  expect((await postJson(bus, `/api/messages/${newer}/title`, { from: "uma", title: "Hardware" })).status).toBe(200);
  expect((await moveInto(side, "carol", lab, newer)).status).toBe(200);
  expect((await moveInto(newer, "carol", lab, side)).status).toBe(400);
  // Should the stored titles ever loop (a thread under its own sub-thread), a thread's chain is each message once.
  const db = new BusDatabase(bus.dbPath, ["carol", "uma", "dan"]);
  try {
    db.db.query("UPDATE thread_titles SET parent_root = ?1 WHERE root_seq = ?2").run(side, newer);
    expect(db.chainSeqs(newer)).toEqual([side, under, newer]);
    expect(db.chainSeqs(side)).toEqual([side, under, newer]);
  } finally {
    db.close();
  }
  // The path a message's delivery names walks them once too (Ümit #35065): the reply is sent, its place named.
  const reply = await send({ from: "uma", replyToSeq: under, text: "still the usb one" });
  expect(reply.where).toEqual({ thread: { root: newer, title: "Hardware" }, subThread: { root: side, title: "Mic setup" } });
});

test("a reply that says where its message was is refused once the message moved, nothing sent; else it goes and says where (Codex #35131)", async () => {
  const { lab, small, root, replies } = await rooms();
  const answered = replies[1]!.message.seq;
  const reply = (body: Record<string, unknown>) => postJson(bus, "/api/messages", { from: "carol", replyToSeq: answered, text: "agreed", ...body });
  const sent = await reply({ expectedConversationId: lab, expectedThreadRoot: root.message.seq });
  expect(sent.status).toBe(200);
  expect(((await sent.json()) as PostMessageResponse).where).toEqual({ thread: { root: root.message.seq, title: "Voice testing" } });

  // Its thread moved to #small while the reply was being written: refused, nothing sent there.
  expect((await move(root.message.seq, "carol", small)).status).toBe(200);
  const count = async () => (await getJson<MessagesResponse>(bus, `/api/conversations/${small}/messages`, "carol")).messages.length;
  const before = await count();
  const moved = await reply({ expectedConversationId: lab, expectedThreadRoot: root.message.seq });
  expect([moved.status, ((await moved.json()) as { error: string }).error]).toEqual([409, `#${answered} moved to another conversation since you began this reply. Nothing was sent.`]);
  expect(await count()).toBe(before);

  // A sub-thread started above it: a reply now goes into that sub-thread, not the thread the box named.
  const side = replies[0]!.message.seq;
  expect((await postJson(bus, `/api/messages/${side}/title`, { from: "carol", title: "First try", sub: true })).status).toBe(200);
  const branched = await reply({ expectedConversationId: small, expectedThreadRoot: root.message.seq });
  expect([branched.status, ((await branched.json()) as { error: string }).error]).toEqual([409, `#${answered} moved to another thread since you began this reply. Nothing was sent.`]);
  expect(await count()).toBe(before);

  // Named where it is now, it goes; without them, a reply follows its message as before.
  const now = await reply({ expectedConversationId: small, expectedThreadRoot: side });
  expect(now.status).toBe(200);
  expect(((await now.json()) as PostMessageResponse).conversation.id).toBe(small);
  expect((await reply({})).status).toBe(200);
  expect((await postJson(bus, "/api/messages", { from: "carol", conversationId: small, text: "x", expectedThreadRoot: side })).status).toBe(400);
});

test("a message's receipts waited on are not shown once it moved meanwhile into a room the reader is not in (Codex #35197)", async () => {
  const { lab, small, root, replies } = await rooms();
  expect((await postJson(bus, `/api/conversations/${small}/project`, { from: "dan", visibility: "private" })).status).toBe(200);
  // alpha in #lab, connected but never confirming a delivery: a wait on the reply's receipts runs its full time.
  const ws = new WebSocket(agentSocketUrl(bus, { host: "h1", harness: "omp", path: "/tmp/move-thread/alpha" }));
  await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
  try {
    expect((await postJson(bus, `/api/conversations/${lab}/members`, { from: "carol", ids: ["alpha"] })).status).toBe(200);
    const held = await send({ from: "carol", replyToSeq: replies[1]!.message.seq, text: "@alpha the levels?" });
    const waited = busFetch(bus, `/api/messages/${held.message.seq}?waitMs=1500`, {}, "uma");
    // A real pause: uma's request must be past its first read check, waiting, before the move; nothing to await says so.
    await Bun.sleep(300);
    expect((await move(root.message.seq, "carol", small)).status).toBe(200);
    const res = await waited;
    expect([res.status, await res.text()]).toEqual([404, JSON.stringify({ error: `Unknown message ${held.message.seq}` })]);
  } finally {
    ws.close();
  }
});

test("Move thread holds to the thread as counted (GET …/move-thread): a message written in it since, an older one moved into it since, or the thread moved since refuses the move (409) with the thread as it is now; confirmed again, it all moves (Codex #36905, #36947)", async () => {
  const { lab, small, root, replies } = await rooms();
  // Older than the thread's newest reply, outside it for now.
  const older = (await send({ from: "carol", conversationId: lab, text: "and the cables?" })).message.seq;
  const newest = await send({ from: "uma", replyToSeq: replies[1]!.message.seq, text: "one more thing" });
  const count = () => getJson<MoveThreadSummary>(bus, `/api/messages/${root.message.seq}/move-thread`, "carol");
  const confirmed = (revision: string, from = lab) =>
    postJson(bus, `/api/messages/${root.message.seq}/move-thread`, { from: "carol", toConversationId: small, expectedConversationId: from, expectedRevision: revision });

  const seen = await count();
  expect(seen.messages).toBe(4);
  // Moved in below the newest reply: its newest number is the same, the messages are not.
  expect((await postJson(bus, `/api/messages/${older}/move`, { from: "carol", intoThread: root.message.seq })).status).toBe(200);
  const changed = await confirmed(seen.revision);
  const now = await count();
  expect(now.messages).toBe(5);
  expect([changed.status, await changed.json()]).toEqual([409, { error: "The thread changed since you looked: it has 5 messages now. Nothing was moved.", ...now }]);

  const late = await send({ from: "uma", replyToSeq: newest.message.seq, text: "and the stands" });
  const grown = await confirmed(now.revision);
  expect([grown.status, ((await grown.json()) as { messages: number }).messages]).toEqual([409, 6]);
  const elsewhere = await confirmed((await count()).revision, small);
  expect([elsewhere.status, await elsewhere.text()]).toEqual([
    409,
    JSON.stringify({ error: `The thread #${root.message.seq} moved to another conversation since you looked. Nothing was moved.` }),
  ]);
  const there = (await getJson<MessagesResponse>(bus, `/api/conversations/${lab}/messages`, "carol")).messages.map((m) => m.seq);
  for (const seq of [root.message.seq, older, late.message.seq]) expect(there).toContain(seq);

  const res = await confirmed((await count()).revision);
  expect(res.status).toBe(200);
  expect(((await res.json()) as MoveThreadResponse).moved).toBe(6);
});
