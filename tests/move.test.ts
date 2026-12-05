// Moving a message into a thread (Ümit #24785): a person moves a message of theirs (or a copy they forwarded) into
// another thread of its conversation; it goes on at the end of that thread, keeps its number, and open pages are told.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ForwardResponse, MoveMessageResponse, PostMessageResponse, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { postJson, startBus, viewerSocket } from "./helpers";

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

test("a copy I forwarded moves by me, not by its original's writer", async () => {
  const { id, root } = await lab();
  const original = await send({ from: "uma", conversationId: id, text: "uma's numbers" });
  const res = await postJson(bus, `/api/messages/${original.message.seq}/forward`, { from: "carol", to: "#lab" });
  const copy = (await res.json()) as ForwardResponse;
  expect(copy.message.forwarded?.seq).toBe(original.message.seq);
  expect((await move(copy.message.seq, "uma", root)).status).toBe(403);
  expect((await moved(copy.message.seq, "carol", root)).message.forwarded?.seq).toBe(original.message.seq);
});

test("someone else's message, an agent's, and an agent moving: 403", async () => {
  const { id, root } = await lab();
  const hers = await send({ from: "uma", conversationId: id, text: "mine, not carol's" });
  const res = await move(hers.message.seq, "carol", root);
  expect(res.status).toBe(403);
  expect(await res.text()).toContain("@uma's");
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({ url: bus.url, host: "h1", harness: "omp", path: "/tmp/move/alpha", onJoined: (agent) => joined.resolve(agent), onDeliver: async () => {} });
  conn.connect();
  closers.push(() => conn.close());
  const alpha = await joined.promise;
  const its = await send({ from: alpha, to: "#lab", text: "an agent's note" });
  expect((await move(its.message.seq, "carol", root)).status).toBe(403);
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
