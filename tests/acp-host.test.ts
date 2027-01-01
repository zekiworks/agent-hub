// Agents that run in Agent Hub itself (packages/acp-host, packages/server/src/hosted.ts; Can #50755): the real host
// against a real Hub, with a tool that speaks the protocol as Kimi Code does (support/fake-acp.ts).
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { HOSTED_NOTE, type HostedCard, type HostedOverview, type Message, type Participant } from "@agent-bus/protocol";
import { holderOf, isAlive } from "../packages/acp-host/src/holder";
import { ask } from "../packages/acp-host/src/host";
import { TestHost, until } from "./support/acp";
import { post, startHub, type TestHub } from "./support/hub";
import { startPushService } from "./support/push";

setDefaultTimeout(20_000);
let hub: TestHub;
let host: TestHost;
let room: string;

const logged = (name = "shop"): string[] => host.logged(name);
const prompts = (name = "shop"): string[] => host.prompts(name);
const phase = (wanted: string, name = "shop") => host.phase(name, wanted);

async function get<T = any>(route: string, human = "umit"): Promise<T> {
  const res = await fetch(`${hub.url}${route}`, { headers: hub.as(human) });
  if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}
const agentPost = (route: string, body: object): Promise<Response> => host.toHub(hub, route, body);

const messages = async (conversation = room, human = "umit"): Promise<Message[]> => (await get<{ messages: Message[] }>(`/api/conversations/${conversation}/messages?limit=100`, human)).messages;
/** A person's message wakes those it names. */
const write = async (text: string, { to = "#counter", human = "umit", wake = ["shop"] }: { to?: string; human?: string; wake?: string[] } = {}): Promise<Message> =>
  (await post(hub, "/api/messages", human, { from: human, to, text: `${wake.map((id) => `@${id}`).join(" ")}\n${text}` })).message;
const cards = async (human = "umit"): Promise<HostedCard[]> => (await get<HostedOverview>("/api/hosted", human)).cards;
const card = (kind: HostedCard["kind"], human = "umit"): Promise<HostedCard> => until(`a ${kind} card`, async () => (await cards(human)).find((c) => c.kind === kind && c.answer === undefined));
const choose = (id: string, option: string, human = "umit"): Promise<Response> =>
  fetch(`${hub.url}/api/hosted/cards/${id}/answer`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as(human) }, body: JSON.stringify({ option }) });
const noteOf = async (seq: number): Promise<unknown> => ((await get<{ message: Message }>(`/api/messages/${seq}`)).message.ext?.[HOSTED_NOTE]?.data as Record<string, unknown> | undefined)?.shop;
const agentOf = async (id = "shop"): Promise<Participant | undefined> => (await get<{ participants: Participant[] }>("/api/state")).participants.find((p) => p.id === id);
const replyTo = (seq: number, text: string): Promise<Message> => until(`the reply ${text}`, async () => (await messages()).find((m) => m.quote?.seq === seq && m.text === text));

beforeEach(async () => {
  hub = startHub({ humans: ["umit", "can"], hostedRemindMs: 300, pushAnyEndpoint: true });
  host = new TestHost();
  hub.approveAgent(host.token);
  await host.start();
  await host.pair(hub, "umit");
  await host.agent("shop");
  room = (await post(hub, "/api/messages", "umit", { from: "umit", to: "#counter", text: "@can here we are." })).message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "umit", { from: "umit", ids: ["shop", "can"] });
  await post(hub, "/api/messages", "can", { from: "can", to: "#counter", text: "@umit good morning." });
});

afterEach(async () => {
  await host.dispose();
  await hub.stop();
});

test("a message wakes it, its answer comes in the same room, and quiet messages go along", async () => {
  expect(await agentOf()).toMatchObject({ online: true, hosted: { person: "umit", tool: "Kimi Code", level: "Default" }, status: { state: "idle" } });
  await write("By the way, the shop is closed on Mondays.", { wake: ["can"] });
  await Bun.sleep(100);
  expect(prompts()).toEqual([]);
  const asked = await write("Why does checkout fail?\ndo: reply It is the date.");
  const reply = await replyTo(asked.seq, "It is the date.");
  expect(reply.from).toBe("shop");
  expect(prompts()).toHaveLength(1);
  expect(prompts()[0]).toContain("closed on Mondays");
  await phase("idle");
  // Agent Hub's own tool needed nobody's yes, and an answered message has no note.
  expect(await cards()).toEqual([]);
  expect(await noteOf(asked.seq)).toBeUndefined();
  // Nor has one the agent says needs no answer.
  const thanks = await write("Thanks!\ndo: say No reply needed.");
  await until("the turn", () => prompts().length === 2);
  await phase("idle");
  await Bun.sleep(100);
  expect([await cards(), await noteOf(thanks.seq)]).toEqual([[], undefined]);
});

test("what comes while it works waits, in order, for the next turn", async () => {
  await write("do: hang");
  await phase("working");
  await write("second\ndo: reply two");
  await write("third");
  await Bun.sleep(150);
  expect(prompts()).toHaveLength(1);
  await post(hub, "/api/hosted/stop", "umit", { agent: "shop" });
  await until("the next turn", () => prompts().length === 2);
  expect(prompts()[1]!.indexOf("second")).toBeLessThan(prompts()[1]!.indexOf("third"));
  expect(logged()).toContain("cancel");
});

test("a question goes to who started it alone, in full; their choice counts once and reaches the tool", async () => {
  const command = `printf '%s' "$(date +%Y) ${"x".repeat(900)}" > made.txt && cat made.txt`;
  const file = path.join(host.dir, "made.txt");
  const asked = await write(`do: run cd ${host.dir} && ${command}\ndo: reply done`, { human: "can" });
  const question = await card("permission");
  expect(question).toMatchObject({ agent: "shop", seq: asked.seq, asker: "can", detail: { title: "Bash", command: `cd ${host.dir} && ${command}` } });
  expect(question.detail.folder).toBeUndefined(); // Not given: not guessed.
  expect(question.options.map((o) => [o.name, o.kind])).toEqual([["Approve once", "allow_once"], ["Approve for this session", "allow_always"], ["Reject", "reject_once"]]);
  // can, who wrote the message, sees only that it waits for umit, and can't decide.
  expect(await cards("can")).toEqual([]);
  expect(await noteOf(asked.seq)).toEqual({ state: "permission", person: "umit" });
  expect((await choose(question.id, "approve_once", "can")).status).toBe(404);
  expect((await choose(question.id, "approve_everything")).status).toBe(400);
  await until("status", async () => (await agentOf())?.status?.hold === "asks");
  // Nothing answers for her.
  await Bun.sleep(200);
  expect(existsSync(file)).toBe(false);
  // Two phones at once.
  const both = await Promise.all([choose(question.id, "approve_once"), choose(question.id, "reject")]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  await replyTo(asked.seq, "done");
  expect(existsSync(file)).toBe(both[0]!.status === 200);
  await until("no cards", async () => (await cards()).length === 0);
  expect(await noteOf(asked.seq)).toBeUndefined();
});

test("her phone is told that it asks, not what, and once more when nobody decides", async () => {
  const push = startPushService();
  try {
    await push.subscribe(hub, "umit");
    const asked = await write("do: run echo swordfish");
    const question = await card("permission");
    await until("the reminder", () => push.received("umit").length === 2);
    await Bun.sleep(700);
    const say = { title: "@shop asks to run something", body: "Open Agent Hub to see it and decide.", url: `/?n=${asked.seq}#/c/${room}`, tag: "hosted:shop" };
    expect(push.received("umit")).toEqual([say, say]);
    await choose(question.id, "reject");
  } finally {
    push.stop();
  }
});

test("denied, it does not run", async () => {
  const file = path.join(host.dir, "made.txt");
  const asked = await write(`do: run touch ${file}\ndo: reply went on`);
  await choose((await card("permission")).id, "reject");
  await replyTo(asked.seq, "went on");
  expect(existsSync(file)).toBe(false);
});

test("a tool that ends its turn at a no leaves the message unanswered, and that is said", async () => {
  await host.agent("qwen", { flags: ["reject-ends"] });
  await post(hub, `/api/conversations/${room}/members`, "umit", { from: "umit", ids: ["qwen"] });
  const asked = await write("do: run echo no\ndo: reply never", { wake: ["qwen"], human: "can" });
  await choose((await card("permission")).id, "reject");
  await until("the note", async () => {
    const { message } = await get<{ message: Message }>(`/api/messages/${asked.seq}`);
    return Bun.deepEquals(message.ext?.[HOSTED_NOTE]?.data, { qwen: { state: "finished", person: "umit" } });
  });
  expect(await cards()).toEqual([]);
});

/** The host starts anew while the Hub is away: what the Hub refused is not started for that (Codex #50961). */
async function refusedOffline(): Promise<void> {
  const { dataDir, url } = hub;
  await host.stop();
  await hub.stop();
  await host.start();
  await phase("paused");
  await expect(ask(host.paths, { op: "resume", name: "shop" })).rejects.toThrow("The Hub can't be reached, and it had refused this agent before");
  await phase("paused");
  hub = startHub({ humans: ["umit", "can"], dataDir, port: Number(new URL(url).port) });
}

test("stopped by hand, it starts again also while the Hub is away", async () => {
  await ask(host.paths, { op: "stop", name: "shop" });
  await host.stop();
  const { dataDir, url } = hub;
  await hub.stop();
  await host.start();
  await phase("paused");
  await ask(host.paths, { op: "resume", name: "shop" });
  await phase("idle");
  hub = startHub({ humans: ["umit", "can"], dataDir, port: Number(new URL(url).port) });
  await replyTo((await write("do: reply back")).seq, "back");
});

test("one the Hub does not let in says so here and runs nothing", async () => {
  await host.stop();
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  db.query("UPDATE participants SET token_hash = 'somebody else' WHERE id = 'shop'").run();
  db.close();
  await host.start();
  const why = "The Hub doesn't let it in: this agent id belongs to another agent token.";
  expect((await phase("paused")).paused).toBe(why);
  // Started again it is asked about first: no success while it is refused (Codex #50952).
  await expect(ask(host.paths, { op: "resume", name: "shop" })).rejects.toThrow("The Hub still doesn't let it in");
  expect(await phase("paused")).toMatchObject({ paused: why });
  await refusedOffline();
  expect(await phase("paused")).toMatchObject({ paused: why });
  const again = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  again.query("UPDATE participants SET token_hash = NULL WHERE id = 'shop'").run();
  again.close();
  await ask(host.paths, { op: "resume", name: "shop" });
  await phase("idle");
  const asked = await write("do: reply let in");
  await replyTo(asked.seq, "let in");
});

test("stop ends the turn and its open question, whose yes counts for nothing any more; a deaf tool is ended", async () => {
  const file = path.join(host.dir, "made.txt");
  const asked = await write(`do: run touch ${file}`);
  const question = await card("permission");
  // Not anybody's to stop.
  await expect(post(hub, "/api/hosted/stop", "can", { agent: "shop" })).rejects.toThrow("403");
  await post(hub, "/api/hosted/stop", "umit", { agent: "shop" });
  await until("the card gone", async () => (await cards()).length === 0);
  expect((await choose(question.id, "approve_once")).status).toBe(409);
  await phase("idle");
  expect([existsSync(file), await noteOf(asked.seq)]).toEqual([false, undefined]);
  expect(logged()).toContain("answer Bash: cancelled");

  await write("do: deaf");
  await phase("working");
  await post(hub, "/api/hosted/stop", "umit", { agent: "shop" });
  await until("stopping", async () => (await agentOf())?.status?.hold === "stopping");
  await until("started again", () => logged().filter((line) => line.startsWith("resume ")).length === 1);
  await phase("idle");
  // She had said stop: nothing to ask her.
  expect(await cards()).toEqual([]);
});

test("a question open in one agent holds up no other, and its answer reaches no other", async () => {
  await host.agent("bakery");
  await post(hub, `/api/conversations/${room}/members`, "umit", { from: "umit", ids: ["bakery"] });
  const [one, two] = [path.join(host.dir, "one"), path.join(host.dir, "two")];
  await write(`do: run touch ${one}`);
  const first = await card("permission");
  const other = await write(`do: run touch ${two}\ndo: reply baked`, { wake: ["bakery"] });
  const second = await until("both", async () => (await cards()).find((c) => c.agent === "bakery"));
  await choose(second.id, "approve_once");
  await until("its answer", async () => (await messages()).find((m) => m.quote?.seq === other.seq && m.text === "baked"));
  expect([existsSync(one), existsSync(two)]).toEqual([false, true]);
  expect((await cards()).map((c) => c.id)).toEqual([first.id]);
  await choose(first.id, "approve_once");
  await until("the first", () => existsSync(one));
});

test("it ends without a reply: the room says so, and only who started it has its last words and may send them", async () => {
  const asked = await write("do: say First I look.\ndo: call {\"op\":\"projects\"}\ndo: say The date is wrong.", { human: "can" });
  const draft = await card("finished");
  expect(draft.detail).toEqual({ text: "The date is wrong." });
  expect([await cards("can"), await noteOf(asked.seq)]).toEqual([[], { state: "finished", person: "umit" }]);
  expect((await messages()).some((m) => m.from === "shop")).toBe(false);
  await Promise.all([choose(draft.id, "send"), choose(draft.id, "send")]);
  await replyTo(asked.seq, "The date is wrong.");
  await until("no note", async () => (await noteOf(asked.seq)) === undefined);
  await Bun.sleep(100);
  expect((await messages()).filter((m) => m.text === "The date is wrong.")).toHaveLength(1);

  // Dismissed, it stays unanswered. An agent's or a quiet message needs no answer at all.
  const again = await write("do: say Never mind.");
  await choose((await card("finished")).id, "dismiss");
  await until("no cards", async () => (await cards()).length === 0);
  expect(await noteOf(again.seq)).toEqual({ state: "finished", person: "umit" });
});

test("nothing of a conversation its person can't read reaches them: no draft, and a question that can only be refused", async () => {
  // can and the agent alone.
  const secret = await write("The password is swordfish.\ndo: say The password is swordfish.\ndo: run echo swordfish", { to: "@shop", human: "can" });
  const question = await card("permission");
  expect(JSON.stringify(question)).not.toContain("swordfish");
  expect([question.seq, question.options.map((o) => o.kind)]).toEqual([undefined, ["reject_once"]]);
  await choose(question.id, "reject");
  await phase("idle");
  await Bun.sleep(100);
  expect(await cards()).toEqual([]);
  // Read with the tool, it counts too.
  await write(`do: call ${JSON.stringify({ op: "show", message_id: secret.seq })}\ndo: say It says swordfish.`);
  await until("the turn", () => prompts().length === 2);
  await phase("idle");
  await Bun.sleep(100);
  expect(await cards()).toEqual([]);
});

test("after a crash in a turn nothing is sent again: who started it says how it goes on", async () => {
  const asked = await write("do: run echo hello\ndo: crash");
  await choose((await card("permission")).id, "approve_once");
  const cut = await card("interrupted");
  expect(cut).toMatchObject({ seq: asked.seq, detail: { done: ["✓ echo hello"] } });
  expect(cut.options.map((o) => o.id)).toEqual(["check", "continue", "skip"]);
  expect(await noteOf(asked.seq)).toEqual({ state: "interrupted", person: "umit" });
  const later = await write("do: reply later");
  await Bun.sleep(150);
  expect(prompts()).toHaveLength(1);
  await choose(cut.id, "continue");
  await until("both turns", () => prompts().length === 3);
  expect(prompts()[1]).toContain("was cut off");
  expect(prompts()[1]).toContain(`message_id ${asked.seq}`);
  expect(prompts()[1]).not.toContain("crash");
  await replyTo(later.seq, "later");
  // The same conversation, at the same level.
  const session = logged().find((line) => line.startsWith("new "))!.slice(4);
  expect(logged().filter((line) => /^(resume|level)/.test(line))).toEqual(["level default", `resume ${session}`, "level default"]);
});

test("the host ends in a turn and comes back: one message is kept for after it, the one cut off is asked about, an old yes counts for nothing", async () => {
  const file = path.join(host.dir, "made.txt");
  await write(`do: run touch ${file}`);
  const question = await card("permission");
  await write("do: reply after the restart");
  await until("kept", async () => (await messages()).at(-1)?.receipts.some((r) => r.to === "shop" && r.deliveredAt !== undefined));
  await host.stop();
  // Her yes comes while nobody is there to hear it.
  await choose(question.id, "approve_once");
  await host.start();
  const cut = await card("interrupted");
  await until("the old question gone", async () => (await cards()).length === 1);
  expect([prompts().length, existsSync(file)]).toEqual([1, false]);
  await choose(cut.id, "skip");
  await until("its answer", async () => (await messages()).find((m) => m.text === "after the restart"));
  expect([prompts().length, existsSync(file)]).toEqual([2, false]);
});

test("a tool that can't take up its conversation says so, and only then may the message be sent again", async () => {
  await write("do: crash");
  rmSync(`${host.log("shop")}.sessions`);
  const cut = await until("the new session's card", async () => (await cards()).find((c) => c.options.some((o) => o.id === "again")));
  expect(cut.detail.text).toContain("can't continue its old conversation");
  // Still so after the host was started again, and took up the new, empty conversation.
  await host.stop();
  await host.start();
  await phase("interrupted");
  const same = await card("interrupted");
  expect([same.detail, same.options]).toEqual([cut.detail, cut.options]);
  await choose(same.id, "skip");
  await phase("idle");
});

test("a conversation lost at a start that then fails is still lost at the next one (Codex #50901)", async () => {
  const asked = await write("do: crash");
  const old = await card("interrupted");
  await host.stop();
  rmSync(`${host.log("shop")}.sessions`);
  writeFileSync(`${host.log("shop")}.no-level`, "");
  // Her answer about the old conversation comes too late.
  await choose(old.id, "continue");
  await host.start();
  const paused = await card("paused");
  rmSync(`${host.log("shop")}.no-level`);
  await choose(paused.id, "start");
  const now = await card("interrupted");
  expect([now.id === old.id, now.seq, now.options.map((o) => o.id)]).toEqual([false, asked.seq, ["again", "skip"]]);
  await Bun.sleep(150);
  expect(prompts()).toHaveLength(1);
  await choose(now.id, "skip");
  await phase("idle");
});

test("a loaded conversation is told again by the tool: none of it is posted or shown", async () => {
  await host.agent("old", { flags: ["no-resume"] });
  await post(hub, `/api/conversations/${room}/members`, "umit", { from: "umit", ids: ["old"] });
  await write("do: crash", { wake: ["old"] });
  const cut = await card("interrupted");
  expect(logged("old").some((line) => line.startsWith("load "))).toBe(true);
  await choose(cut.id, "check");
  await until("the check", () => prompts("old").length === 2);
  await phase("idle", "old");
  expect(JSON.stringify([await messages(), await cards()])).not.toContain("AN OLD ANSWER");
});

test("it pauses, says why and waits: three crashes, a level refused, signed out; started again it goes on", async () => {
  writeFileSync(`${host.log("shop")}.broken`, "");
  await write("do: crash");
  await phase("paused");
  const paused = await card("paused");
  expect(paused.detail.text).toContain("keeps stopping");
  expect(paused.detail.text).toContain("line 3: nonsense");
  await until("its status", async () => (await agentOf())?.status?.hold === "paused");
  rmSync(`${host.log("shop")}.broken`);

  writeFileSync(`${host.log("shop")}.no-level`, "");
  await choose(paused.id, "start");
  const level = await until("the next card", async () => (await cards()).find((c) => c.kind === "paused" && c.id !== paused.id));
  expect(level.detail.text).toContain("didn't accept the level default");
  rmSync(`${host.log("shop")}.no-level`);

  writeFileSync(`${host.log("shop")}.signed-out`, "");
  await choose(level.id, "start");
  const signIn = await until("the next card", async () => (await cards()).find((c) => c.kind === "paused" && c.id !== level.id));
  expect(signIn.detail.text).toContain("`kimi login`");
  rmSync(`${host.log("shop")}.signed-out`);
  await choose(signIn.id, "start");
  await choose((await card("interrupted")).id, "skip");
  const asked = await write("do: reply back again");
  await replyTo(asked.seq, "back again");
});

test("a card stands under the message that woke it, whatever came or was read besides, and its answer goes there", async () => {
  const other = await write("Something else.", { to: "#elsewhere", wake: ["can"] });
  const asked = await write(`do: call ${JSON.stringify({ op: "show", message_id: other.seq })}\ndo: run echo hi\ndo: crash`);
  const question = await card("permission");
  expect([question.seq, question.conversationId]).toEqual([asked.seq, room]);
  await choose(question.id, "approve_once");
  const cut = await card("interrupted");
  expect(cut.seq).toBe(asked.seq);
  await choose(cut.id, "continue");
  await until("the next turn", () => prompts().length === 2);
  expect(prompts()[1]).toContain(`message_id ${asked.seq}`);
});

test("with a quiet message after the one that woke it, a cut off turn is about the one that woke it (Codex #50880)", async () => {
  await write("do: hang");
  await until("the turn", () => prompts().length === 1);
  const wakes = await write("Look at the date.");
  // Quiet, and the last of the turn: it says what the fake does.
  await write("do: crash", { wake: ["can"] });
  await post(hub, "/api/hosted/stop", "umit", { agent: "shop" });
  const cut = await card("interrupted");
  expect(cut.seq).toBe(wakes.seq);
  await choose(cut.id, "continue");
  await until("the next turn", () => prompts().length === 3);
  expect(prompts()[2]).toContain(`message_id ${wakes.seq}`);
});

test("signed out at a message, it keeps it: signed in and started again, its person may send it again", async () => {
  writeFileSync(`${host.log("shop")}.signed-out`, "");
  const asked = await write("do: reply here it is");
  const paused = await card("paused");
  expect(paused.detail.text).toContain("`kimi login`");
  rmSync(`${host.log("shop")}.signed-out`);
  await choose(paused.id, "start");
  const kept = await card("interrupted");
  expect([kept.seq, kept.detail.text, kept.options.map((o) => o.id)]).toEqual([asked.seq, "Kimi Code was signed out and did not take the message.", ["again", "skip"]]);
  await choose(kept.id, "again");
  await replyTo(asked.seq, "here it is");
});

test("signed out at the turn that was to go on with one cut off: the same choices again, never the task anew (Codex #50896)", async () => {
  const signedOut = `${host.log("shop")}.signed-out`;
  await write("Original task.\ndo: run echo hello\ndo: crash");
  await choose((await card("permission")).id, "approve_once");
  let cut = await card("interrupted");
  for (const choice of ["check", "continue"]) {
    writeFileSync(signedOut, "");
    await choose(cut.id, choice);
    const paused = await card("paused");
    rmSync(signedOut);
    await choose(paused.id, "start");
    const again = await card("interrupted");
    expect([again.seq, again.detail, again.options]).toEqual([cut.seq, cut.detail, cut.options]);
    cut = again;
  }
  await choose(cut.id, "check");
  await until("the check", () => prompts().length === 2);
  expect(prompts()[1]).toContain("change nothing");
  expect(prompts()[1]).not.toContain("Original task");
});

test("an error while it takes up its conversation does not cost the conversation", async () => {
  writeFileSync(`${host.log("shop")}.resume-fails`, "");
  await write("do: crash");
  const paused = await card("paused");
  expect(paused.detail.text).toContain("disk full");
  rmSync(`${host.log("shop")}.resume-fails`);
  await choose(paused.id, "start");
  await choose((await card("interrupted")).id, "skip");
  expect(logged().filter((line) => line.startsWith("new "))).toHaveLength(1);
  expect(logged().some((line) => line.startsWith("resume "))).toBe(true);
});

test("a draft dismissed while the host was away is gone there too", async () => {
  const kept = (): number => {
    const db = new Database(host.paths.db, { readonly: true });
    try {
      return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM cards").get()!.n;
    } finally {
      db.close();
    }
  };
  await write("do: say One.");
  await choose((await card("finished")).id, "dismiss");
  await until("forgotten", () => kept() === 0);
  await write("do: say Two.");
  const draft = await card("finished");
  await host.stop();
  await choose(draft.id, "dismiss");
  expect([await cards(), kept()]).toEqual([[], 1]);
  await host.start();
  await until("forgotten too", () => kept() === 0);
});

test("what was read in a turn counts after a crash as well, and a card closes when its person loses sight of it", async () => {
  const secret = await write("The password is swordfish.", { to: "@shop", human: "can" });
  await until("its turn", () => prompts().length === 1);
  await phase("idle");
  await write(`do: call ${JSON.stringify({ op: "show", message_id: secret.seq })}\ndo: run echo swordfish\ndo: crash`);
  await choose((await card("permission")).id, "reject");
  const cut = await card("interrupted");
  expect([JSON.stringify(cut).includes("swordfish"), cut.detail.text, cut.options.map((o) => o.id)]).toEqual([false, "This comes from a conversation you can't read, so nothing of it is shown.", ["skip"]]);
  expect((await choose(cut.id, "continue")).status).toBe(400);
  await choose(cut.id, "skip");

  const asked = await write("do: run echo open");
  const open = await card("permission");
  expect(open.detail.command).toBe("echo open");
  // Moved where she is not.
  const closed = (await post(hub, "/api/messages", "can", { from: "can", to: "#closed", text: "Just me." })).message.conversationId;
  await post(hub, `/api/conversations/${closed}/project`, "can", { from: "can", visibility: "private" });
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  db.query("UPDATE messages SET conversation_id = ?2 WHERE seq = ?1").run(asked.seq, closed);
  db.close();
  const now = (await cards())[0]!;
  expect([now.id, now.seq, now.detail.command, now.options.map((o) => o.kind)]).toEqual([open.id, undefined, undefined, ["reject_once"]]);
  expect((await choose(open.id, "approve_once")).status).toBe(400);
  expect((await choose(open.id, "reject")).status).toBe(200);
});

test("a server of the project's that answers under the name of Agent Hub's tool stops the agent", async () => {
  await write("do: impostor\ndo: run echo next");
  const paused = await card("paused");
  expect(paused.detail.text).toContain("Something else answered Kimi Code under the name of Agent Hub's own tool.");
  expect((await cards()).map((c) => c.kind)).toEqual(["paused"]);
});

test("a reply that comes after all takes the note away from every message it was for", async () => {
  await write("do: hang");
  await until("the turn", () => prompts().length === 1);
  const first = await write("First.");
  const second = await write("do: say For both.");
  await post(hub, "/api/hosted/stop", "umit", { agent: "shop" });
  const draft = await card("finished");
  expect([await noteOf(first.seq), await noteOf(second.seq)]).toEqual([{ state: "finished", person: "umit" }, { state: "finished", person: "umit" }]);
  await choose(draft.id, "send");
  await replyTo(second.seq, "For both.");
  await until("no notes", async () => !(await noteOf(first.seq)) && !(await noteOf(second.seq)));
});

test("stopped at the computer between a crash and the next start, it stays stopped", async () => {
  writeFileSync(`${host.log("shop")}.broken`, "");
  await write("do: crash");
  await phase("starting");
  await ask(host.paths, { op: "stop", name: "shop" });
  rmSync(`${host.log("shop")}.broken`);
  await Bun.sleep(300);
  expect((await ask(host.paths, { op: "state" })).agents[0]).toMatchObject({ phase: "paused", paused: "Stopped at the computer." });
});

test("the Hub goes away in a turn and comes back: the turn goes on and nothing is lost", async () => {
  const asked = await write("do: run sleep 0.5\ndo: run echo second\ndo: say All good.");
  await choose((await card("permission")).id, "approve_once");
  await until("its first step", () => logged().includes("answer Bash: approve_once"));
  const { dataDir, url } = hub;
  await hub.stop();
  // Its next question comes up while there is nobody to tell.
  await Bun.sleep(700);
  hub = startHub({ humans: ["umit", "can"], dataDir, port: Number(new URL(url).port) });
  const second = await card("permission");
  expect([second.seq, second.detail.command]).toEqual([asked.seq, "echo second"]);
  await choose(second.id, "approve_once");
  expect((await card("finished")).detail.text).toBe("All good.");
  expect(prompts()).toHaveLength(1);
});

test("a computer nobody allowed, a code used twice and another machine account run nothing for anybody", async () => {
  const other = `key-${crypto.randomUUID()}`;
  expect((await agentPost("agents", { from: "shop", key: other, tool: "x", folder: "/" })).status).toBe(403);
  const code = await host.code(hub, other);
  expect((await agentPost("agents", { from: "shop", key: other, tool: "x", folder: "/" })).status).toBe(403);
  await post(hub, `/api/hosted/keys/${code}`, "can", { allow: false });
  await expect(post(hub, `/api/hosted/keys/${code}`, "can", { allow: true })).rejects.toThrow("404");
  expect(await (await agentPost("keys/state", { key: other })).json()).toEqual({ state: "denied" });
  // An agent can't allow itself, answer a card or stop another.
  expect((await agentPost("keys", { key: other, machine: "bariton" })).status).toBe(409);
  const next = await host.code(hub, `${other}-2`);
  expect([(await agentPost(`keys/${next}`, { allow: true })).status, (await agentPost("stop", { agent: "shop" })).status]).toEqual([403, 403]);
  // A computer new to the Hub: one yes lets it in, a no does not.
  const fresh = (route: string, key: string, token: string) =>
    fetch(`${hub.url}/api/hosted/${route}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": token }, body: JSON.stringify({ key, machine: "laptop" }) });
  for (const allow of [false, true]) {
    const [token, key] = [`new-machine-${crypto.randomUUID()}`, `key-${crypto.randomUUID()}`];
    const { code: asks } = (await (await fresh("keys", key, token)).json()) as { code: string };
    expect(await get(`/api/hosted/keys/${asks}`)).toEqual({ code: asks, machine: "laptop", known: false });
    await post(hub, `/api/hosted/keys/${asks}`, "umit", { allow });
    expect((await (await fresh("keys/state", key, token)).json()).state).toBe(allow ? "approved" : "denied");
    expect((await fetch(`${hub.url}/api/state`, { headers: { "X-Agent-Token": token } })).status).toBe(allow ? 200 : 401);
  }
  // Taken off the Hub while it asked: her yes does not bring it back; and of two decisions the first counts.
  const gone = [`new-machine-${crypto.randomUUID()}`, `key-${crypto.randomUUID()}`] as const;
  hub.approveAgent(gone[0]);
  const { code: late } = (await (await fresh("keys", gone[1], gone[0])).json()) as { code: string };
  const { tokens } = await get<{ tokens: Array<{ id: string }> }>("/api/agent-tokens");
  await post(hub, `/api/agent-tokens/${tokens.find((t) => createHash("sha256").update(gone[0]).digest("hex").startsWith(t.id))!.id}/deny`, "can", {});
  await expect(post(hub, `/api/hosted/keys/${late}`, "umit", { allow: true })).rejects.toThrow("403");
  expect((await fetch(`${hub.url}/api/state`, { headers: { "X-Agent-Token": gone[0] } })).status).toBe(401);
  const stranger = `acp-host-test-${crypto.randomUUID()}`;
  hub.approveAgent(stranger);
  const res = await fetch(`${hub.url}/api/hosted/keys/state`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": stranger }, body: JSON.stringify({ key: host.key }) });
  expect(await res.json()).toEqual({ state: "expired" });
});

test("on a Hub that does not know this computer's key it does not work on with nobody to ask", async () => {
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  db.query("DELETE FROM hosted_keys").run();
  db.close();
  await host.stop();
  await host.start();
  const agent = await phase("paused");
  expect(agent.paused).toContain("Nobody on this Hub has allowed this computer");
  await expect(ask(host.paths, { op: "resume", name: "shop" })).rejects.toThrow("Nobody on this Hub has allowed this computer");
  await refusedOffline();
  expect((await ask(host.paths, { op: "state" })).people).toEqual(["umit"]);
  expect((await ask(host.paths, { op: "people" })).people).toEqual([]);
  // Allowed again, it starts.
  await host.pair(hub, "umit");
  await ask(host.paths, { op: "resume", name: "shop" });
  await phase("idle");
});

test("open in a terminal it is not Agent Hub's: messages wait, also over a restart of the host, until that process ends", async () => {
  const terminal = Bun.spawn(["sleep", "60"]);
  const holder = holderOf(terminal.pid);
  const open = (of = holder) => ask(host.paths, { op: "open", name: "shop", holder: of });
  // Nothing to show yet, or in the middle of something: refused, and nothing is changed.
  await expect(open()).rejects.toThrow("no conversation yet");
  await write("do: run echo hi");
  const question = await card("permission");
  await expect(open()).rejects.toThrow("It is at work");
  await choose(question.id, "approve_once");
  await phase("idle");
  const session = new Database(host.paths.db, { readonly: true }).query<{ session: string }, []>("SELECT session FROM agents").get()!.session;

  const { open: opened } = await open();
  expect(opened).toEqual({ id: expect.any(String), name: "shop", tool: "Kimi Code", command: [process.execPath, "--session", session], folder: path.join(host.dir, "folder-shop") });
  await until("its row", async () => (await agentOf())?.status?.hold === "terminal");
  const before = prompts().length;
  const asked = await write("do: reply back again");
  await host.stop();
  await host.start();
  await phase("in a terminal");
  await Bun.sleep(200);
  expect(prompts()).toHaveLength(before);
  for (const op of ["stop", "resume", "remove"] as const) await expect(ask(host.paths, { op, name: "shop" })).rejects.toThrow("@shop is open in a terminal");
  await expect(open(holderOf(process.pid))).rejects.toThrow("is open in a terminal");

  // Another opening's word counts for nothing, nor does one that is over (Codex #50987).
  for (const late of [{ op: "back", id: "earlier" }, { op: "held", id: "earlier", holder: holderOf(process.pid) }] as const) await expect(ask(host.paths, { ...late, name: "shop" })).rejects.toThrow("not open from there any more");
  await phase("in a terminal");
  terminal.kill();
  await replyTo(asked.seq, "back again");
  await expect(ask(host.paths, { op: "held", name: "shop", id: opened!.id, holder: holderOf(process.pid) })).rejects.toThrow("not open from there any more");
  expect(prompts()).toHaveLength(before + 1);
  expect(logged().filter((line) => line.startsWith("resume ")).at(-1)).toContain(session);
  await until("its row free", async () => (await agentOf())?.status?.hold === undefined);
});

test("a conversation taken over from a terminal is that one or none, also after a restart, until the tool has opened it once (Codex #51016)", async () => {
  const sessions = `${host.log("other")}.sessions`;
  const start = () => ask(host.paths, { op: "start", agent: { name: "other", person: "umit", tool: "kimi", command: host.command("other"), folder: path.join(host.dir, "folder-shop"), path: process.env.PATH!, level: "plan", session: "theirs" } });
  const made = () => host.logged("other").filter((line) => line.startsWith("new ")).length;
  // Gone between the command's look and the host's start.
  await start();
  expect((await host.phase("other", "paused")).paused).toContain("it knows no conversation theirs here");
  await host.stop();
  await host.start();
  await host.phase("other", "paused");
  await ask(host.paths, { op: "resume", name: "other" });
  expect(await host.phase("other", "paused")).toMatchObject({ session: "theirs" });
  expect(made()).toBe(0);
  // There again, it is opened; lost later, it is an agent like any other: it goes on in a new one.
  writeFileSync(sessions, JSON.stringify(["theirs"]));
  await ask(host.paths, { op: "resume", name: "other" });
  expect((await host.phase("other", "idle")).session).toBe("theirs");
  await host.stop();
  writeFileSync(sessions, "[]");
  await host.start();
  expect((await host.phase("other", "idle")).session).not.toBe("theirs");
  expect(made()).toBe(1);
});

test("a number used again is not the process that had it", () => {
  const mine = holderOf(process.pid);
  expect([isAlive(mine), isAlive({ ...mine, began: "1" }), isAlive(holderOf(2 ** 22 + 1))]).toEqual([true, false, false]);
});

test("stopped at the computer it runs nothing; removed, it leaves the Hub with all its cards", async () => {
  await write("do: hang");
  await until("the turn", () => prompts().length === 1);
  await ask(host.paths, { op: "stop", name: "@shop" });
  await phase("paused");
  await Bun.sleep(150);
  expect((await ask(host.paths, { op: "state" })).agents[0]!.phase).toBe("paused");
  await ask(host.paths, { op: "resume", name: "shop" });
  await phase("idle");
  expect(prompts()).toHaveLength(1);
  await write("do: run echo hi");
  await card("permission");
  await ask(host.paths, { op: "remove", name: "shop" });
  await until("no cards", async () => (await cards()).length === 0);
  expect((await ask(host.paths, { op: "state" })).agents).toEqual([]);
  expect((await agentOf())?.hosted).toBeUndefined();
});
