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
import { busFetch, getJson, postJson, startBus } from "./helpers";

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

test("a thread's sub-threads move with it, still under it; a sub-thread alone does not move", async () => {
  const { lab, small, root } = await rooms();
  const side = await send({ from: "carol", replyToSeq: root.message.seq, text: "which mic?" });
  expect((await postJson(bus, `/api/messages/${side.message.seq}/title`, { from: "carol", title: "Mic setup", sub: true })).status).toBe(200);
  const under = await send({ from: "uma", replyToSeq: side.message.seq, text: "the usb one" });

  const alone = await move(side.message.seq, "carol", small);
  expect(alone.status).toBe(400);
  expect(await alone.text()).toContain("Move the whole thread instead");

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
