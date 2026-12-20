// Bugs linked with other bugs (Ümit #35344): two different bugs that belong together are related, both ways, and stay
// open; a bug may also be a part of a bigger bug (Ümit #35348), at most one, never in a circle, and block other bugs
// (Can #35720), never in a circle either; two bugs have one link at most. Each link and unlink posts its step line once
// in every bug it touches.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse } from "@agent-bus/protocol";
import { BusConnection } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `related-${crypto.randomUUID()}`;

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let fixer: { id: string; connection: BusConnection };
let other: { id: string; connection: BusConnection };
let shop: string;
let vault: string;

async function agent(name: string): Promise<{ id: string; connection: BusConnection }> {
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", name, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  return { id: await joined.promise, connection };
}

async function as(human: string, route: string, body?: Record<string, unknown>, on: TestHub = hub): Promise<{ status: number; body: any }> {
  const res = await fetch(`${on.url}${route}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...on.as(human) },
    ...(body ? { body: JSON.stringify({ from: human, ...body }) } : {}),
  });
  const text = await res.text();
  // A refusal says why in `error`.
  const value = text.startsWith("{") ? JSON.parse(text) : text;
  return { status: res.status, body: res.ok ? value : (value.error ?? value) };
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-related-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url, bugNudgeMinutes: 0 });
  hub.approveAgent(TOKEN);
  [fixer, other] = [await agent("fixer"), await agent("other")];
  shop = (await as("carol", "/api/messages", { to: "@@shop", text: "the shop" })).body.conversation.id;
  for (const member of [fixer, other]) await member.connection.write({ to: "@@shop" }, "here", { wake: [] });
  await as("carol", "/api/messages", { conversationId: shop, text: "uma too", wake: [] });
  await as("uma", "/api/messages", { conversationId: shop, text: "hi", wake: [] });
  // A project only uma is in: carol cannot read its bugs.
  vault = (await as("uma", "/api/messages", { to: "@@vault", text: "the vault" })).body.conversation.id;
  expect((await as("uma", `/api/conversations/${vault}/project`, { visibility: "private" })).status).toBe(200);
}, 30_000);

afterAll(async () => {
  for (const member of [fixer, other]) member?.connection.close();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A bug `who` files in `where` (the shop by default), assigned to the fixer there. */
async function bug(title: string, who = "carol", where = shop): Promise<number> {
  const filed = await as(who, "/api/messages", { conversationId: where, text: title, task: { type: "bug", title, ...(where === shop ? { assignees: [fixer.id] } : {}) } });
  expect(filed.status).toBe(200);
  return (filed.body.message as Message).seq;
}

const link = (who: string, seq: number, body: Record<string, unknown>, on: TestHub = hub) => as(who, `/api/tasks/${seq}/related`, body, on);
const fields = async (seq: number, who = "carol", on: TestHub = hub) => (await as(who, `/api/messages/${seq}`, undefined, on)).body.message.task.bug;

/** The step lines in bug `seq`'s thread that say `text` exactly. */
async function steps(seq: number, text: string, where = shop, who = "carol", on: TestHub = hub): Promise<number> {
  const thread = (await as(who, `/api/conversations/${where}/threads/${seq}/messages`, undefined, on)).body as MessagesResponse;
  return thread.messages.filter((m) => m.from === "system" && m.text === `task> ${text}`).length;
}

test("a bug linked as related shows on both bugs, each thread says so once, and unlinking from either removes both sides (Ümit #35344)", async () => {
  const [a, b, c] = [await bug("Cart total wrong"), await bug("Receipt total wrong"), await bug("Invoice total wrong")];
  // Filed before any link: none, as every bug kept before links existed reads.
  expect(await fields(a)).toMatchObject({ related: [], parts: [] });

  expect((await link("carol", a, { add: c })).status).toBe(200);
  expect((await link("carol", a, { add: b })).status).toBe(200);
  expect((await fields(a)).related).toEqual([b, c]);
  expect((await fields(b)).related).toEqual([a]);
  expect((await fields(c)).related).toEqual([a]);
  // Already linked, from either side: nothing changes, nothing is posted again.
  expect((await link("uma", b, { add: a })).status).toBe(200);
  expect(await steps(a, `Related to #${b}, by @carol.`)).toBe(1);
  expect(await steps(b, `Related to #${a}, by @carol.`)).toBe(1);
  expect(await steps(b, `Related to #${a}, by @uma.`)).toBe(0);
  // Both stay open.
  expect([(await fields(a)).status, (await fields(b)).status]).toEqual(["open", "open"]);

  expect((await link("uma", b, { remove: a })).status).toBe(200);
  expect((await fields(a)).related).toEqual([c]);
  expect((await fields(b)).related).toEqual([]);
  expect(await steps(a, `No longer related to #${b}, by @uma.`)).toBe(1);
  expect(await steps(b, `No longer related to #${a}, by @uma.`)).toBe(1);
  // Removed again: nothing to remove, nothing posted.
  expect((await link("uma", b, { remove: a })).status).toBe(200);
  expect(await steps(a, `No longer related to #${b}, by @uma.`)).toBe(1);
});

test("a bug cannot be linked with itself, with a message that is no bug, or with a number that is no message (Ümit #35344)", async () => {
  const a = await bug("Search ignores accents");
  const plain = (await as("carol", "/api/messages", { conversationId: shop, text: "just a message" })).body.message.seq as number;
  const itself = await link("carol", a, { add: a });
  expect([itself.status, itself.body]).toEqual([400, `Bug #${a} cannot be related to itself`]);
  expect((await link("carol", a, { add: a, kind: "part-of" })).body).toBe(`Bug #${a} cannot be a part of itself`);
  const notBug = await link("carol", a, { add: plain });
  expect([notBug.status, notBug.body]).toEqual([400, `#${plain} is not a bug`]);
  const unknown = await link("carol", a, { add: 99_999_999 });
  expect([unknown.status, unknown.body]).toEqual([404, "There is no bug #99999999"]);
  // Not a bug itself either way round.
  expect((await link("carol", plain, { add: a })).status).toBe(400);
  expect((await link("carol", a, {})).status).toBe(400);
  expect((await link("carol", a, { add: plain, remove: plain })).status).toBe(400);
  expect((await fields(a)).related).toEqual([]);
});

test("a bug in a room the person cannot read cannot be linked by them; one who reads both links them across rooms (Ümit #35344)", async () => {
  const a = await bug("Login slow");
  const hidden = await bug("Vault login slow", "uma", vault);
  const refused = await link("carol", a, { add: hidden });
  expect([refused.status, refused.body]).toEqual([403, `#${hidden} is in a conversation you are not in`]);
  expect((await fields(a)).related).toEqual([]);

  // uma reads both: linked across rooms, each room's thread says so.
  expect((await link("uma", a, { add: hidden })).status).toBe(200);
  expect((await fields(a)).related).toEqual([hidden]);
  expect((await fields(hidden, "uma")).related).toEqual([a]);
  expect(await steps(hidden, `Related to #${a}, by @uma.`, vault, "uma")).toBe(1);
  // carol sees the number on her bug, and may unlink it there without reading it.
  expect((await link("carol", a, { remove: hidden })).status).toBe(200);
  expect((await fields(hidden, "uma")).related).toEqual([]);
});

test("an agent links the bug it works on with op=related of the message-bus tool; one that neither filed nor works on it may not (Ümit #35344, #35348)", async () => {
  const [a, b, whole] = [await bug("Thumbnails blurry"), await bug("Avatars blurry"), await bug("Images blurry everywhere")];
  const said = await new BusTool(fixer.connection).run({ op: "related", message_id: a, add: b }, dataDir);
  expect(said).toContain(`Bug #${a}: related to #${b}.`);
  expect((await fields(b)).related).toEqual([a]);
  expect(await steps(b, `Related to #${a}, by @${fixer.id}.`)).toBe(1);

  const part = await new BusTool(fixer.connection).run({ op: "related", message_id: a, add: whole, kind: "part-of" }, dataDir);
  expect(part).toContain(`Bug #${a}: related to #${b}; a part of #${whole}.`);
  expect((await fields(whole)).parts).toEqual([a]);

  await expect(new BusTool(other.connection).run({ op: "related", message_id: a, remove: b }, dataDir)).rejects.toThrow(/may not change bug/);
  await expect(new BusTool(fixer.connection).run({ op: "related", message_id: a }, dataDir)).rejects.toThrow(/related needs `message_id`/);
  expect((await fields(a)).related).toEqual([b]);
});

test("a bug made a part of a bigger bug shows on both; a new bigger bug replaces the old one; either side removes it (Ümit #35348)", async () => {
  const [piece, first, second] = [await bug("Dark mode: buttons"), await bug("Dark mode everywhere"), await bug("Theming")];
  expect((await link("carol", piece, { add: first, kind: "part-of" })).status).toBe(200);
  expect(await fields(piece)).toMatchObject({ partOf: first, parts: [] });
  expect((await fields(first)).parts).toEqual([piece]);
  expect(await steps(piece, `Part of #${first}, by @carol.`)).toBe(1);
  expect(await steps(first, `#${piece} is now a part of this bug, by @carol.`)).toBe(1);
  // The same again: nothing.
  expect((await link("carol", piece, { add: first, kind: "part-of" })).status).toBe(200);
  expect(await steps(piece, `Part of #${first}, by @carol.`)).toBe(1);

  expect((await link("carol", piece, { add: second, kind: "part-of" })).status).toBe(200);
  expect((await fields(piece)).partOf).toBe(second);
  expect((await fields(first)).parts).toEqual([]);
  expect((await fields(second)).parts).toEqual([piece]);
  expect(await steps(piece, `Part of #${second} (was part of #${first}), by @carol.`)).toBe(1);
  expect(await steps(first, `#${piece} is no longer a part of this bug, by @carol.`)).toBe(1);
  expect(await steps(second, `#${piece} is now a part of this bug, by @carol.`)).toBe(1);

  // From the bigger bug's side: its part goes.
  expect((await link("uma", second, { remove: piece, kind: "part-of" })).status).toBe(200);
  expect((await fields(piece)).partOf).toBeUndefined();
  expect((await fields(second)).parts).toEqual([]);
  expect(await steps(piece, `No longer part of #${second}, by @uma.`)).toBe(1);
  expect(await steps(second, `#${piece} is no longer a part of this bug, by @uma.`)).toBe(1);
});

test("a bug cannot be a part of one of its own parts however deep; its own child made its parent turns the link between the two around instead (Ümit #35348, Can #35720)", async () => {
  const [top, middle, bottom] = [await bug("Release blockers"), await bug("Checkout blockers"), await bug("Pay button dead")];
  expect((await link("carol", bottom, { add: middle, kind: "part-of" })).status).toBe(200);
  expect((await link("carol", middle, { add: top, kind: "part-of" })).status).toBe(200);
  const deep = await link("carol", top, { add: bottom, kind: "part-of" });
  expect([deep.status, deep.body]).toEqual([409, `#${bottom} is a part of bug #${top} (through its parts): a bug cannot be a part of its own part. Nothing changed.`]);
  expect((await fields(top)).partOf).toBeUndefined();
  expect((await fields(bottom)).parts).toEqual([]);
  expect((await fields(middle)).partOf).toBe(top);

  // Two bugs have one link (Can #35720): no circle, as the new link replaces the one between them.
  expect((await link("carol", middle, { add: bottom, kind: "part-of" })).status).toBe(200);
  expect(await fields(middle)).toMatchObject({ partOf: bottom, parts: [] });
  expect((await fields(bottom)).partOf).toBeUndefined();
  expect([(await fields(bottom)).parts, (await fields(top)).parts]).toEqual([[middle], []]);
  expect(await steps(middle, `Part of #${bottom} (was part of #${top}; #${bottom} was a part of this bug), by @carol.`)).toBe(1);
  expect(await steps(bottom, `#${middle} is now a part of this bug (was part of #${middle}), by @carol.`)).toBe(1);
  expect(await steps(top, `#${middle} is no longer a part of this bug, by @carol.`)).toBe(1);
});

test("a child picked from its parent's side (has-part) is the same link as part-of: both show it, the child's old parent loses it, each thread once; either side removes it (Can #35720)", async () => {
  const [parent, child, old] = [await bug("Checkout redesign"), await bug("Checkout button colour"), await bug("Colours")];
  expect((await link("carol", child, { add: old, kind: "part-of" })).status).toBe(200);
  expect((await link("carol", parent, { add: child, kind: "has-part" })).status).toBe(200);
  expect(await fields(child)).toMatchObject({ partOf: parent, parts: [] });
  expect((await fields(parent)).parts).toEqual([child]);
  expect((await fields(old)).parts).toEqual([]);
  expect(await steps(parent, `#${child} is now a part of this bug, by @carol.`)).toBe(1);
  expect(await steps(child, `Part of #${parent} (was part of #${old}), by @carol.`)).toBe(1);
  expect(await steps(old, `#${child} is no longer a part of this bug, by @carol.`)).toBe(1);
  // The same from the child's side: nothing changes.
  expect((await link("carol", child, { add: parent, kind: "part-of" })).status).toBe(200);
  expect(await steps(child, `Part of #${parent}, by @carol.`)).toBe(0);

  expect((await link("uma", child, { remove: parent, kind: "has-part" })).status).toBe(200);
  expect((await fields(child)).partOf).toBeUndefined();
  expect((await fields(parent)).parts).toEqual([]);
  expect(await steps(child, `No longer part of #${parent}, by @uma.`)).toBe(1);
  expect(await steps(parent, `#${child} is no longer a part of this bug, by @uma.`)).toBe(1);
});

test("a bug that blocks another shows in Blocks on it and in Blocked by on the other, asked from either side; both stay open, fixing the blocker changes nothing else; either side removes it (Can #35720)", async () => {
  const [blocker, blocked, third] = [await bug("Payments API down"), await bug("Checkout fails"), await bug("Refunds fail")];
  const itself = await link("carol", blocker, { add: blocker, kind: "blocks" });
  expect([itself.status, itself.body]).toEqual([400, `Bug #${blocker} cannot block itself`]);

  expect((await link("carol", blocker, { add: blocked, kind: "blocks" })).status).toBe(200);
  expect(await fields(blocker)).toMatchObject({ blocks: [blocked], blockedBy: [], related: [] });
  expect(await fields(blocked)).toMatchObject({ blocks: [], blockedBy: [blocker], related: [] });
  expect(await steps(blocker, `Blocks #${blocked}, by @carol.`)).toBe(1);
  expect(await steps(blocked, `Blocked by #${blocker}, by @carol.`)).toBe(1);
  // The same from the blocked bug's side: nothing changes, nothing is posted again.
  expect((await link("uma", blocked, { add: blocker, kind: "blocked-by" })).status).toBe(200);
  expect(await steps(blocked, `Blocked by #${blocker}, by @uma.`)).toBe(0);
  expect((await link("carol", third, { add: blocker, kind: "blocked-by" })).status).toBe(200);
  expect((await fields(blocker)).blocks).toEqual([blocked, third]);
  expect(await steps(third, `Blocked by #${blocker}, by @carol.`)).toBe(1);

  // Links only: the blocker fixed, the bugs it blocks stay open and still list it.
  expect((await as("carol", `/api/tasks/${blocker}/fixed`, {})).status).toBe(200);
  expect(await fields(blocked)).toMatchObject({ status: "open", blockedBy: [blocker] });

  expect((await link("uma", blocked, { remove: blocker, kind: "blocks" })).status).toBe(200);
  expect((await fields(blocker)).blocks).toEqual([third]);
  expect((await fields(blocked)).blockedBy).toEqual([]);
  expect(await steps(blocker, `No longer blocks #${blocked}, by @uma.`)).toBe(1);
  expect(await steps(blocked, `No longer blocked by #${blocker}, by @uma.`)).toBe(1);
});

test("another kind of link between the same two bugs replaces theirs in the same change, each thread saying what it was (Can #35720)", async () => {
  const [a, b] = [await bug("Search slow"), await bug("Index rebuild slow")];
  const shown = async () => [await fields(a), await fields(b)].map(({ related, partOf, parts, blocks, blockedBy }) => ({ related, partOf, parts, blocks, blockedBy }));
  expect((await link("carol", a, { add: b })).status).toBe(200);

  expect((await link("carol", a, { add: b, kind: "blocks" })).status).toBe(200);
  expect(await shown()).toEqual([
    { related: [], partOf: undefined, parts: [], blocks: [b], blockedBy: [] },
    { related: [], partOf: undefined, parts: [], blocks: [], blockedBy: [a] },
  ]);
  expect(await steps(a, `Blocks #${b} (was related to #${b}), by @carol.`)).toBe(1);
  expect(await steps(b, `Blocked by #${a} (was related to #${a}), by @carol.`)).toBe(1);

  // Turned around: no circle, the one link replaced.
  expect((await link("carol", a, { add: b, kind: "blocked-by" })).status).toBe(200);
  expect((await shown()).map(({ blocks, blockedBy }) => [blocks, blockedBy])).toEqual([[[], [b]], [[a], []]]);
  expect(await steps(a, `Blocked by #${b} (was blocking #${b}), by @carol.`)).toBe(1);
  expect(await steps(b, `Blocks #${a} (was blocked by #${a}), by @carol.`)).toBe(1);

  expect((await link("carol", b, { add: a, kind: "has-part" })).status).toBe(200);
  expect(await shown()).toEqual([
    { related: [], partOf: b, parts: [], blocks: [], blockedBy: [] },
    { related: [], partOf: undefined, parts: [a], blocks: [], blockedBy: [] },
  ]);
  expect(await steps(b, `#${a} is now a part of this bug (was blocking #${a}), by @carol.`)).toBe(1);
  expect(await steps(a, `Part of #${b} (was blocked by #${b}), by @carol.`)).toBe(1);

  expect((await link("uma", a, { add: b })).status).toBe(200);
  expect(await shown()).toEqual([
    { related: [b], partOf: undefined, parts: [], blocks: [], blockedBy: [] },
    { related: [a], partOf: undefined, parts: [], blocks: [], blockedBy: [] },
  ]);
  expect(await steps(a, `Related to #${b} (was part of #${b}), by @uma.`)).toBe(1);
  expect(await steps(b, `Related to #${a} (#${a} was a part of this bug), by @uma.`)).toBe(1);
});

test("bugs cannot block each other in a circle, however long: refused, nothing changed (Can #35720)", async () => {
  const [x, y, z] = [await bug("Build broken"), await bug("Deploy broken"), await bug("Release blocked")];
  expect((await link("carol", x, { add: y, kind: "blocks" })).status).toBe(200);
  expect((await link("carol", y, { add: z, kind: "blocks" })).status).toBe(200);
  for (const [seq, body] of [[z, { add: x, kind: "blocks" }], [x, { add: z, kind: "blocked-by" }]] as const) {
    const circle = await link("carol", seq, body);
    expect([circle.status, circle.body]).toEqual([409, `#${x} blocks bug #${z} through the bugs it blocks: bugs cannot block each other in a circle. Nothing changed.`]);
  }
  expect((await fields(z)).blocks).toEqual([]);
  expect((await fields(x)).blockedBy).toEqual([]);
  expect(await steps(z, `Blocks #${x}, by @carol.`)).toBe(0);
});

test("an agent links the bug it works on with kind has-part, blocks and blocked-by of op=related; another kind is refused (Can #35720)", async () => {
  const [a, b, c, d] = [await bug("Upload stalls"), await bug("Proxy timeout"), await bug("Storage quota"), await bug("Upload progress bar")];
  const tool = new BusTool(fixer.connection);
  expect(await tool.run({ op: "related", message_id: a, add: b, kind: "blocks" }, dataDir)).toContain(`Bug #${a}: blocks #${b}.`);
  expect(await tool.run({ op: "related", message_id: a, add: c, kind: "blocked-by" }, dataDir)).toContain(`Bug #${a}: blocked by #${c}; blocks #${b}.`);
  expect(await tool.run({ op: "related", message_id: a, add: d, kind: "has-part" }, dataDir)).toContain(`Bug #${a}: parts #${d}; blocked by #${c}; blocks #${b}.`);
  expect([(await fields(b)).blockedBy, (await fields(c)).blocks, (await fields(d)).partOf]).toEqual([[a], [a], a]);
  const unknown = await link("carol", a, { add: b, kind: "child" });
  expect([unknown.status, unknown.body]).toEqual([400, "kind must be one of related, part-of, has-part, blocks, blocked-by"]);
});

test("unlinking a number not linked to the bug changes nothing and answers the same whatever that number is, a bug in a room the person cannot read included (Codex #35409)", async () => {
  const a = await bug("Coupons ignored");
  const hidden = await bug("Vault coupons ignored", "uma", vault);
  const plain = (await as("carol", "/api/messages", { conversationId: shop, text: "not a bug" })).body.message.seq as number;
  for (const kind of ["related", "part-of"]) {
    const answers = [];
    for (const number of [hidden, plain, 99_999_999]) {
      const { status, body } = await link("carol", a, { remove: number, kind });
      answers.push([status, body.message?.seq, body.message?.task?.bug]);
    }
    // Nothing tells the bug in the vault from a plain message or no message at all.
    expect(answers).toEqual(Array(3).fill([200, a, { ...(await fields(a)), related: [], parts: [] }]));
  }
  expect((await fields(hidden, "uma")).related).toEqual([]);
});

test("a deleted bug unlinked from another gets no step line; the bug still shown says so once (Codex #35409)", async () => {
  const [a, gone] = [await bug("Tax rounding"), await bug("Tax rounding again")];
  expect((await link("carol", a, { add: gone })).status).toBe(200);
  expect((await as("carol", `/api/messages/${gone}/delete`, {})).status).toBe(200);
  expect((await link("carol", a, { remove: gone })).status).toBe(200);
  expect((await fields(a)).related).toEqual([]);
  expect(await steps(a, `No longer related to #${gone}, by @carol.`)).toBe(1);
  // The room's messages, replies included: the one bug's step line, none answering the deleted one.
  const said = ((await as("carol", `/api/conversations/${shop}/messages?limit=200`)).body as MessagesResponse).messages.map((m) => m.text);
  expect(said).toContain(`task> No longer related to #${gone}, by @carol.`);
  expect(said).not.toContain(`task> No longer related to #${a}, by @carol.`);
});

/**
 * A Hub of its own whose Tasks service answers through a proxy that can lose the answer of the next link change: Tasks
 * makes it, the Hub gets an error (Codex #35409, #35452). Started again it keeps its data; with "reset", its Tasks
 * service is started again first on a store made again from nothing (its file deleted), which the Hub fills again; with
 * another Hub's folder, on a copy of that Hub's Tasks store (Codex #35488). `copyOf`: a copy of a halted Hub, its data
 * and Tasks store, in its room.
 */
async function lossyHub(name: string, copyOf?: { dir: string; room: string }) {
  const dir = mkdtempSync(path.join(tmpdir(), `bug-related-${name}-`));
  if (copyOf) cpSync(copyOf.dir, dir, { recursive: true });
  let ext = await startTaskExtension(dir);
  let lose = false;
  let running = true;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const answer = await fetch(`${ext.url.replace(/\/$/, "")}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      if (lose && url.pathname === "/actions/related" && answer.ok) {
        lose = false;
        return new Response("connection reset", { status: 503 });
      }
      return answer;
    },
  });
  const start = () => startHub({ humans: ["carol"], dataDir: dir, taskExtension: `http://127.0.0.1:${proxy.port}` });
  let on = start();
  const room = copyOf?.room ?? ((await as("carol", "/api/messages", { to: "@@lost", text: "the room" }, on)).body.conversation.id as string);
  const filed: number[] = [];
  return {
    dir,
    room,
    file: async (title: string) => {
      const seq = (await as("carol", "/api/messages", { conversationId: room, text: title, task: { type: "bug", title } }, on)).body.message.seq as number;
      filed.push(seq);
      return seq;
    },
    /** Carol writes `text` in the room: a message that is no bug. */
    say: async (text: string) => (await as("carol", "/api/messages", { conversationId: room, text, wake: [] }, on)).body.message.seq as number,
    /** Another room of carol's. */
    newRoom: async (project: string) => (await as("carol", "/api/messages", { to: `@@${project}`, text: "another room" }, on)).body.conversation.id as string,
    /** Carol moves bug `seq`'s thread into room `to`. */
    move: async (seq: number, to: string) => (await as("carol", `/api/messages/${seq}/move-thread`, { toConversationId: to }, on)).status,
    /** Carol deletes project `id` for good, its bugs `gone` with it. */
    deleteProject: async (id: string, ...gone: number[]) => {
      for (const seq of gone) filed.splice(filed.indexOf(seq), 1);
      return (await as("carol", `/api/conversations/${id}/delete`, {}, on)).status;
    },
    /** The next link change is made, but its answer is lost on the way back. */
    lose: () => void (lose = true),
    link: async (seq: number, body: Record<string, unknown>) => (await link("carol", seq, body, on)).status,
    /** Each bug's related, part of and parts on the Hub. */
    links: (...seqs: number[]) =>
      Promise.all(
        seqs.map(async (seq) => {
          const bug = await fields(seq, "carol", on);
          return [bug.related, bug.partOf ?? null, bug.parts];
        })
      ),
    /** Each bug's blocks and blocked by on the Hub (Can #35720). */
    blocking: (...seqs: number[]) => Promise.all(seqs.map(async (seq) => fields(seq, "carol", on).then((bug) => [bug.blocks, bug.blockedBy]))),
    /** Each bug's related, part of and parts in the Tasks service itself. */
    tasks: async (...seqs: number[]) => {
      const body = JSON.stringify({ v: 1, kind: "bug" });
      const sign = createHmac("sha256", readFileSync(path.join(dir, "task-extension.secret"), "utf8").trim()).update(body).digest("base64url");
      const res = await fetch(`${ext.url.replace(/\/$/, "")}/queries/annotations`, { method: "POST", headers: { "Content-Type": "application/json", "x-bus-signature": sign }, body });
      const kept = (await res.json()).annotations as Record<string, { annotation: { data: { bug: { related: number[]; partOf?: number; parts: number[] } } } }>;
      return seqs.map((seq) => {
        const bug = kept[seq]!.annotation.data.bug;
        return [bug.related, bug.partOf ?? null, bug.parts];
      });
    },
    /** Carol edits the text of bug `seq`, which she filed. */
    edit: async (seq: number, text: string) => (await as("carol", `/api/messages/${seq}/edit`, { text }, on)).status,
    /** How many times bug `seq`'s thread (in room `where`) says `text`, by carol. */
    lines: (seq: number, text: string, where = room) => steps(seq, `${text}, by @carol.`, where, "carol", on),
    /** Stopped, Hub and Tasks, its data kept (to be copied). */
    async halt() {
      await on.stop();
      await ext.stop();
      running = false;
    },
    async restart(store?: "reset" | string) {
      if (running) await on.stop();
      if (running && store) await ext.stop();
      if (store) rmSync(path.join(dir, "task-ext"), { recursive: true, force: true });
      if (store && store !== "reset") cpSync(path.join(store, "task-ext"), path.join(dir, "task-ext"), { recursive: true });
      if (!running || store) ext = await startTaskExtension(dir);
      running = true;
      on = start();
      // Its bugs given to Tasks again (a store made again has none until then).
      for (let i = 0; i < 50; i++) {
        const listed = await as("carol", "/api/bugs", undefined, on);
        if (listed.status === 200 && filed.every((seq) => (listed.body.messages as Message[]).some((m) => m.seq === seq))) return;
        await Bun.sleep(100);
      }
      throw new Error("The Hub started again did not give its bugs to Tasks");
    },
    async stop() {
      if (running) await on.stop();
      proxy.stop(true);
      if (running) await ext.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a link whose answer from Tasks was lost is made once: asked again, both bugs show it and each thread says so once; a Hub started again agrees, also on one never asked again (Codex #35409)", async () => {
  const lost = await lossyHub("lost");
  try {
    const [a, b, piece, first, second, c, d] = [await lost.file("A"), await lost.file("B"), await lost.file("Piece"), await lost.file("First"), await lost.file("Second"), await lost.file("C"), await lost.file("D")];
    const once = async (seq: number, text: string) => expect(await lost.lines(seq, text)).toBe(1);

    lost.lose();
    expect(await lost.link(a, { add: b })).toBe(502);
    expect(await lost.links(b)).toEqual([[[], null, []]]);
    for (let i = 0; i < 2; i++) expect(await lost.link(a, { add: b })).toBe(200);
    expect(await lost.links(a, b)).toEqual([[[b], null, []], [[a], null, []]]);
    await once(a, `Related to #${b}`);
    await once(b, `Related to #${a}`);

    // A new bigger bug whose answer was lost: the old one, which the Hub still shows, loses its part too.
    expect(await lost.link(piece, { add: first, kind: "part-of" })).toBe(200);
    lost.lose();
    expect(await lost.link(piece, { add: second, kind: "part-of" })).toBe(502);
    expect(await lost.link(piece, { add: second, kind: "part-of" })).toBe(200);
    expect(await lost.links(piece, first, second)).toEqual([[[], second, []], [[], null, []], [[], null, [piece]]]);
    await once(piece, `Part of #${second} (was part of #${first})`);
    await once(first, `#${piece} is no longer a part of this bug`);
    await once(second, `#${piece} is now a part of this bug`);

    // Lost, and not asked again.
    lost.lose();
    expect(await lost.link(c, { add: d })).toBe(502);
    expect(await lost.links(c)).toEqual([[[], null, []]]);

    await lost.restart();
    // The Hub started again takes the links from Tasks, and posts the missed step lines once (Codex #35452).
    const want = [[[b], null, []], [[a], null, []], [[], second, []], [[], null, []], [[], null, [piece]], [[d], null, []], [[c], null, []]];
    let now: unknown[] = [];
    for (let i = 0; i < 50; i++) {
      now = await lost.links(a, b, piece, first, second, c, d);
      if (JSON.stringify(now) === JSON.stringify(want)) break;
      await Bun.sleep(100);
    }
    expect(now).toEqual(want);
    await once(c, `Related to #${d}`);
    await once(d, `Related to #${c}`);
    // The next link change posts its own, and none again.
    expect(await lost.link(c, { add: a })).toBe(200);
    await once(c, `Related to #${d}`);
    await once(c, `Related to #${a}`);
    await once(a, `Related to #${b}`);
  } finally {
    await lost.stop();
  }
}, 30_000);

test("a link change after another one whose answer was lost shows both on every bug, without starting the Hub again; unlinking the first then unlinks both sides (Codex #35452)", async () => {
  const lost = await lossyHub("next");
  try {
    const [a, b, c] = [await lost.file("Cart"), await lost.file("Receipt"), await lost.file("Invoice")];
    lost.lose();
    expect(await lost.link(a, { add: b })).toBe(502);
    expect(await lost.link(a, { add: c })).toBe(200);
    // The Hub caught up with the lost one first: #b, never asked again, lists #a.
    expect(await lost.links(a, b, c)).toEqual([[[b, c], null, []], [[a], null, []], [[a], null, []]]);
    for (const [seq, text] of [[a, `Related to #${b}`], [b, `Related to #${a}`], [a, `Related to #${c}`], [c, `Related to #${a}`]] as const) {
      expect([seq, text, await lost.lines(seq, text)]).toEqual([seq, text, 1]);
    }

    // Unlinked from #b's side, both sides change.
    expect(await lost.link(b, { remove: a })).toBe(200);
    expect(await lost.links(a, b, c)).toEqual([[[c], null, []], [[], null, []], [[a], null, []]]);
    expect(await lost.lines(a, `No longer related to #${b}`)).toBe(1);
    expect(await lost.lines(b, `No longer related to #${a}`)).toBe(1);
  } finally {
    await lost.stop();
  }
}, 30_000);

test("a new bigger bug whose answer was lost, then a link change on other bugs: the part, its old and its new bigger bug all show it, each thread once, without starting the Hub again (Codex #35452)", async () => {
  const lost = await lossyHub("moved");
  try {
    const [piece, first, second, x, y] = [await lost.file("Piece"), await lost.file("First"), await lost.file("Second"), await lost.file("X"), await lost.file("Y")];
    expect(await lost.link(piece, { add: first, kind: "part-of" })).toBe(200);
    lost.lose();
    expect(await lost.link(piece, { add: second, kind: "part-of" })).toBe(502);
    expect(await lost.link(x, { add: y })).toBe(200);
    expect(await lost.links(piece, first, second, x, y)).toEqual([[[], second, []], [[], null, []], [[], null, [piece]], [[y], null, []], [[x], null, []]]);
    expect(await lost.lines(piece, `Part of #${second} (was part of #${first})`)).toBe(1);
    expect(await lost.lines(first, `#${piece} is no longer a part of this bug`)).toBe(1);
    expect(await lost.lines(second, `#${piece} is now a part of this bug`)).toBe(1);
    expect([await lost.lines(x, `Related to #${y}`), await lost.lines(y, `Related to #${x}`)]).toEqual([1, 1]);
  } finally {
    await lost.stop();
  }
}, 30_000);

test("a blocking link replacing a related one, and a child picked from its new parent's side, whose answers were lost: at the next link change every bug they touched shows them, each thread once; one edited meanwhile keeps its link; a Hub started again agrees (Can #35720)", async () => {
  const lost = await lossyHub("blocking");
  try {
    const [a, b, child, old, parent, x, y] = [await lost.file("A"), await lost.file("B"), await lost.file("Child"), await lost.file("Old"), await lost.file("Parent"), await lost.file("X"), await lost.file("Y")];
    expect(await lost.link(a, { add: b })).toBe(200);
    expect(await lost.link(child, { add: old, kind: "part-of" })).toBe(200);
    lost.lose();
    expect(await lost.link(a, { add: b, kind: "blocks" })).toBe(502);
    // Edited while the Hub still shows them related: Tasks keeps the block.
    expect(await lost.edit(b, "B, edited")).toBe(200);
    lost.lose();
    expect(await lost.link(parent, { add: child, kind: "has-part" })).toBe(502);
    expect(await lost.link(x, { add: y })).toBe(200);
    const want = async () => {
      expect(await lost.blocking(a, b)).toEqual([[[b], []], [[], [a]]]);
      expect(await lost.links(a, b, child, old, parent)).toEqual([[[], null, []], [[], null, []], [[], parent, []], [[], null, []], [[], null, [child]]]);
      for (const [seq, text] of [
        [a, `Blocks #${b} (was related to #${b})`],
        [b, `Blocked by #${a} (was related to #${a})`],
        [child, `Part of #${parent} (was part of #${old})`],
        [old, `#${child} is no longer a part of this bug`],
        [parent, `#${child} is now a part of this bug`],
      ] as const) {
        expect([seq, text, await lost.lines(seq, text)]).toEqual([seq, text, 1]);
      }
    };
    await want();
    await lost.restart();
    await want();
  } finally {
    await lost.stop();
  }
}, 30_000);

test("a bug edited while the Hub has not shown a link change whose answer was lost keeps that link in Tasks; at the next link change both show it on every bug, each thread once (Ümit #35344)", async () => {
  const lost = await lossyHub("edited");
  try {
    const [a, b, piece, whole, x, y] = [await lost.file("Login"), await lost.file("Session"), await lost.file("Piece"), await lost.file("Whole"), await lost.file("X"), await lost.file("Y")];
    // One lost change at a time: any link change after it, on other bugs too, catches the Hub up first.
    const editedBehind = async (seq: number, body: Record<string, unknown>, bugs: number[], want: Array<Array<number | number[] | null>>, next: Record<string, unknown>) => {
      lost.lose();
      expect(await lost.link(seq, body)).toBe(502);
      expect(await lost.links(...bugs)).toEqual(bugs.map(() => [[], null, []]));
      // The Hub gives Tasks each edited bug as it has it, its links behind: Tasks keeps its own.
      for (const n of bugs) expect(await lost.edit(n, `edited #${n}`)).toBe(200);
      expect(await lost.tasks(...bugs)).toEqual(want);
      expect(await lost.link(x, next)).toBe(200);
      expect(await lost.links(...bugs)).toEqual(want);
      expect(await lost.tasks(...bugs)).toEqual(want);
    };
    await editedBehind(a, { add: b }, [a, b], [[[b], null, []], [[a], null, []]], { add: y });
    await editedBehind(piece, { add: whole, kind: "part-of" }, [piece, whole], [[[], whole, []], [[], null, [piece]]], { remove: y });
    const said = [
      [a, `Related to #${b}`],
      [b, `Related to #${a}`],
      [piece, `Part of #${whole}`],
      [whole, `#${piece} is now a part of this bug`],
    ] as const;
    for (const [seq, text] of said) expect([seq, text, await lost.lines(seq, text)]).toEqual([seq, text, 1]);
  } finally {
    await lost.stop();
  }
}, 30_000);

test("a Tasks service whose store was made again from nothing: the Hub keeps its links and posts none of its lines again, and the next link changes post theirs (Codex #35452)", async () => {
  const lost = await lossyHub("reset");
  try {
    const [a, b, c] = [await lost.file("Search"), await lost.file("Filters"), await lost.file("Sorting")];
    expect(await lost.link(a, { add: b })).toBe(200);
    expect(await lost.link(a, { add: c })).toBe(200);
    // Made in the store that is then lost with it: it never happened.
    lost.lose();
    expect(await lost.link(b, { add: c })).toBe(502);

    await lost.restart("reset");
    expect(await lost.links(a, b, c)).toEqual([[[b, c], null, []], [[a], null, []], [[a], null, []]]);
    expect(await lost.link(b, { add: c })).toBe(200);
    expect(await lost.link(b, { remove: a })).toBe(200);
    expect(await lost.links(a, b, c)).toEqual([[[c], null, []], [[c], null, []], [[a, b], null, []]]);
    // Started again once more: nothing is posted twice.
    await lost.restart();
    expect(await lost.link(c, { add: a })).toBe(200);
    const said = [
      [a, `Related to #${b}`],
      [b, `Related to #${a}`],
      [a, `Related to #${c}`],
      [c, `Related to #${a}`],
      [b, `Related to #${c}`],
      [c, `Related to #${b}`],
      [b, `No longer related to #${a}`],
      [a, `No longer related to #${b}`],
    ] as const;
    for (const [seq, text] of said) expect([seq, text, await lost.lines(seq, text)]).toEqual([seq, text, 1]);
  } finally {
    await lost.stop();
  }
}, 60_000);

/** The Hub's log lines that it found #`seq` in Tasks to be another message than its own (Codex #35488), once it logged one. */
async function foreignLogged(errors: { mock: { calls: unknown[][] } }, seq: number): Promise<string[]> {
  const lines = () => errors.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(`#${seq} is another message here`));
  for (let i = 0; i < 50 && lines().length === 0; i++) await Bun.sleep(100);
  return lines();
}

test("a Hub started again on another Hub's Tasks store, whose bugs have the same numbers, takes none of their links, posts none of their lines and logs it once; a link change on them is refused, one on bugs filed since is made (Codex #35488)", async () => {
  const there = await lossyHub("there");
  const here = await lossyHub("here");
  const errors = spyOn(console, "error");
  try {
    const [a, b, c] = [await there.file("Login"), await there.file("Session"), await there.file("Cookies")];
    const [x, y, z] = [await here.file("Cart"), await here.file("Receipt"), await here.file("Invoice")];
    expect([x, y, z]).toEqual([a, b, c]);
    expect(await there.link(a, { add: b })).toBe(200);
    expect(await there.link(c, { add: a, kind: "part-of" })).toBe(200);
    await there.halt();

    await here.restart(there.dir);
    // Bugs filed here since are the same in both: linked as ever, after the Hub took in what it would of the store.
    const [w, v] = [await here.file("Refund"), await here.file("Coupon")];
    expect(await here.link(w, { add: v })).toBe(200);
    expect(await here.links(w, v)).toEqual([[[v], null, []], [[w], null, []]]);
    expect(await here.links(x, y, z)).toEqual([[[], null, []], [[], null, []], [[], null, []]]);
    for (const [seq, text] of [[x, `Related to #${y}`], [y, `Related to #${x}`], [z, `Part of #${x}`], [x, `#${z} is now a part of this bug`]] as const) {
      expect([seq, text, await here.lines(seq, text)]).toEqual([seq, text, 0]);
    }
    // Tasks has other bugs at these numbers: nothing is changed there for them.
    expect(await here.link(y, { add: z })).toBe(409);
    expect(await here.links(x, y, z)).toEqual([[[], null, []], [[], null, []], [[], null, []]]);
    expect(await foreignLogged(errors, x)).toHaveLength(1);
  } finally {
    errors.mockRestore();
    await here.stop();
    await there.stop();
  }
}, 60_000);

test("link changes a copy of this Hub's Tasks store made after the copy, on a number that is a message here that is no bug: none of their links taken, no line posted, logged; a link change between bugs the same in both still shows on both (Codex #35488)", async () => {
  const there = await lossyHub("origin");
  const errors = spyOn(console, "error");
  let here: Awaited<ReturnType<typeof lossyHub>> | undefined;
  try {
    const [a, b] = [await there.file("Search"), await there.file("Filters")];
    expect(await there.link(a, { add: b })).toBe(200);
    await there.halt();
    here = await lossyHub("copy", there);
    await there.restart();
    // The same number: a bug there, a message that is no bug here.
    const [c, note] = [await there.file("Sorting"), await here.say("lunch at noon")];
    expect(note).toBe(c);
    expect(await there.link(c, { add: a })).toBe(200);
    await there.halt();

    await here.restart(there.dir);
    // A link change between the bugs that are the same in both, after the Hub took in what it would of the store.
    expect(await here.link(b, { remove: a })).toBe(200);
    expect(await here.links(a, b)).toEqual([[[], null, []], [[], null, []]]);
    expect(await here.lines(note, `Related to #${a}`)).toBe(0);
    expect(await here.lines(a, `Related to #${c}`)).toBe(0);
    expect(await here.lines(a, `No longer related to #${b}`)).toBe(1);
    expect(await here.lines(b, `No longer related to #${a}`)).toBe(1);
    expect(await foreignLogged(errors, c)).toHaveLength(1);
  } finally {
    errors.mockRestore();
    await here?.stop();
    await there.stop();
  }
}, 60_000);

test("a bug that Tasks has as a part of a bug that is another message on the Hub is not made a part of a new bigger bug: refused, Tasks keeps it as it was, no thread says so; one whose bigger bug is the same in both is (Codex #35507)", async () => {
  const there = await lossyHub("parent");
  const errors = spyOn(console, "error");
  let here: Awaited<ReturnType<typeof lossyHub>> | undefined;
  try {
    const [a, c, b, whole] = [await there.file("Checkout"), await there.file("Payments"), await there.file("Shipping"), await there.file("Orders")];
    expect(await there.link(b, { add: whole, kind: "part-of" })).toBe(200);
    await there.halt();
    here = await lossyHub("fork", there);
    await there.restart();
    // The same number: there the bug #a is then made a part of, here another bug.
    const [p, mine] = [await there.file("Taxes"), await here.file("Discounts")];
    expect(mine).toBe(p);
    expect(await there.link(a, { add: p, kind: "part-of" })).toBe(200);
    await there.halt();

    await here.restart(there.dir);
    // #a and #c are the same in both, but Tasks would take #a out of its #p.
    expect(await here.link(a, { add: c, kind: "part-of" })).toBe(409);
    expect(await here.links(a, c, p)).toEqual([[[], null, []], [[], null, []], [[], null, []]]);
    expect(await here.tasks(a, c, p)).toEqual([[[], p, []], [[], null, []], [[], null, [a]]]);
    const none = [[a, `Part of #${c} (was part of #${p})`], [a, `Part of #${c}`], [c, `#${a} is now a part of this bug`], [p, `#${a} is no longer a part of this bug`]] as const;
    for (const [seq, text] of none) expect([seq, text, await here.lines(seq, text)]).toEqual([seq, text, 0]);
    expect(await foreignLogged(errors, p)).toHaveLength(1);

    // A bigger bug the same in both: replaced, on every bug in both, each thread once.
    expect(await here.link(b, { add: c, kind: "part-of" })).toBe(200);
    const want = [[[], c, []], [[], null, [b]], [[], null, []]];
    expect(await here.links(b, c, whole)).toEqual(want);
    expect(await here.tasks(b, c, whole)).toEqual(want);
    const once = [[b, `Part of #${c} (was part of #${whole})`], [c, `#${b} is now a part of this bug`], [whole, `#${b} is no longer a part of this bug`]] as const;
    for (const [seq, text] of once) expect([seq, text, await here.lines(seq, text)]).toEqual([seq, text, 1]);
  } finally {
    errors.mockRestore();
    await here?.stop();
    await there.stop();
  }
}, 60_000);

test("a Tasks store of an earlier build, whose link steps name no bugs, opens: a step of it the Hub had not applied posts no line and is logged, and the next link change is made, each thread once (Codex #35507)", async () => {
  const old = await lossyHub("schema");
  const errors = spyOn(console, "error");
  try {
    const [a, b, c] = [await old.file("Search"), await old.file("Filters"), await old.file("Sorting")];
    expect(await old.link(a, { add: b })).toBe(200);
    await old.halt();
    // As that build kept them, and one more step the Hub never applied.
    const store = new Database(path.join(old.dir, "task-ext", "tasks.sqlite"));
    store.exec(`
      CREATE TABLE kept AS SELECT id, seq, actor, text, at FROM link_steps;
      DROP TABLE link_steps;
      CREATE TABLE link_steps (id INTEGER PRIMARY KEY AUTOINCREMENT, seq INTEGER NOT NULL, actor TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
      INSERT INTO link_steps SELECT * FROM kept;
      DROP TABLE kept;
    `);
    const ghost = store.query("INSERT INTO link_steps (seq, actor, text, at) VALUES (?1, 'carol', 'Ghost step, by @carol.', ?2)").run(c, Date.now()).lastInsertRowid;
    store.close();

    await old.restart();
    expect(await old.link(b, { add: c })).toBe(200);
    expect(await old.links(a, b, c)).toEqual([[[b], null, []], [[a, c], null, []], [[b], null, []]]);
    const said = [[a, `Related to #${b}`], [b, `Related to #${a}`], [b, `Related to #${c}`], [c, `Related to #${b}`], [c, "Ghost step"]] as const;
    expect(await Promise.all(said.map(([seq, text]) => old.lines(seq, text)))).toEqual([1, 1, 1, 1, 0]);
    expect(errors.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(`link step ${ghost} on #${c}`))).toHaveLength(1);
  } finally {
    errors.mockRestore();
    await old.stop();
  }
}, 60_000);

/** Bugs `doomed` moved into a project of their own, which carol then deletes for good (Codex #35525). */
async function deletedForGood(on: Awaited<ReturnType<typeof lossyHub>>, ...doomed: number[]): Promise<void> {
  const project = await on.newRoom("doomed");
  for (const seq of doomed) expect(await on.move(seq, project)).toBe(200);
  expect(await on.deleteProject(project, ...doomed)).toBe(200);
}

test("a bug deleted for good with its project is unlinked from a bug left, and a bug that was a part of one is made a part of another: each bug left shows it, its thread once (Codex #35525)", async () => {
  const here = await lossyHub("purged");
  try {
    const [a, b, x, p, c] = [await here.file("Login"), await here.file("Session"), await here.file("Export"), await here.file("Reports"), await here.file("Dashboards")];
    expect(await here.link(a, { add: b })).toBe(200);
    expect(await here.link(x, { add: p, kind: "part-of" })).toBe(200);
    await deletedForGood(here, b, p);

    expect(await here.link(a, { remove: b })).toBe(200);
    expect(await here.links(a)).toEqual([[[], null, []]]);
    expect(await here.lines(a, `No longer related to #${b}`)).toBe(1);

    expect(await here.link(x, { add: c, kind: "part-of" })).toBe(200);
    const want = [[[], null, []], [[], c, []], [[], null, [x]]];
    expect(await here.links(a, x, c)).toEqual(want);
    expect(await here.tasks(a, x, c)).toEqual(want);
    expect(await here.lines(x, `Part of #${c} (was part of #${p})`)).toBe(1);
    expect(await here.lines(c, `#${x} is now a part of this bug`)).toBe(1);
  } finally {
    await here.stop();
  }
}, 60_000);

test("a bug deleted for good with its project, which a Tasks store made again since does not have either, is unlinked from the bugs left: each shows it, its thread once (Codex #35525)", async () => {
  const here = await lossyHub("rebuilt");
  try {
    const [a, b, x, p] = [await here.file("Search"), await here.file("Filters"), await here.file("Export"), await here.file("Reports")];
    expect(await here.link(a, { add: b })).toBe(200);
    expect(await here.link(x, { add: p, kind: "part-of" })).toBe(200);
    await deletedForGood(here, b, p);
    await here.restart("reset");
    // The Hub keeps the links to them that Tasks, given its bugs again, keeps too.
    const kept = [[[b], null, []], [[], p, []]];
    expect(await here.links(a, x)).toEqual(kept);
    expect(await here.tasks(a, x)).toEqual(kept);

    expect(await here.link(a, { remove: b })).toBe(200);
    expect(await here.link(x, { remove: p, kind: "part-of" })).toBe(200);
    const want = [[[], null, []], [[], null, []]];
    expect(await here.links(a, x)).toEqual(want);
    expect(await here.tasks(a, x)).toEqual(want);
    expect(await here.lines(a, `No longer related to #${b}`)).toBe(1);
    expect(await here.lines(x, `No longer part of #${p}`)).toBe(1);
  } finally {
    await here.stop();
  }
}, 60_000);

test("a bug moved to another room is still that bug: a link change on it whose answer was lost shows at the next link change, and on a Hub started again, its line in its new room (Codex #35488)", async () => {
  const lost = await lossyHub("move");
  try {
    const [a, b, c] = [await lost.file("Upload"), await lost.file("Thumbnails"), await lost.file("Quota")];
    const elsewhere = await lost.newRoom("elsewhere");
    expect(await lost.move(a, elsewhere)).toBe(200);

    lost.lose();
    expect(await lost.link(a, { add: b })).toBe(502);
    expect(await lost.link(b, { add: c })).toBe(200);
    expect(await lost.links(a, b, c)).toEqual([[[b], null, []], [[a, c], null, []], [[b], null, []]]);
    expect(await lost.lines(a, `Related to #${b}`, elsewhere)).toBe(1);

    lost.lose();
    expect(await lost.link(c, { add: a, kind: "part-of" })).toBe(502);
    await lost.restart();
    const want = [[[b], null, [c]], [[b], a, []]];
    let now: unknown[] = [];
    for (let i = 0; i < 50 && JSON.stringify(now) !== JSON.stringify(want); i++) {
      now = await lost.links(a, c);
      if (JSON.stringify(now) !== JSON.stringify(want)) await Bun.sleep(100);
    }
    expect(now).toEqual(want);
    expect(await lost.lines(a, `#${c} is now a part of this bug`, elsewhere)).toBe(1);
  } finally {
    await lost.stop();
  }
}, 30_000);
