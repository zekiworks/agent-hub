// "While you were away…" (Ümit #33323, i9): back after a time away from Agent Hub, a person is told what happened
// meanwhile, counted from what was recorded: tasks done, bugs filed, fixed and verified, approvals waiting for them, and
// agents blocked (a task turned down, a tool's request nobody answered in time), each with its message, and messages
// waiting for their answer. Only in conversations they read and take part in, or that name them. The real Hub and the
// real Tasks service; a stand-in decision model says which messages need her. Away is a span of the Hub's real clock
// (the time between a person's pages, as their frames reach it), so these tests wait 2.5 s once.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BoxNeedsBody, Message, NeedsResponse, PermissionRequestCreated, PostMessageResponse, SummaryResponse } from "@agent-bus/protocol";
import { BusConnection } from "../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `summary-${crypto.randomUUID()}`;
const AWAY_MS = 2500;
const FOLDER = "/work/coder";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let alpha: { id: string; connection: BusConnection };
let beta: { id: string; connection: BusConnection };
let coder: { id: string; connection: BusConnection };
let ops: string;
let needsBox: Bun.Server<undefined>;
/** The Tasks service, through a door that can hold its record of steps (POST /queries/history) until let go. */
let proxy: Bun.Server<undefined>;
let historyHold: { release: Promise<void>; reached: () => void } | undefined;
/** From the first test, for those after it. */
let cart: Message;
let filed: Message;
let typo: Message;

async function agent(options: { name: string } | { path: string }): Promise<{ id: string; connection: BusConnection }> {
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "codex", ...options, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  return { id: await joined.promise, connection };
}

/** A request as a signed-in person (POST with `body`): its status and parsed answer. */
async function as<T>(human: string, route: string, body?: Record<string, unknown>): Promise<{ status: number; body: T }> {
  const res = await fetch(`${hub.url}${route}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...hub.as(human) },
    ...(body ? { body: JSON.stringify({ from: human, ...body }) } : {}),
  });
  return { status: res.status, body: (await res.json()) as T };
}

const post = async (human: string, body: Record<string, unknown>): Promise<Message> => (await as<PostMessageResponse>(human, "/api/messages", body)).body.message;

/** Waits until `ready` holds (polled), for at most 5 s. */
async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("never happened");
    await Bun.sleep(50);
  }
}

/** A page of `human`'s coming to the front, as the website's socket says it (ui/socket.ts); its frames are kept. */
async function inFront(human: string): Promise<{ ws: WebSocket; frames: Array<{ type: string }> }> {
  const ws = new WebSocket(`${hub.url.replace(/^http/, "ws")}/ws/viewer`, { headers: hub.as(human) } as never);
  const frames: Array<{ type: string }> = [];
  ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
  const open = Promise.withResolvers<unknown>();
  ws.onopen = open.resolve;
  ws.onerror = open.reject;
  await open.promise;
  ws.send(JSON.stringify({ type: "visible", visible: true }));
  return { ws, frames };
}

/** The page goes to the background and closes: the person is away from about now on. */
function leave(page: { ws: WebSocket }): number {
  page.ws.send(JSON.stringify({ type: "visible", visible: false }));
  page.ws.close();
  return Date.now();
}

const summaryOf = async (human: string): Promise<SummaryResponse> => (await as<SummaryResponse>(human, "/api/summary")).body;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "summary-"));
  taskExt = await startTaskExtension(dataDir);
  proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      if (url.pathname === "/queries/history" && historyHold) {
        historyHold.reached();
        await historyHold.release;
      }
      return fetch(`${taskExt.url.replace(/\/$/, "")}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
    },
  });
  // "Waiting for your answer" (Ümit #14881), for maya: a model that says only a question about the region needs her.
  needsBox = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as BoxNeedsBody;
      const needs = body.message.text.includes("region");
      return Response.json({ verdicts: { d1: { needs, p: needs ? 0.9 : 0.1 } } });
    },
  });
  writeFileSync(path.join(dataDir, "attention-people.txt"), "maya\n");
  hub = startHub({
    humans: ["maya", "uma"],
    dataDir,
    taskExtension: `http://127.0.0.1:${proxy.port}`,
    boxes: { needs: { url: `http://127.0.0.1:${needsBox.port}`, role: "needs" } },
    summaryAwayMs: AWAY_MS,
  });
  hub.approveAgent(TOKEN);
  [alpha, beta, coder] = [await agent({ name: "alpha" }), await agent({ name: "beta" }), await agent({ path: FOLDER })];
  ops = (await as<PostMessageResponse>("maya", "/api/messages", { to: "@@ops", text: "ops" })).body.conversation.id;
  for (const member of [alpha, beta, coder]) await member.connection.write({ to: "@@ops" }, "here", { wake: [] });
}, 30_000);

afterAll(async () => {
  for (const member of [alpha, beta, coder]) member?.connection.close();
  await hub?.stop();
  await taskExt?.stop();
  proxy?.stop(true);
  needsBox?.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

test("back after a time away, a person gets each thing that happened meanwhile once, with its message, and only where they take part or are named", async () => {
  const give = (to: string, text: string, type: "task" | "bug" = "task", extra: Record<string, unknown> = {}): Promise<Message> =>
    post("maya", { conversationId: ops, text, task: { type, assignees: [to], ...extra } });
  // Given before she leaves; what happens to them while she is away is what counts.
  const ship = await give(alpha.id, "Ship the build");
  // Given to two agents: both turn it down, two agents blocked (Codex #34963).
  const keys = await post("maya", { conversationId: ops, text: "Rotate the keys", task: { type: "task", assignees: [beta.id, alpha.id] } });
  cart = await give(alpha.id, "Cart total off by a cent", "bug", { verifier: beta.id });
  const flaky = await give(alpha.id, "Login flaky on Safari", "bug");
  // Elsewhere: a task between two agents (she may read it, takes no part), and one in uma's DM (she may not read it).
  const between = (await alpha.connection.write({ to: `@${beta.id}` }, "Tidy the logs", { wake: [], task: { type: "task", assignees: [beta.id] } })).message;
  const umas = await post("uma", { to: `@${alpha.id}`, text: "Water the plants", task: { type: "task", assignees: [alpha.id] } });

  // Waiting for her answer from before she left: in her Inbox, not in what happened while she was away (Ümit #36888).
  const earlier = (await alpha.connection.write({ to: "@@ops" }, "@maya Which region do the old logs go to?", { wake: [] })).message;
  await until(async () => (await as<NeedsResponse>("maya", "/api/needs")).body.items.some((item) => item.message.seq === earlier.seq));

  const left = leave(await inFront("maya"));
  await alpha.connection.taskAction(ship.seq, "done");
  await beta.connection.taskAction(keys.seq, "reject", "needs the staging password");
  await alpha.connection.taskAction(keys.seq, "reject", "not mine");
  await alpha.connection.taskAction(cart.seq, "done");
  await beta.connection.taskAction(cart.seq, "verify");
  // Fixed, then reopened while she was away: not fixed.
  await alpha.connection.taskAction(flaky.seq, "done");
  await alpha.connection.taskAction(flaky.seq, "reopen", "still flaky");
  filed = (await alpha.connection.write({ to: "@@ops" }, "Search returns nothing for accents", { wake: [], task: { type: "bug" } })).message;
  typo = (await alpha.connection.write({ to: "@@ops" }, "Typo on the pricing page", { wake: [], task: { type: "bug" } })).message;
  const deploy = (await alpha.connection.write({ to: "@@ops" }, "@maya May I deploy?", { wake: [], task: { type: "approval" } })).message;
  const region = (await alpha.connection.write({ to: "@@ops" }, "@maya Which region should the backups go to?", { wake: [] })).message;
  await until(async () => (await as<NeedsResponse>("maya", "/api/needs")).body.items.some((item) => item.message.seq === region.seq));
  await beta.connection.taskAction(between.seq, "done");
  await alpha.connection.taskAction(umas.seq, "done");
  // A tool's request to her that nobody answered in time (its shortest wait, 1 s).
  const asked = await fetch(`${hub.url}/api/permissions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ path: FOLDER, to: "maya", tool: "Bash", command: "make deploy", cwd: FOLDER, session: "s-1", harness: "codex", waitMs: 1000 }),
  });
  expect(asked.status).toBe(200);
  const request = (await asked.json()) as PermissionRequestCreated;
  await until(async () => {
    const status = await fetch(`${hub.url}/api/permissions/${request.id}/status`, { headers: { "X-Agent-Token": TOKEN } });
    return ((await status.json()) as { state: string }).state === "expired";
  });

  // The rest of her time away, on the Hub's clock (a little more: her leaving reached it a moment after `left`).
  await Bun.sleep(Math.max(0, left + AWAY_MS + 300 - Date.now()));
  const back = await inFront("maya");
  await until(async () => (await summaryOf("maya")).away !== undefined);
  // Her page is told too: a phone resumed in the morning shows it without a reload.
  await until(() => back.frames.some((frame) => frame.type === "summary"));
  back.ws.close();

  const summary = await summaryOf("maya");
  expect(summary.away?.dismissed).toBe(false);
  expect(summary.away!.to - summary.away!.from).toBeGreaterThanOrEqual(AWAY_MS);
  const of = (kind: string) => summary.sections.find((section) => section.kind === kind);
  // What needs her first (Ümit #36842), then what agents could not do, then what happened.
  expect(summary.sections.map((section) => section.kind)).toEqual(["approvals", "needs", "blocked", "done", "bugs", "fixed", "verified"]);
  expect(of("done")).toMatchObject({ count: 1, items: [{ seq: ship.seq, conversationId: ops, title: "Ship the build", by: alpha.id }] });
  expect(of("bugs")?.items.map((item) => item.seq)).toEqual([typo.seq, filed.seq]);
  expect(of("fixed")?.items).toMatchObject([{ seq: cart.seq, by: alpha.id }]);
  expect(of("verified")?.items).toMatchObject([{ seq: cart.seq, by: beta.id }]);
  expect(of("approvals")?.items.map((item) => item.seq)).toEqual([deploy.seq]);
  expect(of("blocked")?.agents).toBe(3);
  expect(of("blocked")?.items[0]).toMatchObject({ seq: request.seq, by: coder.id, why: "expired" });
  expect(of("blocked")?.items.slice(1).sort((a, b) => a.by.localeCompare(b.by))).toMatchObject([
    { seq: keys.seq, by: alpha.id, why: "rejected", reason: "not mine" },
    { seq: keys.seq, by: beta.id, why: "rejected", reason: "needs the staging password" },
  ]);
  // A tool's request shows that it was asked, never what: neither its command nor where it would run.
  expect(JSON.stringify(summary)).not.toContain("make deploy");
  expect(JSON.stringify(summary)).not.toContain(FOLDER);
  expect(of("needs")).toMatchObject({ count: 1, items: [{ seq: region.seq, by: alpha.id }] });
  for (const item of summary.sections.flatMap((section) => section.items)) {
    if (item.seq !== deploy.seq) expect(item.at).toBeGreaterThanOrEqual(summary.away!.from);
    expect([between.seq, umas.seq]).not.toContain(item.seq);
  }
}, 30_000);

test("an approval she decides stays in the summary with what she decided, and counts as waiting no more (Ümit #51031)", async () => {
  const approvals = async () => (await summaryOf("maya")).sections.find((section) => section.kind === "approvals");
  const [deploy] = (await approvals())!.items;
  const second = (await alpha.connection.write({ to: "@@ops" }, "@maya May I restart it?", { wake: [], task: { type: "approval" } })).message;
  expect((await as("maya", `/api/tasks/${deploy!.seq}/reject`, { reason: "not today" })).status).toBe(200);
  const after = await approvals();
  expect(after).toMatchObject({ count: 1, attended: 1, items: [{ seq: second.seq }, { seq: deploy!.seq, by: alpha.id, attended: "denied" }] });
  expect(after!.items[0]!.attended).toBeUndefined();
  expect((await as("maya", `/api/tasks/${second.seq}/done`, {})).status).toBe(200);
  expect(await approvals()).toMatchObject({ count: 0, attended: 2, items: [{ seq: second.seq, attended: "approved" }, { seq: deploy!.seq, attended: "denied" }] });
  // More that wait than are listed push none of them out (Codex #51057).
  for (let n = 1; n <= 21; n++) await alpha.connection.write({ to: "@@ops" }, `@maya May I go on with part ${n}?`, { wake: [], task: { type: "approval" } });
  const many = (await approvals())!;
  expect([many.count, many.attended, many.items.length]).toEqual([21, 2, 22]);
  expect(many.items.slice(20).map((item) => item.seq)).toEqual([second.seq, deploy!.seq]);
});

test("a bug renamed or deleted while the Hub waits for the Tasks service's record shows as it is now", async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  historyHold = { release: release.promise, reached: reached.resolve };
  const asked = summaryOf("maya");
  await reached.promise;
  // Meanwhile maya renames one and its writer deletes the other (Codex #34963: they kept the title they had before the
  // wait, and the deleted one stayed).
  expect((await as("maya", `/api/messages/${filed.seq}/title`, { title: "Search ignores accents" })).status).toBe(200);
  const deleted = await fetch(`${hub.url}/api/messages/${typo.seq}/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: alpha.id }),
  });
  expect(deleted.status).toBe(200);
  historyHold = undefined;
  release.resolve();
  const bugs = (await asked).sections.find((section) => section.kind === "bugs");
  expect(bugs).toMatchObject({ count: 1, items: [{ seq: filed.seq, title: "Search ignores accents" }] });
});

test("a time away with more steps than one page of the Tasks service's record still counts each bug fixed", async () => {
  const { away } = await summaryOf("maya");
  // Five thousand steps on other tasks at the very end of her time away, written straight into the service's record
  // (making them one by one would take minutes): the newest steps then fill what one capped answer held, and the fix
  // comes on a later page (Codex #34963).
  const record = new Database(path.join(dataDir, "task-ext", "tasks.sqlite"));
  const insert = record.query("INSERT INTO task_history (seq, actor, action, note, at) VALUES (?1, 'beta', 'progress', NULL, ?2)");
  record.transaction(() => {
    for (let i = 0; i < 5000; i++) insert.run(900_000 + i, away!.to);
  })();
  record.close();
  const summary = await summaryOf("maya");
  expect(summary.sections.find((section) => section.kind === "fixed")?.items).toMatchObject([{ seq: cart.seq, by: alpha.id }]);
  expect(summary.sections.find((section) => section.kind === "verified")?.items).toMatchObject([{ seq: cart.seq, by: beta.id }]);
});

test("dismissed on one device, the summary is gone on her other pages too; a stale or future dismiss changes nothing", async () => {
  const before = await summaryOf("maya");
  expect(before.away?.dismissed).toBe(false);
  const other = await inFront("maya");
  expect((await as("maya", "/api/summary/dismiss", { to: before.away!.to - 1 })).status).toBe(200);
  // One for a time away yet to come would hide that one before it was seen.
  expect((await as("maya", "/api/summary/dismiss", { to: before.away!.to + 86_400_000 })).status).toBe(200);
  expect((await summaryOf("maya")).away?.dismissed).toBe(false);
  expect((await as("maya", "/api/summary/dismiss", { to: before.away!.to })).status).toBe(200);
  const after = await summaryOf("maya");
  expect(after.away).toEqual({ ...before.away!, dismissed: true });
  // Still there for Tools → While you were away…
  expect(after.sections).toEqual(before.sections);
  await until(() => other.frames.some((frame) => frame.type === "summary"));
  other.ws.close();
});

test("back sooner than the time away, nothing is recorded; agents have no summary", async () => {
  leave(await inFront("uma"));
  const back = await inFront("uma");
  // No frame answers a page coming to the front unless it ends a time away: a moment for this one to arrive.
  await Bun.sleep(200);
  expect(back.frames.some((frame) => frame.type === "summary")).toBe(false);
  expect(await summaryOf("uma")).toEqual({ sections: [] });
  back.ws.close();
  const agentAsks = await fetch(`${hub.url}/api/summary`, { headers: { "X-Agent-Token": TOKEN } });
  expect(agentAsks.status).toBe(403);
});
