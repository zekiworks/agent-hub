// Moving a message others answered (Ümit #40716: an agent's message inside a long thread, which she had answered, had no
// Move): alone, its answers staying in their thread and saying that what they answered moved, or with everything under
// it. Any member moves it, another person's message too.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ALL_CONVERSATION_ID, type Message, type MessagesResponse, type MoveMessageResponse, type MoveThreadSummary, type PostMessageResponse, type ThreadsResponse, type ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { BusDatabase } from "../packages/server/src/db";
import { getJson, postJson, startBus, startTaskExtension, viewerSocket, type TaskExtension } from "./helpers";

let dataDir = "";
let taskExt: TaskExtension;
let bus: BusServerHandle;
let jack: { id: string; conn: BusConnection };
let rooms = 0;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-move-answered-"));
  taskExt = await startTaskExtension(dataDir);
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma", "dan"], taskExtension: taskExt.url });
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({ url: bus.url, host: "h1", harness: "omp", path: "/tmp/answered/jack", onJoined: (id) => joined.resolve(id), onDeliver: async () => {} });
  conn.connect();
  jack = { id: await joined.promise, conn };
}, 30_000);

afterAll(async () => {
  jack?.conn.close();
  await bus?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function send(body: Record<string, unknown>): Promise<Message> {
  const res = await postJson(bus, "/api/messages", { wake: [], ...body });
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return ((await res.json()) as PostMessageResponse).message;
}
const say = async (from: string, replyToSeq: number, text: string, more: Record<string, unknown> = {}): Promise<number> => (await send({ from, replyToSeq, text, ...more })).seq;
const title = async (seq: number, name: string, sub = false): Promise<void> => {
  expect((await postJson(bus, `/api/messages/${seq}/title`, { from: "carol", title: name, ...(sub ? { sub } : {}) })).status).toBe(200);
};
const move = (seq: number, from: string, body: Record<string, unknown>): Promise<Response> => postJson(bus, `/api/messages/${seq}/move`, { from, ...body });
const count = (seq: number, as = "carol"): Promise<MoveThreadSummary> => getJson(bus, `/api/messages/${seq}/move`, as);
const read = async (seq: number, as = "carol"): Promise<Message> => (await getJson<{ message: Message }>(bus, `/api/messages/${seq}`, as)).message;
const statusAndError = async (res: Response): Promise<[number, string]> => [res.status, ((await res.json()) as { error: string }).error];
/** A thread's messages as its page loads them, and its title and size as Threads… lists it. */
const chain = async (room: string, root: number, as = "carol"): Promise<Message[]> =>
  (await getJson<MessagesResponse>(bus, `/api/conversations/${room}/threads/${root}/messages`, as)).messages;
const listed = async (room: string, root: number) => (await getJson<ThreadsResponse>(bus, `/api/conversations/${room}/threads`, "carol")).threads.find((t) => t.seq === root);

/**
 * A room of carol, uma and jack, with carol's older thread "Older" and then her thread "Long one": carol's question,
 * jack's answer to it, three replies under that (carol's, jack's to hers, uma's) and carol's last word on the question;
 * and a private room of carol and dan, which uma may not read.
 */
async function scene() {
  const tag = `r${++rooms}`;
  const secret = (await send({ from: "carol", to: `@@${tag}-secret`, text: "the secret room" })).conversationId;
  expect((await postJson(bus, `/api/conversations/${secret}/members`, { from: "carol", ids: ["dan"] })).status).toBe(200);
  expect((await postJson(bus, `/api/conversations/${secret}/project`, { from: "carol", visibility: "private" })).status).toBe(200);
  const room = (await send({ from: "carol", to: `@@${tag}`, text: "the room" })).conversationId;
  expect((await postJson(bus, `/api/conversations/${room}/members`, { from: "carol", ids: ["uma", jack.id] })).status).toBe(200);
  const older = (await send({ from: "carol", conversationId: room, text: "older topic" })).seq;
  await title(older, "Older");
  const root = (await send({ from: "carol", conversationId: room, text: "long topic" })).seq;
  await title(root, "Long one");
  const question = await say("carol", root, "which key?");
  const answer = await say(jack.id, question, "the blue key opens the vault");
  const first = await say("carol", answer, "thanks");
  const second = await say(jack.id, first, "any time");
  const third = await say("uma", answer, "not the red one?", { quoteText: "the blue key" });
  const last = await say("carol", question, "settled");
  return { room, secret, older, root, question, answer, first, second, third, last };
}

test("an answered agent's message goes alone to another room: its answers stay in the thread, saying it moved, with none of its text for who may not read it there (Ümit #40716)", async () => {
  const { room, secret, root, question, answer, first, second, third, last } = await scene();
  const before = await chain(room, root);
  const size = (await listed(room, root))!;
  // uma's open page: what she is sent of the move.
  const viewer = viewerSocket(bus, "uma");
  const frames: ViewerServerFrame[] = [];
  viewer.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as ViewerServerFrame));
  await new Promise((resolve) => viewer.addEventListener("open", resolve, { once: true }));
  const res = await move(answer, "carol", { toConversationId: secret, withAnswers: false });
  expect(res.status).toBe(200);
  const body = (await res.json()) as MoveMessageResponse;
  expect(body.message).toMatchObject({ seq: answer, conversationId: secret, text: "the blue key opens the vault", movedBy: "carol" });
  expect(body.message.quote).toBeUndefined();

  // The thread: the same but for that message, its first message, title, order and places in it as they were.
  const now = await chain(room, root, "uma");
  expect(now.map((m) => [m.seq, m.threadId, m.threadKnots])).toEqual(before.filter((m) => m.seq !== answer).map((m) => [m.seq, m.threadId, m.threadKnots]));
  expect(await listed(room, root)).toMatchObject({ title: "Long one", replies: size.replies - 1, lastSeq: size.lastSeq });
  const quote = (seq: number) => now.find((m) => m.seq === seq)?.quote;
  // Both that answered it say so, uma's words quoted from it gone too; the others quote what they did.
  const moved = { seq: answer, from: jack.id, text: "", files: 0, moved: "room", after: question };
  expect([quote(first), quote(third)]).toEqual([moved, moved] as never);
  expect([quote(second)?.text, quote(last)?.text]).toEqual(["thanks", "which key?"]);

  // Nowhere does uma get its text again: the room, her open page, a message by its number.
  const page = await getJson<MessagesResponse>(bus, `/api/conversations/${room}/messages`, "uma");
  expect(JSON.stringify([now, page, await read(third, "uma")])).not.toContain("blue key");
  expect((await postJson(bus, "/api/messages", { from: "uma", replyToSeq: answer, text: "hm" })).status).toBe(403);
  for (const deadline = Date.now() + 5000; Date.now() < deadline && !frames.some((f) => f.type === "changed" && f.message.seq === third); ) await Bun.sleep(10);
  viewer.close();
  const changed = frames.flatMap((f) => (f.type === "changed" ? [f.message] : []));
  expect(changed.filter((m) => m.seq === first || m.seq === third).map((m) => m.quote)).toEqual([moved, moved] as never);

  // Agents reading the thread are told the same, in history and by number.
  const tool = new BusTool(jack.conn);
  expect(await tool.run({ op: "show", message_id: first }, dataDir)).toContain(`↩ re #${answer} @${jack.id}: (moved to another room)`);
  const history = await tool.run({ op: "history", to: `@@r${rooms}`, limit: 20 }, dataDir);
  expect(history).toContain(`↩ re #${answer} @${jack.id}: (moved to another room)`);
  expect(history).not.toContain("blue key");
});

test("a person's reply to an answer whose message moved away still wakes the agent that wrote that one", async () => {
  const { secret, answer, third } = await scene();
  expect((await move(answer, "carol", { toConversationId: secret, withAnswers: false })).status).toBe(200);
  const res = await postJson(bus, "/api/messages", { from: "carol", replyToSeq: third, text: "no, not that one" });
  expect(((await res.json()) as PostMessageResponse).message.wake).toEqual([jack.id]);
});

test("alone into another thread of the room: its answers say so, an edit of it changes nothing in them, and back in their thread they quote it again", async () => {
  const { room, older, root, question, answer, first } = await scene();
  expect((await move(answer, "uma", { intoThread: older, withAnswers: false })).status).toBe(200);
  expect(await read(answer)).toMatchObject({ conversationId: room, threadId: older, movedBy: "uma", quote: { seq: older } });
  expect(await read(first)).toMatchObject({ threadId: root, quote: { seq: answer, from: jack.id, text: "", moved: "thread", after: question } });
  expect((await postJson(bus, `/api/messages/${answer}/edit`, { from: jack.id, text: "the green key" })).status).toBe(200);
  expect((await read(first)).quote?.text).toBe("");
  // On to another room and back: the quote follows how far it is.
  expect((await move(answer, "carol", { intoThread: root })).status).toBe(200);
  const back = (await read(first)).quote;
  expect(back).toMatchObject({ seq: answer, text: "the green key" });
  expect(back?.moved).toBeUndefined();
});

test("a sub-thread started under the message stays the thread's as the message goes alone, and goes with its answers under their new thread", async () => {
  const { room, secret, older, root, answer, first, second, third } = await scene();
  await title(first, "Side", true);
  expect((await move(answer, "carol", { toConversationId: secret, withAnswers: false })).status).toBe(200);
  expect(await read(first)).toMatchObject({ threadParent: root, threadId: root, threadKnots: [first] });
  expect(await read(second)).toMatchObject({ threadId: root, threadKnots: [first] });
  // Uma's answer and one under it, a sub-thread, to the older thread.
  const under = await say("carol", third, "sure?");
  await title(under, "Sure", true);
  expect((await move(third, "carol", { intoThread: older, withAnswers: true })).status).toBe(200);
  expect(await read(under)).toMatchObject({ threadParent: older, threadId: older, threadKnots: [under], quote: { seq: third } });
  // A sub-thread holds none: refused into one.
  const plan = await say("carol", older, "plan");
  await title(plan, "Plan", true);
  const more = await say("carol", root, "more");
  const deep = await say("uma", more, "deep");
  await title(deep, "Deep", true);
  const [status, error] = await statusAndError(await move(more, "carol", { intoThread: plan, withAnswers: true }));
  expect([status, error]).toEqual([400, expect.stringContaining(`#${deep}`)]);
  expect(await read(more)).toMatchObject({ conversationId: room, threadId: root });
});

test("with its answers everything under it goes, exactly what was counted: an answer written since refuses it (409) with nothing moved", async () => {
  const { room, secret, root, question, answer, first, second, third, last } = await scene();
  const seen = await count(answer);
  expect(seen).toEqual({ messages: 4, revision: expect.any(String) });
  const late = await say("uma", second, "one more thing");
  const res = await move(answer, "carol", { toConversationId: secret, withAnswers: true, expectedRevision: seen.revision });
  const now = await count(answer);
  expect(now.messages).toBe(5);
  expect([res.status, await res.json()]).toEqual([409, { error: `What answers #${answer} changed since you looked: with its answers it is 5 messages now. Nothing was moved.`, ...now }]);
  for (const seq of [answer, first, late]) expect(await read(seq)).toMatchObject({ conversationId: room, threadId: root });

  const again = await move(answer, "carol", { toConversationId: secret, withAnswers: true, expectedRevision: now.revision });
  expect(again.status).toBe(200);
  expect(((await again.json()) as MoveMessageResponse).note?.text).toContain(`moved @${jack.id}'s message #${answer} and its 4 answers to `);
  for (const seq of [first, second, third, late]) expect(await read(seq)).toMatchObject({ conversationId: secret, threadId: answer });
  expect((await read(third)).quote).toMatchObject({ seq: answer, text: "the blue key", part: true });
  expect((await chain(room, root)).map((m) => m.seq)).toEqual([root, question, last]);
});

test("another person's message moves by any member, saying who moved it; deleting and editing it stay hers", async () => {
  const { secret, older, root, third } = await scene();
  const answered = await say("carol", third, "right");
  expect((await move(third, "carol", { intoThread: older, withAnswers: false })).status).toBe(200);
  expect(await read(third)).toMatchObject({ from: "uma", threadId: older, movedBy: "carol" });
  expect(await read(answered)).toMatchObject({ threadId: root });
  expect((await move(third, "carol", { toConversationId: secret })).status).toBe(200);
  expect(await read(third)).toMatchObject({ conversationId: secret });
  for (const [action, body] of [["delete", {}], ["edit", { text: "x" }]] as const) {
    expect((await postJson(bus, `/api/messages/${third}/${action}`, { from: "carol", ...body })).status).toBe(403);
  }
});

test("without the choice named, a message answered in a thread is refused as before, one nobody answered moves, and a loose one takes its answers", async () => {
  const { room, secret, older, root, answer, last } = await scene();
  expect(await statusAndError(await move(answer, "carol", { intoThread: older }))).toEqual([400, `#${answer} has replies in its thread: moving it would split that thread`]);
  expect((await move(last, "carol", { intoThread: older })).status).toBe(200);
  const loose = (await send({ from: "carol", conversationId: room, text: "loose" })).seq;
  const its = await say(jack.id, loose, "loose answer");
  expect((await move(loose, "carol", { toConversationId: secret })).status).toBe(200);
  expect(await read(its)).toMatchObject({ conversationId: secret, quote: { seq: loose, text: "loose" } });
  expect(await read(answer)).toMatchObject({ threadId: root });
  // Named, a loose one goes alone too: its answer and what is under that stay in the room, a chain of their own.
  const next = (await send({ from: "carol", conversationId: room, text: "loose again" })).seq;
  const stays = await say(jack.id, next, "stays");
  const under = await say(jack.id, stays, "stays too");
  expect((await move(next, "carol", { toConversationId: secret, withAnswers: false })).status).toBe(200);
  expect(await read(stays)).toMatchObject({ conversationId: room, quote: { seq: next, moved: "room", after: null } });
  expect((await read(stays)).threadId).toBeUndefined();
  expect(await read(under)).toMatchObject({ threadId: stays });
});

test("refused with nothing changed: a system notice or a task carried where it may not go, a notice itself, a room the mover is not in, an agent moving", async () => {
  const { room, secret, older, root, question, answer, first, second, third, last } = await scene();
  // An agent titling a titled thread has @system note it under the message (a notice in the chain).
  expect((await postJson(bus, `/api/messages/${second}/title`, { from: jack.id, title: "Elsewhere" })).status).toBe(409);
  const notice = (await chain(room, root)).find((m) => m.from === "system")!.seq;
  const reason = `#${answer} would take #${notice} along, and #${notice} is @system's: @system's notices are not moved by hand`;
  expect((await count(answer)).refused).toBe(reason);
  expect(await statusAndError(await move(answer, "carol", { toConversationId: secret, withAnswers: true }))).toEqual([403, reason]);
  expect((await move(notice, "carol", { intoThread: older })).status).toBe(403);
  // A task among the answers: into another thread of its room, not to another room.
  const ask = await say(jack.id, last, "@carol may I open it?", { task: { type: "approval", assignees: ["carol"] } });
  expect(await statusAndError(await move(last, "carol", { toConversationId: secret, withAnswers: true }))).toEqual([400, `#${ask} is a task: it stays in its room, and #${last} with it`]);
  expect((await move(ask, "carol", { toConversationId: secret })).status).toBe(400);
  // uma is not in the other room; dan in neither may move it; jack moves nothing, his own neither.
  expect((await move(answer, "uma", { toConversationId: secret, withAnswers: false })).status).toBe(403);
  expect((await move(answer, "dan", { intoThread: older, withAnswers: false })).status).toBeGreaterThanOrEqual(403);
  expect((await move(answer, jack.id, { intoThread: older, withAnswers: false })).status).toBe(403);
  // A thread begun after it.
  const later = (await send({ from: "carol", conversationId: room, text: "later" })).seq;
  await title(later, "Later");
  expect((await move(answer, "carol", { intoThread: later, withAnswers: false })).status).toBe(400);
  for (const [seq, answers] of [[answer, question], [first, answer], [second, first], [third, answer], [last, question], [ask, last], [notice, second]] as const) {
    const message = await read(seq);
    expect([message.conversationId, message.threadId, message.quote?.seq, message.quote?.moved, message.movedBy]).toEqual([room, root, answers, undefined, undefined]);
  }
  expect((await move(ask, "carol", { intoThread: older })).status).toBe(200);
  expect(await read(ask)).toMatchObject({ conversationId: room, threadId: older });
});

test("a database from before keeps its messages as they were: the new column is added empty", () => {
  const file = path.join(dataDir, "before.sqlite");
  const db = new BusDatabase(file, ["carol", "uma"]);
  const write = (text: string, replyToSeq?: number) =>
    db.insertMessage({ conversationId: ALL_CONVERSATION_ID, from: "carol", fromKind: "human", text, files: [], createdAt: 1, recipients: [], expiresAt: 2, ...(replyToSeq === undefined ? {} : { replyToSeq }) }).seq;
  const one = write("one");
  const two = write("two", one);
  db.close();
  const raw = new Database(file);
  raw.exec("DROP INDEX messages_answered; ALTER TABLE messages DROP COLUMN answered_seq;");
  const old = raw.query("SELECT * FROM messages ORDER BY seq").all();
  raw.close();
  const again = new BusDatabase(file, ["carol", "uma"]);
  try {
    expect(again.db.query("SELECT * FROM messages ORDER BY seq").all()).toEqual(old.map((row) => ({ ...(row as object), answered_seq: null })) as never);
    expect(again.getMessage(two)?.quote).toEqual({ seq: one, from: "carol", text: "one", files: 0 });
  } finally {
    again.close();
  }
});
