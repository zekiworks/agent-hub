// A bug's ETA (Can #34883): when its assignee, or a person of its conversation, expects it fixed, given as how long
// from now, at most 30 days. Another agent, also one that filed the bug, does not set it; nor is it set on a closed bug.
// Each change is a notice in the bug's thread that wakes nobody; a reopened bug starts without one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `bug-eta-${crypto.randomUUID()}`;
const HOUR = 3_600_000;
/** An ETA as the notices write it, the same for every reader: "2026-12-19 21:30 UTC". */
const etaWords = (eta: number): string => `${new Date(eta).toISOString().slice(0, 16).replace("T", " ")} UTC`;

interface Agent {
  id: string;
  connection: BusConnection;
  received: Delivery[];
}

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let reporter: Agent;
let fixer: Agent;
let other: Agent;
let shop: string;

async function agent(name: string): Promise<Agent> {
  const received: Delivery[] = [];
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub.url,
    host: "test-host",
    harness: "omp",
    name,
    token: TOKEN,
    onDeliver: async (delivery) => void received.push(delivery),
    onJoined: (id) => joined.resolve(id),
  });
  connection.connect();
  return { id: await joined.promise, connection, received };
}

async function as(human: string, route: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${hub.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as(human) }, body: JSON.stringify({ from: human, ...body }) });
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-eta-"));
  taskExt = await startTaskExtension(dataDir);
  // No questions from the Hub here: only the ETA's own notices are in the threads.
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url, bugNudgeMinutes: 0 });
  hub.approveAgent(TOKEN);
  [reporter, fixer, other] = [await agent("reporter"), await agent("fixer"), await agent("other")];
  shop = (await reporter.connection.write({ to: "@@shop" }, "the shop", { wake: [] })).conversation.id;
  for (const member of [fixer, other]) await member.connection.write({ to: "@@shop" }, "here", { wake: [] });
  for (const human of ["carol", "uma"]) await as(human, "/api/messages", { conversationId: shop, text: "hi", wake: [] });
}, 30_000);

afterAll(async () => {
  for (const member of [reporter, fixer, other]) member?.connection.close();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A bug the reporter agent files in @@shop for the fixer. */
const fileBug = async (text: string): Promise<Message> => (await reporter.connection.write({ to: "@@shop" }, text, { wake: [], task: { type: "bug", assignees: [fixer.id] } })).message;
const etaOf = async (seq: number): Promise<number | undefined> => (await fixer.connection.message(seq)).message.task?.bug?.eta;
/** @system's notices in bug `seq`'s thread about its ETA, oldest first. */
const etaNotices = async (seq: number): Promise<Message[]> =>
  (await reporter.connection.history({ conversationId: shop }, 300, true)).messages
    .filter((m) => m.quote?.seq === seq && m.from === "system" && m.text.includes("ETA"))
    .sort((a, b) => a.seq - b.seq);

test("its assignee sets a bug's ETA with message-bus op=eta, and the thread gets a notice that wakes nobody", async () => {
  const bug = await fileBug("Cart total off by a cent");
  const before = Date.now();
  const said = await new BusTool(fixer.connection).run({ op: "eta", message_id: bug.seq, hours: 6 }, dataDir);
  const eta = await etaOf(bug.seq);
  expect(eta).toBeGreaterThanOrEqual(before + 6 * HOUR);
  expect(eta).toBeLessThanOrEqual(Date.now() + 6 * HOUR);
  expect(said).toContain(`Bug #${bug.seq}'s ETA is ${etaWords(eta!)}`);
  const [notice] = await etaNotices(bug.seq);
  expect(notice?.text).toBe(`task> ETA: @${fixer.id} expects it fixed by ${etaWords(eta!)} (in 6 h).`);
  // Delivered to the reporter, quietly.
  const deadline = Date.now() + 5000;
  let got: Delivery | undefined;
  while (!(got = reporter.received.find((d) => d.message.seq === notice!.seq)) && Date.now() < deadline) await Bun.sleep(20);
  expect(got?.wake).toBe(false);
});

test("any person of its conversation sets and clears a bug's ETA, in fractions of an hour too", async () => {
  const bug = await fileBug("Coupon field too narrow");
  const set = await as("uma", `/api/tasks/${bug.seq}/eta`, { hours: 0.5 });
  expect(set.status).toBe(200);
  const eta = set.body.message.task.bug.eta as number;
  expect(Math.abs(eta - (Date.now() + HOUR / 2))).toBeLessThan(5000);
  const cleared = await as("carol", `/api/tasks/${bug.seq}/eta`, { hours: null });
  expect(cleared.status).toBe(200);
  expect(await etaOf(bug.seq)).toBeUndefined();
  expect((await etaNotices(bug.seq)).map((m) => m.text)).toEqual([
    `task> ETA: @uma expects it fixed by ${etaWords(eta)} (in 30 min).`,
    `task> ETA cleared by @carol (was ${etaWords(eta)}).`,
  ]);
  // Nothing to clear now.
  expect((await as("carol", `/api/tasks/${bug.seq}/eta`, { hours: null })).status).toBe(409);
});

test("an agent that is not the bug's assignee sets no ETA, not even the one that filed it", async () => {
  const bug = await fileBug("Logo blurry on retina");
  await expect(reporter.connection.bugEta(bug.seq, 2)).rejects.toThrow(/403|may not eta/);
  await expect(new BusTool(other.connection).run({ op: "eta", message_id: bug.seq, hours: 2 }, dataDir)).rejects.toThrow(/403|may not eta/);
  expect(await etaOf(bug.seq)).toBeUndefined();
  expect(await etaNotices(bug.seq)).toEqual([]);
});

test("an ETA more than 30 days ahead, none or a negative one, or one that is no number is refused, saying why", async () => {
  const bug = await fileBug("Search is slow");
  for (const hours of [720.5, 24 * 365, 0, -1]) {
    const refused = await as("carol", `/api/tasks/${bug.seq}/eta`, { hours });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("at most 720 (30 days)");
  }
  for (const hours of ["6", true]) {
    const refused = await as("carol", `/api/tasks/${bug.seq}/eta`, { hours });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("hours must be a number");
  }
  expect((await as("carol", `/api/tasks/${bug.seq}/eta`, {})).status).toBe(400);
  await expect(new BusTool(fixer.connection).run({ op: "eta", message_id: bug.seq }, dataDir)).rejects.toThrow(/eta needs `message_id`.*and `hours`/);
  expect(await etaOf(bug.seq)).toBeUndefined();
  // Thirty days is the longest one taken.
  expect((await as("carol", `/api/tasks/${bug.seq}/eta`, { hours: 720 })).status).toBe(200);
  expect(await etaOf(bug.seq)).toBeGreaterThan(Date.now() + 719 * HOUR);
});

test("a closed bug takes no ETA, and a reopened one starts without the ETA it had", async () => {
  const bug = await fileBug("Receipt e-mail missing VAT");
  await fixer.connection.bugEta(bug.seq, 3);
  await fixer.connection.taskAction(bug.seq, "done");
  await expect(fixer.connection.bugEta(bug.seq, 3)).rejects.toThrow(/403|may not eta/);
  expect((await as("carol", `/api/tasks/${bug.seq}/eta`, { hours: 3 })).status).toBe(403);
  await reporter.connection.taskAction(bug.seq, "reopen");
  expect(await etaOf(bug.seq)).toBeUndefined();
  // Open again: its assignee gives it a new one.
  expect((await fixer.connection.bugEta(bug.seq, 1)).message.task?.bug?.eta).toBeGreaterThan(Date.now());
});

test("a new assignee does not inherit the last one's ETA: reassigning clears it, saying so in the same notice", async () => {
  const bug = await fileBug("Shipping cost shows twice");
  const eta = (await fixer.connection.bugEta(bug.seq, 720)).message.task!.bug!.eta!;
  const moved = await as("carol", `/api/tasks/${bug.seq}/assign`, { to: other.id });
  expect(moved.status).toBe(200);
  expect(moved.body.message.task.bug.eta).toBeUndefined();
  const notices = (await reporter.connection.history({ conversationId: shop }, 300, true)).messages.filter((m) => m.quote?.seq === bug.seq && m.from === "system");
  expect(notices.at(-1)?.text).toBe(`task> Reassigned from @${fixer.id} to @${other.id} by @carol.\nETA cleared: the bug has a new assignee (was ${etaWords(eta)}).`);
  // Without an ETA, a change of assignee says nothing of one.
  expect((await as("carol", `/api/tasks/${bug.seq}/assign`, { to: "" })).status).toBe(200);
  const last = (await reporter.connection.history({ conversationId: shop }, 300, true)).messages.filter((m) => m.quote?.seq === bug.seq && m.from === "system").at(-1);
  expect(last?.text).toBe(`task> Unassigned (was @${other.id}) by @carol.`);
});

test("an ETA of Infinity or NaN is refused and leaves the ETA as it was, never clearing it", async () => {
  const bug = await fileBug("Newsletter link broken");
  const eta = (await fixer.connection.bugEta(bug.seq, 2)).message.task!.bug!.eta!;
  // 1e999 is valid JSON that parses as Infinity; NaN and Infinity are not JSON at all.
  for (const raw of ["1e999", "-1e999", "NaN", "Infinity"]) {
    const res = await fetch(`${hub.url}/api/tasks/${bug.seq}/eta`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: `{"from":"carol","hours":${raw}}` });
    expect(res.status).toBe(400);
  }
  for (const hours of [Number.POSITIVE_INFINITY, Number.NaN]) {
    await expect(new BusTool(fixer.connection).run({ op: "eta", message_id: bug.seq, hours }, dataDir)).rejects.toThrow(/eta needs/);
  }
  // A direct caller of the client too: JSON would send them as null, which clears (Codex #34981).
  for (const hours of [Number.POSITIVE_INFINITY, Number.NaN]) {
    await expect(fixer.connection.bugEta(bug.seq, hours)).rejects.toThrow(/finite/);
  }
  expect(await etaOf(bug.seq)).toBe(eta);
});
