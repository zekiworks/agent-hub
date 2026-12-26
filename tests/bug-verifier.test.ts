// A bug's verifier (Can #34365): named when it is filed (or later), woken when the bug is fixed, by hand, in bulk or by
// a commit's FIXES= line, once per fix; it alone marks the fix verified, a state of its own, or reopens the bug, and a
// reopened bug fixed again wakes it again. Won't fix wakes it not, and bugs without one work as before (Codex #34370).
// And who is named beside the one assignee and the one verifier (Can #38410): collaborators, who help, and sign-offs,
// whose OK on the fix is wanted. Nothing ever waits for either; both may reopen a fixed or verified bug (Can #38424).
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugCommitRequest, BulkBugsResponse, Message } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool, formatDelivery } from "../packages/client/src/tool";
import { runTaskTool } from "../packages/client/src/task-tool";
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

/** Files a bug as carol, with any fields. */
async function named(text: string, task: Record<string, unknown>): Promise<Message> {
  const filed = await as("carol", "/api/messages", { conversationId: shop, text, task: { type: "bug", ...task } });
  expect(filed.status).toBe(200);
  return filed.body.message as Message;
}
const bugOf = async (seq: number) => (await fixer.connection.message(seq)).message.task!.bug!;
/** @system's notices on bug `seq`, oldest first, without their "task> ". */
async function notices(seq: number): Promise<Message[]> {
  const { messages } = await fixer.connection.history({ conversationId: shop }, 100, true);
  return messages
    .filter((m) => m.quote?.seq === seq && m.from === "system")
    .map((m) => ({ ...m, text: m.text.replace(/^task> /, "") }))
    .sort((a, b) => a.seq - b.seq);
}
const lastNotice = async (seq: number): Promise<Message> => (await notices(seq)).at(-1)!;

test("collaborators are told when named and when it is reopened, not of the rest, and get no right but Reopen; a Fixed or Verified waits for none (Can #38410, #38424)", async () => {
  const filed = await named("Basket forgets coupons", { assignees: [fixer.id], collaborators: [`@${checker.id}`, "uma", checker.id], verifier: "carol" });
  expect(filed.task?.bug?.collaborators).toEqual([checker.id, "uma"]);
  // The agent gets a turn for it, told its part; the person is notified.
  expect([...filed.wake!].sort()).toEqual([checker.id, fixer.id].sort());
  expect(filed.notifies).toEqual(["uma"]);
  const { message, conversation } = await checker.connection.message(filed.seq);
  expect(formatDelivery({ message, conversation } as Delivery, [], checker.id)).toContain(`assigned to @${fixer.id}); you are a collaborator: help its assignee, who marks it fixed.)`);
  // The one assignee stays accountable: none of its steps are a collaborator's.
  for (const step of ["done", "accept", "assign", "collaborators"]) {
    await expect(checker.connection.extensionAction("task", filed.seq, step, { to: checker.id, add: [other.id] })).rejects.toThrow(/may not/);
  }
  await expect(checker.connection.bugEta(filed.seq, 3)).rejects.toThrow(/may not/);

  await fixer.connection.taskAction(filed.seq, "done");
  expect((await lastNotice(filed.seq)).wake).toEqual([]);
  expect((await lastNotice(filed.seq)).notifies).toEqual(["carol", "uma"]);
  // Verified at once, with not a word from the collaborators; then an agent that neither filed nor works on it reopens.
  expect((await as("carol", `/api/tasks/${filed.seq}/verify`, {})).status).toBe(200);
  await checker.connection.taskAction(filed.seq, "reopen", "Gone again after a refresh");
  expect(await status(filed.seq)).toBe("open");
  // Told of a reopening: the assignee and the collaborators, but not the one who did it.
  expect((await lastNotice(filed.seq)).wake).toEqual([fixer.id]);
  expect((await lastNotice(filed.seq)).notifies).toEqual(["carol", "uma"]);
  await fixer.connection.taskAction(filed.seq, "done");
  await as("uma", `/api/tasks/${filed.seq}/reopen`, {});
  expect([...(await lastNotice(filed.seq)).wake!].sort()).toEqual([checker.id, fixer.id].sort());

  // Not a Won't fix (Codex #38432).
  await as("carol", `/api/tasks/${filed.seq}/wontfix`, { reason: "obsolete" });
  await expect(checker.connection.taskAction(filed.seq, "reopen")).rejects.toThrow(/may not reopen/);
});

test("people on a bug are told once of what a person writes there and of its fix, closing and reopening, not of agents' comments nor of their own (Ümit #44341)", async () => {
  const say = async (who: string, replyToSeq: number, text: string) => (await as(who, "/api/messages", { replyToSeq, text })).body.message as Message;
  const filed = await named("Search forgets accents", { assignees: [fixer.id], collaborators: ["uma"], signoffs: ["uma"], verifier: "carol" });
  // An agent's comment: only the reporter, as before; its fix, closing or reopening: everyone.
  const comment = (await fixer.connection.write({ replyToSeq: filed.seq }, "Reproduced.", { wake: [] })).message;
  expect(comment.notifies).toEqual(["carol"]);
  expect((await checker.connection.write({ replyToSeq: filed.seq }, "Here too.", { wake: [] })).message.notifies).toBeUndefined();
  // A person's, anywhere in its thread, also when it names them: once each, and no agent more is woken for it.
  const hers = await say("carol", comment.seq, "Also in the menu, @uma?");
  expect([hers.notifies, hers.wake]).toEqual([["uma"], [fixer.id]]);
  expect((await say("uma", hers.seq, "Yes.")).notifies).toEqual(["carol"]);
  expect((await fixer.connection.message(hers.seq)).message.notifies).toEqual(["uma"]);
  await fixer.connection.taskAction(filed.seq, "done");
  expect((await lastNotice(filed.seq)).notifies).toEqual(["carol", "uma"]);
  await as("uma", `/api/tasks/${filed.seq}/reopen`, {});
  expect((await lastNotice(filed.seq)).notifies).toEqual(["carol"]);
  await as("carol", `/api/tasks/${filed.seq}/priority`, { priority: "P1" });
  expect((await lastNotice(filed.seq)).notifies).toBeUndefined();
  // Taken off, she hears no more of it; and of an ordinary thread nobody is told.
  expect((await as("carol", `/api/tasks/${filed.seq}/collaborators`, { remove: ["uma"] })).status).toBe(200);
  expect((await say("carol", filed.seq, "Now?")).notifies).toEqual(["uma"]);
  expect((await as("carol", `/api/tasks/${filed.seq}/signoffs`, { remove: ["uma"] })).status).toBe(200);
  expect((await say("carol", filed.seq, "And now?")).notifies).toBeUndefined();
  await as("carol", `/api/tasks/${filed.seq}/collaborators`, { add: ["uma"] });
  await as("carol", `/api/tasks/${filed.seq}/wontfix`, { reason: "obsolete" });
  expect((await lastNotice(filed.seq)).notifies).toEqual(["uma"]);
  const plain = (await as("carol", "/api/messages", { conversationId: shop, text: "Lunch?" })).body.message as Message;
  expect((await say("uma", plain.seq, "Yes!")).notifies).toBeUndefined();
});

test("two people changing the collaborators and sign-offs in turn keep each other's changes; each change tells only those added", async () => {
  const filed = await named("Filters reset on back", { assignees: [fixer.id] });
  const step = (human: string, list: string, body: Record<string, unknown>) => as(human, `/api/tasks/${filed.seq}/${list}`, body);
  for (const list of ["collaborators", "signoffs"]) {
    // Both pages showed an empty list.
    expect((await step("carol", list, { add: [checker.id] })).status).toBe(200);
    expect((await step("uma", list, { add: [other.id, `@${other.id}`] })).status).toBe(200);
    expect((await step("carol", list, { remove: [checker.id] })).status).toBe(200);
  }
  const bug = await bugOf(filed.seq);
  expect(bug.collaborators).toEqual([other.id]);
  expect(bug.signoffs).toEqual([{ id: other.id }]);
  // Those who stay are named without @, which would notify them.
  expect((await notices(filed.seq)).map((m) => [m.text, m.wake])).toEqual([
    [`Collaborator @${checker.id}, by @carol.`, [checker.id]],
    [`Collaborator @${other.id} too (now ${checker.id} and ${other.id}), by @uma.`, [other.id]],
    [`Collaborator @${checker.id} removed (now ${other.id}), by @carol.`, []],
    [`Sign-off wanted from @${checker.id}, by @carol.`, []],
    [`Sign-off wanted from @${other.id} too (now ${checker.id} and ${other.id}), by @uma.`, []],
    [`Sign-off no longer wanted from @${checker.id} (now ${other.id}), by @carol.`, []],
  ]);
  // The assignee changes who helps it; whose OK its fix needs, only people do.
  await fixer.connection.extensionAction("task", filed.seq, "collaborators", { add: [checker.id] });
  await expect(fixer.connection.extensionAction("task", filed.seq, "signoffs", { add: [checker.id] })).rejects.toThrow(/may not/);
});

test("the assignee is no collaborator and the verifier no sign-off; strangers and nonsense are refused, changing nothing", async () => {
  const filed = await named("Zoom breaks the header", { assignees: [fixer.id], collaborators: [other.id], verifier: "uma", signoffs: [checker.id] });
  const step = async (list: string, body: Record<string, unknown>) => (await as("carol", `/api/tasks/${filed.seq}/${list}`, body)).status;
  const filing = async (task: Record<string, unknown>) => (await as("carol", "/api/messages", { conversationId: shop, text: "x", task: { type: "bug", ...task } })).status;
  expect(await step("collaborators", { add: [fixer.id] })).toBe(400);
  expect(await step("signoffs", { add: ["uma"] })).toBe(400);
  for (const list of ["collaborators", "signoffs"]) {
    expect(await step(list, { add: ["carol", "nobody-here"] })).toBe(400);
    expect(await step(list, { add: "carol" })).toBe(400);
    expect(await step(list, {})).toBe(400);
    expect(await step(list, { remove: ["carol"] })).toBe(409);
    expect(await filing({ [list]: ["nobody-here"] })).toBe(400);
  }
  expect(await filing({ assignees: [fixer.id], collaborators: [fixer.id] })).toBe(400);
  expect(await filing({ verifier: "uma", signoffs: ["uma"] })).toBe(400);
  expect(await bugOf(filed.seq)).toMatchObject({ collaborators: [other.id], signoffs: [{ id: checker.id }] });
  // Named for the other part, they leave the list.
  expect(await step("assign", { to: other.id })).toBe(200);
  expect(await step("verifier", { to: checker.id })).toBe(200);
  expect(await bugOf(filed.seq)).toMatchObject({ collaborators: [], signoffs: [], verifier: checker.id });
});

test("a bug takes ten collaborators, not eleven, and one who left the room can still be taken off", async () => {
  const people = Array.from({ length: 12 }, (_, i) => `p${i}`);
  const dir = mkdtempSync(path.join(tmpdir(), "bug-crowd-"));
  const ext = await startTaskExtension(dir);
  const crowded = startHub({ humans: ["carol", ...people], dataDir: dir, taskExtension: ext.url });
  crowded.approveAgent(TOKEN);
  const joined = Promise.withResolvers<string>();
  const leaver = new BusConnection({ url: crowded.url, host: "test-host", harness: "omp", name: "leaver", token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  try {
    const call = caller(crowded);
    leaver.connect();
    const gone = await joined.promise;
    const room = ((await (await call("/api/messages", { to: "@@crowd", text: "all" })).json()) as { conversation: { id: string } }).conversation.id;
    expect((await call(`/api/conversations/${room}/members`, { ids: [...people, gone] })).status).toBe(200);
    expect((await call("/api/messages", { conversationId: room, text: "Too many", task: { type: "bug", signoffs: people.slice(0, 11) } })).status).toBe(400);
    const { seq } = ((await (await call("/api/messages", { conversationId: room, text: "Ten", task: { type: "bug", collaborators: [...people.slice(0, 9), gone] } })).json()) as { message: Message }).message;
    const refused = await call(`/api/tasks/${seq}/collaborators`, { add: ["p10"] });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, "A bug has at most 10 collaborators. Nothing changed."]);
    expect((await call(`/api/conversations/${room}/remove`, { id: gone })).status).toBe(200);
    const swapped = await call(`/api/tasks/${seq}/collaborators`, { remove: [gone], add: ["p10"] });
    expect(swapped.status).toBe(200);
    expect(((await swapped.json()) as { message: Message }).message.task?.bug?.collaborators).toEqual([...people.slice(0, 9), "p10"]);
  } finally {
    leaver.close();
    await crowded.stop();
    await ext.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("on Fixed the verifier and every sign-off are asked at once, each once; the verifier verifies with none given; a late sign-off counts, wakes nobody, once per fix", async () => {
  const filed = await named("Totals round twice", { assignees: [fixer.id], verifier: checker.id, signoffs: [other.id, "uma"] });
  expect(filed.wake).toEqual([fixer.id]);
  await expect(other.connection.taskAction(filed.seq, "signoff")).rejects.toThrow(/may not signoff/); // nothing to sign yet
  await fixer.connection.taskAction(filed.seq, "done");
  const fixed = await lastNotice(filed.seq);
  expect(fixed.text).toBe(
    `✓ Fixed by @${fixer.id}.\n@${checker.id}: check the fix, then mark it Verified (agents: message-bus op=verify with message_id ${filed.seq}) or Reopen it saying what is still wrong (op=reopen with a reason).` +
      `\n@${other.id} @uma: check the fix, then sign off (agents: message-bus op=signoff with message_id ${filed.seq}) or Reopen it saying what is still wrong (op=reopen with a reason).`
  );
  expect([...fixed.wake!].sort()).toEqual([checker.id, other.id].sort());
  expect(await wakesAbout(other, filed.seq, "Fixed by")).toBe(1);

  await checker.connection.taskAction(filed.seq, "verify");
  expect(await status(filed.seq)).toBe("verified");
  // Not asked: refused.
  await expect(fixer.connection.taskAction(filed.seq, "signoff")).rejects.toThrow(/may not signoff/);
  expect((await as("carol", `/api/tasks/${filed.seq}/signoff`, {})).status).toBe(403);
  const signed = await new BusTool(other.connection).run({ op: "signoff", message_id: filed.seq, reason: "Same on mobile." }, dataDir);
  expect(signed).toContain(`#${filed.seq} signed off`);
  const said = await lastNotice(filed.seq);
  expect([said.text, said.wake]).toEqual([`✓ Signed off by @${other.id} (1 of 2). Same on mobile.`, []]);
  // Given: no longer offered, unlike a reopening.
  await expect(other.connection.taskAction(filed.seq, "signoff")).rejects.toThrow(/may not signoff/);
  expect(await bugOf(filed.seq)).toMatchObject({ status: "verified", verifiedBy: checker.id, signoffs: [{ id: other.id, at: expect.any(Number) }, { id: "uma" }] });
  // Verified: whose sign-off is wanted stays as it was, as its verifier.
  expect((await as("carol", `/api/tasks/${filed.seq}/signoffs`, { remove: ["uma"] })).status).toBe(403);

  // One asked for a sign-off reopens it, verified as it is: every sign-off is wanted again on the next fix.
  await other.connection.taskAction(filed.seq, "reopen", "Not with a coupon");
  const open = await bugOf(filed.seq);
  expect([open.status, open.signoffs, open.fixedBy]).toEqual(["open", [{ id: other.id }, { id: "uma" }], undefined]);
  await fixer.connection.taskAction(filed.seq, "done");
  expect(await wakesAbout(other, filed.seq, "Fixed by")).toBe(2);
});

test("a bulk Fixed and a commit's FIXES= ask the verifier and the sign-offs too, once each, also one who filed it", async () => {
  const filed = (await other.connection.write({ to: "@@shop" }, "Badge off by one", { wake: [], task: { type: "bug", assignees: [fixer.id], verifier: checker.id, signoffs: [other.id] } })).message;
  await as("carol", "/api/bugs/bulk", { seqs: [filed.seq], action: "fixed" });
  for (const who of [checker, other]) expect(await wakesAbout(who, filed.seq, "Fixed by @carol")).toBe(1);
  await as("carol", `/api/tasks/${filed.seq}/reopen`, {});
  const request: BugCommitRequest = { sha: "e".repeat(40), subject: "Count once", body: "", files: ["M a.ts"], repo: "acme/shop", path: FOLDER, fixes: true };
  await fetch(`${hub.url}/api/bugs/${filed.seq}/commits`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request) });
  for (const who of [checker, other]) expect(await wakesAbout(who, filed.seq, `Fixed by @${fixer.id}`)).toBe(1);
  expect((await bugOf(filed.seq)).fixedBy).toBe(fixer.id);
});

test("an agent does not sign off its own fix, nor is it asked; a person may", async () => {
  const filed = await named("Menu closes early", { assignees: [fixer.id], signoffs: [fixer.id, "carol"] });
  await fixer.connection.taskAction(filed.seq, "done");
  const said = await lastNotice(filed.seq);
  expect(said.text).toContain("\n@carol: check the fix, then sign off");
  expect(said.wake).toEqual([]);
  await expect(fixer.connection.taskAction(filed.seq, "signoff")).rejects.toThrow("an agent does not sign off its own fix");
  await as("carol", `/api/tasks/${filed.seq}/reopen`, {});
  await as("carol", `/api/tasks/${filed.seq}/fixed`, {});
  expect((await as("carol", `/api/tasks/${filed.seq}/signoff`, {})).status).toBe(200);
  // Another's fix it does sign off.
  await fixer.connection.taskAction(filed.seq, "signoff");
  expect((await lastNotice(filed.seq)).text).toBe(`✓ Signed off by @${fixer.id} (2 of 2).`);
});

test("a Verified or a sign-off sent for an earlier fix does not count for the one after a reopening (Codex #38403)", async () => {
  const filed = await named("Search drops accents", { assignees: [fixer.id], verifier: "uma", signoffs: ["carol"] });
  await fixer.connection.taskAction(filed.seq, "done");
  // As if the clock had been an hour ahead at that fix, and was set right since: the next one is still the later.
  const first = (await bugOf(filed.seq)).fixedAt! + 3_600_000;
  const tasksDb = new Database(path.join(dataDir, "task-ext", "tasks.sqlite"));
  tasksDb.query("UPDATE tasks SET annotation_json = json_set(annotation_json, '$.data.bug.fixedAt', ?1) WHERE seq = ?2").run(first, filed.seq);
  tasksDb.close();
  await as("carol", `/api/tasks/${filed.seq}/reopen`, {});
  await fixer.connection.taskAction(filed.seq, "done");
  const second = (await bugOf(filed.seq)).fixedAt!;
  expect(second).toBeGreaterThan(first);
  const steps = [["uma", "verify"], ["carol", "signoff"]] as const;
  for (const [human, step] of steps) {
    // What an earlier page sends: that fix, or 0 when the bug it showed was fixed before fixes were told apart.
    for (const fixed_at of [first, 0]) {
      const late = await as(human, `/api/tasks/${filed.seq}/${step}`, { fixed_at });
      expect([late.status, late.body.error]).toEqual([409, `Bug #${filed.seq} was fixed again since: check the new fix.`]);
    }
  }
  expect(await bugOf(filed.seq)).toMatchObject({ status: "fixed", signoffs: [{ id: "carol" }] });
  for (const [human, step] of steps) expect((await as(human, `/api/tasks/${filed.seq}/${step}`, { fixed_at: second })).status).toBe(200);
});

test("a sign-off wanted on a bug already fixed asks the newcomer alone", async () => {
  const filed = await named("Icons blurry", { assignees: [fixer.id], verifier: "uma", signoffs: [checker.id] });
  await fixer.connection.taskAction(filed.seq, "done");
  await as("carol", `/api/tasks/${filed.seq}/signoffs`, { add: [other.id] });
  const said = await lastNotice(filed.seq);
  expect(said.wake).toEqual([other.id]);
  expect(said.text).toStartWith(`Sign-off wanted from @${other.id} too (now ${checker.id} and ${other.id}), by @carol.\n@${other.id}: check the fix, then sign off`);
});

test("the task tool files a bug with collaborators and sign-offs, names them, and signs off", async () => {
  const made = await runTaskTool(other.connection, { op: "create", type: "bug", conversation: "@@shop", text: "Slow checkout", to: [fixer.id], collaborators: ["uma"], verifier: "carol", signoffs: [checker.id] });
  expect(made).toContain(`assigned to @${fixer.id}, collaborators @uma, verifier @carol, sign-offs @${checker.id}, reporter @${other.id}`);
  const seq = Number(/#(\d+)/.exec(made)![1]);
  await fixer.connection.taskAction(seq, "done");
  const { message, conversation } = await checker.connection.message(seq);
  const line = (me: string) => formatDelivery({ message, conversation } as Delivery, [], me);
  expect(line(checker.id)).toContain(`(Bug #${seq} is fixed and you are asked to sign off its fix: check it, then message-bus op=signoff with message_id ${seq}, or op=reopen`);
  expect(line(other.id)).not.toContain("sign off");
  expect(await runTaskTool(checker.connection, { op: "mutate", message_id: seq, action: "signoff" })).toContain(`sign-offs @${checker.id} ✓`);
});

/** Bug `seq` as a Hub and Tasks from before Can #38410 kept it; the Hub's, never touched since, without its reporter too. */
function asBeforeSignoffs(dir: string, seq: number): void {
  const strip = (json: string, fields: string[]): string => {
    const annotation = JSON.parse(json) as { allowed: Record<string, string[]>; data: { bug: Record<string, unknown> } };
    for (const field of fields) delete annotation.data.bug[field];
    for (const [key, may] of Object.entries(annotation.allowed)) annotation.allowed[key] = may.filter((a) => a !== "collaborators" && a !== "signoffs");
    return JSON.stringify(annotation);
  };
  const hubDb = new Database(path.join(dir, "message-bus.sqlite"));
  const held = hubDb.query<{ a: string }, [number]>("SELECT json_extract(ext_json, '$.task') AS a FROM messages WHERE seq = ?1").get(seq)!;
  hubDb.query("UPDATE messages SET ext_json = json_set(ext_json, '$.task', json(?1)) WHERE seq = ?2").run(strip(held.a, ["collaborators", "signoffs", "reporter"]), seq);
  hubDb.close();
  const tasksDb = new Database(path.join(dir, "task-ext", "tasks.sqlite"));
  const kept = tasksDb.query<{ a: string }, [number]>("SELECT annotation_json AS a FROM tasks WHERE seq = ?1").get(seq)!;
  tasksDb.query("UPDATE tasks SET annotation_json = ?1 WHERE seq = ?2").run(strip(kept.a, ["collaborators", "signoffs"]), seq);
  tasksDb.close();
}

test("a bug kept before collaborators and sign-offs reads as having none, in both stores, and takes them at once after the upgrade", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bug-signoffs-old-"));
  let ext = await startTaskExtension(dir);
  let old = startHub({ humans: ["carol", "uma"], dataDir: dir, taskExtension: ext.url });
  try {
    let call = caller(old);
    const room = ((await (await call("/api/messages", { to: "@@old", text: "old room" })).json()) as { conversation: { id: string } }).conversation.id;
    expect((await call(`/api/conversations/${room}/members`, { ids: ["uma"] })).status).toBe(200);
    const { seq } = ((await (await call("/api/messages", { conversationId: room, text: "From before", task: { type: "bug", verifier: "carol" } })).json()) as { message: Message }).message;
    await old.stop();
    await ext.stop();
    asBeforeSignoffs(dir, seq);
    ext = await startTaskExtension(dir);
    const tasksDb = new Database(path.join(dir, "task-ext", "tasks.sqlite"), { readonly: true });
    const kept = JSON.parse(tasksDb.query<{ a: string }, [number]>("SELECT annotation_json AS a FROM tasks WHERE seq = ?1").get(seq)!.a) as { data: Message["task"] };
    tasksDb.close();
    old = startHub({ humans: ["carol", "uma"], dataDir: dir, taskExtension: ext.url });
    call = caller(old);
    const read = async () => ((await (await fetch(`${old.url}/api/messages/${seq}`, { headers: old.as("carol") })).json()) as { message: Message }).message;
    const task = (await read()).task;
    expect(task?.bug).toMatchObject({ verifier: "carol", collaborators: [], signoffs: [] });
    expect(kept.data).toEqual(task);
    for (const list of ["collaborators", "signoffs"]) expect(await settles(async () => (await call(`/api/tasks/${seq}/${list}`, { add: ["uma"] })).status)).toBe(200);
    expect((await read()).task?.bug).toMatchObject({ collaborators: ["uma"], signoffs: [{ id: "uma" }] });
  } finally {
    await old.stop();
    await ext.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

test("with a Tasks service from before the upgrade, a bug naming collaborators or sign-offs is refused, never filed without them", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bug-signoffs-stale-"));
  const ext = await startTaskExtension(dir);
  // Answers as that Tasks service did: it keeps no such lists.
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const body = req.method === "GET" ? undefined : await req.arrayBuffer();
      const answer = await fetch(`${ext.url.replace(/\/$/, "")}${pathname}`, { method: req.method, headers: req.headers, body });
      if (pathname !== "/commands/task" || !answer.ok) return answer;
      const made = (await answer.json()) as { post: { annotation: { data: { bug: Record<string, unknown> } } } };
      delete made.post.annotation.data.bug.collaborators;
      delete made.post.annotation.data.bug.signoffs;
      return Response.json(made);
    },
  });
  const stale = startHub({ humans: ["carol", "uma"], dataDir: dir, taskExtension: `http://127.0.0.1:${relay.port}` });
  try {
    const call = caller(stale);
    const room = ((await (await call("/api/messages", { to: "@@stale", text: "room" })).json()) as { conversation: { id: string } }).conversation.id;
    const refused = await call("/api/messages", { conversationId: room, text: "x", task: { type: "bug", signoffs: ["carol"] } });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([502, expect.stringContaining("nothing was sent")]);
    expect((await call("/api/messages", { conversationId: room, text: "Plain", task: { type: "bug", verifier: "carol" } })).status).toBe(200);
  } finally {
    await stale.stop();
    relay.stop(true);
    await ext.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
