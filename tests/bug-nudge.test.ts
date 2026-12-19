// "Can we mark this as fixed?" (Can #34378): a timer of the Hub asks it on every open bug nothing happened on for a
// while, waking its assignee unless the Hub is told to keep it a comment (Can #34895). The question counts as activity,
// so a bug nobody answers is asked once per quiet while, until it is fixed or given an ETA; within its ETA it is never
// asked, and past it the question says so (Can #34883). Here the while is 0.3 s (the Hub's `bugNudgeMinutes`, an hour
// by default), with the real Tasks service: real time, as the Hub's timer and the message times it compares run on
// the platform clock.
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
const ASK = "Can we mark this as fixed?";
const NUDGE = `task> ${ASK} If it needs longer, set an ETA (up to 30 days).`;
const TOKEN = `bug-nudge-${crypto.randomUUID()}`;
/** An ETA as the questions write it, the same for every reader: "2026-12-19 21:30 UTC". */
const etaWords = (eta: number): string => `${new Date(eta).toISOString().slice(0, 16).replace("T", " ")} UTC`;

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
  /** Holds the Hub's next look for quiet bugs back by `ms`, as a slow Tasks service or a busy Hub would. */
  delayNextLook(ms: number): void;
}

const started: { dataDir: string; taskExt: TaskExtension; proxy: { stop(force?: boolean): unknown }; hub: TestHub; agents: Agent[] }[] = [];

/** A Hub with its own Tasks service, nudging after `minutes`, and a reporter and a fixer in its project @@shop. */
async function shop(minutes: number, quiet = false): Promise<Shop> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "bug-nudge-"));
  const taskExt = await startTaskExtension(dataDir);
  // The Hub reaches the Tasks service through this, which can answer a look (POST /queries/bugs) late.
  let delay = 0;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/queries/bugs" && delay > 0) {
        const ms = delay;
        delay = 0;
        await Bun.sleep(ms);
      }
      const body = req.method === "GET" ? undefined : await req.arrayBuffer();
      return fetch(`${taskExt.url.replace(/\/+$/, "")}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
    },
  });
  const hub = startHub({ humans: ["carol"], dataDir, taskExtension: proxy.url.href, bugNudgeMinutes: minutes, bugNudgeQuiet: quiet });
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
  started.push({ dataDir, taskExt, proxy, hub, agents: [reporter, fixer] });
  const project = (await reporter.connection.write({ to: "@@shop" }, "here", { wake: [] })).conversation.id;
  await fixer.connection.write({ to: "@@shop" }, "here too", { wake: [] });
  return { reporter, fixer, project, hub, delayNextLook: (ms) => void (delay = ms) };
}

let world: Shop;

beforeAll(async () => {
  world = await shop(QUIET_MINUTES);
}, 30_000);

afterAll(async () => {
  for (const { dataDir, taskExt, proxy, hub, agents } of started) {
    for (const agent of agents) agent.connection.close();
    await hub.stop();
    proxy.stop(true);
    await taskExt.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

const fileBug = async (on: Shop, text: string): Promise<Message> =>
  (await on.reporter.connection.write({ to: "@@shop" }, text, { wake: [], task: { type: "bug", assignees: [on.fixer.id] } })).message;
const reply = async (seq: number, text: string): Promise<Message> => (await world.reporter.connection.write({ replyToSeq: seq }, text, { wake: [] })).message;
/** Done with bug `seq`: fixed, so it asks no more and the project's history stays short. */
const fix = async (seq: number, on: Shop = world): Promise<void> => void (await on.fixer.connection.taskAction(seq, "done"));
/** @system's "Can we mark this as fixed?" replies to bug `seq`, oldest first. */
const nudges = async (seq: number, on: Shop = world): Promise<Message[]> =>
  (await on.reporter.connection.history({ conversationId: on.project }, 300, true)).messages
    .filter((m) => m.quote?.seq === seq && m.from === "system" && m.text.includes(ASK))
    .sort((a, b) => a.seq - b.seq);
/** Bug `seq`'s nudges once there are `count`. */
async function nudged(seq: number, count: number, on: Shop = world): Promise<Message[]> {
  const deadline = Date.now() + (count + 9) * QUIET_MS;
  for (;;) {
    const found = await nudges(seq, on);
    if (found.length >= count) return found;
    if (Date.now() > deadline) throw new Error(`bug #${seq} was asked ${found.length} times, not ${count}`);
    await Bun.sleep(50);
  }
}
/** Bug `seq`'s first nudge written after time `at`. */
async function nudgedSince(seq: number, at: number): Promise<Message> {
  const deadline = Date.now() + 10 * QUIET_MS;
  for (;;) {
    const found = (await nudges(seq)).find((m) => m.createdAt > at);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`bug #${seq} was not asked after ${at}`);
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

test("a quiet open bug is asked whether it can be marked fixed, waking its assignee, and asked again each quiet while nobody answers", async () => {
  const bug = await fileBug(world, "Cart total off by a cent");
  const asked = await nudged(bug.seq, 5);
  expect(asked[0]!.createdAt - bug.createdAt).toBeGreaterThanOrEqual(QUIET_MS);
  expect(asked[0]!.text).toBe(NUDGE);
  // Its assignee is woken to act on it (Can #34895).
  expect((await delivered(world.fixer, asked[0]!.seq))?.wake).toBe(true);
  // Unanswered, the question itself is the last activity: asked again a quiet while later, neither a stream of them
  // nor every other while (Can #34883: "the idea is to close the bug").
  for (let i = 1; i < asked.length; i++) {
    const gap = asked[i]!.createdAt - asked[i - 1]!.createdAt;
    expect(gap).toBeGreaterThanOrEqual(QUIET_MS * 0.9);
    expect(gap).toBeLessThan(QUIET_MS * 1.5);
  }
  await fix(bug.seq);
}, 15_000);

test("a look that comes late does not ask again within a quiet while of the question it asked", async () => {
  const bug = await fileBug(world, "Gift card balance stale");
  const [first] = await nudged(bug.seq, 1);
  // The next look starts on time but asks 0.4 of a while late; the one after is on time again (Codex #34944: two
  // paid wakes half an hour apart).
  world.delayNextLook(QUIET_MS * 0.4);
  const asked = await nudged(bug.seq, 3);
  expect(asked[1]!.createdAt - first!.createdAt).toBeGreaterThanOrEqual(QUIET_MS * 1.3);
  for (let i = 1; i < asked.length; i++) expect(asked[i]!.createdAt - asked[i - 1]!.createdAt).toBeGreaterThanOrEqual(QUIET_MS * 0.9);
  await fix(bug.seq);
}, 15_000);

test("a reply on a bug asked before holds the next question off until its thread is quiet again", async () => {
  const bug = await fileBug(world, "Coupon field too narrow");
  await nudged(bug.seq, 1);
  const answer = await reply(bug.seq, "Still happens on the checkout page.");
  const again = await nudgedSince(bug.seq, answer.createdAt);
  expect(again.createdAt - answer.createdAt).toBeGreaterThanOrEqual(QUIET_MS);
  await fix(bug.seq);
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
  await fix(busy.seq);
}, 15_000);

test("told to (bugNudgeQuiet), the question is a comment that wakes nobody", async () => {
  const quiet = await shop(QUIET_MINUTES, true);
  const bug = await fileBug(quiet, "Banner overlaps the menu");
  const [nudge] = await nudged(bug.seq, 1, quiet);
  expect((await delivered(quiet.fixer, nudge!.seq))?.wake).toBe(false);
  await fix(bug.seq, quiet);
}, 30_000);

test("a reply to a reply, and an edit of the bug, hold the next question off until its thread is quiet again", async () => {
  const bug = await fileBug(world, "Totals wrong in the PDF");
  await nudged(bug.seq, 1);
  const first = await reply(bug.seq, "Which PDF?");
  await nudgedSince(bug.seq, first.createdAt);
  // Deeper in its thread: a reply to that reply.
  const nested = await reply(first.seq, "The monthly one.");
  const third = await nudgedSince(bug.seq, nested.createdAt);
  expect(third.createdAt - nested.createdAt).toBeGreaterThanOrEqual(QUIET_MS);
  // An edit of the bug itself.
  const edited = await fetch(`${world.hub.url}/api/messages/${bug.seq}/edit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: world.reporter.id, text: "Totals wrong in the monthly PDF" }),
  });
  expect(edited.status).toBe(200);
  const editedAt = Date.now();
  const fourth = await nudgedSince(bug.seq, editedAt);
  expect(fourth.createdAt - editedAt).toBeGreaterThanOrEqual(QUIET_MS - 50);
  await fix(bug.seq);
}, 20_000);

test("within its ETA a quiet bug is never asked; once the ETA has passed it is asked, saying so, each quiet while", async () => {
  const bug = await fileBug(world, "Invoice PDF has no logo");
  // Its assignee needs longer: about two seconds here, five quiet whiles (Can #34883).
  const eta = (await world.fixer.connection.bugEta(bug.seq, 1.5 / 3600)).message.task?.bug?.eta;
  expect(eta).toBeNumber();
  await Bun.sleep(Math.max(0, eta! - Date.now() - 100));
  expect((await nudges(bug.seq)).length).toBe(0);
  const asked = await nudged(bug.seq, 5);
  expect(asked[0]!.createdAt).toBeGreaterThanOrEqual(eta!);
  for (const nudge of asked) expect(nudge.text).toBe(`task> Its ETA (${etaWords(eta!)}) has passed. ${ASK} If it needs longer, set a new ETA.`);
  // The overdue question is the Hub's own too: asked once each quiet while, not every other one.
  for (let i = 1; i < asked.length; i++) expect(asked[i]!.createdAt - asked[i - 1]!.createdAt).toBeLessThan(QUIET_MS * 1.5);
  // A new ETA holds the questions off again.
  const later = (await world.fixer.connection.bugEta(bug.seq, 1)).message;
  expect(later.task?.bug?.eta).toBeGreaterThan(Date.now());
  const count = (await nudges(bug.seq)).length;
  await Bun.sleep(4 * QUIET_MS);
  expect((await nudges(bug.seq)).length).toBe(count);
  await fix(bug.seq);
}, 20_000);

test("an ETA that passes before its thread was quiet a while: the question comes a quiet while after the ETA's notice", async () => {
  const bug = await fileBug(world, "Order e-mail in the wrong language");
  // A tenth of a while: past long before the thread is quiet. Its notice counts as activity, as every step's does.
  const eta = (await world.fixer.connection.bugEta(bug.seq, (QUIET_MS * 0.1) / 3_600_000)).message.task?.bug?.eta;
  const notice = (await world.reporter.connection.history({ conversationId: world.project }, 300, true)).messages.find(
    (m) => m.quote?.seq === bug.seq && m.from === "system" && m.text.startsWith("task> ETA: ")
  );
  const [asked] = await nudged(bug.seq, 1);
  expect(asked!.createdAt - notice!.createdAt).toBeGreaterThanOrEqual(QUIET_MS);
  expect(asked!.text).toBe(`task> Its ETA (${etaWords(eta!)}) has passed. ${ASK} If it needs longer, set a new ETA.`);
  await fix(bug.seq);
}, 15_000);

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
