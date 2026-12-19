// "Can we mark this as fixed?" (Can #34378): a timer of the Hub asks it on every open bug nothing happened on for a
// while, a comment that wakes nobody unless the Hub is told to wake the assignee (Codex #34525); once per quiet
// stretch, so a silent bug never gets a stream of them. Here the while is
// 0.3 s (the Hub's `bugNudgeMinutes`, an hour by default), with the real Tasks service: real time, as the Hub's
// timer and the message times it compares run on the platform clock.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const QUIET_MINUTES = 0.005;
const QUIET_MS = QUIET_MINUTES * 60_000;
const NUDGE = "task> Can we mark this as fixed?";
const TOKEN = `bug-nudge-${crypto.randomUUID()}`;

interface Agent {
  id: string;
  connection: BusConnection;
  received: Delivery[];
}

interface Shop {
  reporter: Agent;
  fixer: Agent;
  project: string;
  hub: TestHub;
}

const started: { dataDir: string; taskExt: TaskExtension; hub: TestHub; agents: Agent[] }[] = [];

/** A Hub with its own Tasks service, nudging after `minutes`, and a reporter and a fixer in its project @@shop. */
async function shop(minutes: number, wake = false): Promise<Shop> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "bug-nudge-"));
  const taskExt = await startTaskExtension(dataDir);
  const hub = startHub({ humans: ["carol"], dataDir, taskExtension: taskExt.url, bugNudgeMinutes: minutes, bugNudgeWake: wake });
  hub.approveAgent(TOKEN);
  const agent = async (name: string): Promise<Agent> => {
    const received: Delivery[] = [];
    const joined = Promise.withResolvers<string>();
    const connection = new BusConnection({
      url: hub.url,
      host: "test-host",
      harness: "test",
      name,
      token: TOKEN,
      onDeliver: async (delivery) => void received.push(delivery),
      onJoined: (id) => joined.resolve(id),
    });
    connection.connect();
    return { id: await joined.promise, connection, received };
  };
  const reporter = await agent("reporter");
  const fixer = await agent("fixer");
  started.push({ dataDir, taskExt, hub, agents: [reporter, fixer] });
  const project = (await reporter.connection.write({ to: "@@shop" }, "here", { wake: [] })).conversation.id;
  await fixer.connection.write({ to: "@@shop" }, "here too", { wake: [] });
  return { reporter, fixer, project, hub };
}

let world: Shop;

beforeAll(async () => {
  world = await shop(QUIET_MINUTES);
}, 30_000);

afterAll(async () => {
  for (const { dataDir, taskExt, hub, agents } of started) {
    for (const agent of agents) agent.connection.close();
    await hub.stop();
    await taskExt.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

const fileBug = async (on: Shop, text: string): Promise<Message> =>
  (await on.reporter.connection.write({ to: "@@shop" }, text, { wake: [], task: { type: "bug", assignees: [on.fixer.id] } })).message;
const reply = async (seq: number, text: string): Promise<Message> => (await world.reporter.connection.write({ replyToSeq: seq }, text, { wake: [] })).message;
/** @system's "Can we mark this as fixed?" replies to bug `seq`, oldest first. */
const nudges = async (seq: number, on: Shop = world): Promise<Message[]> =>
  (await on.reporter.connection.history({ conversationId: on.project }, 300, true)).messages
    .filter((m) => m.quote?.seq === seq && m.from === "system" && m.text === NUDGE)
    .sort((a, b) => a.seq - b.seq);
/** Bug `seq`'s nudges once there are `count`. */
async function nudged(seq: number, count: number, on: Shop = world): Promise<Message[]> {
  const deadline = Date.now() + 10 * QUIET_MS;
  for (;;) {
    const found = await nudges(seq, on);
    if (found.length >= count) return found;
    if (Date.now() > deadline) throw new Error(`bug #${seq} was asked ${found.length} times, not ${count}`);
    await Bun.sleep(50);
  }
}

/** How `who` got message `seq`: woken or not; waits for it. */
async function delivered(who: Agent, seq: number): Promise<Delivery | undefined> {
  const deadline = Date.now() + 5000;
  let found: Delivery | undefined;
  while (!(found = who.received.find((d) => d.message.seq === seq)) && Date.now() < deadline) await Bun.sleep(20);
  return found;
}

test("a quiet open bug is asked once whether it can be marked fixed, a comment that wakes nobody, and not again while nothing happens", async () => {
  const bug = await fileBug(world, "Cart total off by a cent");
  const [nudge] = await nudged(bug.seq, 1);
  expect(nudge!.createdAt - bug.createdAt).toBeGreaterThanOrEqual(QUIET_MS);
  // Delivered to its assignee, quietly: no paid turn for it.
  expect((await delivered(world.fixer, nudge!.seq))?.wake).toBe(false);
  // Several quiet stretches later, still that one question.
  await Bun.sleep(4 * QUIET_MS);
  expect((await nudges(bug.seq)).length).toBe(1);
}, 15_000);

test("a new reply on a bug asked before brings the question back once its thread is quiet again, not before", async () => {
  const bug = await fileBug(world, "Coupon field too narrow");
  await nudged(bug.seq, 1);
  const answer = await reply(bug.seq, "Still happens on the checkout page.");
  const [, again] = await nudged(bug.seq, 2);
  expect(again!.seq).toBeGreaterThan(answer.seq);
  expect(again!.createdAt - answer.createdAt).toBeGreaterThanOrEqual(QUIET_MS);
  await Bun.sleep(4 * QUIET_MS);
  expect((await nudges(bug.seq)).length).toBe(2);
}, 15_000);

test("fixed and won't-fix bugs are not asked, nor a bug people keep talking on until it goes quiet", async () => {
  const fixed = await fileBug(world, "Logo blurry on retina");
  await world.reporter.connection.extensionAction("task", fixed.seq, "done");
  const wontfix = await fileBug(world, "Receipt e-mail missing VAT");
  await world.reporter.connection.extensionAction("task", wontfix.seq, "reject", { reason: "obsolete" });
  const busy = await fileBug(world, "Search is slow");
  // A reply every sixth of the quiet time, for four quiet times: never quiet long enough.
  for (let i = 0; i < 24; i++) {
    await reply(busy.seq, `Still slow (${i}).`);
    await Bun.sleep(QUIET_MS / 6);
  }
  expect((await nudges(busy.seq)).length).toBe(0);
  // Quiet now: the busy bug is asked; the closed ones still are not.
  await nudged(busy.seq, 1);
  expect((await nudges(fixed.seq)).length).toBe(0);
  expect((await nudges(wontfix.seq)).length).toBe(0);
}, 15_000);

test("told to (bugNudgeWake), the question wakes the bug's assignee", async () => {
  const waking = await shop(QUIET_MINUTES, true);
  const bug = await fileBug(waking, "Banner overlaps the menu");
  const [nudge] = await nudged(bug.seq, 1, waking);
  expect((await delivered(waking.fixer, nudge!.seq))?.wake).toBe(true);
}, 30_000);

test("a reply to a reply, and an edit of the bug, bring the question back once its thread is quiet again", async () => {
  const bug = await fileBug(world, "Totals wrong in the PDF");
  await nudged(bug.seq, 1);
  const first = await reply(bug.seq, "Which PDF?");
  await nudged(bug.seq, 2);
  // Deeper in its thread: a reply to that reply.
  const nested = await reply(first.seq, "The monthly one.");
  const [, , third] = await nudged(bug.seq, 3);
  expect(third!.createdAt - nested.createdAt).toBeGreaterThanOrEqual(QUIET_MS);
  // An edit of the bug itself.
  const edited = await fetch(`${world.hub.url}/api/messages/${bug.seq}/edit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: world.reporter.id, text: "Totals wrong in the monthly PDF" }),
  });
  expect(edited.status).toBe(200);
  const editedAt = Date.now();
  const [, , , fourth] = await nudged(bug.seq, 4);
  expect(fourth!.createdAt - editedAt).toBeGreaterThanOrEqual(QUIET_MS - 50);
}, 20_000);

test("a period no timer can keep is refused, never run", async () => {
  for (const minutes of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1e-7, 40_000]) {
    expect(() => startHub({ humans: ["carol"], bugNudgeMinutes: minutes })).toThrow(/bugNudgeMinutes must be/);
  }
});

test("with bugNudgeMinutes 0 no bug is ever asked", async () => {
  const off = await shop(0);
  const bug = await fileBug(off, "Header wraps at 390 px");
  await Bun.sleep(5 * QUIET_MS);
  expect((await nudges(bug.seq, off)).length).toBe(0);
}, 30_000);
