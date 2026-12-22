// Who may notify me (Can #38941, #38948): per sender, a person chooses which messages alert them: Quiet, Mentions only,
// For me (the default) or Threads I follow. Seen through real pushes: every kind of message at every level, @system's
// hidden sources, threads followed, a room turned down; and the choice is theirs alone, on the wire too.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mayAlert, type MessagesResponse, type NotifyFrom, type NotifyFromResponse, type PostMessageResponse, type PushPayload, type StateResponse, type ViewerServerFrame } from "@agent-bus/protocol";
import { BusConnection } from "../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { post, startHub, type TestHub } from "./support/hub";
import { startPushService, type PushService } from "./support/push";

const TOKEN = `notify-from-${crypto.randomUUID()}`;
const GPU = "GPU-aaaa1111-2222-3333-4444-555566667777";

let dataDir: string;
let taskExt: TaskExtension;
let push: PushService;
let hub: TestHub;
let alpha: BusConnection;
let beta: BusConnection;
let clock = Date.now();
/** @@ops: carol, uma, alpha and beta. */
let ops: string;

async function join(name: string): Promise<BusConnection> {
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "studio", harness: "omp", path: `/work/${name}`, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  expect(await joined.promise).toBe(name);
  return connection;
}

const say = async (from: string, text: string, where: Record<string, unknown> = { conversationId: ops }): Promise<number> =>
  (await post<PostMessageResponse>(hub, "/api/messages", from, { from, text, ...where })).message.seq;
const agentSays = async (text: string, where: { to: string } | { replyToSeq: number } = { to: "@@ops" }, more: Record<string, unknown> = {}, who = alpha): Promise<number> =>
  (await who.write(where, text, { wake: [], ...more })).message.seq;
const choose = (sender: string, level: string, person = "carol") => post<NotifyFromResponse>(hub, "/api/settings", person, { from: person, key: "notifyFrom", value: { sender, level } });
const level = (value: string, room = ops) => post(hub, `/api/conversations/${room}/notify`, "carol", { from: "carol", level: value });
const read = async <T>(route: string, headers: Record<string, string>): Promise<T> => (await (await fetch(`${hub.url}${route}`, { headers })).json()) as T;

/** Polls until `ok` holds; fails after 5 s. */
async function until(ok: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (const deadline = Date.now() + 5000; !(await ok()); await Bun.sleep(20)) if (Date.now() > deadline) throw new Error(`never: ${what}`);
}

/**
 * Every push of what was written so far has come to carol's device: a DM from uma written after it has, and a moment for
 * those sent beside it (each is a request of its own, over real HTTP). Those from `before` on, without that DM.
 */
async function pushesSince(before: number): Promise<PushPayload[]> {
  const last = await say("uma", "that was all", { to: "@carol" });
  const isLast = (p: PushPayload) => p.url.includes(`n=${last}#`);
  await until(() => push.received("carol").some(isLast), "uma's DM pushed");
  await Bun.sleep(100);
  return push.received("carol").slice(before).filter((p) => !isLast(p));
}

/** The numbers of the messages carol's device showed for what `act` wrote. */
async function pushedBy(act: () => Promise<unknown>): Promise<number[]> {
  const before = push.received("carol").length;
  await act();
  return (await pushesSince(before)).map((p) => Number(/n=(\d+)/.exec(p.url)![1]));
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "notify-from-"));
  taskExt = await startTaskExtension(dataDir);
  push = startPushService();
  hub = startHub({
    humans: ["carol", "uma"],
    dataDir,
    taskExtension: taskExt.url,
    pushAnyEndpoint: true,
    wakeBudget: 1,
    wakeQueue: { cap: 1 },
    reminders: { now: () => clock, timeZone: "UTC", checkMs: 20 },
  });
  hub.approveAgent(TOKEN);
  await push.subscribe(hub, "carol");
  ops = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@ops", text: "start" })).conversation.id;
  await say("uma", "here", { to: "@@ops" });
  [alpha, beta] = [await join("alpha"), await join("beta")];
  await agentSays("here");
  await agentSays("here", { to: "@@ops" }, {}, beta);
}, 30_000);

afterAll(async () => {
  alpha?.close();
  beta?.close();
  await hub?.stop();
  await taskExt?.stop();
  push?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** One of each kind of message from alpha to carol, by name. */
async function everyKind(): Promise<Record<string, number>> {
  const mine = await say("carol", "a note to myself, @carol");
  const plan = await say("uma", "the plan", { conversationId: ops });
  const umas = await say("uma", "@carol said so", { replyToSeq: plan });
  const bug = await say("uma", "Basket empties", { conversationId: ops, task: { type: "bug", assignees: ["alpha"], reporter: "carol" } });
  // Threads: carol started one, wrote deep in another, deleted what she wrote in the third, and never wrote in the last.
  const started = await say("carol", "Which queue?");
  const answer = await say("uma", "The big one", { replyToSeq: started });
  const deepRoot = await say("uma", "Release notes");
  const inner = await agentSays("first draft", { replyToSeq: deepRoot }, {}, beta);
  await say("carol", "fine by me", { replyToSeq: inner });
  const later = await say("uma", "and the title?", { replyToSeq: deepRoot });
  const gone = await say("uma", "Lunch");
  const oops = await say("carol", "wrong thread", { replyToSeq: gone });
  await post(hub, `/api/messages/${oops}/delete`, "carol", { from: "carol" });
  return {
    dm: await agentSays("in private", { to: "@carol" }),
    mention: await agentSays("@carol look at this"),
    reply: await agentSays("noted", { replyToSeq: mine }),
    quoteNamingHer: await agentSays("so it is", { replyToSeq: umas }),
    loose: await agentSays("talking to nobody"),
    task: await agentSays("@carol please check the numbers", { to: "@@ops" }, { task: { type: "task" } }),
    approval: await agentSays("@carol May I restart the queue?", { to: "@@ops" }, { task: { type: "approval" } }),
    bugIReport: await agentSays("Looking at it.", { replyToSeq: bug }),
    threadIStarted: await agentSays("the big one it is", { replyToSeq: answer }),
    threadIWroteDeepIn: await agentSays("title follows", { replyToSeq: later }),
    threadMyMessageIsGoneFrom: await agentSays("pizza", { replyToSeq: gone }),
    threadOfOthers: await agentSays("the plan holds", { replyToSeq: plan }),
  };
}

const FOR_ME = ["dm", "mention", "reply", "task", "approval", "bugIReport"];
test.each([
  ["quiet", ["approval"]],
  ["mentions", ["mention", "task", "approval"]],
  ["for-me", FOR_ME],
  ["following", [...FOR_ME, "threadIStarted", "threadIWroteDeepIn"]],
])("what an agent on %s pushes", async (chosen, kinds) => {
  await choose("alpha", chosen);
  let sent: Record<string, number> = {};
  const pushed = await pushedBy(async () => (sent = await everyKind()));
  const nameOf = new Map(Object.entries(sent).map(([name, seq]) => [seq, name]));
  // Others' messages in the threads (uma's and beta's) alert as ever: only alpha's are asked about.
  expect(pushed.flatMap((seq) => nameOf.get(seq) ?? []).sort()).toEqual([...kinds].sort());
}, 20_000);

test("a room turned down still wins: muted pushes nothing at any level, Only when I'm @mentioned no thread she follows", async () => {
  const mine = await say("carol", "Shall we?");
  const inThread = await say("uma", "we shall", { replyToSeq: mine });
  try {
    await level("none");
    for (const chosen of ["for-me", "following"]) {
      await choose("alpha", chosen);
      expect(await pushedBy(async () => [await agentSays("@carol now?"), await agentSays("going on", { replyToSeq: inThread })])).toEqual([]);
    }
    await level("mentions");
    let named = 0;
    expect(await pushedBy(async () => [(named = await agentSays("@carol now?")), await agentSays("going on", { replyToSeq: inThread })])).toEqual([named]);
  } finally {
    await level("all");
  }
  // The same thread, the room no longer turned down.
  let more = 0;
  expect(await pushedBy(async () => (more = await agentSays("and on", { replyToSeq: inThread })))).toEqual([more]);
}, 20_000);

test("a followed thread: from her first message in it on, its sub-threads too, and wherever it moves; a followed sub-thread alone", async () => {
  await choose("alpha", "following");
  const root = await say("uma", "Voices");
  const first = await agentSays("three of them", { replyToSeq: root });
  expect(await pushedBy(() => agentSays("not yet hers", { replyToSeq: first }))).toEqual([]);
  await say("carol", "I like the second", { replyToSeq: root });
  const side = await say("uma", "Microphones", { replyToSeq: first });
  await post(hub, `/api/messages/${side}/title`, "uma", { from: "uma", title: "Microphones", sub: true });
  let sub = 0;
  expect(await pushedBy(async () => (sub = await agentSays("the small one", { replyToSeq: side })))).toEqual([sub]);

  // Writing in one sub-thread is following that one: not the one beside it, nor the thread they are in.
  const plan = await say("uma", "Budget");
  const [left, right] = [await say("uma", "Hotels", { replyToSeq: plan }), await say("uma", "Trains", { replyToSeq: plan })];
  for (const [seq, title] of [[left, "Hotels"], [right, "Trains"]] as const) await post(hub, `/api/messages/${seq}/title`, "uma", { from: "uma", title, sub: true });
  await say("carol", "by the lake", { replyToSeq: left });
  const lake = await say("uma", "two rooms", { replyToSeq: left });
  let hotels = 0;
  expect(
    await pushedBy(async () => {
      await agentSays("the night train", { replyToSeq: right });
      await agentSays("it adds up", { replyToSeq: plan });
      hotels = await agentSays("booked two", { replyToSeq: lake });
    })
  ).toEqual([hotels]);

  // The message a sub-thread starts with is the parent thread's too: who wrote it follows both, and so the one beside it.
  const trip = await say("uma", "Trip");
  const food = await say("carol", "Food", { replyToSeq: trip });
  const packing = await say("uma", "Packing", { replyToSeq: trip });
  for (const [seq, title] of [[food, "Food"], [packing, "Packing"]] as const) await post(hub, `/api/messages/${seq}/title`, "uma", { from: "uma", title, sub: true });
  const all: number[] = [];
  expect(
    await pushedBy(async () => {
      all.push(await agentSays("a new month", { replyToSeq: trip }));
      all.push(await agentSays("two bags", { replyToSeq: packing }));
    })
  ).toEqual(all);

  const studio = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@studio", text: "start" })).conversation.id;
  await say("uma", "here", { to: "@@studio" });
  await agentSays("here", { to: "@@studio" });
  await post(hub, `/api/messages/${root}/move-thread`, "uma", { from: "uma", toConversationId: studio });
  let moved = 0;
  expect(await pushedBy(async () => (moved = await agentSays("recorded", { replyToSeq: first })))).toEqual([moved]);
}, 20_000);

test("@system is one sender: bookings, commits, delayed turns, and reminders, of which her own always comes", async () => {
  await choose("alpha", "for-me");
  const agentHeaders = { "Content-Type": "application/json", "X-Agent-Token": TOKEN };
  const asAgent = async (route: string, body: unknown): Promise<void> => {
    const res = await fetch(`${hub.url}${route}`, { method: "POST", headers: agentHeaders, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
  };
  await asAgent("/api/observations", { host: "host1.lan", at: Date.now(), gpus: [{ uuid: GPU, index: 2, model: "RTX", memoryTotal: 97887, memoryUsed: 0, utilization: 0 }], processes: [] });
  let round = 0;
  /** Each notice's source as pushed, reminders by whose they are. */
  const notices = async (): Promise<string[]> => {
    round++;
    const bug = await say("carol", `Prices flicker ${round}`, { conversationId: ops, task: { type: "bug", assignees: ["alpha"] } });
    const before = push.received("carol").length;
    // A booking of hers that uma ends: resources> in her DM with @system.
    const { reservation } = await post<{ reservation: { id: string } }>(hub, "/api/reservations", "carol", { from: "carol", resource: "host1 GPU 2", hours: 1, purpose: "run" });
    await post(hub, `/api/reservations/${reservation.id}/release`, "uma", { from: "uma" });
    // A commit on a bug she filed: commit>, a reply to her.
    await asAgent(`/api/bugs/${bug}/commits`, { sha: String(round).repeat(40), subject: "Fix the prices", body: "", files: ["M cart.ts"], repo: "acme/shop", path: "/work/alpha", fixes: false });
    // Past the wake budget and its queue: wakes>, naming the room's people.
    const topic = await say("carol", "Go on.");
    for (const [who, wake] of [[alpha, "beta"], [alpha, "beta"], [beta, "alpha"]] as const) await who.write({ replyToSeq: topic }, `your turn, ${wake}`, { wake: [wake] });
    // Reminders: hers and uma's for her, each with @system's answer that it is set, which names her.
    await say("carol", "@system ping me in 1 minute “stretch”");
    await say("uma", "@system ping @carol in 1 minute “water”");
    clock += 2 * 60_000;
    const gone = async () => (await read<MessagesResponse>(`/api/conversations/${ops}/messages?limit=100`, hub.as("carol"))).messages.filter((m) => /^remind> .*\(asked by /.test(m.text)).length;
    await until(async () => (await gone()) === 2 * round, "both reminders");
    const bodies = (await pushesSince(before)).map((p) => p.body);
    return bodies.filter((b) => /^[a-z]+> /.test(b)).map((b) => (b.includes("⏰") ? "remind set" : b.startsWith("remind> ") ? `remind by ${/asked by @(\w+)/.exec(b)?.[1]}` : b.split(">")[0]!)).sort();
  };
  expect(await notices()).toEqual(["commit", "remind by carol", "remind by uma", "remind set", "remind set", "resources", "wakes"]);
  await choose("system", "mentions");
  expect(await notices()).toEqual(["remind by carol", "remind by uma", "remind set", "remind set", "wakes"]);
  await choose("system", "quiet");
  expect(await notices()).toEqual(["remind by carol"]);
  // A hidden source is @system, by whatever name it is set.
  await choose("resources", "for-me");
  expect(await notices()).toContain("resources");
}, 30_000);

/** `person`'s open page: the frames it gets. */
async function openPage(person: string): Promise<{ frames: ViewerServerFrame[]; close(): void }> {
  const frames: ViewerServerFrame[] = [];
  const ws = new WebSocket(`${hub.url.replace(/^http/, "ws")}/ws/viewer`, { headers: hub.as(person) } as never);
  ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as ViewerServerFrame));
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  await Bun.sleep(100);
  frames.length = 0;
  return { frames, close: () => ws.close() };
}

test("a level is its person's alone: their pages get it live and in the state; others and agents see neither it nor what it does", async () => {
  await choose("system", "for-me");
  await choose("alpha", "for-me");
  const [hers, second, umas] = [await openPage("carol"), await openPage("carol"), await openPage("uma")];
  try {
    const answer = await choose("alpha", "following");
    await choose("system", "quiet");
    await Bun.sleep(100);
    // One revision per change, the same on every page as in the answer.
    const revs = ({ frames }: { frames: ViewerServerFrame[] }) => frames.flatMap((f) => (f.type === "notifyFrom" ? [f.notifyFrom.rev] : []));
    expect(revs(hers)).toEqual(revs(second));
    expect(revs(hers)[0]).toBe(answer.notifyFrom.rev);
    const wanted: NotifyFrom[] = [{ alpha: "following" }, { alpha: "following", system: "quiet" }];
    for (const { frames } of [hers, second]) expect(frames.map((f) => (f.type === "notifyFrom" ? f.notifyFrom.levels : f.type))).toEqual(wanted);
    // Nobody else hears even that something changed.
    expect(umas.frames).toEqual([]);
    expect(answer.notifyFrom.levels).toEqual({ alpha: "following" });
    expect((await read<StateResponse>("/api/state", hub.as("carol"))).notifyFrom?.levels).toEqual({ alpha: "following", system: "quiet" });
    expect((await read<StateResponse>("/api/state", hub.as("uma"))).notifyFrom).toEqual({ levels: {}, rev: 0 });
    expect(JSON.stringify((await read<StateResponse>("/api/state", hub.as("uma"))).participants)).not.toContain("following");
    expect(JSON.stringify(await read("/api/state", { "X-Agent-Token": TOKEN }))).not.toContain("notifyFrom");

    // A message in a thread carol follows says so on her pages only, and in the page of messages she reads only.
    const root = await say("carol", "Colours?");
    const reply = await say("uma", "Green", { replyToSeq: root });
    const seq = await agentSays("Green it is", { replyToSeq: reply });
    await Bun.sleep(100);
    const marked = (frames: ViewerServerFrame[]) => frames.flatMap((f) => (f.type === "message" && f.message.seq === seq ? ["following" in f] : []));
    expect([hers, second, umas].map(({ frames }) => marked(frames))).toEqual([[true], [true], [false]]);
    const pageOf = (headers: Record<string, string>) => read<MessagesResponse>(`/api/conversations/${ops}/messages?limit=100`, headers);
    expect((await pageOf(hub.as("carol"))).following).toContain(seq);
    expect((await pageOf(hub.as("uma"))).following).toBeUndefined();
    expect((await pageOf({ "X-Agent-Token": TOKEN })).following).toBeUndefined();
  } finally {
    for (const open of [hers, second, umas]) open.close();
  }
});

test("#all pushes a thread she follows, and still nothing else", async () => {
  const inAll = { conversationId: "all" };
  const root = await say("uma", "Offsite", inAll);
  const reply = await say("carol", "in June?", { replyToSeq: root });
  const june = await say("uma", "June it is", { replyToSeq: reply });
  const other = await say("uma", "Parking", inAll);
  const batch = async () => [
    await agentSays("booked for June", { replyToSeq: june }),
    await agentSays("@carol the lot is full", { replyToSeq: other }),
    await agentSays("@carol to everyone", { to: "@all" }),
    await agentSays("noted", { replyToSeq: reply }),
  ];
  await choose("alpha", "for-me");
  expect(await pushedBy(batch)).toEqual([]);
  await choose("alpha", "following");
  let sent: number[] = [];
  expect((await pushedBy(async () => (sent = await batch()))).sort()).toEqual([sent[0]!, sent[3]!]);
}, 20_000);

test("an approval that waits for her alerts at every level, also where a caller did not see that it needs her", async () => {
  const seq = await agentSays("@carol May I merge it?", { to: "@@ops" }, { task: { type: "approval" } });
  const { messages } = await read<MessagesResponse>(`/api/conversations/${ops}/messages?limit=100`, hub.as("carol"));
  const approval = messages.find((m) => m.seq === seq)!;
  const at = (levels: NotifyFrom, person = "carol") => mayAlert(approval, {}, person, levels, { needs: false, follows: false });
  expect([at({ alpha: "quiet" }), at({ alpha: "mentions" }), at({}), at({ alpha: "following" })]).toEqual([true, true, true, true]);
  expect(at({}, "uma")).toBe(false);
});

test("a deleted message is none of a thread she follows", async () => {
  await choose("alpha", "following");
  const reply = await say("uma", "Blue", { replyToSeq: await say("carol", "Logo?") });
  const [kept, gone] = [await agentSays("dark blue", { replyToSeq: reply }), await agentSays("wrong window", { replyToSeq: reply })];
  await post(hub, `/api/messages/${gone}/delete`, "carol", { from: "carol" });
  const { following } = await read<MessagesResponse>(`/api/conversations/${ops}/messages?limit=100`, hub.as("carol"));
  expect(following).toContain(kept);
  expect(following).not.toContain(gone);
});

test("every change of the levels has a higher revision, said alike in the answer, the frame and the state, also after a restart with the clock set back", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "notify-from-rev-"));
  const open = () => startHub({ humans: ["carol"], dataDir: dir });
  const set = async (on: TestHub, level: string) => (await post<NotifyFromResponse>(on, "/api/settings", "carol", { from: "carol", key: "notifyFrom", value: { sender: "system", level } })).notifyFrom;
  const state = async (on: TestHub) => ((await (await fetch(`${on.url}/api/state`, { headers: on.as("carol") })).json()) as StateResponse).notifyFrom;
  let other = open();
  try {
    const first = await set(other, "quiet");
    const second = await set(other, "for-me");
    expect(second.rev).toBeGreaterThan(first.rev);
    // Back on the default it is still the newest.
    expect(await state(other)).toEqual({ levels: {}, rev: second.rev });
    await other.stop();
    const ahead = Date.now() + 3600_000;
    const db = new Database(path.join(dir, "message-bus.sqlite"));
    db.query("UPDATE participants SET settings_json = json_set(settings_json, '$.notifyFrom.rev', ?1) WHERE id = 'carol'").run(ahead);
    db.close();
    other = open();
    const third = await set(other, "mentions");
    expect(third).toEqual({ levels: { system: "mentions" }, rev: ahead + 1 });
    expect(await state(other)).toEqual(third);
  } finally {
    await other.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a person sets their own, for a sender the Hub has; one who left can be put back", async () => {
  const set = async (as: string, from: string, value: unknown): Promise<number> => {
    const res = await fetch(`${hub.url}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json", ...(as === "alpha" ? { "X-Agent-Token": TOKEN } : hub.as(as)) }, body: JSON.stringify({ from, key: "notifyFrom", value }) });
    await res.body?.cancel();
    return res.status;
  };
  expect(await set("uma", "carol", { sender: "alpha", level: "quiet" })).toBe(403);
  expect(await set("alpha", "carol", { sender: "alpha", level: "quiet" })).toBe(401);
  expect(await set("alpha", "alpha", { sender: "carol", level: "quiet" })).toBe(400);
  expect(await set("uma", "uma", { sender: "uma", level: "quiet" })).toBe(400);
  expect(await set("uma", "uma", { sender: "nobody", level: "quiet" })).toBe(400);
  expect(await set("uma", "uma", { sender: "alpha", level: "loud" })).toBe(400);
  const levels = async () => (await read<StateResponse>("/api/state", hub.as("uma"))).notifyFrom?.levels;
  expect(await levels()).toEqual({});

  // An agent that never wrote is forgotten when it leaves; its level stays, harmless, until put back.
  const passing = await join("passing");
  expect(await set("uma", "uma", { sender: "@Passing", level: "quiet" })).toBe(200);
  passing.close();
  await until(async () => !(await read<StateResponse>("/api/state", hub.as("uma"))).participants.some((p) => p.id === "passing"), "@passing forgotten");
  expect(await levels()).toEqual({ passing: "quiet" });
  expect(await set("uma", "uma", { sender: "passing", level: "for-me" })).toBe(200);
  expect(await levels()).toEqual({});
});
