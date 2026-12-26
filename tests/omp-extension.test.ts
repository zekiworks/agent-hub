import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentServerFrame, Participant, PostMessageResponse, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import messageBus, {
  type MessageBusApi,
  type MessageBusContext,
  type MessageBusToolParams,
} from "../packages/omp-extension/src/index";
import { hubHome } from "../packages/protocol/src/home";
import { agentSocketUrl, busFetch, getJson, postJson, startBus, startTaskExtension, type TaskExtension, liveViewerSocket } from "./helpers";

type Injected =
  | { via: "user"; content: string; deliverAs?: string }
  | { via: "message"; content: string; deliverAs: string };

/** Fake omp session: records injections, exposes the registered tool and session hooks. */
class FakeOmp {
  idle = true;
  readonly injected: Injected[] = [];
  private waiters: Array<{ until: () => boolean; resolve: () => void }> = [];
  private handlers = new Map<string, (event: never, ctx: MessageBusContext) => void>();
  tool?: Parameters<MessageBusApi["registerTool"]>[0];

  constructor(readonly cwd: string, readonly kind: "main" | "sub" = "main") {
    const chain = { optional: () => chain, describe: () => chain };
    const api: MessageBusApi = {
      zod: { object: () => chain, string: () => chain, number: () => chain, boolean: () => chain, enum: () => chain, array: () => chain },
      on: ((event: string, handler: (event: never, ctx: MessageBusContext) => void) => {
        this.handlers.set(event, handler);
      }) as MessageBusApi["on"],
      // The extension also registers the typed `task` tool (546098f); these tests drive `message-bus`.
      registerTool: (definition) => {
        if (definition.name === "message-bus") this.tool = definition;
      },
      sendUserMessage: (content, options) => this.record({ via: "user", content, deliverAs: options.deliverAs }),
      sendMessage: (message, options) => this.record({ via: "message", content: message.content, deliverAs: options.deliverAs }),
    };
    messageBus(api);
  }

  private get ctx(): MessageBusContext {
    return { cwd: this.cwd, agent: { kind: this.kind }, isIdle: () => this.idle };
  }

  /** Fires omp event `name` at the extension, as omp would. */
  emit(name: string, event: unknown = {}): void {
    this.handlers.get(name)?.(event as never, this.ctx);
  }

  start(): void {
    this.emit("session_start");
  }

  shutdown(): void {
    this.emit("session_shutdown");
  }

  run(params: MessageBusToolParams) {
    return this.tool!.execute("call", params, undefined, undefined, this.ctx);
  }

  /** Simulates a model request whose context holds `contents` (as omp user/custom messages). */
  modelRequest(contents: string[]): void {
    this.emit("context", { messages: contents.map((content) => ({ role: "user", content: [{ type: "text", text: content }] })) });
  }

  private record(entry: Injected): void {
    this.injected.push(entry);
    for (const w of this.waiters.filter((w) => w.until())) {
      this.waiters.splice(this.waiters.indexOf(w), 1);
      w.resolve();
    }
  }

  /** Resolves with the first injection whose content includes `needle`. */
  async injectedWith(needle: string): Promise<Injected> {
    const find = () => this.injected.find((i) => i.content.includes(needle));
    if (!find()) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.waiters.push({ until: () => find() !== undefined, resolve });
      await promise;
    }
    return find()!;
  }
}

let dataDir = "";
let bus: BusServerHandle;
let viewer: WebSocket;
let participants: Participant[] = [];
let participantWaiters: Array<{ until: () => boolean; resolve: () => void }> = [];
const sessions: FakeOmp[] = [];
const sockets: WebSocket[] = [];
let taskExt: TaskExtension | undefined;

function participantsWhere(pred: (ps: Participant[]) => boolean): Promise<void> {
  if (pred(participants)) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  participantWaiters.push({ until: () => pred(participants), resolve });
  return promise;
}

async function post(body: object): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  expect(res.status).toBe(200);
  return (await res.json()) as PostMessageResponse;
}

/** Starts a fake main omp session in `<dataDir>/projects/<folder>` and waits until it is online. */
async function startSession(folder: string): Promise<FakeOmp> {
  const omp = new FakeOmp(path.join(dataDir, "projects", folder));
  sessions.push(omp);
  omp.start();
  await participantsWhere((ps) => ps.some((p) => p.id === folder && p.online));
  return omp;
}

/** Raw agent socket for a second agent that acks every delivery (as harnesses do), returning delivered frames. */
async function rawAgent(folder: string, sees = true) {
  const frames: AgentServerFrame[] = [];
  let waiter: { until: () => boolean; resolve: () => void } | undefined;
  const ws = new WebSocket(agentSocketUrl(bus, { host: "test", harness: "raw", path: path.join(dataDir, "projects", folder) }));
  sockets.push(ws);
  ws.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data)) as AgentServerFrame;
    frames.push(frame);
    if (frame.type === "deliver") {
      ws.send(JSON.stringify({ type: "ack", seq: frame.message.seq }));
      if (sees) ws.send(JSON.stringify({ type: "seen", seq: frame.message.seq }));
    }
    if (waiter?.until()) waiter.resolve();
  });
  const delivered = (needle: string) => {
    const find = () =>
      frames.find((f): f is Extract<AgentServerFrame, { type: "deliver" }> => f.type === "deliver" && f.message.text.includes(needle));
    if (find()) return Promise.resolve(find()!);
    const { promise, resolve } = Promise.withResolvers<void>();
    waiter = { until: () => find() !== undefined, resolve };
    return promise.then(() => find()!);
  };
  await participantsWhere((ps) => ps.some((p) => p.id === folder && p.online));
  return { ws, delivered };
}

/** Starts the Hub (with the task extension at `taskExtension`, if given) and a viewer that tracks its participants. */
async function startHub(taskExtension?: string): Promise<void> {
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"], ...(taskExtension ? { taskExtension } : {}) });
  process.env.AGENT_HUB_URL = bus.url;
  viewer = liveViewerSocket(bus);
  viewer.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data)) as ViewerServerFrame;
    if (frame.type !== "participants") return;
    participants = frame.participants;
    for (const w of participantWaiters.filter((w) => w.until())) {
      participantWaiters.splice(participantWaiters.indexOf(w), 1);
      w.resolve();
    }
  });
  const opened = Promise.withResolvers<void>();
  viewer.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
}

beforeEach(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-ext-test-"));
  process.env.AGENT_HUB_JOIN_FROM_TMP = "1"; // fake projects live under the temp dir
  await startHub();
});

afterEach(async () => {
  for (const s of sessions.splice(0)) s.shutdown();
  for (const ws of sockets.splice(0)) ws.close();
  viewer.close();
  participants = [];
  participantWaiters = [];
  await bus.stop();
  await taskExt?.stop();
  taskExt = undefined;
  delete process.env.AGENT_HUB_URL;
  delete process.env.AGENT_HUB_JOIN_FROM_TMP;
  rmSync(dataDir, { recursive: true, force: true });
});

test("delivers like the composer: idle starts a turn, busy queues a follow-up, unwoken messages wait for the next turn", async () => {
  const alpha = await startSession("alpha");
  const beta = await rawAgent("beta");

  // A person's @all wakes the agents it mentions (after beta wrote: before that, it would wake all its agents).
  await post({ from: "beta", to: "@all", text: "beta is here" });
  await alpha.injectedWith("beta is here");
  const { message: standup } = await post({ from: "carol", to: "@all", text: "@alpha standup in 5" });
  const sent = new Date(standup.createdAt).toISOString().slice(0, 16).replace("T", " "); // tests run in UTC (setup.ts)
  expect(await alpha.injectedWith("standup in 5")).toEqual({
    via: "user",
    content: `[message-bus] #${standup.seq} @carol (verified) → @all · ${sent}\n@alpha standup in 5\n(You were woken for this; @beta here was not. If it is for @beta rather than you, message-bus op=handoff, message_id ${standup.seq}, \`wake\` naming it passes it on without a message (then leave it to @beta); if @beta should act on what you write, reply with \`wake\` naming it; otherwise reply only if needed. message-bus reply, message_id ${standup.seq} → @all.)`,
    deliverAs: undefined,
  });
  await post({ from: "carol", to: "@all", text: "lunch is here" });
  expect(await alpha.injectedWith("lunch is here")).toMatchObject({ via: "message", deliverAs: "nextTurn" });

  alpha.idle = false;
  await post({ from: "uma", to: "@alpha", text: "check the logs" });
  const busy = await alpha.injectedWith("check the logs");
  expect(busy.via).toBe("user");
  expect(busy.deliverAs).toBe("aside");
  expect(busy.content).toMatch(/message_id \d+ → @uma\.\)$/);

  alpha.idle = true;
  await post({ from: "beta", to: "@all", text: "beta finished a run" });
  expect(await alpha.injectedWith("beta finished a run")).toMatchObject({ via: "message", deliverAs: "nextTurn" });

  beta.ws.close();
});

test("tool write/send reach other agents; received files are saved locally", async () => {
  const alpha = await startSession("alpha");
  const beta = await rawAgent("beta");

  const wrote = await alpha.run({ op: "write", to: "@beta", message: "ping from alpha", wake: ["beta"] });
  expect(wrote.content[0]!.text).toMatch(
    /^Sent to @beta \(conversation g_\w+, message #\d+\): text 15 chars; seen by @beta; woke @beta\. \(you are @alpha\)$/
  );
  const dm = await beta.delivered("ping from alpha");
  expect(dm.wake).toBe(true);
  // Without `wake` it reaches beta without a turn, and the result says so.
  const quiet = await alpha.run({ op: "write", to: "@beta", message: "fyi only" });
  expect(quiet.content[0]!.text).toContain("woke nobody (its agents read it at their next turn)");
  expect((await beta.delivered("fyi only")).wake).toBe(false);
  expect(dm.replyTo).toBe("@alpha");
  expect(dm.conversation.addressed).toEqual(["alpha", "beta"]);

  // An argument outside the tool's set is an error and nothing is sent (it used to store an empty message).
  const before = await getJson<{ conversations: Array<{ lastMessageAt: number }> }>(bus, "/api/state");
  await expect(
    alpha.run({ op: "reply", message_id: dm.message.seq, content: "wrong key" } as unknown as MessageBusToolParams)
  ).rejects.toThrow(/Unknown argument content; .* Nothing was sent/);
  const after = await getJson<{ conversations: Array<{ lastMessageAt: number }> }>(bus, "/api/state");
  expect(after.conversations.map((c) => c.lastMessageAt)).toEqual(before.conversations.map((c) => c.lastMessageAt));

  const filePath = path.join(dataDir, "projects", "alpha", "report.txt");
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, "results: 42\n");
  const sent = await alpha.run({ op: "send", to: "@{beta,carol}", files: ["report.txt"], message: "the report" });
  // Quiet, so it does not wait until beta has seen it.
  expect(sent.content[0]!.text).toMatch(/\): text 10 chars, 1 file: report\.txt; (seen by @beta|delivered to @beta \(not seen yet\)); woke nobody/);
  const withFile = await beta.delivered("the report");
  expect(withFile.message.files.map((f) => [f.name, f.size])).toEqual([["report.txt", 12]]);
  expect(withFile.replyTo).toBe("@{alpha,carol}");
  // write takes files too (they used to be dropped without a word).
  const wroteFile = await alpha.run({ op: "write", to: "@beta", files: ["report.txt"], message: "again" });
  expect(wroteFile.content[0]!.text).toContain("): text 5 chars, 1 file: report.txt;");
  expect((await beta.delivered("again")).message.files.map((f) => f.name)).toEqual(["report.txt"]);

  await expect(alpha.run({ op: "write", to: "@nobody", message: "x" })).rejects.toThrow(/nobody/);

  // Inbound file: downloaded under received/<id>/ in the Hub folder (hubHome: ~/.agent-bus where it exists, else
  // ~/.agent-hub) and named in the injected text.
  const upload = await busFetch(bus, "/api/files?from=carol&name=notes.md", {
    method: "POST",
    headers: { "Content-Type": "text/markdown" },
    body: "# notes\n",
  }, "carol");
  const { file } = (await upload.json()) as { file: { id: string } };
  await post({ from: "carol", to: "@alpha", text: "see notes", fileIds: [file.id] });
  const injected = await alpha.injectedWith("see notes");
  const saved = path.join(hubHome(), "received", "alpha", `${file.id}-notes.md`);
  try {
    expect(injected.content).toContain(`File: ${saved} (notes.md, 8 B`);
    expect(await Bun.file(saved).text()).toBe("# notes\n");
  } finally {
    rmSync(saved, { force: true });
    if (readdirSync(path.dirname(saved)).length === 0) rmdirSync(path.dirname(saved));
  }

  beta.ws.close();
});

test("subagent sessions do not join and cannot use the tool", async () => {
  const sub = new FakeOmp(path.join(dataDir, "projects", "gamma"), "sub");
  sessions.push(sub);
  sub.start();
  await startSession("alpha"); // a later participants frame proves gamma never joined
  expect(participants.some((p) => p.id === "gamma")).toBe(false);
  await expect(sub.run({ op: "write", to: "@alpha", message: "x" })).rejects.toThrow(/not on Agent Hub/);
});

test("a message that woke nobody does not hold its sender; one that woke an agent waits until it is seen", async () => {
  const alpha = await startSession("alpha");
  await rawAgent("beta", false); // busy: it has what comes, and sees it at its next turn
  const gone = await rawAgent("gamma");
  await post({ from: "gamma", to: "@carol", text: "taking part" });
  gone.ws.close();
  await participantsWhere((ps) => ps.some((p) => p.id === "gamma" && !p.online));
  process.env.AGENT_HUB_RECEIPT_WAIT_MS = "1500";
  try {
    const timed = async (wake: string[]): Promise<[number, string]> => {
      const began = Date.now();
      const { content } = await alpha.run({ op: "write", to: "@{beta,gamma,carol}", message: "the build is green", wake });
      return [Date.now() - began, content[0]!.text];
    };
    const [quiet, said] = await timed([]);
    expect(quiet).toBeLessThan(1000);
    expect(said).toContain("delivered to @beta (not seen yet); held for @gamma until it is back");
    expect(said).toContain("You will be told when they receive it");
    expect((await timed(["beta"]))[0]).toBeGreaterThanOrEqual(1400);
  } finally {
    delete process.env.AGENT_HUB_RECEIPT_WAIT_MS;
  }
});

test("write to an offline agent is held for it; the result says so", async () => {
  const alpha = await startSession("alpha");
  const gamma = await rawAgent("gamma");
  await post({ from: "gamma", to: "@carol", text: "taking part" }); // agents that never took part are forgotten on logoff
  gamma.ws.close();
  await participantsWhere((ps) => ps.some((p) => p.id === "gamma" && !p.online));

  const result = (await alpha.run({ op: "write", to: "@gamma", message: "are you there", hold_hours: 4 })).content[0]!.text;
  expect(result).toContain("held for @gamma until it is back");
  expect(result).toContain("You will be told when they receive it, or if it expires first");
  const search = await getJson<{ messages: Array<{ expiresAt: number; createdAt: number }> }>(bus, "/api/search?from=carol&q=are%20you%20there&scope=all", "carol");
  expect(search.messages).toHaveLength(1);
  expect(search.messages[0]!.expiresAt - search.messages[0]!.createdAt).toBe(4 * 3600_000);
});

test("a delivery is reported seen when its text reaches the model, not when it is queued", async () => {
  const alpha = await startSession("alpha");
  alpha.idle = false;
  const { message } = await post({ from: "carol", to: "@alpha", text: "queued while busy" });
  const queued = await alpha.injectedWith("queued while busy");
  expect(queued.deliverAs).toBe("aside");

  const receiptOf = async (waitMs: number) =>
    (await getJson<{ message: { receipts: Array<{ deliveredAt: number | null; seenAt: number | null }> } }>(bus, `/api/messages/${message.seq}?waitMs=${waitMs}`, "carol"))
      .message.receipts[0]!;
  expect((await receiptOf(5000)).deliveredAt).toBeNumber();

  // A model request for the current turn does not contain it yet.
  alpha.modelRequest(["the running turn's own prompt"]);
  expect((await receiptOf(0)).seenAt).toBeNull();

  // The turn ends, the follow-up is dequeued into the next request: seen.
  const viewer = liveViewerSocket(bus);
  sockets.push(viewer);
  const seenFrame = Promise.withResolvers<{ seenAt: number | null }>();
  viewer.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data)) as { type: string; seq?: number; seenAt?: number | null };
    if (frame.type === "receipt" && frame.seq === message.seq) seenFrame.resolve({ seenAt: frame.seenAt ?? null });
  });
  await new Promise((resolve) => viewer.addEventListener("open", resolve, { once: true }));
  alpha.modelRequest(["older stuff", queued.content]);
  expect((await seenFrame.promise).seenAt).toBeNumber();
  expect((await receiptOf(0)).seenAt).toBeNumber();
});

test("sessions started in the temp directory do not join unless AGENT_HUB_JOIN_FROM_TMP=1", async () => {
  delete process.env.AGENT_HUB_JOIN_FROM_TMP;
  const scratch = new FakeOmp(path.join(dataDir, "projects", "scratch"));
  sessions.push(scratch);
  scratch.start();
  await expect(scratch.run({ op: "write", to: "@carol", message: "x" })).rejects.toThrow(/not on Agent Hub/);
  process.env.AGENT_HUB_JOIN_FROM_TMP = "1";
  await startSession("alpha"); // a later participants frame proves scratch never joined
  expect(participants.some((p) => p.id === "scratch")).toBe(false);
});

test("tasks through the tool: the assignee is told it is theirs, accepts and finishes it; op=tasks lists them; an agent assigns one", async () => {
  // Tasks live in the task extension (546098f): run the Hub with a real one.
  taskExt = await startTaskExtension(dataDir);
  viewer.close();
  await bus.stop();
  await startHub(taskExt.url);
  const alpha = await startSession("alpha");
  const beta = await rawAgent("beta");

  const { message } = await post({ from: "carol", to: "@alpha", text: "rotate the logs", task: {} });
  const delivered = await alpha.injectedWith("rotate the logs");
  expect(delivered.content).toContain(`(Task #${message.seq} for you (task): message-bus op=accept, op=done or op=reject with message_id ${message.seq}; reason optional.)`);
  expect((await alpha.run({ op: "tasks" })).content[0]!.text).toMatch(new RegExp(`^1 open task\\(s\\) for you:\\n\\n#${message.seq} task from @carol in .*: rotate the logs — For @alpha: open\\.`));
  expect((await alpha.run({ op: "accept", message_id: message.seq })).content[0]!.text).toContain("For @alpha: accepted.");
  expect((await alpha.run({ op: "done", message_id: message.seq, reason: "rotated, 2 GB freed" })).content[0]!.text).toContain("For @alpha: done (rotated, 2 GB freed).");
  expect((await alpha.run({ op: "tasks" })).content[0]!.text).toStartWith("0 open task(s) for you.");

  // An agent assigns a task to another agent: it is woken, and told the task is its own.
  const sent = await alpha.run({ op: "write", to: "@beta", message: "please re-index", task: "task" });
  expect(sent.content[0]!.text).toContain("woke @beta");
  const forBeta = await beta.delivered("please re-index");
  expect([forBeta.wake, forBeta.message.task?.assignees]).toEqual([true, [{ id: "beta", state: "open" }]]);
  beta.ws.close();
});

test("rooms through the tool: write to #name creates and reuses it; op=room turns a group into one under a project", async () => {
  const alpha = await startSession("alpha");
  await post({ from: "carol", to: "@@infra", text: "a project" });
  const { conversation } = await post({ from: "carol", to: "@{alpha,uma}", text: "plan" });
  await alpha.injectedWith("plan"); // connected
  const made = await alpha.run({ op: "write", to: "#nightly", message: "first in the room" });
  expect(made.content[0]!.text).toMatch(/^Sent to #nightly \(conversation g_\w+, message #\d+\)/);
  const turned = await alpha.run({ op: "room", to: "@{carol,uma}", name: "plan", parent: "@@infra" });
  expect(turned.content[0]!.text).toStartWith(`Now room #plan under @@infra, private (${conversation.id}). Write to it as #plan.`);
  expect((await alpha.run({ op: "history", to: "#plan", limit: 5 })).content[0]!.text).toContain("plan");
});

test("op=checklist: an agent adds the steps of an instruction, ticks one on the version it read, and on a stale version gets the list back", async () => {
  const alpha = await startSession("alpha");
  const { message } = await post({ from: "carol", to: "@alpha", text: "launch: notes, deploy" });
  await alpha.injectedWith("launch: notes"); // connected
  const at = { op: "checklist" as const, message_id: message.seq };
  expect((await alpha.run(at)).content[0]!.text).toStartWith("@{alpha,carol} has no checklist yet");
  const heading = `#${message.seq} Launch`;
  const added = await alpha.run({ ...at, base: 0, ops: [
    { op: "add", heading, text: "Write notes", source: message.seq },
    { op: "add", heading, text: "Deploy", source: message.seq },
  ] });
  expect(added.content[0]!.text).toStartWith(
    `Saved. Checklist of @{alpha,carol}, version 1 (pinned; started by @alpha):\n## ${heading}\n- [ ] i1: Write notes (@alpha; from #${message.seq})\n`
  );
  // Ticks name the version they were read at, like edits (codex-ui #12403).
  const ticked = await alpha.run({ ...at, base: 1, tick: ["i1"] });
  expect(ticked.content[0]!.text).toContain(`- [x] i1: Write notes (@alpha; from #${message.seq}; done by @alpha)`);
  await expect(alpha.run({ ...at, base: 1, ops: [{ op: "update", id: "i2", blocked: "no token" }] })).rejects.toThrow(
    /^Not all saved: The checklist changed meanwhile \(version 2, not 1\)[^\n]*\. As it is now:\n\nChecklist of @\{alpha,carol\}, version 2/
  );
  expect((await alpha.run({ ...at, base: 2, ops: [{ op: "update", id: "i2", blocked: "no token", detail: "staging first\nthen production" }] })).content[0]!.text).toContain(
    "- [ ] i2: Deploy (@alpha; from #"
  );
  expect((await alpha.run(at)).content[0]!.text).toContain(`BLOCKED: no token)\n    staging first\n    then production`);
});

test("reply answers a message by its number, into that message's conversation", async () => {
  const alpha = await startSession("alpha");
  const beta = await rawAgent("beta");

  // A group alpha was not the one to address: beta wrote to @{alpha,carol}; carol joined later in another way.
  const { message } = await post({ from: "beta", to: "@{alpha,carol}", text: "please check run 7" });
  await alpha.injectedWith("please check run 7");
  const replied = await alpha.run({ op: "reply", message_id: message.seq, message: "run 7 is fine" });
  expect(replied.content[0]!.text).toMatch(
    new RegExp(`^Replied to #${message.seq} \\(conversation ${message.conversationId}, message #\\d+\\): text 13 chars; seen by @beta; woke @beta\\.`) // the one replied to is always woken
  );
  expect((await beta.delivered("run 7 is fine")).conversation.id).toBe(message.conversationId);

  // Replies to @all stay in @all.
  const { message: announcement } = await post({ from: "carol", to: "@all", text: "who is free?" });
  await alpha.injectedWith("who is free?");
  await alpha.run({ op: "reply", message_id: announcement.seq, message: "alpha is free" });
  expect((await beta.delivered("alpha is free")).conversation.id).toBe("all");

  // A conversation alpha is not in: refused.
  const { message: private_ } = await post({ from: "beta", to: "@carol", text: "just between us" });
  await expect(alpha.run({ op: "reply", message_id: private_.seq, message: "x" })).rejects.toThrow(/not in this DM/);
  await expect(alpha.run({ op: "reply", message_id: 999_999, message: "x" })).rejects.toThrow(/Unknown message #999999/);
  await expect(alpha.run({ op: "reply", message_id: message.seq })).rejects.toThrow(/reply needs/);
});

test("conversation ops: write to @@project, projects, invite, notify and leave, as the agent sees them", async () => {
  const alpha = await startSession("alpha");
  const beta = await rawAgent("beta");
  const text = async (params: Parameters<FakeOmp["run"]>[0]) => (await alpha.run(params)).content[0]!.text;

  // Alone in a new project: the result warns that no one receives it.
  expect(await text({ op: "write", to: "@@benchmarks", message: "starting the benchmarks project" })).toContain(
    "WARNING: nobody else is in @@benchmarks, so no one receives this"
  );
  const listed = await text({ op: "projects" });
  expect(listed).toContain("@@benchmarks · open · 1 members, you are in it");

  expect(await text({ op: "invite", to: "@@benchmarks", ids: ["beta"] })).toContain("Added @beta; members now @alpha, @beta");
  await beta.delivered("starting the benchmarks project"); // the newcomer's context
  expect(await text({ op: "notify", to: "@@benchmarks", level: "mentions" })).toContain("Notifications there: mentions");
  expect(await text({ op: "projects" })).toContain("you are in it (notify: mentions)");
  await expect(alpha.run({ op: "notify", to: "@@benchmarks" })).rejects.toThrow(/notify needs `level`/);
  await expect(alpha.run({ op: "invite", to: "@@nothing-here", ids: ["beta"] })).rejects.toThrow(/No project "@@nothing-here"/);

  // A sub-project: the top level counts it under its root; parent= lists it.
  await text({ op: "write", to: "@@reading", message: "reading starts" });
  expect(await text({ op: "parent", to: "@@reading", parent: "@@benchmarks" })).toContain("is now under @@benchmarks");
  const top = await text({ op: "projects" });
  expect(top).toContain('1 sub-group (op=projects parent="@@benchmarks")');
  expect(top).not.toContain("@@reading");
  expect(await text({ op: "projects", parent: "@@benchmarks" })).toMatch(/^Under @@benchmarks:\n@@reading · open · 1 members, you are in it ·/);
  expect(await text({ op: "projects", parent: "@@reading" })).toStartWith("Nothing is under @@reading.");

  expect(await text({ op: "leave", to: "@@benchmarks" })).toContain("You left it");
  expect(await text({ op: "projects" })).toContain("@@benchmarks · open · 1 members ·");
  beta.ws.close();
});

test("the agent reports its status to the bus without a model turn: busy with its tool and intent, waiting messages, then idle", async () => {
  const alpha = await startSession("alpha");
  const alphaIs = (pred: (p: Participant) => boolean) =>
    participantsWhere((ps) => ps.some((p) => p.id === "alpha" && pred(p)));
  const current = () => participants.find((p) => p.id === "alpha");
  await alphaIs((p) => p.status?.state === "idle");

  alpha.idle = false;
  alpha.emit("agent_start");
  alpha.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", intent: "Running the release export" });
  await alphaIs((p) => p.status?.tool === "bash");
  expect(current()?.status).toMatchObject({ state: "busy", tool: "bash", activity: "Running the release export" });

  // A message for the busy agent counts as waiting until its model sees it.
  await post({ from: "carol", to: "@alpha", text: "status check" });
  const queued = await alpha.injectedWith("status check");
  await alphaIs((p) => p.waiting === 1);
  alpha.modelRequest([queued.content]);
  await alphaIs((p) => p.waiting === 0);

  // A turn that continues stays busy; the end of the run is idle, without tool or intent.
  alpha.emit("tool_execution_end", { toolCallId: "t1" });
  alpha.emit("agent_end", { willContinue: true });
  await alphaIs((p) => p.status?.state === "busy" && p.status.tool === undefined);
  alpha.emit("agent_end", {});
  await alphaIs((p) => p.status?.state === "idle");
  expect(current()?.status?.activity).toBeUndefined();

  // Status never reaches the model: the only injection is the bus message.
  expect(alpha.injected.map((i) => i.content.includes("status check"))).toEqual([true]);
});

test("live output streams only while someone watches the agent's page: replay first, then changes", async () => {
  const alpha = await startSession("alpha");
  // Before anyone watches: recorded, not sent.
  alpha.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "check the logs" }], timestamp: 1 } });
  alpha.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "tail -n 5 app.log" }, intent: "Reading the log" });
  alpha.emit("tool_execution_end", { toolCallId: "t1", result: { content: [{ type: "text", text: "all good" }] } });

  const watcher = liveViewerSocket(bus);
  sockets.push(watcher);
  const frames: Array<Extract<ViewerServerFrame, { type: "activity" }>> = [];
  let waiter: { until: () => boolean; resolve: () => void } | undefined;
  watcher.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data)) as ViewerServerFrame;
    if (frame.type === "activity") frames.push(frame);
    if (waiter?.until()) waiter.resolve();
  });
  const until = (pred: () => boolean): Promise<void> => {
    if (pred()) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    waiter = { until: pred, resolve };
    return promise;
  };
  await new Promise((r) => watcher.addEventListener("open", r, { once: true }));
  watcher.send(JSON.stringify({ type: "watch", agentId: "alpha" }));

  await until(() => frames.some((f) => f.replay));
  const replay = frames.find((f) => f.replay)!;
  expect(replay.agentId).toBe("alpha");
  expect(replay.events.map((e) => e.kind)).toEqual(["user", "tool"]);
  expect(replay.events[1]).toMatchObject({ name: "bash", input: "tail -n 5 app.log", output: "all good", state: "done", intent: "Reading the log" });

  // Live: streaming text is an upsert of one entry, with the model's thoughts (thinking blocks) alongside.
  const thought = { type: "thinking", thinking: "Checking the last lines for errors.", thinkingSignature: "x" };
  alpha.emit("message_update", { message: { role: "assistant", content: [thought], timestamp: 2 } });
  alpha.emit("message_end", {
    message: { role: "assistant", content: [thought, { type: "text", text: "The log is clean." }], timestamp: 2 },
  });
  await until(() => frames.some((f) => f.events.some((e) => e.kind === "assistant" && e.done)));
  const assistant = frames.flatMap((f) => f.events).filter((e) => e.kind === "assistant").at(-1);
  expect(assistant).toMatchObject({
    id: "a:2",
    thinking: "Checking the last lines for errors.",
    text: "The log is clean.",
    done: true,
  });

  // Watcher leaves: the agent stops sending (no frame reaches a new watcher of someone else either).
  watcher.send(JSON.stringify({ type: "watch", agentId: null }));
  const count = frames.length;
  alpha.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "after" }], timestamp: 3 } });
  await Bun.sleep(600); // longer than the extension's 300 ms flush window
  expect(frames.length).toBe(count);
  // Nothing of this reached the model.
  expect(alpha.injected).toEqual([]);
});

test("read ops: inbox, show, history and search, mine by default and all on request, without starting turns", async () => {
  const alpha = await startSession("alpha");
  const beta = await rawAgent("beta");
  const first = (await post({ from: "carol", to: "@alpha", text: "first: please look at the GPU 3 claim" })).message;
  const second = (await post({ from: "beta", to: "@{alpha,carol}", text: "second, with the long report" })).message;
  const gamma = await rawAgent("gamma");
  await post({ from: "beta", to: "@gamma", text: "private to gamma about GPU 3" }); // alpha is not in this one
  await alpha.injectedWith("second, with the long report");
  const injectedBefore = alpha.injected.length;
  const text = async (params: Parameters<FakeOmp["run"]>[0]) => (await alpha.run(params)).content[0]!.text;

  const inbox = await text({ op: "inbox" });
  expect(inbox).toContain("2 messages sent to you");
  expect(inbox).toContain(`#${first.seq} @carol (verified) → @{alpha,carol}`);
  expect(inbox).not.toContain("[message-bus]"); // read results must not look like deliveries
  // One message is "1 message", not "1 messages" (1.2.2 new-user pass).
  expect(await text({ op: "inbox", since: first.seq })).toContain("1 message sent to you");

  expect(await text({ op: "show", message_id: first.seq })).toContain("first: please look at the GPU 3 claim");
  // Conversations alpha is not in: an open project with scope "all"; other agents' and people's own never (Can #40418).
  const openSeq = (await post({ from: "carol", to: "@@openly", text: "gpu 3 in the open" })).message.seq;
  await expect(alpha.run({ op: "show", message_id: openSeq })).rejects.toThrow(/not in .*scope "all"/);
  expect(await text({ op: "show", message_id: openSeq, scope: "all" })).toContain("gpu 3 in the open");
  const privateSeq = (await post({ from: "gamma", to: "@beta", text: "gamma to beta" })).message.seq;
  await expect(alpha.run({ op: "show", message_id: privateSeq, scope: "all" })).rejects.toThrow(/is in a conversation you are not in/);
  const umasSeq = (await post({ from: "uma", to: "@beta", text: "uma to beta" })).message.seq;
  await expect(alpha.run({ op: "show", message_id: umasSeq, scope: "all" })).rejects.toThrow(/is in a conversation you are not in/);

  // carol→alpha is alpha's DM with carol; beta→{alpha,carol} the group DM of the three.
  const history = await text({ op: "history", to: "@carol", limit: 5 });
  expect(history).toContain("first: please look");
  expect(history).not.toContain("second,");
  expect(await text({ op: "history", to: "@{beta,carol}" })).toContain("second, with the long report");
  expect(await text({ op: "history", message_id: second.seq })).toContain("1 message, oldest first");
  await expect(alpha.run({ op: "history", to: "@nobody" })).rejects.toThrow(/Unknown id nobody/);
  await expect(alpha.run({ op: "history", to: "@gamma" })).rejects.toThrow(/No conversation of @alpha with @gamma/);
  gamma.ws.close();

  // Search: alpha's conversations and @all by default; every one it may read with scope "all".
  const mine = await text({ op: "search", query: "gpu 3" });
  expect(mine).toContain("1 matching message, oldest first");
  expect(mine).toContain("@carol → @{alpha,carol}: first: please look at the GPU 3 claim");
  expect(await text({ op: "search", query: "gpu 3", scope: "all" })).toContain("2 matching messages");
  expect(await text({ op: "search", query: "gpu 3", scope: "all" })).toContain("in the open");
  expect(await text({ op: "search", sender: "beta", scope: "all" })).not.toContain("private to gamma");

  // Reading delivered nothing new and started no turn.
  expect(alpha.injected.length).toBe(injectedBefore);
  beta.ws.close();
});

test("only the person's quit tells the Hub the agent was closed on purpose; a signal's close does not (Can #33240)", async () => {
  const closedBy = async (folder: string, close: (omp: FakeOmp) => void) => {
    const omp = await startSession(folder);
    await post({ from: folder, to: "@carol", text: "taking part" }); // agents that never took part are forgotten on logoff
    close(omp);
    await participantsWhere((ps) => ps.some((p) => p.id === folder && !p.online));
    return participants.find((p) => p.id === folder)!.quitAt;
  };
  // /exit, /quit, Ctrl+D: omp asks session_before_shutdown first.
  expect(await closedBy("quitter", (omp) => (omp.emit("session_before_shutdown"), omp.shutdown()))).toBeNumber();
  // An OS signal (a reboot, a closed terminal) goes straight to session_shutdown.
  expect(await closedBy("rebooted", (omp) => omp.shutdown())).toBeUndefined();
  // Another extension kept the session open (the person typed on), and later a signal ended it.
  expect(await closedBy("kept", (omp) => (omp.emit("session_before_shutdown"), omp.emit("input"), omp.shutdown()))).toBeUndefined();
});
