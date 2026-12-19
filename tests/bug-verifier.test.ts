// A bug's verifier (Can #34365): named when it is filed (or later), woken when the bug is fixed, by hand, in bulk or by
// a commit's FIXES= line, once per fix; it alone marks the fix verified, a state of its own, or reopens the bug, and a
// reopened bug fixed again wakes it again. Won't fix wakes it not, and bugs without one work as before (Codex #34370).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugCommitRequest, BulkBugsResponse, Message } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool, formatDelivery } from "../packages/client/src/tool";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `verifier-${crypto.randomUUID()}`;
const FOLDER = "/work/fixer";

interface Agent {
  id: string;
  connection: BusConnection;
  received: Delivery[];
}

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let fixer: Agent;
let checker: Agent;
let other: Agent;
let shop: string;

async function agent(options: { name: string } | { path: string }): Promise<Agent> {
  const received: Delivery[] = [];
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub.url,
    host: "test-host",
    harness: "omp",
    ...options,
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
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-verifier-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  hub.approveAgent(TOKEN);
  [fixer, checker, other] = [await agent({ path: FOLDER }), await agent({ name: "checker" }), await agent({ name: "other" })];
  shop = (await as("carol", "/api/messages", { to: "@@shop", text: "the shop" })).body.conversation.id;
  for (const member of [fixer, checker, other]) await member.connection.write({ to: "@@shop" }, "here", { wake: [] });
  await as("carol", "/api/messages", { conversationId: shop, text: "uma too", wake: [] });
  await as("uma", "/api/messages", { conversationId: shop, text: "hi", wake: [] });
}, 30_000);

afterAll(async () => {
  for (const member of [fixer, checker, other]) member?.connection.close();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A bug carol files in @@shop for the fixer, `verifier` checking it. */
async function bug(text: string, verifier?: string): Promise<Message> {
  const filed = await as("carol", "/api/messages", { conversationId: shop, text, task: { type: "bug", assignees: [fixer.id], ...(verifier ? { verifier } : {}) } });
  expect(filed.status).toBe(200);
  return filed.body.message as Message;
}

/** The notices about bug `seq` that woke `who`, and settles a moment first so late ones are counted too. */
async function wakesAbout(who: Agent, seq: number, words: string): Promise<number> {
  await Bun.sleep(300);
  return who.received.filter((d) => d.wake && d.message.quote?.seq === seq && d.message.text.includes(words)).length;
}

const status = async (seq: number) => (await fixer.connection.message(seq)).message.task?.bug?.status;

test("named when filed; woken once when it is fixed; it alone marks it verified; a reopened bug fixed again wakes it again", async () => {
  const filed = await bug("Cart total off by a cent", checker.id);
  expect(filed.task?.bug?.verifier).toBe(checker.id);
  expect(filed.ext?.task?.label).toContain(`verifier @${checker.id}`);

  await fixer.connection.taskAction(filed.seq, "done");
  expect(await status(filed.seq)).toBe("fixed");
  expect(await wakesAbout(checker, filed.seq, `Fixed by @${fixer.id}`)).toBe(1);
  const told = checker.received.find((d) => d.message.quote?.seq === filed.seq && d.message.text.includes("Fixed by"))!;
  expect(told.message.text).toContain(`@${checker.id}: check the fix, then mark it Verified`);
  // Another agent of the room is not woken by it.
  expect(await wakesAbout(other, filed.seq, "Fixed by")).toBe(0);

  // Nobody else marks it verified: not a person of the room, not its fixer, not another agent.
  expect((await as("carol", `/api/tasks/${filed.seq}/verify`, {})).status).toBe(403);
  await expect(fixer.connection.taskAction(filed.seq, "verify")).rejects.toThrow(/403|may not verify/);
  await expect(other.connection.taskAction(filed.seq, "verify")).rejects.toThrow(/403|may not verify/);
  expect(await status(filed.seq)).toBe("fixed");

  // The verifier, with the message-bus tool.
  const verified = await new BusTool(checker.connection).run({ op: "verify", message_id: filed.seq }, dataDir);
  expect(verified).toContain(`#${filed.seq} verified`);
  expect(await status(filed.seq)).toBe("verified");
  await expect(checker.connection.taskAction(filed.seq, "verify")).rejects.toThrow(/may not verify/);

  // Reopened, fixed again: woken again, once.
  expect((await as("uma", `/api/tasks/${filed.seq}/reopen`, { reason: "still off on the receipt" })).status).toBe(200);
  await fixer.connection.taskAction(filed.seq, "done");
  expect(await wakesAbout(checker, filed.seq, `Fixed by @${fixer.id}`)).toBe(2);

  // Its verifier reopens it, as an agent that neither filed it nor works on it.
  const reopened = await new BusTool(checker.connection).run({ op: "reopen", message_id: filed.seq, reason: "the receipt still rounds down" }, dataDir);
  expect(reopened).toContain(`#${filed.seq} reopened`);
  expect(await status(filed.seq)).toBe("open");

  // Won't fix: nothing to check.
  expect((await as("carol", `/api/tasks/${filed.seq}/wontfix`, { reason: "wai" })).status).toBe(200);
  expect(await wakesAbout(checker, filed.seq, "Won't fix")).toBe(0);
}, 30_000);

test("the notice that wakes the verifier tells it how to verify or reopen", async () => {
  const filed = await bug("Logo blurry", checker.id);
  await fixer.connection.taskAction(filed.seq, "done");
  expect(await wakesAbout(checker, filed.seq, "Fixed by")).toBe(1);
  const woke = checker.received.find((d) => d.wake && d.message.quote?.seq === filed.seq && d.message.text.includes("Fixed by"))!;
  expect(formatDelivery(woke, [], checker.id)).toContain(`message-bus op=verify with message_id ${filed.seq}`);
  expect(woke.message.text).toContain("op=reopen with a reason");
});

test("an agent never changes who verifies, before or after Fixed; people do, until it is verified; who verified it stays", async () => {
  const filed = await bug("Price label clipped", checker.id);
  // Its fixer (assignee) may not name itself, nor clear the verifier.
  await expect(fixer.connection.extensionAction("task", filed.seq, "verifier", { to: fixer.id })).rejects.toThrow(/may not verifier|403|Only a person/);
  await expect(fixer.connection.extensionAction("task", filed.seq, "verifier", { to: "" })).rejects.toThrow(/may not verifier|403|Only a person/);
  await fixer.connection.taskAction(filed.seq, "done");
  await expect(fixer.connection.extensionAction("task", filed.seq, "verifier", { to: fixer.id })).rejects.toThrow(/may not verifier|403|Only a person/);
  await expect(fixer.connection.taskAction(filed.seq, "verify")).rejects.toThrow(/may not verify/);
  expect((await fixer.connection.message(filed.seq)).message.task?.bug?.verifier).toBe(checker.id);

  await checker.connection.taskAction(filed.seq, "verify");
  const verified = (await fixer.connection.message(filed.seq)).message;
  expect(verified.task?.bug).toMatchObject({ status: "verified", verifier: checker.id, verifiedBy: checker.id });
  expect(verified.ext?.task?.label).toContain(`verified by @${checker.id}`);
  // Verified: its verifier stays as it was.
  expect((await as("carol", `/api/tasks/${filed.seq}/verifier`, { to: "uma" })).status).toBe(403);
  // Reassigned while verified: the new assignee's part is done, not rejected.
  expect((await as("carol", `/api/tasks/${filed.seq}/assign`, { to: other.id })).status).toBe(200);
  expect((await fixer.connection.message(filed.seq)).message.task?.assignees).toMatchObject([{ id: other.id, state: "done" }]);
  // Reopened, a person may change it again.
  expect((await as("carol", `/api/tasks/${filed.seq}/reopen`, {})).status).toBe(200);
  expect((await fixer.connection.message(filed.seq)).message.task?.bug?.verifiedBy).toBeUndefined();
  expect((await as("carol", `/api/tasks/${filed.seq}/verifier`, { to: "uma" })).status).toBe(200);
});

test("the verifier fixing it itself is still woken to check, once; a verifier set on a fixed bug is woken; cleared, nobody", async () => {
  const own = await as("carol", "/api/messages", { conversationId: shop, text: "Coupon rounding", task: { type: "bug", assignees: [checker.id], verifier: checker.id } });
  const seq = (own.body.message as Message).seq;
  await checker.connection.taskAction(seq, "done");
  expect(await wakesAbout(checker, seq, `Fixed by @${checker.id}`)).toBe(1);

  const later = await bug("Search box too small");
  await fixer.connection.taskAction(later.seq, "done");
  expect(await wakesAbout(checker, later.seq, "Fixed by")).toBe(0);
  expect((await as("carol", `/api/tasks/${later.seq}/verifier`, { to: checker.id })).status).toBe(200);
  expect(await wakesAbout(checker, later.seq, `Verifier @${checker.id}`)).toBe(1);
  expect((await as("carol", `/api/tasks/${later.seq}/verifier`, { to: "" })).status).toBe(200);
  expect((await fixer.connection.message(later.seq)).message.task?.bug?.verifier).toBeUndefined();
  // Only members: refused, nothing changed.
  expect((await as("carol", `/api/tasks/${later.seq}/verifier`, { to: "nobody-here" })).status).toBe(400);
  expect((await as("carol", "/api/messages", { conversationId: shop, text: "x", task: { type: "bug", verifier: "nobody-here" } })).status).toBe(400);
});

test("a bulk Fixed wakes each bug's verifier, and its reporter no more than before", async () => {
  const one = await bug("Bulk one", checker.id);
  const two = await bug("Bulk two");
  const done = await as("carol", "/api/bugs/bulk", { seqs: [one.seq, two.seq], action: "fixed" });
  expect((done.body as BulkBugsResponse).results.every((r) => r.ok)).toBe(true);
  expect(await wakesAbout(checker, one.seq, "Fixed by @carol")).toBe(1);
  expect(await wakesAbout(checker, two.seq, "Fixed by @carol")).toBe(0);
});

test("a commit's FIXES= wakes the verifier once, and the same commit reported again does not wake it again", async () => {
  const filed = await bug("Checkout button misaligned", checker.id);
  const sha = "d".repeat(40);
  const report = async () => {
    const request: BugCommitRequest = { sha, subject: "Align it", body: "", files: ["M a.ts"], repo: "acme/shop", path: FOLDER, fixes: true };
    const res = await fetch(`${hub.url}/api/bugs/${filed.seq}/commits`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request) });
    return (await res.json()) as { posted?: boolean; closed?: boolean };
  };
  expect(await report()).toEqual({ posted: true, closed: true });
  expect(await wakesAbout(checker, filed.seq, `Fixed by @${fixer.id}`)).toBe(1);
  expect(await report()).toEqual({ posted: false, closed: false });
  expect(await wakesAbout(checker, filed.seq, "Fixed by")).toBe(1);
});

test("a bug without a verifier is fixed and closed as before, waking its reporter's agents only", async () => {
  const filed = (await other.connection.write({ to: "@@shop" }, "Footer overlaps", { wake: [], task: { type: "bug", assignees: [fixer.id] } })).message;
  await fixer.connection.taskAction(filed.seq, "done");
  expect(await status(filed.seq)).toBe("fixed");
  expect(await wakesAbout(other, filed.seq, `Fixed by @${fixer.id}`)).toBe(1);
  expect(await wakesAbout(checker, filed.seq, "Fixed by")).toBe(0);
  const notice = other.received.find((d) => d.message.quote?.seq === filed.seq && d.message.text.includes("Fixed by"))!;
  expect(notice.message.text).toBe(`task> ✓ Fixed by @${fixer.id}.`);
});

/** A Hub and Tasks service on `dir`, Tasks reached through a relay that can hold its annotation snapshot. */
async function upgraded(dir: string) {
  const ext = await startTaskExtension(dir);
  let release: () => void = () => {};
  let holding = false;
  const held = new Promise<void>((resolve) => (release = resolve));
  const asked = Promise.withResolvers<void>();
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" ? undefined : await req.arrayBuffer();
      const answer = await fetch(`${ext.url.replace(/\/$/, "")}${url.pathname}`, { method: req.method, headers: req.headers, body });
      if (url.pathname === "/queries/annotations" && holding) {
        const text = await answer.text();
        asked.resolve();
        await held;
        return new Response(text, { status: answer.status, headers: { "Content-Type": "application/json" } });
      }
      return answer;
    },
  });
  return {
    ext,
    relay,
    hold: () => (holding = true),
    asked: asked.promise,
    release,
    hub: (h: { humans: string[] }) => startHub({ ...h, dataDir: dir, taskExtension: `http://127.0.0.1:${relay.port}` }),
  };
}

/** Takes `verifier` out of who may do what on bugs `seqs`, in the Hub's database (and in Tasks' unless `hubOnly`). */
async function asBeforeVerifiers(dir: string, seqs: number[], hubOnly = false): Promise<void> {
  const { Database } = await import("bun:sqlite");
  const strip = (json: string): string => {
    const annotation = JSON.parse(json) as { allowed: Record<string, string[]> };
    for (const key of Object.keys(annotation.allowed)) annotation.allowed[key] = annotation.allowed[key]!.filter((a) => a !== "verifier");
    return JSON.stringify(annotation);
  };
  const hubDb = new Database(path.join(dir, "message-bus.sqlite"));
  for (const seq of seqs) {
    const row = hubDb.query<{ a: string }, [number]>("SELECT json_extract(ext_json, '$.task') AS a FROM messages WHERE seq = ?1").get(seq)!;
    hubDb.query("UPDATE messages SET ext_json = json_set(ext_json, '$.task', json(?1)) WHERE seq = ?2").run(strip(row.a), seq);
  }
  hubDb.close();
  if (hubOnly) return;
  const tasksDb = new Database(path.join(dir, "task-ext", "tasks.sqlite"));
  for (const seq of seqs) {
    const row = tasksDb.query<{ a: string }, [number]>("SELECT annotation_json AS a FROM tasks WHERE seq = ?1").get(seq)!;
    tasksDb.query("UPDATE tasks SET annotation_json = ?1 WHERE seq = ?2").run(strip(row.a), seq);
  }
  tasksDb.close();
}

const caller = (hub: TestHub) => (route: string, body: Record<string, unknown>) =>
  fetch(`${hub.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol", ...body }) });

/** Retries until the Hub's start has taken the annotations (or 5 s). */
async function settles(attempt: () => Promise<number>): Promise<number> {
  let status = 0;
  for (let i = 0; i < 50 && status !== 200; i++) {
    status = await attempt();
    if (status !== 200) await Bun.sleep(100);
  }
  return status;
}

test("bugs filed before verifiers existed can be given one at once after the upgrade: open, fixed, and with a new Tasks database", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bug-verifier-old-"));
  let ext = await startTaskExtension(dir);
  let hub = startHub({ humans: ["carol"], dataDir: dir, taskExtension: ext.url });
  try {
    let call = caller(hub);
    const room = ((await (await call("/api/messages", { to: "@@old", text: "old room" })).json()) as { conversation: { id: string } }).conversation.id;
    const file = async (text: string) => ((await (await call("/api/messages", { conversationId: room, text, task: { type: "bug" } })).json()) as { message: Message }).message.seq;
    const open = await file("Filed before the upgrade");
    const fixed = await file("Fixed before the upgrade");
    expect((await call(`/api/tasks/${fixed}/fixed`, {})).status).toBe(200);
    await hub.stop();
    await ext.stop();
    await asBeforeVerifiers(dir, [open, fixed]);
    ext = await startTaskExtension(dir);
    hub = startHub({ humans: ["carol"], dataDir: dir, taskExtension: ext.url });
    call = caller(hub);
    for (const seq of [open, fixed]) expect(await settles(async () => (await call(`/api/tasks/${seq}/verifier`, { to: "carol" })).status)).toBe(200);

    // A new, empty Tasks database seeded from a Hub of before: the same on its first start.
    const third = await file("Third one");
    await hub.stop();
    await ext.stop();
    await asBeforeVerifiers(dir, [third], true);
    rmSync(path.join(dir, "task-ext"), { recursive: true, force: true });
    ext = await startTaskExtension(dir);
    hub = startHub({ humans: ["carol"], dataDir: dir, taskExtension: ext.url });
    call = caller(hub);
    expect(await settles(async () => (await call(`/api/tasks/${third}/verifier`, { to: "carol" })).status)).toBe(200);
  } finally {
    await hub.stop();
    await ext.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

test("the upgrade takes only capabilities: a snapshot from before a fix leaves it fixed, and a message that is no bug on the Hub stays none", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bug-verifier-race-"));
  let ext = await startTaskExtension(dir);
  let hub = startHub({ humans: ["carol"], dataDir: dir, taskExtension: ext.url });
  try {
    let call = caller(hub);
    const room = ((await (await call("/api/messages", { to: "@@race", text: "race room" })).json()) as { conversation: { id: string } }).conversation.id;
    const seq = ((await (await call("/api/messages", { conversationId: room, text: "Fixed while the Hub starts", task: { type: "bug" } })).json()) as { message: Message }).message.seq;
    const plain = ((await (await call("/api/messages", { conversationId: room, text: "just a message" })).json()) as { message: Message }).message.seq;
    const twin = ((await (await call("/api/messages", { conversationId: room, text: "Another bug", task: { type: "bug" } })).json()) as { message: Message }).message.seq;
    await hub.stop();
    await ext.stop();
    await asBeforeVerifiers(dir, [seq]);
    // A stale Tasks database that holds a bug numbered like the Hub's plain message.
    const { Database } = await import("bun:sqlite");
    const tasksDb = new Database(path.join(dir, "task-ext", "tasks.sqlite"));
    tasksDb.query("INSERT INTO tasks SELECT ?1, conversation_id, author, message_json, conversation_json, annotation_json, created_at, updated_at FROM tasks WHERE seq = ?2").run(plain, seq);
    // And a bug like ours (same data: unassigned, P2) at the number of another bug of the Hub's, written by someone
    // else: its writer's capabilities must not land on the Hub's bug.
    tasksDb.query("UPDATE tasks SET author = 'mallory', annotation_json = json_set(annotation_json, '$.allowed', json_object('mallory', json_array('fixed', 'reopen', 'assign', 'priority'))) WHERE seq = ?1").run(twin);
    tasksDb.close();

    const up = await upgraded(dir);
    ext = up.ext;
    up.hold();
    hub = up.hub({ humans: ["carol"] });
    call = caller(hub);
    await up.asked;
    // Fixed while the Hub's snapshot of before is on its way.
    expect((await call(`/api/tasks/${seq}/fixed`, {})).status).toBe(200);
    up.release();
    await Bun.sleep(500);
    const now = (await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") })).json()) as { message: Message };
    expect(now.message.task?.bug?.status).toBe("fixed");
    const other = (await (await fetch(`${hub.url}/api/messages/${plain}`, { headers: hub.as("carol") })).json()) as { message: Message };
    expect(other.message.task).toBeUndefined();
    expect(other.message.ext?.task).toBeUndefined();
    const kept = (await (await fetch(`${hub.url}/api/messages/${twin}`, { headers: hub.as("carol") })).json()) as { message: Message };
    expect(kept.message.ext?.task?.allowed.mallory).toBeUndefined();
    up.relay.stop(true);
  } finally {
    await hub.stop();
    await ext.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
