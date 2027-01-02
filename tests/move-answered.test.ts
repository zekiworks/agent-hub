// Moving a message others answered (Ümit #40716: an agent's message inside a long thread, which she had answered, had no
// Move): alone, its answers staying in their thread and saying that what they answered moved, or with everything under
// it. Another person's goes so too in a room, not in a DM (Can #40910).
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ALL_CONVERSATION_ID, type Conversation, type Message, type MessagesResponse, type MoveMessageResponse, type MoveThreadSummary, type PostMessageResponse, type ThreadsResponse, type ViewerServerFrame } from "@agent-bus/protocol";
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
 * jack's answer to it, three replies under that (carol's, jack's to hers, and one by `thirdBy`) and carol's last word on
 * the question; and a private room of carol and dan, which uma may not read.
 */
async function scene(thirdBy = "uma") {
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
  const third = await say(thirdBy, answer, "not the red one?", { quoteText: "the blue key" });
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
  const { room, secret, older, root, answer, first, second, third } = await scene(jack.id);
  await title(first, "Side", true);
  expect((await move(answer, "carol", { toConversationId: secret, withAnswers: false })).status).toBe(200);
  expect(await read(first)).toMatchObject({ threadParent: root, threadId: root, threadKnots: [first] });
  expect(await read(second)).toMatchObject({ threadId: root, threadKnots: [first] });
  // Jack's answer and one under it, a sub-thread, to the older thread.
  const under = await say("carol", third, "sure?");
  await title(under, "Sure", true);
  expect((await move(third, "carol", { intoThread: older, withAnswers: true })).status).toBe(200);
  expect(await read(under)).toMatchObject({ threadParent: older, threadId: older, threadKnots: [under], quote: { seq: third } });
  // A sub-thread holds none: refused into one.
  const plan = await say("carol", older, "plan");
  await title(plan, "Plan", true);
  const more = await say("carol", root, "more");
  const deep = await say(jack.id, more, "deep");
  await title(deep, "Deep", true);
  const [status, error] = await statusAndError(await move(more, "carol", { intoThread: plan, withAnswers: true }));
  expect([status, error]).toEqual([400, expect.stringContaining(`#${deep}`)]);
  expect(await read(more)).toMatchObject({ conversationId: room, threadId: root });
});

test("with its answers everything under it goes, exactly what was counted: an answer written since refuses it (409) with nothing moved", async () => {
  const { room, secret, root, question, answer, first, second, third, last } = await scene(jack.id);
  const seen = await count(answer);
  expect(seen).toEqual({ messages: 4, revision: expect.any(String) });
  const late = await say(jack.id, second, "one more thing");
  const res = await move(answer, "carol", { toConversationId: secret, withAnswers: true, expectedRevision: seen.revision });
  const now = await count(answer);
  expect(now.messages).toBe(5);
  expect([res.status, await res.json()]).toEqual([409, { error: `#${answer} moved, or what answers it changed, since you looked: with its answers it is 5 messages now, in the thread "Long one" of @@r${rooms}. Nothing was moved.`, ...now }]);
  for (const seq of [answer, first, late]) expect(await read(seq)).toMatchObject({ conversationId: room, threadId: root });

  const again = await move(answer, "carol", { toConversationId: secret, withAnswers: true, expectedRevision: now.revision });
  expect(again.status).toBe(200);
  expect(((await again.json()) as MoveMessageResponse).note?.text).toContain(`moved @${jack.id}'s message #${answer} and its 4 answers to `);
  for (const seq of [first, second, third, late]) expect(await read(seq)).toMatchObject({ conversationId: secret, threadId: answer });
  expect((await read(third)).quote).toMatchObject({ seq: answer, text: "the blue key", part: true });
  expect((await chain(room, root)).map((m) => m.seq)).toEqual([root, question, last]);
});

test("moved with its answers, each agent's message says who put it there, the mover's own does not, in another thread and in another room", async () => {
  const { secret, older, answer, first, second, third } = await scene(jack.id);
  const movers = () => Promise.all([answer, first, second, third].map(async (seq) => (await read(seq)).movedBy));
  const theirs = await say(jack.id, first, "a side answer");
  expect((await move(first, "carol", { intoThread: older, withAnswers: true })).status).toBe(200);
  expect([(await read(first)).movedBy, (await read(second)).movedBy, (await read(theirs)).movedBy]).toEqual([undefined, "carol", "carol"]);
  expect(await movers()).toEqual([undefined, undefined, "carol", undefined]);
  expect((await move(answer, "carol", { toConversationId: secret, withAnswers: true })).status).toBe(200);
  expect(await movers()).toEqual(["carol", undefined, "carol", "carol"]);
});

/** A refusal of a confirmation no longer true: 409 with how it is `now`, saying `words`. */
async function expectStale(res: Response, now: MoveThreadSummary, words: string): Promise<void> {
  const body = (await res.json()) as { error: string } & MoveThreadSummary;
  expect([res.status, body.messages, body.revision, body.error]).toEqual([409, now.messages, now.revision, expect.stringContaining(words)]);
}

test("a message with its answers confirmed in one thread or room is not moved from another: 409 with where it is now", async () => {
  const { secret, older, root } = await scene(jack.id);
  const elsewhere = (await send({ from: "carol", to: `@@r${rooms}-other`, text: "other room" })).conversationId;
  const start = await say(jack.id, root, "a branch");
  const under = await say(jack.id, start, "its answer");
  const confirm = (seen: MoveThreadSummary) => move(start, "carol", { toConversationId: elsewhere, withAnswers: true, expectedRevision: seen.revision });
  const inLong = await count(start);
  expect((await move(start, "carol", { intoThread: older, withAnswers: true })).status).toBe(200);
  const inOlder = await count(start);
  await expectStale(await confirm(inLong), inOlder, '2 messages now, in the thread "Older" of ');
  expect((await move(start, "carol", { toConversationId: secret, withAnswers: true })).status).toBe(200);
  await expectStale(await confirm(inOlder), await count(start), "-secret");
  expect(await read(under)).toMatchObject({ conversationId: secret });
  expect((await confirm(await count(start))).status).toBe(200);
  expect(await read(under)).toMatchObject({ conversationId: elsewhere, threadId: start });
});

test("a thread confirmed in one place is not moved from another: 409, into another thread of its room since and to another room since", async () => {
  const { room, secret, older, root } = await scene(jack.id);
  const elsewhere = (await send({ from: "carol", to: `@@r${rooms}-other`, text: "other room" })).conversationId;
  const summary = () => getJson<MoveThreadSummary>(bus, `/api/messages/${root}/move-thread`, "carol");
  const moveThread = (body: Record<string, unknown>) => postJson(bus, `/api/messages/${root}/move-thread`, { from: "carol", ...body });
  const alone = await summary();
  expect((await moveThread({ toConversationId: room, intoThread: older })).status).toBe(200);
  const inOlder = await summary();
  expect(inOlder.messages).toBe(alone.messages);
  await expectStale(await moveThread({ toConversationId: elsewhere, expectedConversationId: room, expectedRevision: alone.revision }), inOlder, "Nothing was moved.");
  expect((await moveThread({ toConversationId: secret })).status).toBe(200);
  await expectStale(await moveThread({ toConversationId: elsewhere, expectedRevision: inOlder.revision }), await summary(), "Nothing was moved.");
  expect(await read(root)).toMatchObject({ conversationId: secret });
});

test("who moved a message is the last who did: its writer moving it, alone or carried, takes the earlier mover's name off (Codex #40979)", async () => {
  const { older, root } = await scene();
  const hers = await say("uma", root, "one of mine");
  const under = await say("carol", hers, "right");
  const movers = () => Promise.all([hers, under].map(async (seq) => (await read(seq)).movedBy));
  expect((await move(hers, "carol", { intoThread: older, withAnswers: true })).status).toBe(200);
  expect(await movers()).toEqual(["carol", undefined]);
  // Back by its own writer, carol's answer with it.
  expect((await move(hers, "uma", { intoThread: root, withAnswers: true })).status).toBe(200);
  expect(await movers()).toEqual([undefined, "uma"]);
  // And carol's own, carried by her.
  expect((await move(hers, "carol", { intoThread: older, withAnswers: true })).status).toBe(200);
  expect(await movers()).toEqual(["carol", undefined]);
  expect((await move(under, "carol", { intoThread: root })).status).toBe(200);
  expect((await move(hers, "uma", { intoThread: root })).status).toBe(200);
  expect(await movers()).toEqual([undefined, undefined]);
});

test("another person's message in a room goes by any member, alone, along with what it answers, and with its own answers, each saying who moved it; deleting and editing it stay hers (Can #40910)", async () => {
  const { room, secret, older, root, answer, first, second, third } = await scene();
  const movers = (seqs: number[]) => Promise.all(seqs.map(async (seq) => (await read(seq)).movedBy));
  // dan reads the open room and is not in it.
  expect(await statusAndError(await move(third, "dan", { intoThread: older }))).toEqual([403, `You are not in @@r${rooms}: only its members move its messages`]);
  // Alone, its answer staying.
  const hers = await say("uma", root, "one of mine");
  const under = await say("carol", hers, "right");
  expect((await move(hers, "carol", { intoThread: older, withAnswers: false })).status).toBe(200);
  expect(await read(hers)).toMatchObject({ from: "uma", threadId: older, movedBy: "carol" });
  expect(await read(under)).toMatchObject({ threadId: root });
  // Carried by the agent's message it answers, to a room she is not in.
  expect((await count(answer)).refused).toBeUndefined();
  expect((await move(answer, "carol", { toConversationId: secret, withAnswers: true })).status).toBe(200);
  expect(await read(third)).toMatchObject({ conversationId: secret, threadId: answer });
  expect(await movers([answer, first, second, third])).toEqual(["carol", undefined, "carol", "carol"]);
  // Loose, with an agent's answer, and her answer to a loose one.
  const loose = (await send({ from: "uma", conversationId: room, text: "loose" })).seq;
  const its = await say(jack.id, loose, "an answer");
  expect((await move(loose, "carol", { toConversationId: secret })).status).toBe(200);
  expect(await movers([loose, its])).toEqual(["carol", "carol"]);
  expect(await read(its)).toMatchObject({ conversationId: secret });
  const start = (await send({ from: jack.id, conversationId: room, text: "loose too" })).seq;
  const reply = await say("uma", start, "her answer to it");
  expect((await move(reply, "carol", { toConversationId: secret })).status).toBe(200);
  expect(await read(reply)).toMatchObject({ conversationId: secret, movedBy: "carol" });
  expect(await read(start)).toMatchObject({ conversationId: room });
  // Her approval: within its room.
  const asks = (await send({ from: "uma", conversationId: room, text: "@carol may I?", task: { type: "approval", assignees: ["carol"] } })).seq;
  expect(await statusAndError(await move(asks, "carol", { toConversationId: secret }))).toEqual([400, `#${asks} is a task: it stays in its room`]);
  expect((await move(asks, "carol", { intoThread: older })).status).toBe(200);
  // @all has no members: anyone's, by anyone.
  const topic = (await send({ from: "carol", to: "@all", text: "an all topic" })).seq;
  await title(topic, "All topic");
  const said = (await send({ from: "uma", to: "@all", text: "for that topic" })).seq;
  expect((await move(said, "carol", { intoThread: topic })).status).toBe(200);
  for (const [action, body] of [["delete", {}], ["edit", { text: "x" }]] as const) {
    expect((await postJson(bus, `/api/messages/${hers}/${action}`, { from: "carol", ...body })).status).toBe(403);
  }
});

for (const kind of ["DM", "group DM"]) {
  test(`in a ${kind} another person's message stays where it was said: neither alone nor with what it answers, nor into another thread there; mine and agents' move as ever (Can #40910, Codex #40870)`, async () => {
    const tag = `w${++rooms}`;
    const open = (await send({ from: "dan", to: `#${tag}-open`, text: "dan reads here" })).conversationId;
    await send({ from: "carol", conversationId: open, text: "me too" });
    const talk = await send({ from: "carol", to: kind === "DM" ? "@uma" : `@{uma,${jack.id}}`, text: "hi" });
    const room = talk.conversationId;
    const { conversation } = await getJson<{ conversation: Conversation }>(bus, `/api/messages/${talk.seq}`, "carol");
    expect(conversation.kind).toBe(kind === "DM" ? "dm" : "group");
    const side = (await send({ from: "carol", conversationId: room, text: "side topic" })).seq;
    await title(side, "Side");
    const root = (await send({ from: "carol", conversationId: room, text: "our plans" })).seq;
    await title(root, "Plans");
    const mine = await say("carol", root, "what do you think?");
    const hers = await say("uma", mine, "between us: umas-secret");
    const why = (seq: number) => `#${seq} is @uma's, in a direct message: there you move only your own messages, the copies you forwarded and agents'`;
    const places = [{ toConversationId: open }, { intoThread: side }];
    // Hers, a loose one and her approval too, with the choice named either way and not at all.
    const bare = (await send({ from: "uma", conversationId: room, text: "umas-secret too" })).seq;
    const asks = (await send({ from: "uma", conversationId: room, text: "@carol umas-secret, may I?", task: { type: "approval", assignees: ["carol"] } })).seq;
    for (const seq of [hers, bare, asks]) {
      for (const place of places) {
        for (const choice of [{}, { withAnswers: false }, { withAnswers: true }]) {
          expect(await statusAndError(await move(seq, "carol", { ...place, ...choice }))).toEqual([403, why(seq)]);
        }
      }
    }
    // Along with a message of mine, in a thread and loose, and with an agent's.
    const reason = `#${mine} would take #${hers} along, and ${why(hers)}`;
    expect((await count(mine)).refused).toBe(reason);
    const loose: number[] = [];
    for (const from of kind === "DM" ? ["carol"] : ["carol", jack.id]) {
      loose.push((await send({ from, conversationId: room, text: "loose" })).seq);
      await say("uma", loose.at(-1)!, "umas-secret again");
    }
    for (const place of places) {
      expect(await statusAndError(await move(mine, "carol", { ...place, withAnswers: true }))).toEqual([403, reason]);
      expect((await move(mine, "carol", place)).status).toBe(400);
      for (const seq of loose) {
        expect((await move(seq, "carol", { ...place, withAnswers: true })).status).toBe(403);
        expect([400, 403]).toContain((await move(seq, "carol", place)).status);
      }
    }
    const now = await Promise.all([mine, hers, bare, asks, ...loose].map((seq) => read(seq)));
    expect(now.map((m) => [m.conversationId, m.threadId, m.movedBy])).toEqual([[room, root, undefined], [room, root, undefined], ...[bare, asks, ...loose].map(() => [room, undefined, undefined])] as never);
    // Mine goes alone; hers stays, and dan reads none of her words. An agent's goes too.
    expect((await move(mine, "carol", { toConversationId: open, withAnswers: false })).status).toBe(200);
    expect(await read(hers)).toMatchObject({ conversationId: room, threadId: root, quote: { seq: mine, moved: "room" } });
    if (kind === "group DM") {
      const its = (await send({ from: jack.id, conversationId: room, text: "an agent's" })).seq;
      expect((await move(its, "carol", { intoThread: side })).status).toBe(200);
    }
    expect(JSON.stringify(await getJson<MessagesResponse>(bus, `/api/conversations/${open}/messages`, "dan"))).not.toContain("umas-secret");
  });
}

test("without the choice named, a message answered in a thread is refused as before, one nobody answered moves, and a loose one takes its answers", async () => {
  const { room, secret, older, root, answer, last } = await scene(jack.id);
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

test("an approval goes into another thread with its answers and @system's notices on it; out of a DM no notice goes, which can hold another person's reason (Ümit #51364)", async () => {
  const { room, secret, older, root, last } = await scene(jack.id);
  const ask = await say(jack.id, last, "@uma may I open it?", { task: { type: "approval", assignees: ["uma"] } });
  const why = await say("uma", ask, "which vault?");
  const its = await say(jack.id, why, "the old one");
  expect((await postJson(bus, `/api/tasks/${ask}/reject`, { from: "uma", reason: "not today" })).status).toBe(200);
  const notice = (await chain(room, root)).find((m) => m.from === "system" && m.text.includes("not today"))!.seq;
  const seen = await count(ask);
  expect(seen).toMatchObject({ messages: 4 });
  expect(seen.refused).toBeUndefined();
  expect((await move(ask, "carol", { intoThread: older, withAnswers: true, expectedRevision: seen.revision })).status).toBe(200);
  for (const [seq, answers] of [[why, ask], [its, why], [notice, ask]] as const) expect(await read(seq)).toMatchObject({ conversationId: room, threadId: older, quote: { seq: answers }, movedBy: "carol" });
  expect((await chain(room, root)).some((m) => [ask, why, its, notice].includes(m.seq))).toBe(false);

  // A notice left behind by its own message, which moved alone, goes nowhere with what it stands under now (Codex #51379).
  const parent = await say(jack.id, root, "about the vaults");
  const alone = await say(jack.id, parent, "@uma may I paint it?", { task: { type: "approval", assignees: ["uma"] } });
  expect((await postJson(bus, `/api/tasks/${alone}/reject`, { from: "uma", reason: "no-paint" })).status).toBe(200);
  const denial = (await chain(room, root)).find((m) => m.from === "system" && m.text.includes("no-paint"))!.seq;
  expect((await move(alone, "carol", { intoThread: older, withAnswers: false })).status).toBe(200);
  const stays = `#${parent} would take #${denial} along, and #${denial} is @system's: @system's notices are not moved by hand`;
  expect((await count(parent)).refused).toBe(stays);
  expect(await statusAndError(await move(parent, "carol", { toConversationId: secret, withAnswers: true }))).toEqual([403, stays]);
  expect(await read(denial)).toMatchObject({ conversationId: room, threadId: root, quote: { seq: alone } });

  const talk = (await send({ from: "carol", to: "@uma", text: "hi" })).conversationId;
  const side = (await send({ from: "carol", conversationId: talk, text: "side topic" })).seq;
  await title(side, "Side");
  const mine = (await send({ from: "carol", conversationId: talk, text: "@uma please post the letter", task: { type: "task", assignees: ["uma"] } })).seq;
  expect((await postJson(bus, `/api/tasks/${mine}/reject`, { from: "uma", reason: "umas-secret" })).status).toBe(200);
  const held = (await chain(talk, mine)).find((m) => m.from === "system")!.seq;
  const reason = `#${mine} would take #${held} along, and #${held} is @system's: @system's notices are not moved by hand`;
  expect((await count(mine)).refused).toBe(reason);
  expect(await statusAndError(await move(mine, "carol", { intoThread: side, withAnswers: true }))).toEqual([403, reason]);
});

test("refused with nothing changed: a task carried where it may not go, a system notice itself, a room the mover is not in, an agent moving", async () => {
  const { room, secret, older, root, question, answer, first, second, third, last } = await scene(jack.id);
  // An agent titling a titled thread has @system note it under the message (a notice in the chain).
  expect((await postJson(bus, `/api/messages/${second}/title`, { from: jack.id, title: "Elsewhere" })).status).toBe(409);
  const notice = (await chain(room, root)).find((m) => m.from === "system")!.seq;
  expect((await count(answer)).refused).toBeUndefined();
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
