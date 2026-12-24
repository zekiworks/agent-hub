// Agent welfare pings (Can #35868; design #35878 with #35880, approved #35968): at 02:00, 10:00 and 18:00 Istanbul time
// the status extension sends each agent `status> Welfare ping, reply with "Up and healthy!"`, which the Hub lets wake it
// once per slot and agent, outside the wake budget; an hour later it sorts each agent's outcome and tells Can the
// exceptions privately, and GET /welfare/latest gives an agent token the outcomes without what agents wrote.
//
// The Hub runs in this process, so one clock (bun:test's setSystemTime) moves both it and the extension: each test
// starts ten minutes before its slot and moves the clock by hand.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Conversation, Message, MessagesResponse, PostMessageResponse, StateResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { setRole } from "../packages/server/src/auth";
import { exactReply, quotaEvidence, slotOf, Welfare, type WelfareSummary } from "../packages/status-ext/src/welfare";
import { getJson, postJson, startBus, TEST_TOKEN } from "./helpers";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Tue 5 Jan 2027, 02:00 in Istanbul (UTC+3). */
const SLOT = Date.UTC(2027, 0, 4, 23, 0);
const PING = 'status> Welfare ping, reply with "Up and healthy!"';

interface Agent {
  id: string;
  conn: BusConnection;
  received: Delivery[];
  bus: BusServerHandle;
  /** Its harness takes deliveries (acks them). */
  acks: boolean;
}

interface World {
  bus: BusServerHandle;
  dataDir: string;
  /** The status extension as it runs now; `restart` replaces it. */
  welfare: Welfare;
  /** Starts the extension again on its database, talking to the Hub at `busUrl` (default: the Hub itself). */
  restart(busUrl?: string): Welfare;
  /** Each message the extension's socket got: whether it answered a ping (else it is a Home update, server.ts). */
  answers: Map<number, boolean>;
}

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setSystemTime();
});

const at = (ms: number): void => void setSystemTime(new Date(ms));

/** Polls `check` (real time: the frozen clock never runs out) until it holds. */
async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A Hub with people can (who gets the reports) and carol, and the status extension on its socket @status. */
async function world(): Promise<World> {
  at(SLOT - 10 * MIN);
  const dataDir = mkdtempSync(path.join(tmpdir(), "welfare-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "carol"] });
  // Carol reads @system's DMs with the agents, for what the tests count there (Can #40418).
  const hubDb = new Database(path.join(dataDir, "message-bus.sqlite"));
  setRole(hubDb, "carol", "universal_reader", true);
  hubDb.close();
  cleanups.push(() => bus.stop());
  mkdirSync(path.join(dataDir, "status"), { recursive: true });
  let db: Database | undefined;
  const on: World = {
    bus,
    dataDir,
    welfare: undefined as never,
    answers: new Map(),
    restart(busUrl = bus.url) {
      db?.close();
      db = new Database(path.join(dataDir, "status", "status.sqlite"), { create: true, strict: true });
      on.welfare = new Welfare({ db, dataDir, busUrl, token: TEST_TOKEN, id: "status", reportTo: "can", log: () => {} });
      return on.welfare;
    },
  };
  on.restart();
  cleanups.push(() => db?.close());
  // The extension's socket, as server.ts has it: deliveries are replies; welfare's own, or Home updates.
  const joined = Promise.withResolvers<void>();
  const status = new BusConnection({
    url: bus.url,
    host: "bariton",
    harness: "",
    name: "status",
    token: TEST_TOKEN,
    onDeliver: async (delivery) => void on.answers.set(delivery.message.seq, on.welfare.received(delivery.message)),
    onJoined: () => joined.resolve(),
  });
  status.connect();
  cleanups.push(() => status.close());
  await joined.promise;
  return on;
}

/**
 * The Hub behind a stand-in for the network, for what a real one does now and then: each POST /api/messages the
 * extension sends is shown to `what`, which may say the Hub was unreachable (it never got it), that the Hub's answer
 * was lost (it wrote it; the extension is told it failed), or that the answer took 40 minutes (the clock moves on).
 */
function network(on: World, what: (body: Record<string, any>) => "unreachable" | "answer lost" | "slow" | undefined): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.text() : undefined;
      const happens = body !== undefined && url.pathname === "/api/messages" ? what(JSON.parse(body)) : undefined;
      if (happens === "unreachable") return new Response("unreachable", { status: 503 });
      const res = await fetch(`${on.bus.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers: { "Content-Type": "application/json", "X-Agent-Token": req.headers.get("x-agent-token") ?? "" },
        ...(body === undefined ? {} : { body }),
      });
      const text = await res.text();
      if (happens === "slow") at(Date.now() + 40 * MIN);
      if (happens === "answer lost") return new Response("connection reset", { status: 502 });
      return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

/** An agent of `harness` (default omp: test agents get no pings); `acks: false` never takes a delivery (a stuck harness). */
async function agent(on: World, name: string, options: { harness?: string; acks?: boolean } = {}): Promise<Agent> {
  const received: Delivery[] = [];
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({
    url: on.bus.url,
    host: "test-host",
    harness: options.harness ?? "omp",
    name,
    token: TEST_TOKEN,
    onDeliver: async (delivery) => {
      received.push(delivery);
      if (options.acks === false) await new Promise(() => {});
    },
    onJoined: (id) => joined.resolve(id),
  });
  conn.connect();
  cleanups.push(() => conn.close());
  return { id: await joined.promise, conn, received, bus: on.bus, acks: options.acks !== false };
}

async function online(on: World, id: string): Promise<boolean> {
  return (await getJson<StateResponse>(on.bus, "/api/state", "carol")).participants.find((p) => p.id === id)?.online === true;
}

/**
 * `who` goes offline, after an hourly ask made its DM with @system (an agent in no conversation is forgotten when it
 * logs off; a real one has that DM).
 */
async function leave(on: World, who: Agent): Promise<void> {
  const ask = await send(on, { from: "status", to: `@${who.id}`, text: "Status update, please.", wake: [] });
  if (!ask.ok) throw new Error(`ask: ${ask.status} ${await ask.text()}`);
  await until(`@${who.id} took the ask`, () => who.received.length > 0);
  who.conn.close();
  await until(`@${who.id} offline`, async () => !(await online(on, who.id)));
}

async function send(on: World, body: Record<string, unknown>): Promise<Response> {
  return postJson(on.bus, "/api/messages", body);
}

/**
 * `who` writes `text` as a reply to message `to`, or (a conversation id) without a quote there; resolves with its number
 * once the status extension took it.
 */
async function reply(on: World, who: Agent, to: number | string, text: string): Promise<number> {
  const res = await send(on, { from: who.id, ...(typeof to === "number" ? { replyToSeq: to } : { conversationId: to }), text, wake: [] });
  if (!res.ok) throw new Error(`reply: ${res.status} ${await res.text()}`);
  const { message } = (await res.json()) as PostMessageResponse;
  await until(`#${message.seq} taken by the status extension`, () => on.answers.has(message.seq));
  return message.seq;
}

/** The pings `who` got so far. */
const pings = (who: Agent): Delivery[] => who.received.filter((d) => d.message.text === PING);

/** `who`'s ping number `count`, once its harness took it (as the Hub's receipt says), so the clock may move on. */
async function pinged(who: Agent, count = 1): Promise<Delivery> {
  await until(`ping ${count} to @${who.id}`, () => pings(who).length >= count);
  const ping = pings(who)[count - 1]!;
  if (who.acks) {
    await until(`@${who.id} took #${ping.message.seq}`, async () => {
      const { message } = await getJson<{ message: Message }>(who.bus, `/api/messages/${ping.message.seq}?as=${who.id}`);
      return message.receipts.some((r) => r.to === who.id && r.deliveredAt !== null);
    });
  }
  return ping;
}

/** The pings in `who`'s DM with @system as the Hub keeps them (what a tick wrote is there when it resolves). */
async function written(on: World, who: Agent): Promise<number> {
  const dm = pings(who)[0]?.message.conversationId;
  if (!dm) return 0;
  const page = await getJson<MessagesResponse>(on.bus, `/api/conversations/${dm}/messages?limit=100`, "carol");
  return page.messages.filter((m) => m.text === PING).length;
}

/** How many messages and conversations the Hub keeps. */
function stored(on: World): unknown {
  const hub = new Database(on.bus.dbPath, { readonly: true });
  try {
    return hub.query("SELECT (SELECT COUNT(*) FROM messages) AS messages, (SELECT COUNT(*) FROM conversations) AS conversations").get();
  } finally {
    hub.close();
  }
}

/** What @can got from @system (the reports), oldest first. */
async function reports(on: World): Promise<Message[]> {
  const state = await getJson<StateResponse>(on.bus, "/api/state", "can");
  const dm = state.conversations.find((c: Conversation) => c.kind === "dm" && c.members.includes("system") && c.members.includes("can"));
  if (!dm) return [];
  const page = await getJson<MessagesResponse>(on.bus, `/api/conversations/${dm.id}/messages?limit=100`, "can");
  return page.messages.filter((m) => m.systemSource === "status").sort((a, b) => a.seq - b.seq);
}

async function latest(on: World, query = "", token: string | null = TEST_TOKEN): Promise<{ status: number; body: unknown }> {
  const url = new URL(`http://127.0.0.1/welfare/latest${query}`);
  const res = await on.welfare.handle(new Request(url, { headers: token ? { "X-Agent-Token": token } : {} }), url);
  return { status: res.status, body: await res.json() };
}

test("the slots are 02:00, 10:00 and 18:00 on Istanbul's clock, in winter and in summer", () => {
  // 09:59 and 10:00 in Istanbul on 5 Jan; 01:30 belongs to 18:00 the day before.
  expect(slotOf(Date.UTC(2027, 0, 5, 6, 59, 59))).toBe(Date.UTC(2027, 0, 4, 23, 0));
  expect(slotOf(Date.UTC(2027, 0, 5, 7, 0))).toBe(Date.UTC(2027, 0, 5, 7, 0));
  expect(slotOf(Date.UTC(2027, 0, 4, 22, 30))).toBe(Date.UTC(2027, 0, 4, 15, 0));
  // Istanbul keeps UTC+3 when Europe changes its clocks (28 Mar 2027): still eight hours apart, 18:00 is 15:00 UTC.
  expect(slotOf(Date.UTC(2027, 2, 28, 7, 30))).toBe(Date.UTC(2027, 2, 28, 7, 0));
  expect(slotOf(Date.UTC(2027, 6, 1, 15, 0))).toBe(Date.UTC(2027, 6, 1, 15, 0));
  expect(slotOf(Date.UTC(2027, 6, 1, 14, 59))).toBe(Date.UTC(2027, 6, 1, 7, 0));
});

test("only the exact answer is OK, and only a limit named as hit is quota evidence, never a bare 429", () => {
  expect(exactReply("Up and healthy!")).toBe(true);
  expect(exactReply('  "Up and healthy!"\n')).toBe(true);
  expect(exactReply("up and healthy!")).toBe(false);
  expect(exactReply("Up and healthy! Working on the bench.")).toBe(false);
  expect(quotaEvidence("Up and healthy!", SLOT)).toBeUndefined();
  expect(quotaEvidence("HTTP 429 Too Many Requests", SLOT)).toEqual({ kind: "uncertain", line: "HTTP 429 Too Many Requests" });
  expect(quotaEvidence("Up and healthy! Adding a rate limit to the API today.", SLOT)?.kind).toBe("uncertain");
  expect(quotaEvidence("Working.\nError: You've hit your usage limit for claude-opus-4-5. Resets in 2 hours.", SLOT)).toEqual({
    kind: "hit",
    line: "Error: You've hit your usage limit for claude-opus-4-5. Resets in 2 hours.",
    model: "claude-opus-4-5",
    resetAt: SLOT + 2 * HOUR,
  });
  expect(quotaEvidence("429 RESOURCE_EXHAUSTED: quota exceeded for gemini-2.5-pro, try again at 2027-01-05T03:00:00Z", SLOT)).toEqual({
    kind: "hit",
    line: "429 RESOURCE_EXHAUSTED: quota exceeded for gemini-2.5-pro, try again at 2027-01-05T03:00:00Z",
    model: "gemini-2.5-pro",
    resetAt: Date.UTC(2027, 0, 5, 3, 0),
  });
});

test("a limit named with a negation or in passing is uncertain, never a provider limit (#36101)", () => {
  for (const line of [
    "no quota hit",
    "Up and healthy, no quota hit.",
    "I haven't hit my usage limit",
    "Not rate limited.",
    "Rate limit exceeded? No.",
    "The usage limit was never reached",
    "quota is fine",
  ]) {
    expect(quotaEvidence(line, SLOT)).toEqual({ kind: "uncertain", line });
  }
  // A plain hit on another line still counts.
  expect(quotaEvidence("no quota hit before\nError: You've hit your usage limit.", SLOT)?.kind).toBe("hit");
});

test("each agent's ping wakes it once per slot: not again after the extension restarts, nor by a second ping, and the restart keeps the hour", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");

  at(SLOT + MIN);
  await on.welfare.tick();
  const first = await pinged(alpha);
  expect(first.wake).toBe(true);
  expect(first.message.wake).toEqual([alpha.id]);

  // Restarted a minute later, mid-slot: no second ping, and the same hour.
  at(SLOT + 2 * MIN);
  const restarted = on.restart();
  await restarted.tick();
  expect(await written(on, alpha)).toBe(1);
  expect(restarted.summary()).toMatchObject({ slot: SLOT, state: "waiting", sentAt: SLOT + MIN, deadline: SLOT + 61 * MIN });

  // A second ping of the slot (as after a crash between the Hub's answer and the extension's note) is stored, wakes
  // nobody, and names the ping that holds the wake.
  const again = await send(on, { from: "status", to: `@${alpha.id}`, text: "Welfare ping, reply with \"Up and healthy!\"", welfare: { slot: SLOT, deadline: SLOT + 61 * MIN }, holdHours: 1 });
  expect(again.status).toBe(200);
  const second = (await again.json()) as PostMessageResponse;
  expect(second.message.wake).toEqual([]);
  expect(second.welfare).toEqual({ seq: first.message.seq });
  expect(second.warnings).toContain(`woke nobody: @${alpha.id} had its welfare ping of this slot already (#${first.message.seq})`);
  expect((await pinged(alpha, 2)).wake).toBe(false);

  // The hour ends for the restarted extension too; the next slot wakes alpha again.
  at(SLOT + 62 * MIN);
  await restarted.tick();
  expect(restarted.summary()?.agents).toEqual([{ id: alpha.id, outcome: "no-reply", deliveredAt: SLOT + MIN, repliedAt: null, replyKind: null }]);
  at(SLOT + 8 * HOUR + MIN);
  await restarted.tick();
  expect((await pinged(alpha, 3)).wake).toBe(true);
});

test("a slot missed while the extension was down runs when it is back within the slot's hour, else it is skipped", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");
  at(SLOT + 30 * MIN);
  await on.welfare.tick();
  expect((await pinged(alpha)).wake).toBe(true);
  expect(on.welfare.summary()).toMatchObject({ slot: SLOT, sentAt: SLOT + 30 * MIN, deadline: SLOT + 90 * MIN });

  // Down from 02:30 until 11:30: the 10:00 slot is past its hour, skipped; nobody is pinged for it.
  at(SLOT + 9.5 * HOUR);
  await on.restart().tick();
  expect(on.welfare.summary()).toEqual({ slot: SLOT + 8 * HOUR, state: "skipped", sentAt: null, deadline: null, agents: [] });
  expect(await written(on, alpha)).toBe(1);
  // The first slot was sorted then; the 18:00 one runs on time.
  expect(on.welfare.summary(SLOT)?.state).toBe("done");
  at(SLOT + 16 * HOUR);
  await on.welfare.tick();
  expect((await pinged(alpha, 2)).wake).toBe(true);
});

test("welfare pings never count toward, reset or pause the wake budget", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");
  // The hourly ask makes @system's DM with alpha; its wakes are then paused there, as after a loop.
  const ask = (await (await send(on, { from: "status", to: `@${alpha.id}`, text: "Status update, please.", wake: [] })).json()) as PostMessageResponse;
  const hub = new Database(on.bus.dbPath);
  cleanups.push(() => hub.close());
  hub.query("INSERT INTO wake_budgets (conversation_id, used, paused) VALUES (?1, 10, 1)").run(ask.conversation.id);
  const budgets = () => hub.query("SELECT * FROM wake_budgets ORDER BY conversation_id").all();
  const before = budgets();

  at(SLOT + MIN);
  await on.welfare.tick();
  expect((await pinged(alpha)).wake).toBe(true);
  expect(budgets()).toEqual(before);

  // The budget still holds for everything else in that DM.
  const other = (await (await send(on, { from: "status", to: `@${alpha.id}`, text: "Look at this.", wake: [alpha.id] })).json()) as PostMessageResponse;
  expect(other.message.wake).toEqual([]);
  expect(budgets()).toEqual(before);
});

test("only the status extension can mark a message as a welfare ping", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");
  const beta = await agent(on, "beta");
  const before = stored(on);
  const byAgent = await send(on, { from: alpha.id, to: `@${beta.id}`, text: "Welfare ping", welfare: { slot: SLOT, deadline: SLOT + HOUR }, wake: [beta.id] });
  expect(byAgent.status).toBe(403);
  expect(await byAgent.text()).toContain("Only the status extension marks welfare pings. Nothing was sent.");
  const byPerson = await send(on, { from: "carol", to: `@${alpha.id}`, text: "Welfare ping", welfare: { slot: SLOT, deadline: SLOT + HOUR } });
  expect(byPerson.status).toBe(403);
  // Refused before anything was made: no DM, no message.
  expect(stored(on)).toEqual(before);

  const byStatus = await send(on, { from: "status", to: `@${alpha.id}`, text: "Welfare ping, reply with \"Up and healthy!\"", welfare: { slot: SLOT, deadline: SLOT + HOUR } });
  expect(byStatus.status).toBe(200);
  expect((await pinged(alpha)).wake).toBe(true);
});

test("an hour after the ping each agent's outcome is told apart, Can gets the exceptions, and the endpoint gives Ali a redacted summary", async () => {
  const on = await world();
  const ok = await agent(on, "ok");
  const chatty = await agent(on, "chatty");
  const limited = await agent(on, "limited");
  const throttled = await agent(on, "throttled");
  const busy = await agent(on, "busy");
  const stuck = await agent(on, "stuck", { acks: false });
  const away = await agent(on, "away");
  await leave(on, away);

  at(SLOT + MIN);
  await on.welfare.tick();
  await reply(on, ok, (await pinged(ok)).message.seq, "  Up and healthy!  ");
  await reply(on, chatty, (await pinged(chatty)).message.seq, "Up, but my tests fail");
  await reply(on, limited, (await pinged(limited)).message.seq, "Error: You've hit your usage limit for claude-opus-4-5. Resets in 2 hours.");
  await reply(on, throttled, (await pinged(throttled)).message.seq, "HTTP 429 Too Many Requests");
  await pinged(busy);
  await pinged(stuck);
  expect((await latest(on)).body).toMatchObject({ slot: SLOT, state: "waiting", agents: expect.arrayContaining([expect.objectContaining({ id: busy.id, outcome: "pending" })]) });

  at(SLOT + 62 * MIN);
  await on.welfare.tick();
  const sent = await reports(on);
  expect(sent.map((m) => m.text)).toEqual([
    [
      "status> Welfare check of 5 Jan, 02:00 (Istanbul time), 7 agents checked:",
      `- @${away.id}: not delivered: offline the whole hour (last seen 5 Jan, 01:50)`,
      `- @${busy.id}: no reply within the hour (its harness took the ping at 5 Jan, 02:01)`,
      `- @${chatty.id}: replied otherwise: “Up, but my tests fail”`,
      `- @${limited.id}: provider limit: “Error: You've hit your usage limit for claude-opus-4-5. Resets in 2 hours.”`,
      `- @${stuck.id}: connected, but its harness never took the ping (no delivery receipt)`,
      `- @${throttled.id}: replied otherwise, naming a limit unclearly (not counted as a provider limit): “HTTP 429 Too Many Requests”`,
    ].join("\n"),
  ]);
  expect(sent[0]?.wake).toEqual([]);

  // Ali's view: outcomes, times and kinds; nothing an agent wrote.
  const summary: WelfareSummary = {
    slot: SLOT,
    state: "done",
    sentAt: SLOT + MIN,
    deadline: SLOT + 61 * MIN,
    agents: [
      { id: away.id, outcome: "offline", deliveredAt: null, repliedAt: null, replyKind: null },
      { id: busy.id, outcome: "no-reply", deliveredAt: SLOT + MIN, repliedAt: null, replyKind: null },
      { id: chatty.id, outcome: "other", deliveredAt: SLOT + MIN, repliedAt: SLOT + MIN, replyKind: "other" },
      { id: limited.id, outcome: "quota", deliveredAt: SLOT + MIN, repliedAt: SLOT + MIN, replyKind: "other", model: "claude-opus-4-5", resetAt: SLOT + MIN + 2 * HOUR },
      { id: ok.id, outcome: "ok", deliveredAt: SLOT + MIN, repliedAt: SLOT + MIN, replyKind: "exact" },
      { id: stuck.id, outcome: "no-receipt", deliveredAt: null, repliedAt: null, replyKind: null },
      { id: throttled.id, outcome: "other", deliveredAt: SLOT + MIN, repliedAt: SLOT + MIN, replyKind: "other" },
    ],
  };
  const res = await latest(on);
  expect(res).toEqual({ status: 200, body: summary });
  for (const words of ["tests fail", "usage limit", "429", "healthy"]) expect(JSON.stringify(res.body)).not.toContain(words);
  expect(await latest(on, `?slot=${SLOT}`)).toEqual({ status: 200, body: summary });
  expect(await latest(on, "?slot=2027-01-05T02:00:00%2B03:00")).toEqual({ status: 200, body: summary });
  expect((await latest(on, `?slot=${SLOT - 8 * HOUR}`)).status).toBe(404);
  expect((await latest(on, "", null)).status).toBe(401);
  expect((await latest(on, "", "not-an-approved-token")).status).toBe(401);
});

test("system, test and excluded agents get no ping, one not seen for 7 days is told as retired? once, and all answering exactly sends no report", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");
  const tester = await agent(on, "tester", { harness: "test" });
  const gamma = await agent(on, "gamma");
  const old = await agent(on, "old");
  await leave(on, old);
  const hub = new Database(on.bus.dbPath);
  hub.query("UPDATE participants SET last_seen_at = ?2 WHERE id = ?1").run(old.id, SLOT - 8 * DAY);
  hub.close();
  const cli = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "run", path.join(import.meta.dir, "../packages/cli/src/bin.ts"), "welfare", ...args, "--data-dir", on.dataDir], { stdout: "pipe", stderr: "pipe" });
  expect(cli("exclude", `@${gamma.id}`).stdout.toString()).toBe(`@${gamma.id} gets no welfare pings from the next slot on.\n`);
  expect(cli("list").stdout.toString()).toBe(`@${gamma.id}\n`);
  expect(cli("exclude", "nobody").stderr.toString()).toContain("No agent @nobody");

  at(SLOT + MIN);
  await on.welfare.tick();
  await reply(on, alpha, (await pinged(alpha)).message.seq, "Up and healthy!");
  expect(on.welfare.summary()?.agents.map((a) => [a.id, a.outcome])).toEqual([
    [alpha.id, "pending"],
    [old.id, "retired"],
  ]);
  at(SLOT + 62 * MIN);
  await on.welfare.tick();
  expect((await reports(on)).map((m) => m.text)).toEqual([
    [
      "status> Welfare check of 5 Jan, 02:00 (Istanbul time), 1 agents checked:",
      `- @${old.id}: retired? not seen since 28 Dec, 02:00, so not pinged (agent-hub welfare exclude ${old.id} stops this line)`,
    ].join("\n"),
  ]);
  expect(pings(tester)).toEqual([]);
  expect(pings(gamma)).toEqual([]);

  // gamma is back on the list; both answer exactly, and @old was told already: no report.
  expect(cli("include", gamma.id).stdout.toString()).toBe(`@${gamma.id} gets welfare pings again from the next slot on.\n`);
  at(SLOT + 8 * HOUR + MIN);
  await on.welfare.tick();
  await reply(on, alpha, (await pinged(alpha, 2)).message.seq, "Up and healthy!");
  await reply(on, gamma, (await pinged(gamma)).message.seq, "Up and healthy!");
  at(SLOT + 9 * HOUR + 2 * MIN);
  await on.welfare.tick();
  expect(on.welfare.summary()?.state).toBe("done");
  expect(await reports(on)).toHaveLength(1);
  expect(pings(tester)).toEqual([]);
});

test("a message in the ping's DM within the hour answers it, quoted or not, and is no Home update; a reply to the hourly ask stays one", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");
  const ask = (await (await send(on, { from: "status", to: `@${alpha.id}`, text: "Status update, please.", wake: [] })).json()) as PostMessageResponse;
  at(SLOT + MIN);
  await on.welfare.tick();
  const ping = await pinged(alpha);

  const update = await reply(on, alpha, ask.message.seq, "Shipped the parser.");
  expect(on.answers.get(update)).toBe(false);
  const plain = await reply(on, alpha, ping.message.conversationId, "Up and healthy!");
  expect(on.answers.get(plain)).toBe(true);
  at(SLOT + 62 * MIN);
  await on.welfare.tick();
  expect(on.welfare.summary()?.agents).toEqual([{ id: alpha.id, outcome: "ok", deliveredAt: SLOT + MIN, repliedAt: SLOT + MIN, replyKind: "exact" }]);
  expect(await reports(on)).toEqual([]);

  // After the hour, an unquoted message is the agent's own again (a Home update).
  expect(on.answers.get(await reply(on, alpha, ping.message.conversationId, "Up and healthy!"))).toBe(false);
});

test("a slot a stop left half sent is ended when the extension is back: the agent not pinged is unknown, the rest sorted, and Can told (#36101)", async () => {
  const on = await world();
  const ann = await agent(on, "ann");
  const bob = await agent(on, "bob");
  // The Hub takes ann's ping; bob's never reaches it, and the extension stops there.
  const stopping = on.restart(network(on, (body) => (body.to === `@${bob.id}` ? "unreachable" : undefined)));
  at(SLOT + MIN);
  await stopping.tick();
  await pinged(ann);
  expect(stopping.summary()?.state).toBe("pinging");

  // Started again eight hours later.
  at(SLOT + 8 * HOUR + MIN);
  const back = on.restart();
  await back.tick();
  expect(back.summary(SLOT)).toMatchObject({
    state: "done",
    agents: [
      { id: ann.id, outcome: "no-reply" },
      { id: bob.id, outcome: "unknown", deliveredAt: null },
    ],
  });
  expect((await reports(on)).map((m) => m.text)).toEqual([
    [
      "status> Welfare check of 5 Jan, 02:00 (Istanbul time), 2 agents checked:",
      `- @${ann.id}: no reply within the hour (its harness took the ping at 5 Jan, 02:01)`,
      `- @${bob.id}: unknown: not pinged: its ping could not be sent within the hour`,
    ].join("\n"),
  ]);
  // The slot it is back in goes on as usual.
  expect((await pinged(ann, 2)).wake).toBe(true);
});

test("pings sent slowly are held only for what is left of the hour, and none goes once it is over (#36101)", async () => {
  const on = await world();
  const ann = await agent(on, "ann");
  const bob = await agent(on, "bob");
  const cid = await agent(on, "cid");
  // Each ping takes the Hub 40 minutes to answer: ann's goes at 02:01, bob's at 02:41, and at 03:21 the hour is over.
  const slow = on.restart(network(on, (body) => (body.welfare ? "slow" : undefined)));
  at(SLOT + MIN);
  await slow.tick();
  expect((await pinged(ann)).message.expiresAt).toBe(SLOT + 61 * MIN);
  expect((await pinged(bob)).message.expiresAt).toBe(SLOT + 61 * MIN);
  expect(slow.summary(SLOT)?.agents.find((a) => a.id === cid.id)).toEqual({ id: cid.id, outcome: "unknown", deliveredAt: null, repliedAt: null, replyKind: null });
  expect(pings(cid)).toEqual([]);
});

test("the Hub refuses a welfare ping after its hour and never holds one past it (#36101)", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");
  const late = await send(on, { from: "status", to: `@${alpha.id}`, text: "Welfare ping", welfare: { slot: SLOT - 8 * HOUR, deadline: Date.now() - 1 } });
  expect(late.status).toBe(409);
  expect(await late.text()).toContain("This welfare ping's hour is over. Nothing was sent.");
  const long = await send(on, { from: "status", to: `@${alpha.id}`, text: "Welfare ping", welfare: { slot: SLOT, deadline: Date.now() + 10 * MIN }, holdHours: 24 });
  expect(long.status).toBe(200);
  expect(((await long.json()) as PostMessageResponse).message.expiresAt).toBe(Date.now() + 10 * MIN);
});

test("Can's report of a slot goes once, also when the Hub's answer to it was lost before the extension noted it (#36101)", async () => {
  const on = await world();
  const alpha = await agent(on, "alpha");
  const lossy = on.restart(network(on, (body) => (body.welfare?.report ? "answer lost" : undefined)));
  at(SLOT + MIN);
  await lossy.tick();
  await pinged(alpha);
  // The hour is over: the Hub writes the report, and the extension hears it failed.
  at(SLOT + 62 * MIN);
  await lossy.tick();
  expect(lossy.summary()?.state).toBe("waiting");
  expect(await reports(on)).toHaveLength(1);

  // Started again, it sends the same report, and the Hub answers with the one it wrote.
  const back = on.restart();
  await back.tick();
  expect(back.summary()?.state).toBe("done");
  expect(await reports(on)).toHaveLength(1);
});
