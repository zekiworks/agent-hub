// Wakes held back by the wake budget are owed turns, not lost (Can #36486, #36457, #36479; @message-bus #36481): each
// agent a held message would have woken (Message.wouldWake, Can #36508) gets one delayed turn per conversation for all
// that was held for it, an @system nudge, at most one a minute per room; two agents still waking each other back and
// forth back off; what the agent had in front of it since, or what was deleted, is left out; owed turns survive a
// restart; a person's message releases none at once; past the cap the busiest thread drops its own oldest turn. The
// Hub here has a wake budget of 1, looks at owed turns every 20 ms and owes them by a clock the test moves.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { post, startHub, type TestHub } from "./support/hub";

const TOKEN = `wake-queue-${crypto.randomUUID()}`;
const MIN = 60_000;
const REFUSED = "agents here paused waking each other when their wakes would have exceeded 1 since a person last wrote; a person's message there resumes";
let clock = Date.UTC(2026, 11, 21, 9);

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

/** A Hub with carol as its person and a wake budget of 1, in `dataDir` (a fresh one by default). */
async function world(options: Record<string, unknown> = {}, dataDir?: string): Promise<World> {
  if (!dataDir) {
    const made = mkdtempSync(path.join(tmpdir(), "wake-queue-"));
    cleanups.push(() => rmSync(made, { recursive: true, force: true }));
    dataDir = made;
  }
  const { wakeQueue, ...rest } = options as { wakeQueue?: Record<string, unknown> };
  const hub = startHub({ humans: ["carol"], dataDir, wakeBudget: 1, wakeQueue: { now: () => clock, checkMs: 20, releaseMs: MIN, ...wakeQueue }, ...rest });
  cleanups.push(() => hub.stop());
  hub.approveAgent(TOKEN);
  return { hub, dataDir };
}

/**
 * An agent whose harness starts a turn only when woken: that turn's request holds the woken delivery and every one
 * delivered before it (reported seen); an unwoken delivery waits for the next turn.
 */
async function agent(on: World, name: string): Promise<Agent> {
  const received: Delivery[] = [];
  const seen = new Set<number>();
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: on.hub.url,
    host: "test-host",
    harness: "test",
    name,
    token: TOKEN,
    onDeliver: async (delivery) => {
      received.push(delivery);
      if (!delivery.wake) return;
      for (const { message } of received) {
        if (!seen.has(message.seq)) connection.markSeen(message.seq);
        seen.add(message.seq);
      }
    },
    onJoined: (id) => joined.resolve(id),
  });
  connection.connect();
  cleanups.push(() => connection.close());
  return { id: await joined.promise, connection, tool: new BusTool(connection), received };
}

/** What `get` gives once `ok` holds of it; fails after 5 s. */
async function until<T>(get: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await get();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`never: ${what} (last: ${JSON.stringify(value)})`);
    await Bun.sleep(20);
  }
}

/** Ten looks of the queue: what it has not released by then is not due. */
const settle = (): Promise<void> => Bun.sleep(200);

const carolWrites = (on: World, body: Record<string, unknown>): Promise<PostMessageResponse> => post(on.hub, "/api/messages", "carol", { from: "carol", ...body });

/** Conversation `id` as carol's page shows it, oldest first. */
async function page(on: World, id: string): Promise<Message[]> {
  const res = await fetch(`${on.hub.url}/api/conversations/${id}/messages?limit=500`, { headers: on.hub.as("carol") });
  return ((await res.json()) as MessagesResponse).messages.sort((x, y) => x.seq - y.seq);
}

/** @system's delayed turns in conversation `id`, oldest first. */
const nudges = async (on: World, id: string): Promise<Message[]> => (await page(on, id)).filter((m) => m.systemSource === "wakes" && m.text.includes(" delayed: "));

/** Waits until conversation `id` shows `count` delayed turns, then that no more come; returns their texts. */
async function nudgeTexts(on: World, id: string, count: number): Promise<string[]> {
  await until(() => nudges(on, id), (found) => found.length >= count, `${count} delayed turns in ${id}`);
  await settle();
  return (await nudges(on, id)).map((m) => m.text);
}

const delayed = (agent: Agent, seqs: number[]): string =>
  `wakes> @${agent.id} delayed: ${seqs.length} message${seqs.length === 1 ? "" : "s"} for you since your last turn (${seqs.map((s) => `#${s}`).join(", ")}), held by this room's wake budget.`;

/** carol's room with `agents`, and its one wake spent by the first waking the second. */
async function room(on: World, agents: Agent[]): Promise<PostMessageResponse> {
  const start = await carolWrites(on, { to: `@{${agents.map((a) => a.id).join(",")}}`, text: "Work it out between you." });
  const spent = await agents[0]!.connection.write({ replyToSeq: start.message.seq }, "On it.", { wake: [agents[1]!.id] });
  expect(spent.message.wake).toEqual([agents[1]!.id]);
  return start;
}

const say = (who: Agent, replyToSeq: number, text: string, wake: Agent[]): Promise<PostMessageResponse> =>
  who.connection.write({ replyToSeq }, text, { wake: wake.map((a) => a.id) });

test("held wakes of one agent become one delayed turn naming every held message, which wakes only that agent; the message says whom it would have woken", async () => {
  const on = await world();
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  const start = await room(on, [a, b, c]);
  const id = start.conversation.id;
  const h1 = await say(a, start.message.seq, "First.", [b]);
  const h2 = await say(c, start.message.seq, "Second.", [b]);
  const h3 = await say(a, h2.message.seq, "Third.", [b, c]);
  expect([h1, h2, h3].map((r) => r.message.wake)).toEqual([[], [], []]);
  // The routing asked for is kept on the message (Can #36508): the API, and op=show as the agents read it.
  expect([h1, h2, h3].map((r) => r.message.wouldWake)).toEqual([[b.id], [b.id], [b.id, c.id]]);
  expect((await page(on, id)).find((m) => m.seq === h3.message.seq)?.wouldWake).toEqual([b.id, c.id]);
  expect(await c.tool.run({ op: "show", message_id: h3.message.seq }, "/tmp")).toContain(`\n  would wake: @${b.id}, @${c.id} (held by the wake budget)`);
  expect(h1.warnings?.[0]).toBe(`queued: @${b.id} gets a delayed turn, released slowly, as ${REFUSED}`);
  expect(h3.warnings?.[0]).toBe(`queued: @${b.id}, @${c.id} get a delayed turn, released slowly, as ${REFUSED}`);

  // Not before a minute; then beta's turn, one nudge for all three, a reply to the newest, to beta alone.
  await settle();
  expect(await nudges(on, id)).toEqual([]);
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(b, [h1.message.seq, h2.message.seq, h3.message.seq])]);
  const [nudge] = await nudges(on, id);
  expect(nudge!.quote?.seq).toBe(h3.message.seq);
  expect(nudge!.wake).toEqual([b.id]);
  expect(nudge!.receipts.map((r) => r.to)).toEqual([b.id]);
  expect((await until(async () => b.received.find((d) => d.message.seq === nudge!.seq), Boolean, "beta's nudge"))!.wake).toBe(true);

  // A room releases one turn a minute: gamma's comes next, and that was all.
  clock += MIN;
  expect(await nudgeTexts(on, id, 2)).toEqual([delayed(b, [h1.message.seq, h2.message.seq, h3.message.seq]), delayed(c, [h3.message.seq])]);
  clock += 10 * MIN;
  await settle();
  expect((await nudges(on, id)).length).toBe(2);
});

test("a room with many delayed turns does not hold back another room's: each releases one a minute", async () => {
  const on = await world();
  const [a, b, c, d] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma"), await agent(on, "delta")];
  const busy = await room(on, [a, b, c, d]);
  await say(a, busy.message.seq, "All of you, look.", [b, c, d]);
  const quiet = await room(on, [a, b]);
  expect(quiet.conversation.id).not.toBe(busy.conversation.id);
  const back = await say(b, quiet.message.seq, "Done, your turn.", [a]);

  clock += MIN;
  expect((await nudgeTexts(on, busy.conversation.id, 1)).length).toBe(1);
  expect(await nudgeTexts(on, quiet.conversation.id, 1)).toEqual([delayed(a, [back.message.seq])]);
  clock += MIN;
  expect((await nudgeTexts(on, busy.conversation.id, 2)).length).toBe(2);
  expect((await nudges(on, quiet.conversation.id)).length).toBe(1);
});

test("two agents still waking each other back and forth wait twice as long each time, another agent's delayed turn comes on time, and a quiet hour resets it", async () => {
  const on = await world();
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  const start = await room(on, [a, b, c]);
  const id = start.conversation.id;
  const turnsOf = async (who: Agent) => (await nudges(on, id)).filter((m) => m.wake?.includes(who.id));

  const p1 = await say(a, start.message.seq, "Ping 1.", [b]);
  clock += MIN;
  await until(() => turnsOf(b), (n) => n.length === 1, "beta's first turn");
  // Beta answers alpha (the pair's first back and forth: two minutes) and hands gamma something (one minute).
  const p2 = await say(b, p1.message.seq, "Pong 1.", [a]);
  const other = await say(b, start.message.seq, "Gamma, the docs are yours.", [c]);
  clock += MIN;
  await until(() => turnsOf(c), (n) => n.length === 1, "gamma's turn");
  await settle();
  expect(await turnsOf(a)).toEqual([]);
  clock += MIN;
  expect((await until(() => turnsOf(a), (n) => n.length === 1, "alpha's turn"))[0]!.text).toBe(delayed(a, [p2.message.seq]));

  // Again: four minutes.
  await say(a, p2.message.seq, "Ping 2.", [b]);
  clock += 3 * MIN;
  await settle();
  expect((await turnsOf(b)).length).toBe(1);
  clock += MIN;
  await until(() => turnsOf(b), (n) => n.length === 2, "beta's second turn");

  // After an hour without a held wake between them, one minute again.
  clock += 61 * MIN;
  await say(b, p2.message.seq, "Pong 2.", [a]);
  clock += MIN;
  await until(() => turnsOf(a), (n) => n.length === 2, "alpha's turn after a quiet hour");
  expect((await turnsOf(c))[0]!.text).toBe(delayed(c, [other.message.seq]));
});

test("a held message the agent has had in front of it since is no turn: a person's message waking it covers it, while the other agent's turn comes", async () => {
  const on = await world();
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  const start = await room(on, [a, b, c]);
  const id = start.conversation.id;
  const held = await say(a, start.message.seq, "Both of you, the release notes.", [b, c]);
  // carol's message wakes beta: its turn has the held message in front of it (its receipt is seen).
  const woke = await carolWrites(on, { replyToSeq: held.message.seq, text: `@${b.id} please take this one.` });
  expect(woke.message.wake).toEqual([b.id]);
  await until(
    async () => (await page(on, id)).find((m) => m.seq === held.message.seq)?.receipts.find((r) => r.to === b.id)?.seenAt,
    (seenAt) => typeof seenAt === "number",
    "beta saw the held message"
  );
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(c, [held.message.seq])]);
  clock += 10 * MIN;
  await settle();
  expect((await nudges(on, id)).length).toBe(1);
});

test("a person's message there lets agents wake each other again but releases no delayed turn at once: still one a minute", async () => {
  const on = await world();
  const [a, b, c, d] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma"), await agent(on, "delta")];
  const start = await room(on, [a, b, c, d]);
  const id = start.conversation.id;
  await say(a, start.message.seq, "Beta and gamma, review this.", [b, c]);
  const asked = await carolWrites(on, { conversationId: id, text: `@${d.id} what do you think?` });
  expect(asked.message.wake).toEqual([d.id]);
  expect((await say(a, asked.message.seq, "Delta, see above.", [d])).message.wake).toEqual([d.id]);
  await settle();
  expect(await nudges(on, id)).toEqual([]);
  clock += MIN;
  expect((await nudgeTexts(on, id, 1)).length).toBe(1);
  clock += MIN;
  expect((await nudgeTexts(on, id, 2)).length).toBe(2);
});

test("a held message deleted before its turn is left out of it, and a turn left with nothing is not released", async () => {
  const on = await world();
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  const start = await room(on, [a, b, c]);
  const id = start.conversation.id;
  const h1 = await say(a, start.message.seq, "Draft one.", [b]);
  const h2 = await say(a, start.message.seq, "Draft two.", [b]);
  const h3 = await say(b, start.message.seq, "Gamma, a typo.", [c]);
  const remove = (who: Agent, seq: number) =>
    fetch(`${on.hub.url}/api/messages/${seq}/delete`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify({ from: who.id }) });
  expect((await remove(a, h1.message.seq)).status).toBe(200);
  expect((await remove(b, h3.message.seq)).status).toBe(200);
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(b, [h2.message.seq])]);
  clock += 10 * MIN;
  await settle();
  expect((await nudges(on, id)).length).toBe(1);
});

test("delayed turns survive a restart of the Hub", async () => {
  const first = await world();
  const [a, b] = [await agent(first, "alpha"), await agent(first, "beta")];
  const start = await room(first, [a, b]);
  const held = await say(a, start.message.seq, "Over to you after lunch.", [b]);
  await first.hub.stop();

  const again = await world({}, first.dataDir);
  const back = await agent(again, "beta");
  expect(back.id).toBe(b.id);
  clock += MIN;
  expect(await nudgeTexts(again, start.conversation.id, 1)).toEqual([delayed(b, [held.message.seq])]);
  const [nudge] = await nudges(again, start.conversation.id);
  expect((await until(async () => back.received.find((d) => d.message.seq === nudge!.seq), Boolean, "beta's nudge"))!.wake).toBe(true);
});

test("past the cap the busiest thread drops its own oldest turn, never another thread's, and @system says so once", async () => {
  const on = await world({ wakeQueue: { cap: 2 } });
  const [a, b, c, d, e] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma"), await agent(on, "delta"), await agent(on, "epsilon")];
  const start = await room(on, [a, b, c, d, e]);
  const id = start.conversation.id;
  // carol starts another thread there; her message restarts the budget, which alpha spends again.
  const topic = await carolWrites(on, { conversationId: id, text: "Another topic." });
  expect((await say(a, start.message.seq, "On it, both.", [b])).message.wake).toEqual([b.id]);
  // A second apart, so which turn is the oldest is plain.
  clock += 1000;
  const x1 = await say(a, start.message.seq, "Beta, the tests.", [b]);
  clock += 1000;
  await say(a, start.message.seq, "Gamma, the docs.", [c]);
  clock += 1000;
  // A third turn: the start's thread holds two, the new topic's one. Beta's, the oldest of the busiest, goes.
  const y1 = await say(a, topic.message.seq, "Delta, this topic is yours.", [d]);
  expect(y1.warnings?.[0]).toBe(`queued: @${d.id} gets a delayed turn, released slowly, as ${REFUSED}`);
  const dropped = (await page(on, id)).filter((m) => m.systemSource === "wakes" && m.text.includes("Too many"));
  expect(dropped.map((m) => m.text)).toEqual([
    `wakes> Too many agents here wait for a delayed turn: dropped @${b.id} (#${x1.message.seq}), the oldest of the busiest thread; they read those at their next turn. Not said again until a person writes here. @carol`,
  ]);
  // The start's thread again: gamma's turn goes this time, delta's stays; not said again.
  clock += 1000;
  const x3 = await say(a, start.message.seq, "Epsilon, the changelog.", [e]);
  expect((await page(on, id)).filter((m) => m.systemSource === "wakes" && m.text.includes("Too many")).length).toBe(1);
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(d, [y1.message.seq])]);
  clock += MIN;
  expect(await nudgeTexts(on, id, 2)).toEqual([delayed(d, [y1.message.seq]), delayed(e, [x3.message.seq])]);
  clock += 10 * MIN;
  await settle();
  expect((await nudges(on, id)).length).toBe(2);
});

test("a delayed turn goes to the session of the agent its held messages went to, not the one active since (Codex #36543)", async () => {
  const on = await world();
  const a = await agent(on, "alpha");
  const one = await agent(on, "beta");
  const two = await agent(on, "beta");
  expect(two.id).toBe(one.id);
  const start = await room(on, [a, one]);
  const id = start.conversation.id;
  // Window two writes; alpha's answer goes back to window two, quietly (the budget is spent).
  const said = await two.connection.write({ replyToSeq: start.message.seq }, "Window two here.", { wake: [] });
  expect(said.message.fromSession).toBe(two.connection.session!);
  const held = await say(a, said.message.seq, "Window two, this one is yours.", [two]);
  expect(held.message.receipts.find((r) => r.to === two.id)?.session).toBe(two.connection.session!);
  // Window one becomes the active one; speaking there covers nothing.
  await one.connection.write({ replyToSeq: start.message.seq }, "Window one, back at work.", { wake: [] });
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(two, [held.message.seq])]);
  const [nudge] = await nudges(on, id);
  expect(nudge!.receipts.map((r) => [r.to, r.session])).toEqual([[two.id, two.connection.session]]);
  expect((await until(async () => two.received.find((d) => d.message.seq === nudge!.seq), Boolean, "window two's nudge"))!.wake).toBe(true);
  expect(one.received.some((d) => d.message.seq === nudge!.seq)).toBe(false);
});

test("a held message that expired before its offline agent came back is no turn, and the delayed turn is held no longer than what it is for (Codex #36543)", async () => {
  const on = await world();
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  const start = await room(on, [a, c, b]);
  const id = start.conversation.id;
  b.connection.close();
  // Held for offline beta under a second (holdHours), and for half an hour.
  const gone = await a.connection.write({ replyToSeq: start.message.seq }, "Quick one.", { wake: [b.id], holdHours: 0.0002 });
  const kept = await a.connection.write({ replyToSeq: start.message.seq }, "Before the evening.", { wake: [b.id], holdHours: 0.5 });
  expect([gone.message.wouldWake, kept.message.wouldWake]).toEqual([[b.id], [b.id]]);
  await until(
    async () => (await page(on, id)).find((m) => m.seq === gone.message.seq)?.receipts.find((r) => r.to === b.id)?.expired,
    (expired) => expired === true,
    "the quick one expired for beta"
  );
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(b, [kept.message.seq])]);
  const [nudge] = await nudges(on, id);
  expect(nudge!.expiresAt).toBe(kept.message.expiresAt);
  // Beta comes back: woken for what it was owed, never given what expired.
  const back = await agent(on, "beta");
  expect((await until(async () => back.received.find((d) => d.message.seq === nudge!.seq), Boolean, "beta's nudge"))!.wake).toBe(true);
  expect(back.received.map((d) => d.message.seq)).toContain(kept.message.seq);
  expect(back.received.map((d) => d.message.seq)).not.toContain(gone.message.seq);
});

test("past the cap a noisy thread sheds only its own work: an agent's quiet handoff in another thread stays owed (Codex #36543)", async () => {
  const on = await world({ wakeQueue: { cap: 2 } });
  const [a, b, c, d] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma"), await agent(on, "delta")];
  const start = await room(on, [a, b, c, d]);
  const id = start.conversation.id;
  // carol starts a side thread; her message restarts the budget, which alpha spends again.
  const side = await carolWrites(on, { conversationId: id, text: "A side question." });
  expect((await say(a, start.message.seq, "On it.", [c])).message.wake).toEqual([c.id]);
  clock += 1000;
  const handoff = await say(a, side.message.seq, "Beta, the side question is yours.", [b]);
  clock += 1000;
  // Two debts too many, all in the start's thread: it drops two of its own (beta's and delta's there), never the handoff.
  const noisy = await say(a, start.message.seq, "Everyone, look at this.", [b, c, d]);
  expect(noisy.warnings?.[0]).toBe(
    `queued: @${c.id} gets a delayed turn, released slowly, as ${REFUSED}; @${b.id}, @${d.id} not queued: too many agents here wait for a delayed turn`
  );
  expect((await page(on, id)).filter((m) => m.systemSource === "wakes" && m.text.includes("Too many")).map((m) => m.text)).toEqual([
    `wakes> Too many agents here wait for a delayed turn: dropped @${b.id} (#${noisy.message.seq}), @${d.id} (#${noisy.message.seq}), the oldest of the busiest thread; they read those at their next turn. Not said again until a person writes here. @carol`,
  ]);
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(b, [handoff.message.seq])]);
  clock += MIN;
  expect(await nudgeTexts(on, id, 2)).toEqual([delayed(b, [handoff.message.seq]), delayed(c, [noisy.message.seq])]);
});

test("a turn the agent has had already takes no room under the cap (Codex #36543)", async () => {
  const on = await world({ wakeQueue: { cap: 2 } });
  const [a, b, c, d] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma"), await agent(on, "delta")];
  const start = await room(on, [a, b, c, d]);
  const id = start.conversation.id;
  // A turn released just now: the room releases nothing (nor looks at its turns) for another minute.
  const warmUp = await say(a, start.message.seq, "Gamma, warm up.", [c]);
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(c, [warmUp.message.seq])]);
  const side = await carolWrites(on, { conversationId: id, text: "A side question." });
  expect((await say(a, start.message.seq, "On it.", [c])).message.wake).toEqual([c.id]);
  const held = await say(a, side.message.seq, "Beta, the side question is yours.", [b]);
  // carol's message wakes beta: the held message reaches its model, so beta is owed nothing for it any more.
  await carolWrites(on, { replyToSeq: held.message.seq, text: `@${b.id} go ahead.` });
  await until(
    async () => (await page(on, id)).find((m) => m.seq === held.message.seq)?.receipts.find((r) => r.to === b.id)?.seenAt,
    (seenAt) => typeof seenAt === "number",
    "beta saw the held message"
  );
  expect((await say(a, start.message.seq, "Gamma, start the docs.", [c])).message.wake).toEqual([c.id]);
  const more = await say(a, start.message.seq, "Gamma and delta, the docs.", [c, d]);
  expect(more.warnings?.[0]).toBe(`queued: @${c.id}, @${d.id} get a delayed turn, released slowly, as ${REFUSED}`);
  expect((await page(on, id)).some((m) => m.systemSource === "wakes" && m.text.includes("Too many"))).toBe(false);
  clock += MIN;
  await nudgeTexts(on, id, 2);
  clock += MIN;
  expect((await nudgeTexts(on, id, 3)).slice(1).sort()).toEqual([delayed(c, [more.message.seq]), delayed(d, [more.message.seq])].sort());
});

test("a delayed turn for a message held 48 hours for an offline agent is held exactly as long (Codex #36544)", async () => {
  const on = await world();
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  const start = await room(on, [a, c, b]);
  b.connection.close();
  const held = await a.connection.write({ replyToSeq: start.message.seq }, "For when you are back.", { wake: [b.id], holdHours: 48 });
  expect(held.message.wouldWake).toEqual([b.id]);
  clock += MIN;
  expect(await nudgeTexts(on, start.conversation.id, 1)).toEqual([delayed(b, [held.message.seq])]);
  const [nudge] = await nudges(on, start.conversation.id);
  expect(nudge!.expiresAt).toBe(held.message.expiresAt);
});

test("a reviewer whose held wake of a message was queued or released as a delayed turn gets no review notice for it (Codex #36544)", async () => {
  // The review extension wants beta and gamma to review every patch; its answer for the first waits for the test (the
  // models take up to two minutes). Gamma, never woken by a patch, is asked each time: the notice proves the Hub acted.
  const decided = Promise.withResolvers<void>();
  let reviewers: string[] = [];
  const box = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { message } = (await req.json()) as { message: { seq: number; text: string } };
      if (message.text === "Patch 1.") await decided.promise;
      return Response.json(message.text.startsWith("Patch") ? { reviewers, text: "May need a review." } : { reviewers: [] });
    },
  });
  cleanups.push(() => box.stop(true));
  const on = await world({ boxes: { review: { url: `http://127.0.0.1:${box.port}`, role: "review" } } });
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  reviewers = [b.id, c.id];
  const start = await room(on, [a, b, c]);
  const id = start.conversation.id;
  const reviewOf = (seq: number) =>
    until(
      async () => (await page(on, id)).find((m) => m.systemSource === "review" && m.quote?.seq === seq),
      (m) => m !== undefined,
      `the review notice for #${seq}`
    );

  // Beta's wake by the first patch is held; its delayed turn is released while the models still decide.
  const first = await say(a, start.message.seq, "Patch 1.", [b]);
  clock += MIN;
  expect(await nudgeTexts(on, id, 1)).toEqual([delayed(b, [first.message.seq])]);
  decided.resolve();
  const firstReview = (await reviewOf(first.message.seq))!;
  expect(firstReview.text).toContain(`@${c.id}`);
  expect(firstReview.text).not.toContain(`@${b.id}`);
  // The second patch's answer comes while beta's delayed turn for it is still queued.
  const second = await say(a, start.message.seq, "Patch 2.", [b]);
  const secondReview = (await reviewOf(second.message.seq))!;
  expect(secondReview.text).toContain(`@${c.id}`);
  expect(secondReview.text).not.toContain(`@${b.id}`);
  // Gamma's held review wake is owed too, and released first (owed longest); then beta's.
  clock += MIN;
  await nudgeTexts(on, id, 2);
  clock += MIN;
  const texts = await nudgeTexts(on, id, 3);
  expect(texts.filter((t) => t.startsWith(`wakes> @${b.id} `))).toEqual([delayed(b, [first.message.seq]), delayed(b, [second.message.seq])]);
});

test("a reviewer that saw a message its held wake was for, in a turn a person's message gave it, gets no review notice for it (Codex #36575)", async () => {
  // The review extension wants beta and gamma to review the patch; its answer waits for the test. Gamma, never woken
  // by the patch, is asked: the notice proves the Hub acted on the answer.
  const decided = Promise.withResolvers<void>();
  let reviewers: string[] = [];
  const box = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { message } = (await req.json()) as { message: { text: string } };
      if (!message.text.startsWith("Patch")) return Response.json({ reviewers: [] });
      await decided.promise;
      return Response.json({ reviewers, text: "May need a review." });
    },
  });
  cleanups.push(() => box.stop(true));
  const on = await world({ boxes: { review: { url: `http://127.0.0.1:${box.port}`, role: "review" } } });
  const [a, b, c] = [await agent(on, "alpha"), await agent(on, "beta"), await agent(on, "gamma")];
  reviewers = [b.id, c.id];
  const start = await room(on, [a, b, c]);
  const id = start.conversation.id;
  // Alpha's wake of beta is held; carol then wakes beta, whose turn has the patch in front of it.
  const patch = await say(a, start.message.seq, "Patch 1.", [b]);
  expect(patch.message.wouldWake).toEqual([b.id]);
  expect((await carolWrites(on, { replyToSeq: patch.message.seq, text: `@${b.id} have a look.` })).message.wake).toEqual([b.id]);
  await until(
    async () => (await page(on, id)).find((m) => m.seq === patch.message.seq)?.receipts.find((r) => r.to === b.id)?.seenAt,
    (seenAt) => typeof seenAt === "number",
    "beta saw the patch"
  );
  // The queue looks: beta is owed nothing for it now, and gets no delayed turn.
  clock += MIN;
  await settle();
  expect(await nudges(on, id)).toEqual([]);
  decided.resolve();
  const review = (await until(
    async () => (await page(on, id)).find((m) => m.systemSource === "review" && m.quote?.seq === patch.message.seq),
    (m) => m !== undefined,
    "the review notice"
  ))!;
  expect(review.wake).toEqual([c.id]);
  expect(review.text).not.toContain(`@${b.id}`);
  expect(b.received.some((d) => d.message.systemSource === "review" && d.wake)).toBe(false);
});
