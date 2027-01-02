// A person deletes or moves an agent's message, not only their own (Can #36411: "Move and delete makes sense; edit
// requires more justification"): in a conversation they are in, never @system's notices, and never by an agent; an
// agent's task and another person's message in a room they move (Ümit #40716, Can #40910: move-answered.test.ts) but do not
// delete. A deletion says who deleted it, to people and to agents; a move to another room names whose message it was. Editing stays its writer's.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse, MoveMessageResponse, PostMessageResponse, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { setRole } from "../packages/server/src/auth";
import { BusTool } from "../packages/client/src/tool";
import { getJson, postJson, startBus, startTaskExtension, viewerSocket, type TaskExtension } from "./helpers";

interface Agent {
  id: string;
  conn: BusConnection;
}

let dataDir = "";
let taskExt: TaskExtension;
let bus: BusServerHandle;
let alpha: Agent;
let beta: Agent;
/** @@shop: carol's project with uma, alpha and beta in it. */
let shop = "";

async function agent(name: string): Promise<Agent> {
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({ url: bus.url, host: "h1", harness: "omp", path: `/tmp/moderate/${name}`, onJoined: (id) => joined.resolve(id), onDeliver: async () => {} });
  conn.connect();
  return { id: await joined.promise, conn };
}

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

/** An agent's message in @@shop (tasks need the task extension: this Hub has it). */
const said = async (by: Agent, text: string, task?: Record<string, unknown>): Promise<number> =>
  (await send({ from: by.id, to: "@@shop", text, wake: [], ...(task ? { task } : {}) })).message.seq;

const del = (seq: number, from: string): Promise<Response> => postJson(bus, `/api/messages/${seq}/delete`, { from });
const moveTo = (seq: number, from: string, body: { intoThread?: number; toConversationId?: string; withAnswers?: boolean }): Promise<Response> =>
  postJson(bus, `/api/messages/${seq}/move`, { from, ...body });
const statusAndText = async (res: Response): Promise<[number, string]> => [res.status, await res.text()];

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-moderate-"));
  taskExt = await startTaskExtension(dataDir);
  // A wake budget of 1, its held wakes released at once: an agent's second wake in a row makes @system answer it with a
  // delayed turn (wakes>), a notice under an agent's message.
  bus = startBus({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    humans: ["carol", "uma", "dan"],
    taskExtension: taskExt.url,
    wakeBudget: 1,
    wakeQueue: { checkMs: 20, releaseMs: 50 },
  });
  [alpha, beta] = [await agent("alpha"), await agent("beta")];
  shop = (await send({ from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  expect((await postJson(bus, `/api/conversations/${shop}/members`, { from: "carol", ids: ["uma", alpha.id, beta.id] })).status).toBe(200);
}, 30_000);

afterAll(async () => {
  alpha?.conn.close();
  beta?.conn.close();
  await bus?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test("a person in the room deletes an agent's message: it shows as deleted by them, live, in replies' quotes and to agents reading it (Can #36411)", async () => {
  const seq = await said(alpha, "the till total is 41.20");
  const reply = await send({ from: "uma", replyToSeq: seq, text: "that is wrong" });
  // uma's open page hears of it.
  const viewer = viewerSocket(bus, "uma");
  const changed = Promise.withResolvers<Message>();
  viewer.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as ViewerServerFrame;
    if (frame.type === "changed" && frame.message.seq === seq) changed.resolve(frame.message);
  });
  const opened = Promise.withResolvers<void>();
  viewer.addEventListener("open", () => opened.resolve(), { once: true });
  try {
    await opened.promise;
    const res = await del(seq, "carol");
    expect(res.status).toBe(200);
    const { message } = (await res.json()) as { message: Message };
    expect(message).toMatchObject({ seq, from: alpha.id, text: "", deletedBy: "carol" });
    expect(message.deletedAt).toBeNumber();
    expect(await changed.promise).toMatchObject({ seq, deletedBy: "carol" });
  } finally {
    viewer.close();
  }
  const quoted = await getJson<{ message: Message }>(bus, `/api/messages/${reply.message.seq}`, "uma");
  expect(quoted.message.quote).toMatchObject({ seq, deletedBy: "carol" });
  // What an agent gets reading it with the message-bus tool: the message and the reply's quote say who deleted it.
  const tool = new BusTool(beta.conn);
  expect(await tool.run({ op: "show", message_id: seq }, dataDir)).toContain("(Deleted by @carol.)");
  expect(await tool.run({ op: "history", to: "@@shop", limit: 5 }, dataDir)).toContain(`↩ re #${seq} @${alpha.id}: (deleted by @carol)`);
  // An agent's own deletion stays its writer's, as before.
  const own = await said(alpha, "scratch that");
  const ownRes = await del(own, alpha.id);
  expect(ownRes.status).toBe(200);
  expect(((await ownRes.json()) as { message: Message }).message.deletedBy).toBeUndefined();
  expect(await tool.run({ op: "show", message_id: own }, dataDir)).toContain("(Deleted by its writer.)");
});

test("a person in the room moves an agent's message into a thread and to another room; the note left behind says whose it was (Can #36411)", async () => {
  const root = (await send({ from: "carol", conversationId: shop, text: "stock counts" })).message.seq;
  expect((await postJson(bus, `/api/messages/${root}/title`, { from: "carol", title: "Stock counts" })).status).toBe(200);
  const loose = await said(alpha, "shelf 3 has 12 boxes");
  const into = await moveTo(loose, "uma", { intoThread: root });
  expect(into.status).toBe(200);
  expect(((await into.json()) as MoveMessageResponse).message).toMatchObject({ seq: loose, from: alpha.id, quote: { seq: root } });

  const back = (await send({ from: "carol", to: "#back-office", text: "back office opens" })).conversation.id;
  const away = await said(alpha, "the invoices are in the drawer");
  const res = await moveTo(away, "carol", { toConversationId: back });
  expect(res.status).toBe(200);
  const body = (await res.json()) as MoveMessageResponse;
  expect(body.message).toMatchObject({ seq: away, from: alpha.id, conversationId: back });
  expect(body.note?.text).toBe(`moved> @carol moved @${alpha.id}'s message #${away} to #back-office`);
  const here = (await getJson<MessagesResponse>(bus, `/api/conversations/${shop}/messages`, "carol")).messages;
  expect(here.filter((m) => m.systemSource === "moved").map((m) => m.text)).toContain(`moved> @carol moved @${alpha.id}'s message #${away} to #back-office`);
});

test("refused (403, saying why): deleting another person's message, an agent's approval or bug; deleting or moving @system's notice, a conversation the person is not in, an agent doing it, and editing an agent's message; nothing changes (Can #36411)", async () => {
  const root = (await send({ from: "carol", conversationId: shop, text: "deliveries" })).message.seq;
  expect((await postJson(bus, `/api/messages/${root}/title`, { from: "carol", title: "Deliveries" })).status).toBe(200);
  const refusals: Array<[string, number, string]> = [];
  const refusal = async (label: string, res: Response) => {
    const [status, text] = await statusAndText(res);
    refusals.push([label, status, text]);
  };
  // Another person's message.
  const umas = (await send({ from: "uma", conversationId: shop, text: "I counted twice" })).message.seq;
  await refusal("uma's delete", await del(umas, "carol"));
  // @system's note where a moved message was.
  const mine = (await send({ from: "carol", conversationId: shop, text: "mine to move" })).message.seq;
  const lab = (await send({ from: "carol", to: "#lab", text: "lab opens" })).conversation.id;
  const note = ((await (await moveTo(mine, "carol", { toConversationId: lab })).json()) as MoveMessageResponse).note!.seq;
  await refusal("@system's delete", await del(note, "carol"));
  await refusal("@system's move", await moveTo(note, "carol", { intoThread: root }));
  // An agent's approval and bug: their writer withdraws them.
  const approval = await said(alpha, "@carol may I reorder paper?", { type: "approval", assignees: ["carol"] });
  const bug = await said(alpha, "The scale reads zero.", { type: "bug", assignees: [beta.id] });
  await refusal("approval delete", await del(approval, "carol"));
  await refusal("bug delete", await del(bug, "carol"));
  // An agents' DM she is not in: unknown to her (Can #40418), and with universal_reader hers to read only.
  const dm = (await send({ from: alpha.id, to: `@${beta.id}`, text: "between us agents", wake: [] })).message.seq;
  expect((await del(dm, "carol")).status).toBe(404);
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  setRole(db, "carol", "universal_reader", true);
  const [dmStatus, dmText] = await statusAndText(await del(dm, "carol"));
  setRole(db, "carol", "universal_reader", false);
  db.close();
  refusals.push(["agents' DM delete", dmStatus, dmText]);
  // Another agent.
  const its = await said(alpha, "alpha's count");
  const [agentStatus, agentText] = await statusAndText(await del(its, beta.id));
  refusals.push(["beta delete", agentStatus, agentText]);
  const [edit, editText] = await statusAndText(await postJson(bus, `/api/messages/${its}/edit`, { from: "carol", text: "carol's count" }));
  refusals.push(["carol edit", edit, editText]);

  expect(refusals.map(([label, status]) => [label, status])).toEqual([
    ["uma's delete", 403],
    ["@system's delete", 403],
    ["@system's move", 403],
    ["approval delete", 403],
    ["bug delete", 403],
    ["agents' DM delete", 403],
    ["beta delete", 403],
    ["carol edit", 403],
  ]);
  const why = Object.fromEntries(refusals.map(([label, , text]) => [label, text]));
  expect(why["uma's delete"]).toContain(`#${umas} is @uma's; you delete only your own messages and agents'`);
  expect(why["@system's move"]).toContain("@system's notices are not moved");
  expect(why["approval delete"]).toContain(`#${approval} is @${alpha.id}'s approval: only its writer deletes it`);
  expect(why["bug delete"]).toContain(`#${bug} is @${alpha.id}'s bug: only its writer deletes it`);
  expect(why["agents' DM delete"]).toContain("You are not in");
  expect(why["beta delete"]).toContain(`#${its} is @${alpha.id}'s; only its writer deletes it`);
  expect(why["carol edit"]).toContain("only its writer edits it");
  // Nothing changed.
  for (const seq of [umas, note, approval, bug, dm, its]) {
    // The agents' own as the agents.
    const { message } = await getJson<{ message: Message }>(bus, `/api/messages/${seq}`, seq === dm ? undefined : "uma");
    expect([seq, message.deletedAt, message.threadId]).toEqual([seq, undefined, undefined]);
  }
  expect((await getJson<{ message: Message }>(bus, `/api/messages/${its}`, "carol")).message.text).toBe("alpha's count");
});

test("an agent's message takes @system's notice under it along, into a thread and to another room; the notice alone does not move (Ümit #51364)", async () => {
  const stock = (await send({ from: "carol", to: "@@stock", text: "the stock room" })).conversation.id;
  expect((await postJson(bus, `/api/conversations/${stock}/members`, { from: "carol", ids: [alpha.id, beta.id] })).status).toBe(200);
  const root = (await send({ from: "carol", conversationId: stock, text: "counts" })).message.seq;
  expect((await postJson(bus, `/api/messages/${root}/title`, { from: "carol", title: "Counts" })).status).toBe(200);
  const lab = (await send({ from: "carol", to: "#stock-lab", text: "lab opens" })).conversation.id;
  // The second wake past the budget: @system's delayed turn for beta answers it (the room's paused notice is gone:
  // Ümit #36946), and no person replied, so it is in no thread.
  await send({ from: alpha.id, conversationId: stock, text: "beta, count shelf 1", wake: [beta.id] });
  const loose = (await send({ from: alpha.id, conversationId: stock, text: "beta, count shelf 2", wake: [beta.id] })).message.seq;
  const messages = async () => (await getJson<MessagesResponse>(bus, `/api/conversations/${stock}/messages`, "carol")).messages;
  let notice: number | undefined;
  for (const deadline = Date.now() + 5000; notice === undefined && Date.now() < deadline; await Bun.sleep(20)) {
    notice = (await messages()).find((m) => m.systemSource === "wakes" && m.quote?.seq === loose)?.seq;
  }
  expect(notice).toBeNumber();

  expect((await moveTo(notice!, "carol", { intoThread: root })).status).toBe(403);
  const read = async (seq: number) => {
    const { message } = await getJson<{ message: Message }>(bus, `/api/messages/${seq}`, "carol");
    return [message.conversationId, message.threadId, message.quote?.seq, message.movedBy];
  };
  expect((await moveTo(loose, "carol", { intoThread: root })).status).toBe(200);
  expect([await read(loose), await read(notice!)]).toEqual([[stock, root, root, "carol"], [stock, root, loose, "carol"]]);
  expect((await moveTo(loose, "carol", { toConversationId: lab, withAnswers: true })).status).toBe(200);
  expect([await read(loose), await read(notice!)]).toEqual([[lab, undefined, undefined, "carol"], [lab, loose, loose, "carol"]]);
  expect((await messages()).some((m) => m.seq === loose || m.seq === notice)).toBe(false);
});

test("an agent's message a person moved says so where it is now, on the website's data and to agents reading it, without where it was (Codex #36475)", async () => {
  const root = (await send({ from: "carol", conversationId: shop, text: "returns" })).message.seq;
  expect((await postJson(bus, `/api/messages/${root}/title`, { from: "carol", title: "Returns" })).status).toBe(200);
  const desk = (await send({ from: "carol", to: "#front-desk", text: "front desk opens" })).conversation.id;
  expect((await postJson(bus, `/api/conversations/${desk}/members`, { from: "carol", ids: [beta.id] })).status).toBe(200);
  const here = await said(alpha, "two returns came back today");
  const there = await said(alpha, "the desk lamp is broken");
  const mine = (await send({ from: "carol", conversationId: shop, text: "my own note" })).message.seq;
  expect((await moveTo(here, "uma", { intoThread: root })).status).toBe(200);
  expect((await moveTo(there, "carol", { toConversationId: desk })).status).toBe(200);
  expect((await moveTo(mine, "carol", { intoThread: root })).status).toBe(200);
  const read = async (seq: number) => (await getJson<{ message: Message }>(bus, `/api/messages/${seq}`, "carol")).message;
  expect([(await read(here)).movedBy, (await read(there)).movedBy, (await read(mine)).movedBy]).toEqual(["uma", "carol", undefined]);

  const tool = new BusTool(beta.conn);
  const shown = await tool.run({ op: "show", message_id: there }, dataDir);
  expect(shown).toContain("(Moved here by @carol, not by its writer.)");
  expect(shown).not.toContain("shop");
  const history = await tool.run({ op: "history", to: "@@shop", limit: 5 }, dataDir);
  const entry = history.slice(history.indexOf(`#${here} @${alpha.id}`));
  expect(entry).toContain("(Moved here by @uma, not by its writer.)");
  expect(history.slice(history.indexOf(`#${mine} @carol`))).not.toContain("Moved here");
});

test("a person moves an agent's thread only when all of it is theirs or agents' to move: not an agent's bug, nor one carrying another person's reply or an agent's approval, the message that keeps it named; a person's thread, another's too, carries anything (antigravity-benchmark #36903, Ümit #25686)", async () => {
  const desk = (await send({ from: "carol", to: "#thread-desk", text: "desk opens" })).conversation.id;
  const moveThread = (seq: number) => postJson(bus, `/api/messages/${seq}/move-thread`, { from: "carol", toConversationId: desk });
  const refused = (text: string) => JSON.stringify({ error: text });

  // An agent's thread with my reply and another agent's: it goes.
  const plain = await said(alpha, "the delivery came");
  await send({ from: "carol", replyToSeq: plain, text: "which boxes?" });
  await send({ from: beta.id, replyToSeq: plain, text: "the blue ones", wake: [] });
  expect((await moveThread(plain)).status).toBe(200);

  // Uma's answer in it: the thread stays, the message that keeps it named.
  const asked = await said(alpha, "the till is short");
  const hers = (await send({ from: "uma", replyToSeq: asked, text: "I counted twice" })).message.seq;
  expect(await statusAndText(await moveThread(asked))).toEqual([
    403,
    refused(`The thread #${asked} would take #${hers} along, and #${hers} is @uma's; you move only your own messages, the copies you forwarded and agents'`),
  ]);
  // An agent's bug begins its thread; an agent's approval answers in one.
  const bug = await said(alpha, "the scanner beeps twice", { type: "bug" });
  await send({ from: "carol", replyToSeq: bug, text: "since when?" });
  expect(await statusAndText(await moveThread(bug))).toEqual([403, refused(`#${bug} is @${alpha.id}'s bug: only its writer moves it`)]);
  const noted = await said(alpha, "the lights flicker");
  await send({ from: "carol", replyToSeq: noted, text: "all of them?" });
  const ask = (await send({ from: beta.id, replyToSeq: noted, text: "@carol may I call the electrician?", task: { type: "approval" }, wake: [] })).message.seq;
  expect(await statusAndText(await moveThread(noted))).toEqual([
    403,
    refused(`The thread #${noted} would take #${ask} along, and #${ask} is @${beta.id}'s approval: only its writer moves it`),
  ]);
  for (const seq of [asked, hers, bug, noted, ask]) {
    expect((await getJson<{ message: Message }>(bus, `/api/messages/${seq}`, "carol")).message.conversationId).toBe(shop);
  }

  // A person's thread, uma's too, goes with everything in it, as Move thread always moved them (Ümit #25686).
  const theirs = (await send({ from: "uma", conversationId: shop, text: "my shelf plan" })).message.seq;
  await send({ from: "carol", replyToSeq: theirs, text: "looks good" });
  await send({ from: beta.id, replyToSeq: theirs, text: "@carol may I order shelves?", task: { type: "approval" }, wake: [] });
  expect((await moveThread(theirs)).status).toBe(200);
});
