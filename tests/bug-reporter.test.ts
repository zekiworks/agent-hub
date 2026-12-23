// A bug's reporter (Can #35929): "a reporter auto-populated field. This will be who to wake in case the assignee posts
// a comment." Set when it is filed (its writer, or the member an agent files it for), changed by people to another
// member with a step line, and told of each comment one of the bug's assignees writes in its thread: an agent woken, a
// person notified as of a mention. Not when the reporter wrote it or is an assignee; nobody else newly woken; an agent's
// wakes still come out of the wake budget.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { runTaskTool } from "../packages/client/src/task-tool";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `reporter-${crypto.randomUUID()}`;

interface Agent {
  id: string;
  connection: BusConnection;
  received: Delivery[];
}

interface World {
  hub: TestHub;
  ext: TaskExtension;
  dir: string;
  room: string;
  fixer: Agent;
  watcher: Agent;
  other: Agent;
  as(human: string, route: string, body: Record<string, unknown>): Promise<{ status: number; body: any }>;
  stop(): Promise<void>;
}

/** A Hub and Tasks service with @@shop: carol and uma, and the agents fixer (assignee), watcher and other. */
async function world(options: Record<string, unknown> = {}): Promise<World> {
  const dir = mkdtempSync(path.join(tmpdir(), "bug-reporter-"));
  const ext = await startTaskExtension(dir);
  const hub = startHub({ humans: ["carol", "uma"], dataDir: dir, taskExtension: ext.url, ...options });
  hub.approveAgent(TOKEN);
  const agent = async (name: string): Promise<Agent> => {
    const received: Delivery[] = [];
    const joined = Promise.withResolvers<string>();
    const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", name, token: TOKEN, onDeliver: async (d) => void received.push(d), onJoined: (id) => joined.resolve(id) });
    connection.connect();
    return { id: await joined.promise, connection, received };
  };
  const as = async (human: string, route: string, body: Record<string, unknown>) => {
    const res = await fetch(`${hub.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as(human) }, body: JSON.stringify({ from: human, ...body }) });
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
  };
  const [fixer, watcher, other] = [await agent("fixer"), await agent("watcher"), await agent("other")];
  const room = (await as("carol", "/api/messages", { to: "@@shop", text: "the shop" })).body.conversation.id as string;
  for (const member of [fixer, watcher, other]) await member.connection.write({ to: "@@shop" }, "here", { wake: [] });
  await as("carol", "/api/messages", { conversationId: room, text: "uma too", wake: [] });
  await as("uma", "/api/messages", { conversationId: room, text: "hi", wake: [] });
  return {
    hub,
    ext,
    dir,
    room,
    fixer,
    watcher,
    other,
    as,
    stop: async () => {
      for (const member of [fixer, watcher, other]) member.connection.close();
      await hub.stop();
      await ext.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let w: World;

beforeAll(async () => {
  w = await world();
}, 30_000);

afterAll(async () => {
  await w?.stop();
});

/** A bug `human` files in @@shop: `task` its fields. */
async function file(human: string, title: string, task: Record<string, unknown> = {}, on = w): Promise<Message> {
  const filed = await on.as(human, "/api/messages", { conversationId: on.room, text: title, task: { type: "bug", ...task } });
  expect(filed.status).toBe(200);
  return filed.body.message as Message;
}

/** Whether `who` was woken by message `seq`, after a moment so that a late delivery counts too. */
async function woke(who: Agent, seq: number): Promise<boolean> {
  await Bun.sleep(300);
  return who.received.some((d) => d.message.seq === seq && d.wake);
}

const reporterOf = async (seq: number) => (await w.fixer.connection.message(seq)).message.task?.bug?.reporter;

test("a bug's reporter is who filed it, a person or an agent, or the member an agent names as the one it files it for; anyone else is refused", async () => {
  // A person: the bug form and "File a bug about this message" post this.
  const byCarol = await file("carol", "Basket empties on refresh");
  expect(byCarol.task?.bug?.reporter).toBe("carol");
  expect(await reporterOf(byCarol.seq)).toBe("carol");

  // An agent with the task tool: itself, and the tool says so.
  const own = await runTaskTool(w.fixer.connection, { op: "create", type: "bug", conversation: "@@shop", text: "Prices flicker" });
  expect(own).toContain(`reporter @${w.fixer.id}`);
  const ownSeq = Number(/#(\d+)/.exec(own)![1]);
  expect(await reporterOf(ownSeq)).toBe(w.fixer.id);

  // An agent filing it for a person of the room names her.
  const forUma = await runTaskTool(w.fixer.connection, { op: "create", type: "bug", conversation: "@@shop", text: "Search ignores accents", reporter: "@Uma" });
  expect(forUma).toContain("reporter @uma");
  expect(await reporterOf(Number(/#(\d+)/.exec(forUma)![1]))).toBe("uma");

  // Someone not in the room: refused, nothing sent.
  const before = (await w.fixer.connection.message(ownSeq)).conversation.lastMessageAt;
  await expect(runTaskTool(w.fixer.connection, { op: "create", type: "bug", conversation: "@@shop", text: "Logo blurry", reporter: "zed" })).rejects.toThrow(/@zed is not a member/);
  expect((await w.as("carol", "/api/messages", { conversationId: w.room, text: "Logo blurry", task: { type: "bug", reporter: "zed" } })).status).toBe(400);
  expect((await w.fixer.connection.message(ownSeq)).conversation.lastMessageAt).toBe(before);
});

test("people change a bug's reporter to another member, and its thread says so, waking nobody; never to nobody, to someone not in the room, nor by an agent", async () => {
  const bug = await file("carol", "Coupon applied twice", { assignees: [w.fixer.id] });
  const changed = await w.as("uma", `/api/tasks/${bug.seq}/reporter`, { to: "@carol" });
  expect(changed.status).toBe(409);
  expect((await w.as("uma", `/api/tasks/${bug.seq}/reporter`, { to: w.watcher.id })).status).toBe(200);
  expect(await reporterOf(bug.seq)).toBe(w.watcher.id);
  const thread = (await (await fetch(`${w.hub.url}/api/conversations/${encodeURIComponent(w.room)}/threads/${bug.seq}/messages`, { headers: w.hub.as("carol") })).json()) as MessagesResponse;
  const notice = thread.messages.find((m) => m.text.includes("Reporter:"))!;
  expect(notice.text).toBe(`task> Reporter: @${w.watcher.id} (was @carol), by @uma.`);
  expect(notice.wake).toEqual([]);
  expect(await woke(w.watcher, notice.seq)).toBe(false);

  // A bug's comments are always for someone: not nobody. Only members; only people, not its assignee or any agent.
  expect((await w.as("carol", `/api/tasks/${bug.seq}/reporter`, { to: "" })).status).toBe(400);
  expect((await w.as("carol", `/api/tasks/${bug.seq}/reporter`, { to: "zed" })).status).toBe(400);
  await expect(w.fixer.connection.extensionAction("task", bug.seq, "reporter", { to: w.fixer.id })).rejects.toThrow(/may not reporter|403/);
  await expect(w.watcher.connection.extensionAction("task", bug.seq, "reporter", { to: w.other.id })).rejects.toThrow(/may not reporter|403/);
  expect(await reporterOf(bug.seq)).toBe(w.watcher.id);
  // Whatever its status: comments go on after a fix.
  await w.fixer.connection.taskAction(bug.seq, "done");
  expect((await w.as("carol", `/api/tasks/${bug.seq}/reporter`, { to: "carol" })).status).toBe(200);
  expect(await reporterOf(bug.seq)).toBe("carol");
});

test("an assignee's comment anywhere in the bug's thread wakes its agent reporter; another agent's or a person's comment wakes it no more than before", async () => {
  const bug = await file("carol", "Receipt total off by a cent", { assignees: [w.fixer.id], reporter: w.watcher.id });
  // On the bug itself.
  const first = (await w.fixer.connection.write({ replyToSeq: bug.seq }, "Looking at the rounding.", { wake: [] })).message;
  expect(first.wake).toEqual([w.watcher.id]);
  expect(await woke(w.watcher, first.seq)).toBe(true);
  // Another agent's comment: not.
  const aside = (await w.other.connection.write({ replyToSeq: bug.seq }, "Seen it on the invoice too.", { wake: [] })).message;
  expect(await woke(w.watcher, aside.seq)).toBe(false);
  // The assignee answering that comment, deeper in the thread: woken, with the agent it answers.
  const deeper = (await w.fixer.connection.write({ replyToSeq: aside.seq }, "Same cause.", { wake: [] })).message;
  expect(deeper.wake?.toSorted()).toEqual([w.other.id, w.watcher.id].toSorted());
  expect(await woke(w.watcher, deeper.seq)).toBe(true);
  // A person who is no assignee: the agent she answers, as always, not the reporter.
  const carol = (await w.as("carol", "/api/messages", { replyToSeq: deeper.seq, text: "Thanks, go ahead." })).body.message as Message;
  expect(carol.wake).toEqual([w.fixer.id]);
  expect(await woke(w.watcher, carol.seq)).toBe(false);
  // A person assignee's comment from the bug page's box (a reply to the bug) wakes the agent reporter too.
  expect((await w.as("carol", `/api/tasks/${bug.seq}/assign`, { to: "uma" })).status).toBe(200);
  const uma = (await w.as("uma", "/api/messages", { replyToSeq: bug.seq, text: "I will check the receipts." })).body.message as Message;
  expect(uma.wake).toEqual([w.watcher.id]);
  expect(await woke(w.watcher, uma.seq)).toBe(true);
});

test("the reporter is not told of its own comment, nor when it is the bug's assignee", async () => {
  // The assignee reports it too: its comment tells nobody.
  const own = await file("carol", "Cart badge stale", { assignees: [w.watcher.id], reporter: w.watcher.id });
  const mine = (await w.watcher.connection.write({ replyToSeq: own.seq }, "On it.", { wake: [] })).message;
  expect(mine.wake).toEqual([]);
  expect(mine.notifies).toBeUndefined();
  // The same bug with another reporter: its assignee's comment is told (the rule is on, for this bug).
  expect((await w.as("carol", `/api/tasks/${own.seq}/reporter`, { to: w.other.id })).status).toBe(200);
  const next = (await w.watcher.connection.write({ replyToSeq: own.seq }, "Fixed locally.", { wake: [] })).message;
  expect(next.wake).toEqual([w.other.id]);
  expect(await woke(w.other, next.seq)).toBe(true);
  // A person reporting the bug she is assigned: her comment notifies nobody.
  const hers = await file("carol", "Footer overlaps", { assignees: ["carol"] });
  const said = (await w.as("carol", "/api/messages", { replyToSeq: hers.seq, text: "Mine to fix." })).body.message as Message;
  expect(said.notifies).toBeUndefined();
});

test("a person reporter is notified of an assignee's comment as of a mention, wherever it replies in the thread; not of others' comments", async () => {
  const bug = await file("carol", "Checkout spinner never stops", { assignees: [w.fixer.id] });
  const aside = (await w.other.connection.write({ replyToSeq: bug.seq }, "Only on Safari?", { wake: [] })).message;
  expect(aside.notifies).toBeUndefined();
  const answer = (await w.fixer.connection.write({ replyToSeq: aside.seq }, "On every browser.", { wake: [] })).message;
  expect(answer.notifies).toEqual(["carol"]);
  // As kept, for the website's red dot and banner and for Web Push.
  expect((await w.fixer.connection.message(answer.seq)).message.notifies).toEqual(["carol"]);
  // Changed to an agent: that agent is woken instead, and she is no longer notified.
  expect((await w.as("uma", `/api/tasks/${bug.seq}/reporter`, { to: w.watcher.id })).status).toBe(200);
  const later = (await w.fixer.connection.write({ replyToSeq: bug.seq }, "Found it.", { wake: [] })).message;
  expect(later.notifies).toBeUndefined();
  expect(later.wake).toEqual([w.watcher.id]);
});

test("a former reporter is not woken again by the assignee continuing its own comment, after the reporter changed to an agent or a person, or the bug was reassigned; wakes the assignee asked for still continue (Codex #35981)", async () => {
  const bug = await file("carol", "Wishlist loses items", { assignees: [w.fixer.id], reporter: w.watcher.id });
  const say = async (replyTo: number, text: string, wake: string[] = []) => (await w.fixer.connection.write({ replyToSeq: replyTo }, text, { wake })).message;
  const first = await say(bug.seq, "Reproduced.");
  expect(first.wake).toEqual([w.watcher.id]);
  // Another agent reports it now: the assignee continuing its comment wakes that one, not the one before.
  expect((await w.as("carol", `/api/tasks/${bug.seq}/reporter`, { to: w.other.id })).status).toBe(200);
  const second = await say(first.seq, "The cache drops them.");
  expect(second.wake).toEqual([w.other.id]);
  expect(await woke(w.watcher, second.seq)).toBe(false);
  // A person reports it now: she is notified, and no agent reporter of before is woken.
  expect((await w.as("carol", `/api/tasks/${bug.seq}/reporter`, { to: "uma" })).status).toBe(200);
  const third = await say(second.seq, "Fix on its way.");
  expect(third.wake).toEqual([]);
  expect(third.notifies).toEqual(["uma"]);
  expect(await woke(w.watcher, third.seq)).toBe(false);
  expect(await woke(w.other, third.seq)).toBe(false);
  // An agent the assignee asked to wake goes on being woken as the turn continues, as any self-reply's wakes.
  const asked = await say(third.seq, "Watcher, please test it.", [w.watcher.id]);
  expect(asked.wake).toEqual([w.watcher.id]);
  expect((await say(asked.seq, "Build is up.")).wake).toEqual([w.watcher.id]);

  // Reassigned away: its former assignee continuing its comment wakes the reporter no more.
  expect((await w.as("carol", `/api/tasks/${bug.seq}/reporter`, { to: w.watcher.id })).status).toBe(200);
  const told = await say(bug.seq, "One more case.");
  expect(told.wake).toEqual([w.watcher.id]);
  expect((await w.as("carol", `/api/tasks/${bug.seq}/assign`, { to: "uma" })).status).toBe(200);
  const after = await say(told.seq, "Handing over.");
  expect(after.wake).toEqual([]);
  expect(await woke(w.watcher, after.seq)).toBe(false);
});

test("a person's reply to a bug's notice wakes the agent the bug is assigned to now, or those it names; never the notice's source or nobody (Can #39229)", async () => {
  const notice = (bug: number, text: string) => noticeOn(w, w.room, bug, text);
  const reply = async (to: number, text: string) => (await w.as("carol", "/api/messages", { replyToSeq: to, text })).body.message as Message;
  const last = async (who: Agent) => void (await w.as("carol", "/api/messages", { conversationId: w.room, text: `@${who.id} hello` }), await who.connection.write({ to: "@@shop" }, "Hello.", { wake: [] }));

  const bug = await file("carol", "Tax shown twice", { assignees: [w.fixer.id] });
  await w.fixer.connection.taskAction(bug.seq, "done");
  const fixed = await notice(bug.seq, "Fixed by");
  // Another agent wrote last in the room: still the assignee.
  await last(w.other);
  const still = await reply(fixed, "Still there.");
  expect(still.wake).toEqual([w.fixer.id]);
  expect(await woke(w.fixer, still.seq)).toBe(true);
  // Named agents only, as in any reply; an agent's reply wakes whom it lists.
  expect((await reply(fixed, `@${w.watcher.id} can you check?`)).wake).toEqual([w.watcher.id]);
  expect((await w.other.connection.write({ replyToSeq: fixed }, "Seen here too.", { wake: [] })).message.wake).toEqual([]);

  // Reassigned: the assignee of now, on the old notice too.
  expect((await w.as("carol", `/api/tasks/${bug.seq}/assign`, { to: w.watcher.id })).status).toBe(200);
  expect((await reply(fixed, "And now?")).wake).toEqual([w.watcher.id]);
  // Assigned to a person: the last agent who wrote there.
  expect((await w.as("carol", `/api/tasks/${bug.seq}/assign`, { to: "uma" })).status).toBe(200);
  expect((await reply(fixed, "Who has it?")).wake).toEqual([w.other.id]);

  // Assigned to nobody: the agent that filed it, up the chain.
  const filed = (await w.watcher.connection.write({ to: "@@shop" }, "Totals drift", { wake: [], task: { type: "bug" } })).message;
  expect((await w.as("carol", `/api/tasks/${filed.seq}/reporter`, { to: "uma" })).status).toBe(200);
  expect((await reply(await notice(filed.seq, "Reporter:"), "Any idea?")).wake).toEqual([w.watcher.id]);

  // A person's message after a notice, replying to nothing: the last agent, not the notice.
  const plain = await w.as("carol", "/api/messages", { conversationId: w.room, text: "Thanks." });
  expect(plain.body.message.wake).toHaveLength(1);
});

/** The latest notice about task `seq` in `room` that says `text`. */
async function noticeOn(on: World, room: string, seq: number, text: string): Promise<number> {
  const { messages } = (await (await fetch(`${on.hub.url}/api/conversations/${encodeURIComponent(room)}/messages?limit=100`, { headers: on.hub.as("carol") })).json()) as MessagesResponse;
  return messages.findLast((m) => m.from === "system" && m.quote?.seq === seq && m.text.includes(text))!.seq;
}

test("a reply to the notice of a task inside a bug's thread wakes the task's assignee, not the bug's (Codex #39242)", async () => {
  const bug = await file("carol", "Refund twice", { assignees: [w.fixer.id] });
  const task = (await w.as("carol", "/api/messages", { replyToSeq: bug.seq, text: "List the affected orders", task: { type: "task", assignees: [w.watcher.id] } })).body.message as Message;
  await w.watcher.connection.taskAction(task.seq, "done");
  const reply = await w.as("carol", "/api/messages", { replyToSeq: await noticeOn(w, w.room, task.seq, "Done"), text: "Where is the list?" });
  expect(reply.body.message.wake).toEqual([w.watcher.id]);
});

test("a reply to a notice skips agents that left: up the chain to one still there, else the last still there who wrote", async () => {
  const on = await world();
  try {
    const reply = async (to: number) => (await on.as("carol", "/api/messages", { replyToSeq: to, text: "Not here." })).body.message as Message;
    const bug = await file("carol", "Stale price", { assignees: [on.fixer.id] }, on);
    await on.fixer.connection.taskAction(bug.seq, "done");
    // A task for a person, from `other`, answering `watcher`.
    const asked = (await on.watcher.connection.write({ to: "@@shop" }, "Which prices are stale?", { wake: [] })).message;
    const task = (await on.other.connection.write({ replyToSeq: asked.seq }, "List them", { wake: [], task: { type: "task", assignees: ["uma"] } })).message;
    expect((await on.as("uma", `/api/tasks/${task.seq}/done`, {})).status).toBe(200);
    await on.other.connection.write({ to: "@@shop" }, "exit", { wake: [] });
    await on.fixer.connection.write({ to: "@@shop" }, "Prices look fine.", { wake: [] });
    expect((await reply(await noticeOn(on, on.room, task.seq, "Done"))).wake).toEqual([on.watcher.id]);
    // The bug's assignee leaves too: the last one still there who wrote.
    await on.fixer.connection.write({ to: "@@shop" }, "exit", { wake: [] });
    expect((await reply(await noticeOn(on, on.room, bug.seq, "Fixed by"))).wake).toEqual([on.watcher.id]);
  } finally {
    await on.stop();
  }
}, 30_000);

test("a reply to a notice in a room where no agent wrote yet wakes only whom it names, never every agent there (Codex #39242)", async () => {
  const room = (await w.as("carol", "/api/messages", { to: "#fresh", text: "A new room", wake: [] })).body.conversation.id as string;
  expect((await w.as("carol", `/api/conversations/${room}/members`, { ids: [w.fixer.id, w.watcher.id] })).status).toBe(200);
  const bug = (await w.as("carol", "/api/messages", { conversationId: room, text: "Logo blurry", task: { type: "bug" } })).body.message as Message;
  expect((await w.as("carol", `/api/tasks/${bug.seq}/priority`, { priority: "P1" })).status).toBe(200);
  const notice = await noticeOn(w, room, bug.seq, "P1");
  const reply = async (text: string) => (await w.as("carol", "/api/messages", { replyToSeq: notice, text })).body.message as Message;
  expect((await reply("Quite urgent.")).wake).toEqual([]);
  expect((await reply(`@${w.fixer.id} can you take it?`)).wake).toEqual([w.fixer.id]);
});

test("past the room's wake budget an assignee agent's comment reaches the reporter without waking it, until a person writes there", async () => {
  const on = await world({ wakeBudget: 1 });
  try {
    const bug = await file("carol", "Stock count negative", { assignees: [on.fixer.id], reporter: on.watcher.id }, on);
    const first = await on.fixer.connection.write({ replyToSeq: bug.seq }, "Reproduced.", { wake: [] });
    expect(first.message.wake).toEqual([on.watcher.id]);
    expect(await woke(on.watcher, first.message.seq)).toBe(true);
    // The budget is spent: delivered, waking nobody, and its writer is told the reporter's turn is queued (Can #36486).
    const second = await on.fixer.connection.write({ replyToSeq: bug.seq }, "Fix ready.", { wake: [] });
    expect(second.message.wake).toEqual([]);
    expect(second.warnings?.some((warning) => warning.startsWith(`queued: @${on.watcher.id} gets a delayed turn`))).toBe(true);
    expect(await woke(on.watcher, second.message.seq)).toBe(false);
    expect(on.watcher.received.some((d) => d.message.seq === second.message.seq)).toBe(true);
    // A person's message starts it again.
    await on.as("carol", "/api/messages", { conversationId: on.room, text: "carry on", wake: [] });
    const third = await on.fixer.connection.write({ replyToSeq: bug.seq }, "Merged.", { wake: [] });
    expect(await woke(on.watcher, third.message.seq)).toBe(true);
  } finally {
    await on.stop();
  }
}, 30_000);

/** Takes `reporter` out of bugs `seqs` and out of who may do what on them, in the Hub's and the Tasks service's stores. */
async function asBeforeReporters(dir: string, seqs: number[]): Promise<void> {
  const strip = (json: string): string => {
    const annotation = JSON.parse(json) as { allowed: Record<string, string[]>; data: { bug: { reporter?: string } } };
    for (const key of Object.keys(annotation.allowed)) annotation.allowed[key] = annotation.allowed[key]!.filter((a) => a !== "reporter");
    delete annotation.data.bug.reporter;
    return JSON.stringify(annotation);
  };
  const hubDb = new Database(path.join(dir, "message-bus.sqlite"));
  for (const seq of seqs) {
    const row = hubDb.query<{ a: string }, [number]>("SELECT json_extract(ext_json, '$.task') AS a FROM messages WHERE seq = ?1").get(seq)!;
    hubDb.query("UPDATE messages SET ext_json = json_set(ext_json, '$.task', json(?1)) WHERE seq = ?2").run(strip(row.a), seq);
  }
  hubDb.close();
  const tasksDb = new Database(path.join(dir, "task-ext", "tasks.sqlite"));
  for (const seq of seqs) {
    const row = tasksDb.query<{ a: string }, [number]>("SELECT annotation_json AS a FROM tasks WHERE seq = ?1").get(seq)!;
    tasksDb.query("UPDATE tasks SET annotation_json = ?1 WHERE seq = ?2").run(strip(row.a), seq);
  }
  tasksDb.close();
}

test("bugs filed before reporters existed have their writer as reporter, told of the assignee's comments, and people can change it at once after the upgrade", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bug-reporter-old-"));
  let ext = await startTaskExtension(dir);
  let hub = startHub({ humans: ["carol"], dataDir: dir, taskExtension: ext.url });
  const call = (route: string, body: Record<string, unknown>) =>
    fetch(`${hub.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol", ...body }) });
  let fixer: BusConnection | undefined;
  try {
    hub.approveAgent(TOKEN);
    const room = ((await (await call("/api/messages", { to: "@@old", text: "old room" })).json()) as PostMessageResponse).conversation.id;
    const joined = Promise.withResolvers<string>();
    const connect = () => new BusConnection({ url: hub.url, host: "test-host", harness: "omp", name: "oldfixer", token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
    fixer = connect();
    fixer.connect();
    const fixerId = await joined.promise;
    await fixer.write({ to: "@@old" }, "here", { wake: [] });
    fixer.close();
    const seq = ((await (await call("/api/messages", { conversationId: room, text: "Filed before reporters", task: { type: "bug", assignees: [fixerId] } })).json()) as PostMessageResponse).message.seq;
    await hub.stop();
    await ext.stop();
    await asBeforeReporters(dir, [seq]);

    ext = await startTaskExtension(dir);
    hub = startHub({ humans: ["carol"], dataDir: dir, taskExtension: ext.url });
    const read = async () => ((await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("carol") })).json()) as { message: Message }).message;
    expect((await read()).task?.bug?.reporter).toBe("carol");
    const again = Promise.withResolvers<string>();
    fixer = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", name: "oldfixer", token: TOKEN, onDeliver: async () => {}, onJoined: (id) => again.resolve(id) });
    fixer.connect();
    await again.promise;
    expect((await fixer.write({ replyToSeq: seq }, "Still there.", { wake: [] })).message.notifies).toEqual(["carol"]);
    // Changed at once: who may change it came with the upgrade.
    let status = 0;
    for (let i = 0; i < 50 && status !== 200; i++) {
      status = (await call(`/api/tasks/${seq}/reporter`, { to: fixerId })).status;
      if (status !== 200) await Bun.sleep(100);
    }
    expect(status).toBe(200);
    expect((await read()).task?.bug?.reporter).toBe(fixerId);
  } finally {
    fixer?.close();
    await hub.stop();
    await ext.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
