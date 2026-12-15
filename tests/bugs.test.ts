// Bugs (Can #31580): a bug is a task message in a project or room, with a priority, a status and at most one
// assignee. These tests drive the real Hub with the real task extension, as agents (through the shared client) and as
// signed-in people.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, BulkBugsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { formatDelivery } from "../packages/client/src/tool";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `bugs-test-${crypto.randomUUID()}`;

interface Agent {
  id: string;
  connection: BusConnection;
  /** The delivery of the first message that `match` accepts, waiting for it if needed. */
  delivery(match: (delivery: Delivery) => boolean): Promise<Delivery>;
}

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let alpha: Agent;
let beta: Agent;
let gamma: Agent;
let web: string;
let webUi: string;

async function agent(name: string): Promise<Agent> {
  hub.approveAgent(TOKEN);
  const received: Delivery[] = [];
  let arrived = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub.url,
    host: "test-host",
    harness: "test",
    name,
    token: TOKEN,
    onDeliver: async (delivery) => {
      received.push(delivery);
      arrived.resolve();
      arrived = Promise.withResolvers<void>();
    },
    onJoined: (id) => joined.resolve(id),
  });
  connection.connect();
  const id = await joined.promise;
  return {
    id,
    connection,
    async delivery(match) {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const found = received.find(match);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`@${id} never got the delivery it waited for`);
        await Promise.race([arrived.promise, Bun.sleep(200)]);
      }
    },
  };
}

/** A request as a signed-in person; the status and the parsed answer. */
async function as<T = any>(human: string, route: string, body?: Record<string, unknown>): Promise<{ status: number; body: T }> {
  const res = await fetch(`${hub.url}${route}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...hub.as(human) },
    ...(body ? { body: JSON.stringify({ from: human, ...body }) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text.startsWith("{") ? JSON.parse(text) : text) as T };
}

async function fileBug(reporter: Agent, where: string, text: string, task: Record<string, unknown> = {}): Promise<Message> {
  return (await reporter.connection.write({ to: where }, text, { wake: [], task: { type: "bug", ...task } })).message;
}

const noticeAbout = (seq: number, words: string) => (delivery: Delivery) =>
  delivery.message.quote?.seq === seq && delivery.message.text.includes(words);

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bugs-test-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  [alpha, beta, gamma] = [await agent("alpha"), await agent("beta"), await agent("gamma")];
  web = (await as<PostMessageResponse>("carol", "/api/messages", { to: "@@web", text: "the web app" })).body.conversation.id;
  webUi = (await as<PostMessageResponse>("carol", "/api/messages", { to: "@@web-ui", text: "its pages" })).body.conversation.id;
  expect((await as("carol", `/api/conversations/${webUi}/parent`, { parent: web })).status).toBe(200);
  for (const member of [alpha, beta, gamma]) {
    await member.connection.write({ to: "@@web" }, `${member.id} here`, { wake: [] });
    await member.connection.write({ to: "@@web-ui" }, `${member.id} here`, { wake: [] });
  }
});

afterAll(async () => {
  for (const member of [alpha, beta, gamma]) member?.connection.close();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test("an agent files a bug in a project: titled by its first line, its assignee woken and told it is theirs", async () => {
  const bug = await fileBug(beta, "@@web", "Login fails on Safari\n\nSteps: open /login in Safari 18, press Enter.", { assignees: [alpha.id], priority: "P1" });
  expect(bug.threadTitle).toBe("Login fails on Safari");
  expect(bug.task).toMatchObject({ type: "bug", assignees: [{ id: alpha.id, state: "open" }], bug: { priority: "P1", status: "open" } });

  const delivered = await alpha.delivery((delivery) => delivery.message.seq === bug.seq);
  expect(delivered.wake).toBe(true);
  expect(formatDelivery(delivered, [], alpha.id)).toContain(`(Bug #${bug.seq} for you (P1, open): fixed: message-bus op=done with message_id ${bug.seq}`);
  const toGamma = await gamma.delivery((delivery) => delivery.message.seq === bug.seq);
  expect(toGamma.wake).toBe(false);
  expect(formatDelivery(toGamma, [], gamma.id)).toContain(`(Bug #${bug.seq} (P1, open, assigned to @${alpha.id}).)`);
});

test("a bug goes in a project or room, has one assignee at most, and a given title wins over the first line", async () => {
  await expect(fileBug(beta, "@carol", "Broken in our DM")).rejects.toThrow(/project or room/);
  await expect(fileBug(beta, "@@web", "Two owners", { assignees: [alpha.id, gamma.id] })).rejects.toThrow(/one assignee/);
  await expect(fileBug(beta, "@@web", "Someone outside", { assignees: ["uma"] })).rejects.toThrow(/not a member/);
  const unassigned = await fileBug(beta, "@@web", "## Header wraps\nlong text", { title: "Header wraps at 390 px" });
  expect(unassigned.threadTitle).toBe("Header wraps at 390 px");
  expect(unassigned.task).toMatchObject({ assignees: [], bug: { priority: "P2", status: "open" } });
});

test("the project's people, the reporter and the assignee close and reopen a bug; other agents and outsiders may not", async () => {
  const bug = await fileBug(beta, "@@web", "Avatars are blurry", { assignees: [alpha.id] });
  const other = await fileBug(beta, "@@web", "Avatar images are low resolution");
  // Gamma is a member but neither reporter nor assignee; uma can read the open project but is no member.
  expect((await as("uma", `/api/tasks/${bug.seq}/fixed`, {})).status).toBe(403);
  await expect(gamma.connection.extensionAction("task", bug.seq, "done")).rejects.toThrow(/may not/);

  // Won't fix needs a reason; a duplicate names the bug it duplicates.
  expect((await as("carol", `/api/tasks/${bug.seq}/wontfix`, { reason: "meh" })).status).toBe(400);
  const closed = await as<{ message: Message }>("carol", `/api/tasks/${bug.seq}/wontfix`, { reason: `duplicate of #${other.seq}` });
  expect(closed.body.message.task?.bug).toEqual({ priority: "P2", status: "wontfix", resolution: "duplicate", duplicateOf: other.seq });
  // The reporter, an agent, hears about it.
  const told = await beta.delivery(noticeAbout(bug.seq, "Won't fix"));
  expect([told.message.from, told.message.text, told.wake]).toEqual(["system", `task> ✕ Won't fix (duplicate of #${other.seq}) by @carol.`, true]);

  // The reporting agent may reopen its own bug; the assignee is woken to work on it again, then fixes it.
  await beta.connection.extensionAction("task", bug.seq, "reopen");
  expect((await alpha.delivery(noticeAbout(bug.seq, "Reopened by @beta"))).wake).toBe(true);
  const fixed = await alpha.connection.extensionAction("task", bug.seq, "done", { reason: "Served 2x images." });
  expect(fixed.message.task?.bug?.status).toBe("fixed");
  expect(fixed.message.task?.assignees[0]?.state).toBe("done");
  // Closed: fixing again is refused; reopening is what is left.
  expect((await as("carol", `/api/tasks/${bug.seq}/fixed`, {})).status).toBe(403);
});

test("reassigning wakes the new assignee only; a priority change wakes nobody", async () => {
  const bug = await fileBug(beta, "@@web", "Search is slow", { assignees: [alpha.id] });
  await alpha.delivery((delivery) => delivery.message.seq === bug.seq);
  expect((await as("carol", `/api/tasks/${bug.seq}/assign`, { to: "uma" })).status).toBe(400); // not a member

  const moved = await as<{ message: Message }>("carol", `/api/tasks/${bug.seq}/assign`, { to: gamma.id });
  expect(moved.body.message.task?.assignees).toEqual([{ id: gamma.id, state: "open" }]);
  const toNew = await gamma.delivery(noticeAbout(bug.seq, "Reassigned"));
  expect([toNew.message.text, toNew.wake]).toEqual([`task> Reassigned from @${alpha.id} to @${gamma.id} by @carol.`, true]);
  expect((await alpha.delivery(noticeAbout(bug.seq, "Reassigned"))).wake).toBe(false);
  // The old assignee lost its rights with the bug; the new one has them.
  await expect(alpha.connection.extensionAction("task", bug.seq, "accept")).rejects.toThrow(/may not/);
  await gamma.connection.extensionAction("task", bug.seq, "accept");

  await as("carol", `/api/tasks/${bug.seq}/priority`, { priority: "P0" });
  const raised = await gamma.delivery(noticeAbout(bug.seq, "Priority P0"));
  expect([raised.message.text, raised.wake]).toEqual(["task> Priority P0 (was P2), by @carol.", false]);

  const none = await as<{ message: Message }>("carol", `/api/tasks/${bug.seq}/assign`, { to: "" });
  expect(none.body.message.task?.assignees).toEqual([]);
});

test("the list filters by status, priority, assignee, project (with what is under it) and text; edits show, deleted bugs drop out", async () => {
  const header = (await as<PostMessageResponse>("carol", "/api/messages", {
    conversationId: webUi,
    text: "Footer overlaps the cookie banner",
    task: { type: "bug", assignees: [alpha.id], priority: "P0" },
  })).body.message;
  const mine = (await as<PostMessageResponse>("carol", "/api/messages", { conversationId: web, text: "Typo on the pricing page", task: { type: "bug" } })).body.message;
  const list = async (query: string) => (await as<BugsResponse>("carol", `/api/bugs?${query}`)).body.messages.map((message) => message.seq);

  const inWeb = await list(`conversation=${web}&status=open`);
  expect(inWeb).toContain(header.seq); // in @@web-ui, which is under @@web
  expect(inWeb).toContain(mine.seq);
  expect(inWeb[0]).toBe(header.seq); // P0 first
  expect(await list(`conversation=${webUi}`)).toEqual([header.seq]);
  expect(await list("priority=P0&status=open")).toContain(header.seq);
  expect(await list("priority=P0&status=open")).not.toContain(mine.seq);
  expect(await list("assignee=none&status=open")).toContain(mine.seq);
  expect(await list("assignee=none&status=open")).not.toContain(header.seq);
  expect(await list("q=cookie banner")).toEqual([header.seq]);
  expect(await list("status=closed")).not.toContain(mine.seq);
  // An agent reads the same list for itself.
  expect((await alpha.connection.bugs({ assignee: "me", status: "open" })).messages.map((m) => m.seq)).toContain(header.seq);

  // Its writer edits the description, as any message; the list searches the new text.
  expect((await as("carol", `/api/messages/${mine.seq}/edit`, { text: "Typo on the pricing page: 'anual'" })).status).toBe(200);
  expect(await list("q=anual")).toEqual([mine.seq]);
  // Deleting the bug's message is how a bug is deleted.
  expect((await as("carol", `/api/messages/${mine.seq}/delete`, {})).status).toBe(200);
  expect(await list(`conversation=${web}`)).not.toContain(mine.seq);
});

test("bulk changes give each bug its own notice and wake nobody but a newly assigned agent; refused bugs are reported", async () => {
  const one = await fileBug(beta, "@@web", "Bulk one", { assignees: [alpha.id] });
  const two = await fileBug(beta, "@@web", "Bulk two");
  const done = await fileBug(beta, "@@web", "Bulk done");
  await as("carol", `/api/tasks/${done.seq}/fixed`, {});

  const fixed = await as<BulkBugsResponse>("carol", "/api/bugs/bulk", { seqs: [one.seq, two.seq, done.seq], action: "fixed" });
  expect(fixed.body.results.map((result) => [result.seq, result.ok])).toEqual([[one.seq, true], [two.seq, true], [done.seq, false]]);
  // The reporter would be woken by a single close; in bulk it is not.
  expect((await beta.delivery(noticeAbout(one.seq, "Fixed by @carol"))).wake).toBe(false);
  expect((await beta.delivery(noticeAbout(two.seq, "Fixed by @carol"))).wake).toBe(false);

  await as("carol", "/api/bugs/bulk", { seqs: [one.seq, two.seq], action: "reopen" });
  const assigned = await as<BulkBugsResponse>("carol", "/api/bugs/bulk", { seqs: [one.seq, two.seq], action: "assign", to: gamma.id });
  expect(assigned.body.results.every((result) => result.ok)).toBe(true);
  expect((await gamma.delivery(noticeAbout(two.seq, `Assigned to @${gamma.id}`))).wake).toBe(true);
  expect((await gamma.delivery(noticeAbout(one.seq, `Reassigned from @${alpha.id}`))).wake).toBe(true);
});

test("a project's owner is one of its members, named by a member, and can be cleared", async () => {
  const owner = (from: string, value: string) => as<{ conversation: { owner?: string } }>(from, `/api/conversations/${web}/owner`, { owner: value });
  expect((await owner("carol", "uma")).status).toBe(400); // not a member
  expect((await owner("uma", "carol")).status).toBe(403); // not a member either
  expect((await owner("carol", `@${alpha.id}`)).body.conversation.owner).toBe(alpha.id);
  expect((await alpha.connection.conversationAction(web, "owner", { owner: "carol" })).conversation.owner).toBe("carol");
  expect((await owner("carol", "")).body.conversation).not.toHaveProperty("owner");
});
