// Messages that may be in the wrong place (Ümit #35070, #35075): her "v3 room" message (#35010) landed in the decision
// models room's "v3" thread, while her other "v3 room" messages are in Bench upgrades › v3medium and big models, and
// agents kept answering there. Where a first line like "v3 room" goes is learned from the person's own messages; a
// clear mismatch is flagged, agents' deliveries say so (and so do their replies in its chain until she writes again).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// A namespace import: where placeHeader is missing (the code before Ümit #35075), only the test that uses it fails.
import * as protocol from "@agent-bus/protocol";
import type { MisplacedCheckResponse, PostMessageResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { formatDelivery } from "../packages/client/src/tool";
import { getJson, postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
const closers: Array<() => void> = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-misplaced-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["umit", "maya"] });
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function agent(name: string): Promise<{ id: string; next: () => Promise<Delivery> }> {
  const queue: Delivery[] = [];
  let waiting: ((delivery: Delivery) => void) | undefined;
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({
    url: bus.url,
    host: "h1",
    harness: "omp",
    path: `/tmp/misplaced/${name}`,
    onJoined: (id) => joined.resolve(id),
    onDeliver: async (delivery) => {
      if (waiting) {
        const resolve = waiting;
        waiting = undefined;
        resolve(delivery);
      } else queue.push(delivery);
    },
  });
  conn.connect();
  closers.push(() => conn.close());
  const id = await joined.promise;
  const next = (): Promise<Delivery> => {
    const queued = queue.shift();
    if (queued) return Promise.resolve(queued);
    const { promise, resolve } = Promise.withResolvers<Delivery>();
    waiting = resolve;
    return promise;
  };
  return { id, next };
}

/** The delivery of message `seq`, past the ones before it. */
async function deliveryOf(a: { next: () => Promise<Delivery> }, seq: number): Promise<Delivery> {
  let got = await a.next();
  while (got.message.seq !== seq) got = await a.next();
  return got;
}

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

async function action(route: string, body: Record<string, unknown>): Promise<void> {
  const res = await postJson(bus, route, { from: "umit", ...body });
  if (!res.ok) throw new Error(`${route} ${res.status}: ${await res.text()}`);
}

/** A room titled `title`, with `members`, and a thread in it titled `thread`: its id and the thread's first message. */
async function roomWithThread(name: string, title: string, thread: string, members: string[] = []): Promise<{ id: string; root: number }> {
  const id = (await send({ from: "umit", to: `#${name}`, text: `${title} starts.` })).conversation.id;
  await action(`/api/conversations/${id}/project`, { title });
  if (members.length > 0) await action(`/api/conversations/${id}/members`, { ids: members });
  const root = (await send({ from: "umit", conversationId: id, text: `About ${thread}.` })).message.seq;
  await action(`/api/messages/${root}/title`, { title: thread });
  return { id, root };
}

// Where she usually sends it is not said (Codex #35131): everyone who reads the message, agents too, sees the flag.
const WARNING =
  '⚠ This message begins "v3 room", which @umit usually sends somewhere else: it may be in the wrong place. Ask @umit before acting on it here.';

test("a first line names a place only when it is short, not quoted, and ends in room or thread", () => {
  const { placeHeader } = protocol;
  expect(placeHeader("v3 room\nRun the 7B.")).toEqual({ line: "v3 room", key: "v3 room" });
  expect(placeHeader("\n  For the  Windows thread.\nShip it.")).toEqual({ line: "For the  Windows thread.", key: "windows thread" });
  expect(placeHeader("Small models room:")?.key).toBe("small models room");
  expect(placeHeader("> v3 room\nAs she said.")).toBeUndefined();
  expect(placeHeader("room")).toBeUndefined();
  // A voice message's text starts with the website's 🎤 (Codex #35131: voice messages are asked about too).
  expect(placeHeader("🎤 V3 room\nCompare the runs.")).toEqual({ line: "V3 room", key: "v3 room" });
  expect(placeHeader("Run the 7B in the v3 room today")).toBeUndefined();
  expect(placeHeader(`${"a very long line ".repeat(5)}room`)).toBeUndefined();
});

test("a person's message whose first line she always sent to another room is flagged, and agents are told to ask her", async () => {
  const alpha = await agent("alpha");
  const bench = await roomWithThread("bench", "Bench upgrades", "v3medium and big models");
  const decision = await roomWithThread("decision", "decision models_new", "v3", [alpha.id]);
  // Her habit: "v3 room" (any case, a closing period) goes to Bench upgrades › v3medium and big models.
  const first = await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\nRun the 7B first." });
  await send({ from: "umit", replyToSeq: first.message.seq, text: "V3  Room.\nThen the 13B." });

  const wrong = await send({ from: "umit", replyToSeq: decision.root, text: `v3 room\n@${alpha.id} compare the two runs.` });
  expect(wrong.message.misplaced).toEqual({ header: "v3 room", from: "umit" });
  const delivery = await deliveryOf(alpha, wrong.message.seq);
  const lines = formatDelivery(delivery, [], alpha.id).split("\n");
  // Right under the line that says where it is.
  expect(lines[1]).toStartWith("(In #decision");
  expect(lines[2]).toBe(WARNING);
  // Nothing about the room she usually sends it to reaches those who read it (Codex #35131).
  for (const shared of [JSON.stringify(delivery), JSON.stringify(wrong.message)]) {
    expect(shared).not.toContain(bench.id);
    expect(shared).not.toContain("Bench upgrades");
    expect(shared).not.toContain("v3medium");
  }

  // Where she usually sends it, it is not flagged; nor is another line she has no habit for.
  expect((await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\nAnd the 70B." })).message.misplaced).toBeUndefined();
  expect((await send({ from: "umit", replyToSeq: decision.root, text: "Windows thread\nShip it." })).message.misplaced).toBeUndefined();
});

test("a line she sent to several places, or only once before, is not flagged", async () => {
  const a = await roomWithThread("a", "Room A", "One");
  const b = await roomWithThread("b", "Room B", "Two");
  const c = await roomWithThread("c", "Room C", "Three");
  // Split: two in A, one in B (two thirds in one place is not clear).
  await send({ from: "umit", replyToSeq: a.root, text: "small models room\none" });
  await send({ from: "umit", replyToSeq: a.root, text: "small models room\ntwo" });
  await send({ from: "umit", replyToSeq: b.root, text: "small models room\nthree" });
  expect((await send({ from: "umit", replyToSeq: c.root, text: "small models room\nfour" })).message.misplaced).toBeUndefined();
  // New: one earlier use is no habit yet.
  await send({ from: "umit", replyToSeq: a.root, text: "For the slogan room\nfirst" });
  expect((await send({ from: "umit", replyToSeq: c.root, text: "For the slogan room\nsecond" })).message.misplaced).toBeUndefined();
  // A clear habit in the same rooms does flag: two in A, then one in C.
  await send({ from: "umit", replyToSeq: a.root, text: "v4 room\none" });
  await send({ from: "umit", replyToSeq: a.root, text: "v4 room\ntwo" });
  expect((await send({ from: "umit", replyToSeq: c.root, text: "v4 room\nthree" })).message.misplaced?.header).toBe("v4 room");
});

test("a quoted first line and a forwarded copy are not flagged", async () => {
  const bench = await roomWithThread("bench", "Bench upgrades", "v3medium and big models");
  const decision = await roomWithThread("decision", "decision models_new", "v3");
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\none" });
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\ntwo" });
  expect((await send({ from: "umit", replyToSeq: decision.root, text: "> v3 room\n> one\nThis was meant for bench." })).message.misplaced).toBeUndefined();
  const original = await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\nthree" });
  const res = await postJson(bus, `/api/messages/${original.message.seq}/forward`, { from: "umit", to: "#decision", note: "v3 room" });
  expect(res.status).toBe(200);
  const forwarded = (await res.json()) as { message: PostMessageResponse["message"] };
  expect(forwarded.message.misplaced).toBeUndefined();
  // The same line, neither quoted nor forwarded, is flagged there.
  expect((await send({ from: "umit", replyToSeq: decision.root, text: "v3 room\nThis one is mine." })).message.misplaced?.header).toBe("v3 room");
});

test("agents' replies in a flagged chain carry the warning to the next agent, until she writes there again", async () => {
  const alpha = await agent("alpha");
  const beta = await agent("beta");
  const bench = await roomWithThread("bench", "Bench upgrades", "v3medium and big models");
  const decision = await roomWithThread("decision", "decision models_new", "v3", [alpha.id, beta.id]);
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\none" });
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\ntwo" });
  const wrong = await send({ from: "umit", replyToSeq: decision.root, text: `v3 room\n@${alpha.id} compare the runs.` });
  const seq = wrong.message.seq;

  const reply = await send({ from: alpha.id, replyToSeq: seq, text: `@${beta.id} run the 13B.`, wake: [beta.id] });
  expect(reply.message.misplaced).toMatchObject({ seq, header: "v3 room", from: "umit" });
  const lines = formatDelivery(await deliveryOf(beta, reply.message.seq), [], beta.id).split("\n");
  expect(lines[2]).toBe(
    `⚠ This answers #${seq} from @umit. It begins "v3 room", which @umit usually sends somewhere else: it may be in the wrong place. Ask @umit before acting on it here.`
  );
  // And down the chain, agent to agent.
  const further = await send({ from: beta.id, replyToSeq: reply.message.seq, text: `@${alpha.id} done.`, wake: [alpha.id] });
  expect(further.message.misplaced?.seq).toBe(seq);
  // She writes in the same thread, on another branch (Codex #35131): this chain still carries it.
  await send({ from: "umit", replyToSeq: decision.root, text: "Another question about v3." });
  expect((await send({ from: alpha.id, replyToSeq: further.message.seq, text: "still on it", wake: [] })).message.misplaced?.seq).toBe(seq);

  // She writes in the chain: it is hers again, and the agents' next replies carry nothing.
  await send({ from: "umit", replyToSeq: further.message.seq, text: "Yes, here is right." });
  expect((await send({ from: alpha.id, replyToSeq: further.message.seq, text: "ok", wake: [] })).message.misplaced).toBeUndefined();
  expect((await send({ from: alpha.id, replyToSeq: seq, text: "ok", wake: [] })).message.misplaced).toBeUndefined();
});

test("a flagged thread moved by a person, within its room or to another, is no longer flagged, its replies neither", async () => {
  const alpha = await agent("alpha");
  const bench = await roomWithThread("bench", "Bench upgrades", "v3medium and big models");
  const decision = await roomWithThread("decision", "decision models_new", "v3", [alpha.id]);
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\none" });
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\ntwo" });
  const flagged = async (seq: number) => (await getJson<{ message: PostMessageResponse["message"] }>(bus, `/api/messages/${seq}`, "umit")).message.misplaced;
  /** A flagged thread of the decision room: her message, titled, and an agent's reply in it. */
  const thread = async (title: string): Promise<number[]> => {
    const start = await send({ from: "umit", conversationId: decision.id, text: `v3 room\n${title}.` });
    await action(`/api/messages/${start.message.seq}/title`, { title });
    const reply = await send({ from: alpha.id, replyToSeq: start.message.seq, text: "on it", wake: [] });
    expect(reply.message.misplaced?.seq).toBe(start.message.seq);
    return [start.message.seq, reply.message.seq];
  };
  // To the room she usually sends it to. (First: one left in this room would count as a use here, and her habit,
  // two uses, would no longer be clear.)
  const there = await thread("Rerun the 13B");
  await action(`/api/messages/${there[0]}/move-thread`, { toConversationId: bench.id });
  expect(await Promise.all(there.map(flagged))).toEqual([undefined, undefined]);
  // Into another thread of its room.
  const here = await thread("Compare runs");
  await action(`/api/messages/${here[0]}/move-thread`, { toConversationId: decision.id, intoThread: decision.root });
  expect(await Promise.all(here.map(flagged))).toEqual([undefined, undefined]);
});

test("the website can ask before sending: the Hub says where she usually sends the line", async () => {
  const bench = await roomWithThread("bench", "Bench upgrades", "v3medium and big models");
  const decision = await roomWithThread("decision", "decision models_new", "v3");
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\none" });
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\ntwo" });
  const check = async (body: Record<string, unknown>) =>
    ((await (await postJson(bus, "/api/misplaced", { from: "umit", text: "v3 room\nthree", ...body })).json()) as MisplacedCheckResponse).misplaced;
  expect(await check({ replyToSeq: decision.root })).toEqual({
    header: "v3 room",
    usual: { conversationId: bench.id, threadRoot: bench.root, path: "#Bench upgrades › v3medium and big models" },
  });
  expect(await check({ replyToSeq: bench.root })).toBeNull();
  // Nothing was written by asking.
  expect((await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\nfour" })).message.misplaced).toBeUndefined();
});

test("where she usually sends a line is not told once she cannot read that room: she left it, it was renamed, or her messages moved into one she cannot read", async () => {
  const as = async (who: string, route: string, body: Record<string, unknown>) => {
    const res = await postJson(bus, route, { from: who, ...body });
    if (!res.ok) throw new Error(`${route} ${res.status}: ${await res.text()}`);
  };
  const decision = await roomWithThread("decision", "decision models_new", "v3");
  const check = async (text: string) =>
    ((await (await postJson(bus, "/api/misplaced", { from: "umit", text, replyToSeq: decision.root })).json()) as MisplacedCheckResponse).misplaced;

  // A private room she leaves, which is then renamed (Codex #35184).
  const bench = await roomWithThread("bench", "Bench upgrades", "v3medium and big models", ["maya"]);
  await as("umit", `/api/conversations/${bench.id}/project`, { visibility: "private" });
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\none" });
  await send({ from: "umit", replyToSeq: bench.root, text: "v3 room\ntwo" });
  expect((await check("v3 room\nthree"))?.usual?.path).toBe("#Bench upgrades › v3medium and big models");
  await as("umit", `/api/conversations/${bench.id}/leave`, {});
  expect(await check("v3 room\nthree")).toEqual({ header: "v3 room" });
  await as("maya", `/api/conversations/${bench.id}/project`, { title: "Bench secrets" });
  const renamed = JSON.stringify(await check("v3 room\nthree"));
  expect(renamed).toBe(JSON.stringify({ header: "v3 room" }));
  expect(renamed).not.toContain(bench.id);

  // A room she reads, whose thread with her messages someone moves into a room she cannot read.
  const lab = await roomWithThread("lab", "Lab", "Small models", ["maya"]);
  await send({ from: "umit", replyToSeq: lab.root, text: "small models room\none" });
  await send({ from: "umit", replyToSeq: lab.root, text: "small models room\ntwo" });
  expect((await check("small models room\nthree"))?.usual?.path).toBe("#Lab › Small models");
  const vault = (await (await postJson(bus, "/api/messages", { from: "maya", to: "#vault", text: "Only mine." })).json()) as PostMessageResponse;
  await as("maya", `/api/conversations/${vault.conversation.id}/project`, { visibility: "private", title: "Vault" });
  await as("maya", `/api/messages/${lab.root}/move-thread`, { toConversationId: vault.conversation.id });
  const moved = JSON.stringify(await check("small models room\nthree"));
  expect(moved).toBe(JSON.stringify({ header: "small models room" }));
  expect(moved).not.toContain(vault.conversation.id);
});
