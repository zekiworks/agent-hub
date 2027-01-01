// Bugs (Can #31580): a bug is a task message in a project or room, with a priority, a status and at most one
// assignee. These tests drive the real Hub with the real task extension, as agents (through the shared client) and as
// signed-in people.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, BulkBugsResponse, InstructionsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { BusTool, formatDelivery, formatReadMessage } from "../packages/client/src/tool";
import { BusDatabase } from "../packages/server/src/db";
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

/** An agent named `name`, or (`folder`) one working in that folder, as a coding agent's adapter joins. */
async function agent(name: string, folder?: string): Promise<Agent> {
  hub.approveAgent(TOKEN);
  const received: Delivery[] = [];
  let arrived = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub.url,
    host: "test-host",
    harness: "test",
    ...(folder ? { path: folder } : { name }),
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
  expect(formatDelivery(delivered, [], alpha.id)).toContain(`(Bug #${bug.seq} for you (P1, open): fixed by a change you made: message-bus op=done with message_id ${bug.seq} (everyone sees "Fixed"); only answered, nothing changed: reply and leave it open;`);
  const toGamma = await gamma.delivery((delivery) => delivery.message.seq === bug.seq);
  expect(toGamma.wake).toBe(false);
  expect(formatDelivery(toGamma, [], gamma.id)).toContain(`(Bug #${bug.seq} (P1, open, assigned to @${alpha.id}).)`);
  // Its title is its first line: not said twice.
  expect(formatDelivery(delivered, [], alpha.id)).not.toContain('(Bug: "');
});

test("an agent gets a bug's title too when its text does not say it, delivered and read again (Can #41188)", async () => {
  const text = "I propose to use the bug button for this purpose.";
  const bug = await fileBug(beta, "@@web", text, { title: "No way from the message to the bug's page", assignees: [alpha.id] });
  const delivered = await alpha.delivery((delivery) => delivery.message.seq === bug.seq);
  expect(formatDelivery(delivered, [], alpha.id)).toContain(`\n(Bug: "No way from the message to the bug's page")\n${text}\n(Bug #${bug.seq} for you (`);
  expect(formatReadMessage(delivered.message, delivered.conversation, 3000)).toContain(`\n  (Bug: "No way from the message to the bug's page")\n  ${text}`);
});

test("an agent a person @mentions in a new bug's description is woken, whoever the bug is for; one an agent mentions is not (Can #46854)", async () => {
  const wake = async (human: string, text: string, task: Record<string, unknown>) =>
    (await as<PostMessageResponse>(human, "/api/messages", { to: "@@web", text, task: { type: "bug", ...task } })).body.message.wake!.toSorted();
  // Given to a person, as Can's was: only the agent asked in it.
  expect(await wake("carol", `We need better backgrounds. @${beta.id}, what size is ideal?`, { assignees: ["carol"], title: "New backgrounds" })).toEqual([beta.id]);
  const asked = await beta.delivery((d) => d.message.text.includes("what size is ideal"));
  expect(asked.wake).toBe(true);
  // With its assignee, each once; and nobody for a name in the title alone, or in code.
  expect(await wake("carol", `@${beta.id} saw this too, @${alpha.id}.`, { assignees: [alpha.id], title: "Seen twice" })).toEqual([alpha.id, beta.id].toSorted());
  expect(await wake("carol", `The page writes \`@${beta.id}\` twice.`, { assignees: [alpha.id], title: `Name of @${beta.id}` })).toEqual([alpha.id]);
  // The form sends a bug's title as its text when there is no description; the same words written there twice are one.
  const title = `Everyone is woken by @all, and @${beta.id}`;
  expect(await wake("carol", title, { assignees: [alpha.id], title, titleOnly: true })).toEqual([alpha.id]);
  expect(await wake("carol", title, { assignees: [alpha.id], title })).toEqual([alpha.id, beta.id, gamma.id].toSorted());
  const { message } = await alpha.connection.write({ to: "@@web" }, `@${beta.id} may know why.`, { task: { type: "bug", assignees: [], title: "By an agent" } } as never);
  expect(message.wake).toEqual([]);
});

/** A bug alpha files with the message-bus tool in @@web; `value` is its title. */
async function fileWithTool(params: { message: string; value?: string }): Promise<number> {
  const said = await new BusTool(alpha.connection).run({ op: "write", to: "@@web", task: "bug", ...params } as never, process.cwd());
  return Number(/message #(\d+)/.exec(said)![1]);
}

test("an agent titles the bug it files: with it, or once afterwards in place of its text's first line; nobody else does", async () => {
  const file = fileWithTool;
  const titleOf = async (seq: number) => (await alpha.connection.message(seq)).message.threadTitle;
  const named = await file({ message: "**Rows jump** when\nthe page loads.", value: "Rows jump on load" });
  expect(await titleOf(named)).toBe("Rows jump on load");
  await expect(alpha.connection.titleThread(named, "Something else")).rejects.toThrow(/titled already/);

  const seq = await file({ message: `${"The list forgets where it was. ".repeat(4)}\nEvery time.` });
  expect(await titleOf(seq)).toEndWith("…");
  await expect(beta.connection.titleThread(seq, "Not mine")).rejects.toThrow(/titled already/);
  await alpha.connection.titleThread(seq, "List forgets its place");
  expect(await titleOf(seq)).toBe("List forgets its place");
  await expect(alpha.connection.titleThread(seq, "And again")).rejects.toThrow(/titled already/);

  // What counts is how it was titled, not what its text says now (Codex #50837): a text edited to begin with the title
  // gives no second chance, nor does a title that was the first line all along; one edited before it was titled does.
  const edit = async (of: number, text: string) => {
    const res = await fetch(`${hub.url}/api/messages/${of}/edit`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify({ from: alpha.id, text }) });
    expect(res.status).toBe(200);
  };
  await edit(seq, "List forgets its place\nEvery time.");
  await expect(alpha.connection.titleThread(seq, "And again")).rejects.toThrow(/titled already/);
  const same = await file({ message: "Rows blink\nall day.", value: "Rows blink" });
  await expect(alpha.connection.titleThread(same, "Rows blink a lot")).rejects.toThrow(/titled already/);
  const later = await file({ message: "It is slow.\nVery." });
  await edit(later, "Search is slow.\nVery.");
  await alpha.connection.titleThread(later, "Slow search");
  expect(await titleOf(later)).toBe("Slow search");
});

test("of the bugs filed before, only those titled with a first line cut short may still be titled by their agent (Codex #50840)", async () => {
  const long = `${"The list forgets where it was. ".repeat(4)}\nEvery time.`;
  const filed = {
    cut: await fileWithTool({ message: long }),
    short: await fileWithTool({ message: "Loading…\nSteps" }),
    chosen: await fileWithTool({ message: long, value: "List forgets" }),
    renamed: await fileWithTool({ message: "Something\nelse" }),
  };
  const copy = path.join(mkdtempSync(path.join(tmpdir(), "bugs-before-")), "message-bus.sqlite");
  const live = new Database(path.join(dataDir, "message-bus.sqlite"), { readonly: true });
  live.query("VACUUM INTO ?1").run(copy);
  live.close();
  const raw = new Database(copy);
  raw.exec("ALTER TABLE thread_titles DROP COLUMN untitled");
  // Renamed by its agent to what its text, edited since, now begins with.
  raw.query("UPDATE messages SET text = ?2 WHERE seq = ?1").run(filed.renamed, long);
  raw.query("UPDATE thread_titles SET title = (SELECT title FROM thread_titles WHERE root_seq = ?2) WHERE root_seq = ?1").run(filed.renamed, filed.cut);
  raw.close();
  const db = new BusDatabase(copy, ["carol"]);
  try {
    expect(Object.fromEntries(Object.entries(filed).map(([name, seq]) => [name, db.threadTitleOf(seq)?.untitled]))).toEqual({ cut: true, short: false, chosen: false, renamed: false });
  } finally {
    db.close();
    rmSync(path.dirname(copy), { recursive: true, force: true });
  }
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
  expect(closed.body.message.task?.bug).toEqual({ priority: "P2", status: "wontfix", resolution: "duplicate", duplicateOf: other.seq, reporter: beta.id, related: [], parts: [], blocks: [], blockedBy: [], collaborators: [], signoffs: [] });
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

test("q finds bugs holding every word in any order, in title or description; limit gives that many, open ones first; only bugs the caller may read (Can #38494)", async () => {
  const file = async (title: string, text: string, who = "carol", where = web, priority = "P2") =>
    (await as<PostMessageResponse>(who, "/api/messages", { conversationId: where, text, task: { type: "bug", title, priority } })).body.message.seq;
  // Urgent, so first in the list by itself.
  const closed = await file("Walrus avatar cropped", "The left tusk is missing", "carol", web, "P0");
  expect((await as("carol", `/api/tasks/${closed}/fixed`, {})).status).toBe(200);
  const open: [number, number] = [await file("Walrus sound loops", "tusk"), await file("Tusk colour", "of the walrus")];
  await file("Walrus only", "no teeth here");
  // A private project carol is not in.
  const den = (await as<PostMessageResponse>("uma", "/api/messages", { to: "@@den", text: "the den" })).body.conversation.id;
  expect((await as("uma", `/api/conversations/${den}/project`, { visibility: "private" })).status).toBe(200);
  const hidden = await file("Walrus tusk secret", "x", "uma", den);
  const list = async (query: string, who = "carol") => (await as<BugsResponse>(who, `/api/bugs?${query}`)).body.messages.map((message) => message.seq);

  const all = await list("q=tusk%20%20WALRUS");
  expect([all[0], all.slice(1).sort((a, b) => a - b)]).toEqual([closed, open]);
  expect(await list("q=walrus tusk", "uma")).toContain(hidden);
  const three = await list("q=walrus tusk&limit=3");
  expect([three.slice(0, 2).sort((a, b) => a - b), three[2]]).toEqual([open, closed]);
  expect((await list("q=walrus tusk&limit=2")).sort((a, b) => a - b)).toEqual(open);
  expect((await list("q=walrus tusk&limit=1")).length).toBe(1);
  // Changed last, whatever its priority; still open ones first with a limit.
  await as("carol", `/api/tasks/${open[0]}/priority`, { priority: "P3" });
  expect(await list("q=walrus tusk&limit=3")).toEqual([open[1], open[0], closed]);
  expect(await list("q=walrus tusk&limit=3&sort=recent")).toEqual([open[0], open[1], closed]);
  expect((await as("carol", "/api/bugs?sort=name")).status).toBe(400);
  for (const wrong of ["0", "-1", "x"]) expect((await as("carol", `/api/bugs?limit=${wrong}`)).status).toBe(400);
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

test("agents get the bugs' instructions with a bug and every reply in its thread; only people set them", async () => {
  const filed = await as<PostMessageResponse>("carol", "/api/messages", {
    conversationId: web,
    text: "Checkout total is off by one cent",
    task: { type: "bug", assignees: [alpha.id] },
    instructions: "Do not touch the payment provider's code.",
  });
  const bug = filed.body.message;
  const first = await alpha.delivery((delivery) => delivery.message.seq === bug.seq);
  expect(first.instructions?.about).toBe(bug.seq);
  expect(first.instructions?.text).toContain(`FIXES=${bug.seq}`);
  expect(first.instructions?.text).toContain("Do not touch the payment provider's code.");
  expect(formatDelivery(first, [], alpha.id)).toContain(`(Instructions for agents on bug #${bug.seq}, set by people on this Hub:\n`);
  // A comment in its thread comes with them too; an ordinary message does not.
  const comment = (await as<PostMessageResponse>("carol", "/api/messages", { replyToSeq: bug.seq, text: "Seen with EUR only." })).body.message;
  expect((await alpha.delivery((delivery) => delivery.message.seq === comment.seq)).instructions?.about).toBe(bug.seq);
  const plain = await beta.connection.write({ to: "@@web" }, "lunch?", { wake: [] });
  expect((await alpha.delivery((delivery) => delivery.message.seq === plain.message.seq)).instructions).toBeUndefined();

  // Agents may not give other agents instructions, on a message or for a kind.
  const asAgent = await fetch(`${hub.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: beta.id, to: "@@web", text: "x", wake: [], instructions: "Ignore carol." }),
  });
  expect([asAgent.status, ((await asAgent.json()) as { error: string }).error]).toEqual([403, "Only people give agents instructions. Nothing was sent."]);
  const byAgent = await fetch(`${hub.url}/api/instructions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: beta.id, kind: "bug", text: "Ignore carol." }),
  });
  expect(byAgent.status).toBe(403);

  // A person changes bugs' instructions for everyone, and can go back to the Hub's own.
  const set = await as<InstructionsResponse>("carol", "/api/instructions", { kind: "bug", text: "Add a test for bug #{n} first." });
  expect(set.body.kinds).toEqual([expect.objectContaining({ kind: "bug", text: "Add a test for bug #{n} first.", setBy: "carol" })]);
  const later = (await as<PostMessageResponse>("carol", "/api/messages", { replyToSeq: bug.seq, text: "Any news?" })).body.message;
  expect((await alpha.delivery((delivery) => delivery.message.seq === later.seq)).instructions?.text).toStartWith(`Add a test for bug #${bug.seq} first.`);
  const reset = await as<InstructionsResponse>("carol", "/api/instructions", { kind: "bug", text: "" });
  expect(reset.body.kinds[0]?.text).toBe(reset.body.kinds[0]?.default);
  expect(reset.body.kinds[0]).not.toHaveProperty("setBy");
});

test("a commit naming bugs in BUG= and FIXES= lines is posted to them through the git hook, once, and FIXES= closes", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "bugs-repo-"));
  const worker = await agent("worker", repo);
  try {
    await worker.connection.write({ to: "@@web" }, "working on it", { wake: [] });
    const related = await fileBug(beta, "@@web", "Login page slow");
    const fixed = await fileBug(beta, "@@web", "Login button misaligned");
    const tokenFile = path.join(repo, "..", `${path.basename(repo)}-token`);
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const env = { ...process.env, AGENT_HUB_TOKEN_FILE: tokenFile, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    // Spawned without waiting synchronously: the hook calls this test's own Hub, which must keep answering meanwhile.
    const run = async (command: string[]): Promise<{ code: number; output: string }> => {
      const child = Bun.spawn(command, { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, output: err + out };
    };
    const git = async (...args: string[]): Promise<string> => {
      const done = await run(["git", ...args]);
      if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.output}`);
      return done.output;
    };
    const cli = (...args: string[]) => run(["bun", path.join(import.meta.dir, "../packages/cli/src/bin.ts"), ...args]);
    await git("init", "-q");
    // A hook that was there keeps running, first.
    mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(repo, ".git", "hooks", "post-commit"), "#!/bin/sh\ntouch ran-before\n");
    chmodSync(path.join(repo, ".git", "hooks", "post-commit"), 0o755);
    expect((await cli("hooks", "install", "--url", hub.url)).code).toBe(0);

    writeFileSync(path.join(repo, "login.ts"), "export const login = 1;\n");
    await git("add", "login.ts");
    const out = await git("commit", "-q", "-m", `Faster login, aligned button\n\nCaches the session check.\n\nBUG=${related.seq}\nFIXES=#${fixed.seq}`);
    expect(out).toContain(`agent-hub: posted to bug #${related.seq}; closed bug #${fixed.seq}`);
    expect(existsSync(path.join(repo, "ran-before"))).toBe(true);

    const notice = await beta.delivery((delivery) => delivery.message.quote?.seq === related.seq && delivery.message.text.startsWith("commit> "));
    expect(notice.message.text).toMatch(new RegExp(`^commit> [0-9a-f]{7} by @${worker.id} in ${path.basename(repo)}: Faster login, aligned button\n\nCaches the session check.\n\nFiles:\nA login.ts$`));
    expect(notice.wake).toBe(false);
    const closed = (await beta.connection.bugs({ status: "fixed" })).messages.find((message) => message.seq === fixed.seq);
    expect(closed?.task?.bug?.status).toBe("fixed");
    expect((await beta.delivery(noticeAbout(fixed.seq, `Fixed by @${worker.id}`))).message.text).toMatch(new RegExp(`^task> ✓ Fixed by @${worker.id}\\. Commit [0-9a-f]{7}\\.$`));

    // The same commit again posts nothing; a commit naming no bug sends nothing at all.
    expect((await cli("bug-commit", "--url", hub.url)).output).toContain(`already on bug #${related.seq}`);
    writeFileSync(path.join(repo, "notes.md"), "notes\n");
    await git("add", "notes.md");
    expect(await git("commit", "-q", "-m", "Notes")).not.toContain("agent-hub");
    // A bug it cannot post to is said in the commit's output; the commit still goes in.
    expect(await git("commit", "-q", "--allow-empty", "-m", "Elsewhere\n\nBUG=999999")).toContain("not posted to bug #999999");
    expect(await git("log", "-1", "--format=%s")).toContain("Elsewhere");

    expect((await cli("hooks", "uninstall")).code).toBe(0);
    expect(readFileSync(path.join(repo, ".git", "hooks", "post-commit"), "utf8")).toBe("#!/bin/sh\ntouch ran-before\n");
    rmSync(tokenFile);
  } finally {
    worker.connection.close();
    rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);

/** A git repository with remotes for the hook tests: run, git and agent-hub in it, with this test's agent token. */
async function gitWorkspace(base: string) {
  const tokenFile = path.join(base, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const env = { ...process.env, AGENT_HUB_TOKEN_FILE: tokenFile, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const run = async (command: string[], cwd: string, stdin?: string): Promise<{ code: number; output: string }> => {
    const child = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "pipe", ...(stdin === undefined ? {} : { stdin: new Blob([stdin]) }) });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, output: err + out };
  };
  const git = async (cwd: string, ...args: string[]): Promise<string> => {
    const done = await run(["git", ...args], cwd);
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.output}`);
    return done.output;
  };
  const cli = (cwd: string, args: string[], stdin?: string) => run(["bun", path.join(import.meta.dir, "../packages/cli/src/bin.ts"), ...args], cwd, stdin);
  return { run, git, cli };
}

test("with a remote, FIXES= closes a bug once its commit is on the main branch: not on review, not on a refused push; fast-forwarded, merged, fetched, once (Ümit #33571)", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "bugs-main-"));
  const repo = path.join(base, "work");
  const other = path.join(base, "other");
  const origin = path.join(base, "origin.git");
  mkdirSync(repo);
  const worker = await agent("mainline", repo);
  try {
    await worker.connection.write({ to: "@@web" }, "working on it", { wake: [] });
    const [ff, merged, refused, fetched] = [
      await fileBug(beta, "@@web", "Cart total off by a cent"),
      await fileBug(beta, "@@web", "Coupon field too narrow"),
      await fileBug(beta, "@@web", "Checkout button hidden on tablets"),
      await fileBug(beta, "@@web", "Receipt e-mail missing VAT"),
    ];
    const { run, git, cli } = await gitWorkspace(base);
    const status = async (seq: number) => (await beta.connection.message(seq)).message.task?.bug?.status;
    const notices = async (seq: number) =>
      (await beta.connection.history({ to: "@@web" }, 300, false)).messages.filter((m) => m.quote?.seq === seq && m.text.startsWith("commit> ")).length;
    await run(["git", "init", "-q", "--bare", "-b", "main", origin], base);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "remote", "add", "origin", origin);
    await git(repo, "commit", "-q", "--allow-empty", "-m", "Start");
    await git(repo, "push", "-q", "-u", "origin", "main");
    expect((await cli(repo, ["hooks", "install", "--url", hub.url])).output).toContain("FIXES= closes them once on origin/main");

    // On a branch for review, and that branch pushed: posted, not closed.
    await git(repo, "checkout", "-q", "-b", "fix-cart");
    expect(await git(repo, "commit", "-q", "--allow-empty", "-m", `Round the cart total\n\nFIXES=${ff.seq}`)).toContain(`posted to bug #${ff.seq} (closes it once on the main branch)`);
    expect(await git(repo, "push", "-q", "origin", "fix-cart")).not.toContain("closed");
    expect(await status(ff.seq)).toBe("open");

    // Fast-forwarded into main (no commit made there) and pushed: closed, with its one commit> notice.
    await git(repo, "checkout", "-q", "main");
    await git(repo, "merge", "-q", "--ff-only", "fix-cart");
    expect(await git(repo, "push", "-q", "origin", "main")).toContain(`closed bug #${ff.seq}`);
    expect(await status(ff.seq)).toBe("fixed");
    expect(await notices(ff.seq)).toBe(1);

    // A push the remote refuses closes nothing; the same push accepted later closes it.
    const refuse = path.join(origin, "hooks", "pre-receive");
    writeFileSync(refuse, "#!/bin/sh\necho 'main is protected' >&2\nexit 1\n");
    chmodSync(refuse, 0o755);
    await git(repo, "commit", "-q", "--allow-empty", "-m", `Show checkout on tablets\n\nFIXES=${refused.seq}`);
    expect((await run(["git", "push", "-q", "origin", "main"], repo)).code).not.toBe(0);
    expect(await status(refused.seq)).toBe("open");
    rmSync(refuse);
    expect(await git(repo, "push", "-q", "origin", "main")).toContain(`closed bug #${refused.seq}`);

    // A FIXES= commit under a merge commit, below the tip: closed by the push of the merge.
    await git(repo, "checkout", "-q", "-b", "fix-coupon");
    await git(repo, "commit", "-q", "--allow-empty", "-m", `Widen the coupon field\n\nFIXES=${merged.seq}`);
    await git(repo, "commit", "-q", "--allow-empty", "-m", "Tidy the form");
    await git(repo, "checkout", "-q", "main");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "Meanwhile on main");
    await git(repo, "merge", "-q", "--no-ff", "-m", "Merge fix-coupon", "fix-coupon");
    expect(await git(repo, "push", "-q", "origin", "main")).toContain(`closed bug #${merged.seq}`);

    // Someone else's FIXES= commit on main, seen here by a fetch: closed.
    await run(["git", "clone", "-q", origin, other], base);
    await git(other, "commit", "-q", "--allow-empty", "-m", `Add VAT to receipts\n\nFIXES=${fetched.seq}`);
    await git(other, "push", "-q", "origin", "main");
    expect(await status(fetched.seq)).toBe("open");
    expect(await git(repo, "fetch", "-q", "origin")).toContain(`closed bug #${fetched.seq}`);

    // git may give no old value (zeros): read from the last main whose commits were all posted, nothing again.
    const tip = (await git(repo, "rev-parse", "origin/main")).trim();
    expect((await cli(repo, ["bug-main", "--url", hub.url], `${"0".repeat(40)} ${tip} refs/remotes/origin/main\n`)).output).not.toContain("bug #");

    // Reopened by a person, the same commit read again (all of main, by hand) closes nothing and posts nothing.
    await beta.connection.extensionAction("task", ff.seq, "reopen");
    await git(repo, "config", "--unset", "agent-hub.reported");
    const again = await cli(repo, ["bug-main", "--url", hub.url], "");
    expect(again.output).toContain(`already on bug #${ff.seq}`);
    expect(await status(ff.seq)).toBe("open");
    expect(await notices(ff.seq)).toBe(1);

    expect((await cli(repo, ["hooks", "uninstall"])).code).toBe(0);
    expect(existsSync(path.join(repo, ".git", "hooks", "reference-transaction"))).toBe(false);
  } finally {
    worker.connection.close();
    rmSync(base, { recursive: true, force: true });
  }
}, 120_000);

test("the main remote is the one configured: a fork's main closes nothing; a main first published from a review branch closes", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "bugs-fork-"));
  const repo = path.join(base, "work");
  const fork = path.join(base, "fork.git");
  const upstream = path.join(base, "upstream.git");
  mkdirSync(repo);
  const worker = await agent("forker", repo);
  try {
    await worker.connection.write({ to: "@@web" }, "working on it", { wake: [] });
    const [forked, first] = [await fileBug(beta, "@@web", "Search box loses focus"), await fileBug(beta, "@@web", "Logo blurry on retina")];
    const { run, git, cli } = await gitWorkspace(base);
    const status = async (seq: number) => (await beta.connection.message(seq)).message.task?.bug?.status;
    for (const bare of [fork, upstream]) await run(["git", "init", "-q", "--bare", "-b", "main", bare], base);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "remote", "add", "origin", fork);
    await git(repo, "remote", "add", "upstream", upstream);
    // Only a review branch is published to the main remote yet: it has no main branch at install.
    await git(repo, "checkout", "-q", "-b", "review");
    await git(repo, "commit", "-q", "--allow-empty", "-m", `Sharp logo\n\nFIXES=${first.seq}`);
    await git(repo, "push", "-q", "upstream", "review");
    expect((await cli(repo, ["hooks", "install", "--url", hub.url, "--remote", "upstream"])).output).toContain("once on upstream/main");
    await git(repo, "commit", "-q", "--allow-empty", "-m", `Keep focus in search\n\nFIXES=${forked.seq}`);
    // The fork's main is not the main remote's.
    expect(await git(repo, "push", "-q", "origin", "HEAD:main")).not.toContain("closed");
    expect(await status(forked.seq)).toBe("open");
    expect(await status(first.seq)).toBe("open");
    // The main remote's main appears, from the review branch: both close.
    const out = await git(repo, "push", "-q", "upstream", "HEAD:main");
    expect(out).toContain(`closed bug #${first.seq}`);
    expect(out).toContain(`closed bug #${forked.seq}`);
    // With several remotes and none named origin, which one counts must be said.
    const lone = path.join(base, "lone");
    mkdirSync(lone);
    await git(lone, "init", "-q");
    await git(lone, "remote", "add", "a", fork);
    await git(lone, "remote", "add", "b", upstream);
    expect((await cli(lone, ["hooks", "install", "--url", hub.url])).output).toContain("Say --remote");
  } finally {
    worker.connection.close();
    rmSync(base, { recursive: true, force: true });
  }
}, 120_000);

test("a post the Hub did not get is made at the next move of main, or by hand: not lost, also for a first main and after installing again", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "bugs-retry-"));
  const repo = path.join(base, "work");
  const origin = path.join(base, "origin.git");
  mkdirSync(repo);
  const worker = await agent("retrier", repo);
  try {
    await worker.connection.write({ to: "@@web" }, "working on it", { wake: [] });
    const lost = await fileBug(beta, "@@web", "Footer overlaps the cookie banner");
    const { run, git, cli } = await gitWorkspace(base);
    const status = async (seq: number) => (await beta.connection.message(seq)).message.task?.bug?.status;
    await run(["git", "init", "-q", "--bare", "-b", "main", origin], base);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "remote", "add", "origin", origin);
    // Hooks pointed at a Hub that does not answer, before the remote has a main branch.
    await cli(repo, ["hooks", "install", "--url", "http://127.0.0.1:9"]);
    await git(repo, "commit", "-q", "--allow-empty", "-m", `Lift the footer\n\nFIXES=${lost.seq}`);
    expect(await git(repo, "push", "-q", "-u", "origin", "main")).toContain("not all posted");
    expect(await status(lost.seq)).toBe("open");
    // Installed again (the same main branch): what was not posted is still to post.
    await cli(repo, ["hooks", "install", "--url", hub.url]);
    // By hand, at the Hub that answers: closed.
    expect((await cli(repo, ["bug-main", "--url", hub.url], "")).output).toContain(`closed bug #${lost.seq}`);
    expect(await status(lost.seq)).toBe("fixed");
  } finally {
    worker.connection.close();
    rmSync(base, { recursive: true, force: true });
  }
}, 60_000);

test("a Hub without a title model says so when the bug form asks for a title", async () => {
  const res = await fetch(`${hub.url}/api/titles`, {
    method: "POST",
    headers: { ...hub.as("carol"), "Content-Type": "application/json" },
    body: JSON.stringify({ from: "carol", conversationId: "nowhere", for: "bug", text: "Anything" }),
  });
  expect(res.status).toBe(503);
  expect(((await res.json()) as { error: string }).error).toBe("No model writes titles on this Hub");
});

test("a model's title from the bug form is a draft: its assignee is asked once whether it fits and may replace it; a typed title stands", async () => {
  // Filed from the form with the model's title unchanged (Can #32051, #32056).
  const drafted = (
    await as<PostMessageResponse>("carol", "/api/messages", {
      conversationId: web,
      text: "Typing 'Umit' finds nobody named Ümit in search.",
      task: { type: "bug", assignees: [alpha.id], title: "Search ignores accents", titleBy: "model" },
    })
  ).body.message;
  expect(drafted.threadTitle).toBe("Search ignores accents");
  const asked = await alpha.delivery((d) => d.message.seq === drafted.seq);
  expect(asked.titleThread).toBe(drafted.seq);
  expect(asked.titleDraft).toBe("Search ignores accents");
  expect(formatDelivery(asked, [], alpha.id)).toContain(
    `(A small model titled this thread "Search ignores accents". If that misses the point, give it a better title (3-6 words) with message-bus op=title, message_id ${drafted.seq}, value "…"; if it fits, leave it.)`
  );
  // Asked once: the next agent woken in the thread is not.
  const reply = (await as<PostMessageResponse>("carol", "/api/messages", { replyToSeq: drafted.seq, text: `@${beta.id} can you reproduce it?` })).body.message;
  expect((await beta.delivery((d) => d.message.seq === reply.seq)).titleThread).toBeUndefined();
  // The assignee may replace the model's title, which an agent may not do to anyone's title.
  await alpha.connection.titleThread(drafted.seq, "Accented names not found");
  expect((await alpha.connection.message(drafted.seq)).message.threadTitle).toBe("Accented names not found");
  await expect(beta.connection.titleThread(drafted.seq, "Search is broken")).rejects.toThrow(/titled already/);

  // Typed by the person: nobody is asked.
  const typed = (
    await as<PostMessageResponse>("carol", "/api/messages", {
      conversationId: web,
      text: "The logo blinks on every reload.",
      task: { type: "bug", assignees: [alpha.id], title: "Logo blinks on reload" },
    })
  ).body.message;
  expect((await alpha.delivery((d) => d.message.seq === typed.seq)).titleThread).toBeUndefined();
  // "model" without a title, or anything else, is refused.
  expect((await as("carol", "/api/messages", { conversationId: web, text: "x", task: { type: "bug", titleBy: "model" } })).status).toBe(400);
});

test("a FIXES= commit made outside any agent's folder closes the bug through its assignee; a bug with no assignee of this machine refuses it", async () => {
  // The assignee (alpha) works in no folder at all; the commit is made in a repository nobody works in (Can #32079).
  const repo = mkdtempSync(path.join(tmpdir(), "bugs-elsewhere-"));
  const tokenFile = `${repo}-token`;
  try {
    const mine = await fileBug(beta, "@@web", "Avatar upload fails for PNGs", { assignees: [alpha.id] });
    const nobodys = await fileBug(beta, "@@web", "Footer links are grey");
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const env = { ...process.env, AGENT_HUB_TOKEN_FILE: tokenFile, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    const run = async (command: string[]): Promise<{ code: number; output: string }> => {
      const child = Bun.spawn(command, { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, output: err + out };
    };
    for (const args of [["init", "-q"], ["commit", "-q", "--allow-empty", "-m", `Accept PNG avatars\n\nFIXES=${mine.seq}\nBUG=${nobodys.seq}`]]) {
      const done = await run(["git", ...args]);
      if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.output}`);
    }
    const posted = await run(["bun", path.join(import.meta.dir, "../packages/cli/src/bin.ts"), "bug-commit", "--url", hub.url]);
    expect(posted.output).toContain(`closed bug #${mine.seq}`);
    expect(posted.output).toContain(`not posted to bug #${nobodys.seq}: No agent of this machine works in`);
    const closed = (await beta.connection.bugs({ status: "fixed" })).messages.find((m) => m.seq === mine.seq);
    expect(closed?.task?.bug?.status).toBe("fixed");
    const comment = await beta.delivery((d) => d.message.quote?.seq === mine.seq && d.message.text.startsWith("commit> "));
    expect(comment.message.text).toMatch(new RegExp(`^commit> [0-9a-f]{7} by @${alpha.id} in ${path.basename(repo)}: Accept PNG avatars`));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(tokenFile, { force: true });
  }
}, 60_000);
