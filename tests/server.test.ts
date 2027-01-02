import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isJsonObject, mentionedIds, slugFromTitle, SYSTEM_AGENT_ID, titledLabel } from "@agent-bus/protocol";
import { issueAgentKey, setDelegate, setLiveGrant, setRole } from "../packages/server/src/auth";
import { tokenHash } from "../packages/server/src/context";
import { BusDatabase } from "../packages/server/src/db";
import type {
  AgentServerFrame,
  Checklist,
  TasksResponse,
  Conversation,
  FileRef,
  Message,
  MessagesResponse,
  PostMessageResponse,
  SharedFilesResponse,
  StateResponse,
  ViewerServerFrame,
} from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { formatDelivery } from "../packages/client/src/tool";
import { agentSocketUrl, busFetch, getJson, identity, postJson, startBus, startTaskExtension, TEST_TOKEN, viewerSocket, type TaskExtension } from "./helpers";

type Frame = AgentServerFrame | ViewerServerFrame;
type DeliverFrame = Extract<AgentServerFrame, { type: "deliver" }>;

/** A real WebSocket client that queues frames so tests can await them in order. */
class Client {
  private readonly queue: Frame[] = [];
  private waiter: { type: Frame["type"]; resolve: (frame: Frame) => void } | null = null;
  private readonly closed = Promise.withResolvers<void>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      if (this.waiter && this.waiter.type === frame.type) {
        const { resolve } = this.waiter;
        this.waiter = null;
        resolve(frame);
        return;
      }
      this.queue.push(frame);
    });
    ws.addEventListener("close", () => this.closed.resolve());
  }

  static async connect(url: string, headers?: Record<string, string>): Promise<Client> {
    const ws = new WebSocket(url, headers ? ({ headers } as never) : undefined);
    const client = new Client(ws);
    const opened = Promise.withResolvers<void>();
    ws.addEventListener("open", () => opened.resolve(), { once: true });
    ws.addEventListener("error", () => opened.reject(new Error(`WebSocket ${url} failed`)), { once: true });
    await opened.promise;
    return client;
  }

  /** Removes and returns the first frame of `type`, waiting for it if none is queued. */
  take<T extends Frame["type"]>(type: T): Promise<Extract<Frame, { type: T }>> {
    const index = this.queue.findIndex((frame) => frame.type === type);
    if (index >= 0) {
      const [frame] = this.queue.splice(index, 1);
      return Promise.resolve(frame as Extract<Frame, { type: T }>);
    }
    const { promise, resolve } = Promise.withResolvers<Frame>();
    this.waiter = { type, resolve };
    return promise as Promise<Extract<Frame, { type: T }>>;
  }

  /** Frames of `type` received and not taken yet. */
  queued(type: Frame["type"]): number {
    return this.queue.filter((frame) => frame.type === type).length;
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  get closedPromise(): Promise<void> {
    return this.closed.promise;
  }

  async close(): Promise<void> {
    this.ws.close();
    await this.closed.promise;
  }
}

let dataDir = "";
let bus: BusServerHandle;
const clients: Client[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-server-test-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await bus.stop();
  await taskExt?.stop();
  taskExt = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

let taskExt: TaskExtension | undefined;

/** Restarts the bus with the real task extension (packages/task-ext), sharing this test's data dir and secret. */
async function withTaskExtension(): Promise<void> {
  taskExt = await startTaskExtension(dataDir);
  await bus.stop();
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"], taskExtension: taskExt.url });
}

const wsUrl = (route: string): string => `${bus.url.replace(/^http/, "ws")}${route}`;

async function joinAgent(query: Record<string, string>): Promise<{ client: Client; id: string }> {
  const client = await Client.connect(agentSocketUrl(bus, query));
  clients.push(client);
  const joined = await client.take("joined");
  return { client, id: joined.id };
}

const joinPath = (projectPath: string, host = "h1") => joinAgent({ host, harness: "omp", path: projectPath });

async function leave(client: Client): Promise<void> {
  clients.splice(clients.indexOf(client), 1);
  await client.close();
}

function post(body: Record<string, unknown>): Promise<Response> {
  return postJson(bus, "/api/messages", body);
}

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await post(body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

function setSetting(from: string, key: string, value: unknown): Promise<Response> {
  return postJson(bus, "/api/settings", { from, key, value });
}

/** GET /api/state as `as` (a person: what they see), else as the test agent token (what agents may read). */
function state(as?: string): Promise<StateResponse> {
  return getJson<StateResponse>(bus, "/api/state", as);
}

/** The agents listed in /api/state, less the built-in @system, which is always there (since 23 Nov, 30d8704). */
async function joinedAgentIds(): Promise<string[]> {
  return (await state()).participants.filter((p) => p.kind === "agent" && p.id !== SYSTEM_AGENT_ID).map((p) => p.id);
}

test("status, task and resources share the visible system identity while replies route to the source", async () => {
  const status = await joinAgent({ host: "h1", name: "status" });
  const alpha = await joinPath("/tmp/x/alpha");
  const ask = await send({ from: status.id, to: `@${alpha.id}`, text: "Update?", wake: [] });
  expect(ask.message).toMatchObject({ from: "system", systemSource: "status", text: "status> Update?" });
  expect(ask.conversation.members.sort()).toEqual([alpha.id, "system"].sort());
  expect((await busFetch(bus, `/api/messages/${ask.message.seq}?as=${status.id}`)).status).toBe(200);
  expect(ask.message.receipts.map((receipt) => receipt.to)).toEqual([alpha.id]);
  expect((await alpha.client.take("deliver")).message).toMatchObject({
    from: "system",
    systemSource: "status",
    text: "status> Update?",
  });
  const participants = (await state("carol")).participants;
  expect(participants.find((participant) => participant.id === "system")).toMatchObject({ online: true, harness: "system" });
  expect(participants.some((participant) => ["status", "task", "resources"].includes(participant.id))).toBe(false);

  const answer = await send({ from: alpha.id, conversationId: ask.conversation.id, text: "Done", wake: [] });
  expect(answer.message.receipts.map((receipt) => receipt.to)).toEqual([status.id]);
  expect((await status.client.take("deliver")).message).toMatchObject({ from: alpha.id, text: "Done" });
  expect((await post({ from: "carol", to: "@system", text: "hello" })).status).toBe(400);
});

/** A viewer signed in at upgrade with a human's session. */
async function connectViewer(): Promise<Client> {
  const viewer = await Client.connect(wsUrl("/ws/viewer"), identity(bus, "carol"));
  clients.push(viewer);
  return viewer;
}

/** Gives `human` universal_reader, or takes it away, as `agent-hub role` does: straight in the Hub's database. */
function setReader(human: string, on: boolean): void {
  const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
  setRole(raw, human, "universal_reader", on);
  raw.close();
}

/** Waits (up to 3 s) until `ready` holds. */
async function waitFor(ready: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 60 && !(await ready()); i++) await Bun.sleep(50);
}

/** The conversation a /api/conversations/:id/… answer carries (400 etc. throw with the bus's error). */
async function answeredConversation(res: Response): Promise<Conversation> {
  const body: unknown = await res.json();
  if (!res.ok || !isJsonObject(body) || !isJsonObject(body.conversation)) throw new Error(`${res.status}: ${JSON.stringify(body)}`);
  // The bus's ConversationResponse; its shape is what these tests check.
  const conversation = body.conversation as unknown as Conversation;
  return conversation;
}

async function errorOf(res: Response): Promise<string> {
  const body: unknown = await res.json();
  if (!isJsonObject(body) || typeof body.error !== "string") throw new Error(`No error in ${JSON.stringify(body)}`);
  return body.error;
}

describe("agent ids", () => {
  test("id comes from the folder and is stable for the same host+path", async () => {
    const first = await joinPath("/tmp/x/alpha");
    expect(first.id).toBe("alpha");
    await leave(first.client);
    const again = await joinPath("/tmp/x/alpha");
    expect(again.id).toBe("alpha");
  });

  test("a machine renamed by its system (macbook-pro-2 → macbook-pro-2-2) keeps its agents' ids: same token, same folder (Can #20656)", async () => {
    const first = await joinPath("/Users/someone/code/bench", "macbook-pro-2.home");
    expect(first.id).toBe("bench");
    await send({ from: "carol", to: "@bench", text: "taking part" });
    // While the old session is live, the same folder under a new name is a second agent.
    const second = await joinPath("/Users/someone/code/bench", "macbook-pro-2-2.home");
    expect(second.id).not.toBe("bench");
    await leave(second.client);
    await leave(first.client);
    // Once it has gone, the same token joining from the folder under another machine name is that machine, renamed.
    const third = await joinPath("/Users/someone/code/bench", "macbook-pro-2-3.home");
    expect(third.id).toBe("bench");
  });

  test("an id already held is qualified by the first part of the address that differs", async () => {
    const a = await joinPath("/tmp/a/proj");
    const b = await joinPath("/tmp/b/proj");
    expect(a.id).toBe("proj");
    expect(b.id).toBe("proj@b");
    const mac = await joinPath("/Users/someone/code/proj", "macbook-pro-2.home");
    expect(mac.id).toBe("proj@macbook-pro-2");
    // Same qualifier again (a third tree under /tmp/b): numeric suffix.
    const deeper = await joinPath("/tmp/b/x/proj");
    expect(deeper.id).toBe("proj@b-2");
    // The qualified id is an address like any other.
    const sent = await send({ from: "carol", to: "@{proj@macbook-pro-2,proj}", text: "both of you" });
    expect(sent.conversation.addressed).toEqual(["carol", "proj", "proj@macbook-pro-2"]);
    expect((await mac.client.take("deliver")).replyTo).toBe("@{carol,proj}");
  });

  test("human ids are never taken by agents", async () => {
    const agent = await joinPath("/home/someone/carol");
    expect(agent.id).toBe("carol@h1");
    const participants = (await state()).participants;
    expect(participants.find((p) => p.id === "carol")?.kind).toBe("human");
  });

  test("name joins are stable per host and coexist with path joins", async () => {
    const bot = await joinAgent({ host: "hostb", harness: "hermes", name: "hermes-bot" });
    expect(bot.id).toBe("hermes-bot");
    const folder = await joinPath("/srv/hermes-bot", "hostb");
    expect(folder.id).toBe("hermes-bot@srv");
    const otherHost = await joinAgent({ host: "h2", harness: "hermes", name: "hermes-bot" });
    expect(otherHost.id).toBe("hermes-bot@h2");
    await leave(bot.client);
    const again = await joinAgent({ host: "hostb", harness: "hermes", name: "hermes-bot" });
    expect(again.id).toBe("hermes-bot");

    const participant = (await state()).participants.find((p) => p.id === "hermes-bot");
    expect(participant?.harness).toBe("hermes");
    expect(participant?.host).toBe("hostb");
    expect(participant?.path).toBeUndefined();
    expect(participant?.online).toBe(true);
  });

  test("a join without exactly one of path/name gets an error frame and is closed", async () => {
    const both = await Client.connect(wsUrl("/ws/agent?host=h1&path=/tmp/x/a&name=a"));
    expect((await both.take("error")).error).toContain("exactly one");
    await both.closedPromise;
    const neither = await Client.connect(wsUrl("/ws/agent?host=h1"));
    expect((await neither.take("error")).error).toContain("exactly one");
    await neither.closedPromise;
  });
});

describe("sessions and harnesses", () => {
  const session = (path: string, key: string, harness = "omp") => joinAgent({ host: "h1", harness, path, session: key });
  const settle = () => Bun.sleep(80);

  test("two windows of one agent are sessions 1 and 2; a message goes to the most recently active one only", async () => {
    const one = await session("/tmp/x/alpha", "k1");
    const two = await session("/tmp/x/alpha", "k2");
    expect(two.id).toBe(one.id);
    const alpha = (await state()).participants.find((p) => p.id === "alpha");
    expect(alpha?.sessions?.map((s) => s.n)).toEqual([1, 2]);

    // The later join is the most recent: only it gets the message.
    const first = await send({ from: "carol", to: "@alpha", text: "first" });
    expect((await two.client.take("deliver")).message.id).toBe(first.message.id);
    await settle();
    expect(one.client.queued("deliver")).toBe(0);

    // Session 1 starts working: it is the one in use now.
    one.client.send({ type: "status", status: { state: "busy", since: Date.now() } });
    await settle();
    const second = await send({ from: "carol", conversationId: first.conversation.id, text: "second" });
    expect((await one.client.take("deliver")).message.id).toBe(second.message.id);

    // Naming a session reaches that one, in the same conversation; so does the website's picker.
    const named = await send({ from: "carol", to: "@alpha-2", text: "to two" });
    expect(named.conversation.id).toBe(first.conversation.id);
    expect(named.message.receipts).toEqual([{ to: "alpha", session: 2, deliveredAt: null, seenAt: null }]);
    expect((await two.client.take("deliver")).message.text).toBe("to two");
    await send({ from: "carol", conversationId: first.conversation.id, text: "picked", toSession: 2 });
    expect((await two.client.take("deliver")).message.text).toBe("picked");
    await settle();
    expect(one.client.queued("deliver")).toBe(0);
  });

  test("a session keeps its number across a reconnect; a new session takes the lowest free one", async () => {
    const one = await session("/tmp/x/alpha", "k1");
    const two = await session("/tmp/x/alpha", "k2");
    await leave(one.client);
    const back = await joinAgent({ host: "h1", harness: "omp", path: "/tmp/x/alpha", session: "k1" });
    expect(((await back.client.take("participants")) && (await state())).participants.find((p) => p.id === "alpha")?.sessions?.map((s) => s.n)).toEqual([1, 2]);
    const third = await Client.connect(agentSocketUrl(bus, { host: "h1", harness: "omp", path: "/tmp/x/alpha", session: "k3" }));
    clients.push(third);
    expect((await third.take("joined")).session).toBe(3);
    await leave(two.client);
    const fourth = await Client.connect(agentSocketUrl(bus, { host: "h1", harness: "omp", path: "/tmp/x/alpha", session: "k4" }));
    clients.push(fourth);
    // Session 2's number is held a minute for its own reconnect, so a new session does not take it.
    expect((await fourth.take("joined")).session).toBe(4);
  });

  test("a delivery not acked by a session that goes away is handed to the next one", async () => {
    const one = await session("/tmp/x/alpha", "k1");
    const two = await session("/tmp/x/alpha", "k2");
    const { message } = await send({ from: "carol", to: "@alpha", text: "do this" });
    expect((await two.client.take("deliver")).message.id).toBe(message.id);
    await leave(two.client);
    const handed = await one.client.take("deliver");
    expect(handed.message.id).toBe(message.id);
    one.client.send({ type: "ack", seq: message.seq });
    await settle();
    // Acked by now: a new session gets no backlog of it.
    const three = await session("/tmp/x/alpha", "k3");
    await settle();
    expect(three.client.queued("deliver")).toBe(0);
  });

  test("an agent's message names its session while it has several; a reply goes back to that session", async () => {
    const one = await session("/tmp/x/alpha", "k1");
    const two = await session("/tmp/x/alpha", "k2");
    const asked = (await (
      await busFetch(bus, "/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-Session": "k1" },
        body: JSON.stringify({ from: "alpha", to: "@carol", text: "a question from window 1" }),
      })
    ).json()) as PostMessageResponse;
    expect(asked.message.fromSession).toBe(1);
    await send({ from: "carol", replyToSeq: asked.message.seq, text: "the answer" });
    expect((await one.client.take("deliver")).message.text).toBe("the answer");
    await settle();
    expect(two.client.queued("deliver")).toBe(0);
  });

  test("another harness in the same folder is a separate agent, named after its harness", async () => {
    const omp = await joinAgent({ host: "h1", harness: "omp", path: "/tmp/x/alpha" });
    const codex = await joinAgent({ host: "h1", harness: "codex", path: "/tmp/x/alpha" });
    expect(omp.id).toBe("alpha");
    expect(codex.id).toBe("alpha-codex");
    await send({ from: "carol", to: "@alpha", text: "for omp" });
    expect((await omp.client.take("deliver")).message.text).toBe("for omp");
    await settle();
    expect(codex.client.queued("deliver")).toBe(0);
    // The same harness again is the same agent.
    const again = await joinAgent({ host: "h1", harness: "codex", path: "/tmp/x/alpha" });
    expect(again.id).toBe("alpha-codex");
  });

  test("a viewer gets the live output of the most recently active session, or the one it names", async () => {
    const one = await session("/tmp/x/alpha", "k1");
    const two = await session("/tmp/x/alpha", "k2");
    setReader("carol", true);
    const viewer = await connectViewer();
    await viewer.take("participants");
    viewer.send({ type: "watch", agentId: "alpha" });
    await one.client.take("watch");
    await two.client.take("watch");
    const entry = (text: string) => ({ type: "activity", events: [{ id: text, at: Date.now(), kind: "user", text }] });
    one.client.send(entry("from one"));
    two.client.send(entry("from two"));
    const got = await viewer.take("activity");
    expect(got.events.map((e) => (e.kind === "user" ? e.text : ""))).toEqual(["from two"]);
    viewer.send({ type: "watch", agentId: "alpha", session: 1 });
    await one.client.take("watch");
    one.client.send(entry("one again"));
    two.client.send(entry("two again"));
    const named = await viewer.take("activity");
    expect(named.events.map((e) => (e.kind === "user" ? e.text : ""))).toEqual(["one again"]);
  });

  test("an agent's Live is private: refused without universal_reader, streamed with it, stopped when it is taken away (Can #29464)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const viewer = await connectViewer();
    await viewer.take("participants");
    viewer.send({ type: "watch", agentId: alpha.id });
    expect(await viewer.take("live-denied")).toEqual({ type: "live-denied", agentId: alpha.id });
    // An approved agent machine is no person and holds no role.
    const machine = await Client.connect(wsUrl("/ws/viewer"), identity(bus));
    clients.push(machine);
    machine.send({ type: "watch", agentId: alpha.id });
    expect((await machine.take("live-denied")).agentId).toBe(alpha.id);
    expect(alpha.client.queued("watch")).toBe(0);

    setReader("carol", true);
    viewer.send({ type: "watch", agentId: alpha.id });
    expect((await alpha.client.take("watch")).on).toBe(true);
    alpha.client.send({ type: "activity", events: [{ id: "a1", at: Date.now(), kind: "user", text: "carol's private notes" }] });
    expect((await viewer.take("activity")).events).toHaveLength(1);

    // Taken away while it streams: the Hub stops it within its 2 s check and tells the agent nobody watches.
    setReader("carol", false);
    expect((await viewer.take("live-denied")).agentId).toBe(alpha.id);
    expect((await alpha.client.take("watch")).on).toBe(false);
    alpha.client.send({ type: "activity", events: [{ id: "a2", at: Date.now(), kind: "user", text: "more" }] });
    await Bun.sleep(200);
    expect(viewer.queued("activity")).toBe(0);
  });

  test("an agent's \"doing\" line reaches only universal_reader (Can #29471)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    alpha.client.send({ type: "status", status: { state: "busy", since: Date.now(), tool: "bash", activity: "Reading uma's notes" } });
    const status = async () => (await state("carol")).participants.find((p) => p.id === alpha.id)?.status;
    await waitFor(async () => (await status())?.state === "busy");
    expect(await status()).toMatchObject({ state: "busy", tool: "bash" });
    expect((await status())?.activity).toBeUndefined();
    setReader("carol", true);
    expect((await status())?.activity).toBe("Reading uma's notes");
    expect((await state("carol")).roles).toEqual(["universal_reader"]);
    expect((await state("uma")).roles).toEqual([]);
  });

  test("Live given for an agent, or for a machine's agents: those agents' Live and doing line only, no conversation more, stopped when taken back (Ümit #33597)", async () => {
    const setLive = (scope: "agent" | "machine", target: string, on: boolean) => {
      const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
      setLiveGrant(raw, "carol", scope, target, on);
      raw.close();
    };
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const otherToken = crypto.randomUUID();
    bus.approveAgentToken(otherToken);
    const gamma = await joinAgent({ host: "h2", harness: "omp", path: "/tmp/x/gamma", token: otherToken });
    const dm = await send({ from: "uma", to: `@${alpha.id}`, text: "between us" });
    const busy = (agent: { client: Client; id: string }, activity: string) =>
      agent.client.send({ type: "status", status: { state: "busy", since: Date.now(), tool: "bash", activity } });
    for (const agent of [alpha, beta, gamma]) busy(agent, `doing ${agent.id}`);
    const activityOf = async (id: string) => (await state("carol")).participants.find((p) => p.id === id)?.status?.activity;
    await waitFor(async () => (await state()).participants.filter((p) => p.status?.state === "busy").length === 3);

    setLive("agent", alpha.id, true);
    const viewer = await connectViewer();
    await viewer.take("participants");
    viewer.send({ type: "watch", agentId: alpha.id });
    expect((await alpha.client.take("watch")).on).toBe(true);
    alpha.client.send({ type: "activity", events: [{ id: "a1", at: Date.now(), kind: "user", text: "alpha's prompt" }] });
    expect((await viewer.take("activity")).events).toMatchObject([{ text: "alpha's prompt" }]);
    viewer.send({ type: "watch", agentId: beta.id });
    expect((await viewer.take("live-denied")).agentId).toBe(beta.id);
    expect(beta.client.queued("watch")).toBe(0);

    // Its doing line, and nothing more to read: no role, not the DM with the agent it watches.
    const mine = await state("carol");
    expect(mine.roles).toEqual([]);
    expect(mine.liveAgents).toEqual([alpha.id]);
    expect(await activityOf(alpha.id)).toBe(`doing ${alpha.id}`);
    expect(await activityOf(beta.id)).toBeUndefined();
    expect(mine.conversations.some((c) => c.id === dm.conversation.id)).toBe(false);
    expect((await busFetch(bus, `/api/conversations/${dm.conversation.id}/messages`, {}, "carol")).status).toBe(404);
    expect((await state("uma")).liveAgents).toBeUndefined();

    // A machine's grant: its agents (alpha, beta), not another machine's (gamma), on the socket too.
    setLive("machine", tokenHash(TEST_TOKEN), true);
    expect((await state("carol")).liveAgents?.sort()).toEqual([alpha.id, beta.id].sort());
    busy(beta, "second step");
    let frame: { participants: Array<{ id: string; status?: { activity?: string } }> };
    do frame = await viewer.take("participants");
    while (frame.participants.find((p) => p.id === beta.id)?.status?.activity !== "second step");
    expect(frame.participants.find((p) => p.id === gamma.id)?.status?.activity).toBeUndefined();
    viewer.send({ type: "watch", agentId: gamma.id });
    expect((await viewer.take("live-denied")).agentId).toBe(gamma.id);

    // Taken back while watching: the Hub stops it within its check and tells the agent nobody watches.
    viewer.send({ type: "watch", agentId: beta.id });
    expect((await beta.client.take("watch")).on).toBe(true);
    setLive("machine", tokenHash(TEST_TOKEN), false);
    expect((await viewer.take("live-denied")).agentId).toBe(beta.id);
    expect((await beta.client.take("watch")).on).toBe(false);
    beta.client.send({ type: "activity", events: [{ id: "b1", at: Date.now(), kind: "user", text: "after" }] });
    await Bun.sleep(200);
    expect(viewer.queued("activity")).toBe(0);
  });

  test("an ungranted agent's doing line is in no payload, its sessions' lines neither; dropped from the page when the grant goes (Codex #33810)", async () => {
    const raw = () => new Database(path.join(dataDir, "message-bus.sqlite"));
    const alpha = await joinPath("/tmp/x/alpha");
    const betaOne = await joinAgent({ host: "h1", harness: "omp", path: "/tmp/x/beta", session: "one" });
    const betaTwo = await joinAgent({ host: "h1", harness: "omp", path: "/tmp/x/beta", session: "two" });
    expect(betaTwo.id).toBe(betaOne.id);
    const busy = (agent: { client: Client }, activity: string) =>
      agent.client.send({ type: "status", status: { state: "busy", since: Date.now(), tool: "bash", activity } });
    busy(alpha, "ALPHA-MARK");
    busy(betaOne, "BETA-ONE-MARK");
    busy(betaTwo, "BETA-TWO-MARK");
    await waitFor(async () => JSON.stringify(await state()).includes("BETA-TWO-MARK"));
    let db = raw();
    setLiveGrant(db, "carol", "agent", alpha.id, true);
    db.close();
    const viewer = await connectViewer();
    const first = JSON.stringify(await viewer.take("participants"));
    const http = JSON.stringify(await state("carol"));
    for (const payload of [first, http]) {
      expect(payload).toContain("ALPHA-MARK");
      expect(payload).not.toContain("BETA-ONE-MARK");
      expect(payload).not.toContain("BETA-TWO-MARK");
    }
    // Taken back: the page gets the participants again, within the Hub's check, without alpha's line.
    db = raw();
    setLiveGrant(db, "carol", "agent", alpha.id, false);
    db.close();
    const after = (await viewer.take("participants")) as { liveAgents?: string[] };
    expect(after.liveAgents).toBeUndefined();
    expect(JSON.stringify(after)).not.toContain("ALPHA-MARK");
    expect(JSON.stringify(await state("carol"))).not.toContain("ALPHA-MARK");
  });

  test("a grant goes with its agent: another machine that takes the freed id is not watched (Codex #33810)", async () => {
    const delta = await joinPath("/tmp/x/delta");
    let db = new Database(path.join(dataDir, "message-bus.sqlite"));
    setLiveGrant(db, "carol", "agent", delta.id, true);
    db.close();
    const viewer = await connectViewer();
    await viewer.take("participants");
    viewer.send({ type: "watch", agentId: delta.id });
    expect((await delta.client.take("watch")).on).toBe(true);
    // It never took part, so leaving forgets it, and its grant.
    await leave(delta.client);
    await waitFor(async () => !(await state()).participants.some((p) => p.id === delta.id));
    const otherToken = crypto.randomUUID();
    bus.approveAgentToken(otherToken);
    const impostor = await joinAgent({ host: "h2", harness: "omp", path: "/tmp/x/delta", token: otherToken });
    expect(impostor.id).toBe(delta.id);
    expect((await viewer.take("live-denied")).agentId).toBe(delta.id);
    await Bun.sleep(300);
    expect(impostor.client.queued("watch")).toBe(0);
    db = new Database(path.join(dataDir, "message-bus.sqlite"));
    expect(db.query("SELECT COUNT(*) AS n FROM auth_live_grants WHERE target = ?1").get(delta.id)).toEqual({ n: 0 });
    db.close();
    viewer.send({ type: "watch", agentId: delta.id });
    expect((await viewer.take("live-denied")).agentId).toBe(delta.id);
  });

  test("an id freed by reset-agent while its account is online is not shared with another account until those sessions end (Codex #33817)", async () => {
    const otherToken = crypto.randomUUID();
    bus.approveAgentToken(otherToken);
    // Carol may watch every agent of the other machine only.
    let db = new Database(path.join(dataDir, "message-bus.sqlite"));
    setLiveGrant(db, "carol", "machine", tokenHash(otherToken), true);
    const first = await joinPath("/tmp/x/echo");
    first.client.send({ type: "status", status: { state: "busy", since: Date.now(), tool: "bash", activity: "FIRST-ACCOUNT-MARK" } });
    await waitFor(async () => JSON.stringify(await state()).includes("FIRST-ACCOUNT-MARK"));
    // `agent-hub reset-agent echo` on the host, while echo is still online from the first account.
    db.query("UPDATE participants SET token_hash = NULL WHERE id = ?1").run(first.id);
    db.close();
    const ws = new WebSocket(agentSocketUrl(bus, { host: "h1", harness: "omp", path: "/tmp/x/echo", token: otherToken }));
    const refused = await new Promise<{ code: number; reason: string }>((resolve) => ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })));
    expect(refused.code).toBe(4409);
    const mine = JSON.stringify(await state("carol"));
    expect(mine).not.toContain("FIRST-ACCOUNT-MARK");
    expect((await state("carol")).liveAgents).toBeUndefined();
    // Once the first account's sessions end, the other account takes the id, and carol watches it.
    await leave(first.client);
    const second = await joinAgent({ host: "h1", harness: "omp", path: "/tmp/x/echo", token: otherToken });
    expect(second.id).toBe(first.id);
    expect((await state("carol")).liveAgents).toEqual([second.id]);
    expect(JSON.stringify(await state("carol"))).not.toContain("FIRST-ACCOUNT-MARK");
  });
});

describe("private data and universal_reader (Can #29469, #29473)", () => {
  async function upload(from: string, name: string): Promise<string> {
    const res = await busFetch(bus, `/api/files?from=${from}&name=${name}`, { method: "POST", body: "secret text" }, from);
    expect(res.status).toBe(200);
    return ((await res.json()) as { file: { id: string } }).file.id;
  }
  const fileStatus = async (id: string, as: string) => (await busFetch(bus, `/api/files/${id}`, {}, as)).status;

  test("a group's files and messages are its members'; universal_reader reads them and writes nothing there", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const id = await upload("uma", "plan.txt");
    // Uploaded, not attached yet: only the uploader has it.
    expect(await fileStatus(id, "uma")).toBe(200);
    expect(await fileStatus(id, "carol")).toBe(404);
    const group = await send({ from: "uma", to: `@{uma,${alpha.id}}`, text: "the plan", fileIds: [id] });
    expect(await fileStatus(id, "carol")).toBe(404);
    const messages = async () => (await busFetch(bus, `/api/conversations/${group.conversation.id}/messages`, {}, "carol")).status;
    expect(await messages()).toBe(404);

    setReader("carol", true);
    expect(await fileStatus(id, "carol")).toBe(200);
    expect(await messages()).toBe(200);
    expect((await state("carol")).conversations.some((c) => c.id === group.conversation.id)).toBe(true);
    const write = await post({ from: "carol", conversationId: group.conversation.id, text: "reading only" });
    expect(write.status).toBe(404);
    setReader("carol", false);

    // Forwarded on, a file is shared with the new conversation's members too.
    const fwd = await postJson(bus, `/api/messages/${group.message.seq}/forward`, { from: "uma", to: "@carol" });
    expect(fwd.status).toBe(200);
    expect(await fileStatus(id, "carol")).toBe(200);
  });

  test("a file is sent by its id only by who uploaded it or may read it (Ümit #38444)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const id = await upload("uma", "plan.txt");
    const sendAs = async (from: string, to: string) => (await post({ from, to, text: "look", fileIds: [id] })).status;
    // Not sent anywhere yet: only its uploader has it.
    expect(await sendAs("carol", "@all")).toBe(400);
    const group = await send({ from: "uma", to: `@{uma,${alpha.id}}`, text: "the plan", fileIds: [id] });
    const refused = await post({ from: "carol", to: "@carol-notes", text: "look", fileIds: [id] });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, `Unknown file "${id}"`]);
    expect(await sendAs(beta.id, "@@open")).toBe(400);
    // Refused, it gave nobody the file.
    expect(await fileStatus(id, "carol")).toBe(404);
    // Its conversation's members send it on, a person and an agent; then whoever got it may too.
    expect(await sendAs(alpha.id, `@${beta.id}`)).toBe(200);
    expect(await sendAs(beta.id, "@@open")).toBe(200);
    expect(await sendAs("uma", "@carol")).toBe(200);
    expect(await sendAs("carol", "@all")).toBe(200);
    expect(group.message.files.map((f) => f.id)).toEqual([id]);

    // universal_reader reads it, so sends it.
    const other = await upload("uma", "notes.txt");
    await send({ from: "uma", to: `@{uma,${alpha.id}}`, text: "notes", fileIds: [other] });
    const carolSends = async () => (await post({ from: "carol", to: "@uma", text: "these", fileIds: [other] })).status;
    expect(await carolSends()).toBe(400);
    setReader("carol", true);
    expect(await carolSends()).toBe(200);
    setReader("carol", false);
  });

  test("what agents write each other is theirs: no person and no other agent reads it by any way, but a universal reader (Can #40418)", async () => {
    const [alpha, beta, gamma] = [await joinPath("/tmp/x/alpha"), await joinPath("/tmp/x/beta"), await joinPath("/tmp/x/gamma")];
    const file = await upload(alpha.id, "customer.txt");
    const dm = await send({ from: alpha.id, to: `@${beta.id}`, text: "ledger of the customer", fileIds: [file] });
    const group = await send({ from: alpha.id, to: `@{${alpha.id},${beta.id},${gamma.id}}`, text: "ledger for the three" });
    const room = await send({ from: alpha.id, to: "@@agentroom", text: "ledger in a closed room" });
    await postJson(bus, `/api/conversations/${room.conversation.id}/project`, { from: alpha.id, visibility: "discoverable" });
    const open = await send({ from: alpha.id, to: "@@openroom", text: "ledger in the open" });
    const theirs = [dm, group, room].map((m) => m.conversation.id);

    /** What `who` gets of them: listed (not as a preview), read, found, the file, a message by its number. */
    const reach = async (who: string, scope = "&scope=all") => {
      const listed = ((await (await busFetch(bus, "/api/state", {}, who)).json()) as StateResponse).conversations;
      const found = (await (await busFetch(bus, `/api/search?from=${who}&q=ledger${scope}`, {}, who)).json()) as { messages: Message[] };
      return {
        listed: theirs.map((id) => listed.some((c) => c.id === id && !c.preview)),
        read: await Promise.all(theirs.map(async (id) => (await busFetch(bus, `/api/conversations/${id}/messages`, {}, who)).status === 200)),
        found: found.messages.map((m) => m.text).toSorted(),
        file: await fileStatus(file, who),
        byNumber: (await busFetch(bus, `/api/messages/${dm.message.seq}`, {}, who)).status,
      };
    };
    const none = { listed: [false, false, false], read: [false, false, false], found: ["ledger in the open"], file: 404, byNumber: 403 };
    expect(await reach("uma")).toEqual(none);
    // An administrator is no universal reader.
    const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
    setRole(raw, "uma", "admin", true);
    expect(await reach("uma")).toEqual(none);
    setRole(raw, "uma", "admin", false);
    raw.close();
    // The closed room is known by its name, without a word of what is in it.
    const preview = (await state("uma")).conversations.find((c) => c.id === room.conversation.id);
    expect(preview).toMatchObject({ preview: true, name: "agentroom" });
    expect(JSON.stringify(preview)).not.toContain("ledger");

    // Another agent, by its number and with scope=all; and the token of another machine that names no agent.
    const history = (from: string, id: string) => busFetch(bus, `/api/history?from=${from}&conversationId=${id}&scope=all`);
    expect((await history(gamma.id, dm.conversation.id)).status).toBe(403);
    expect((await history(gamma.id, group.conversation.id)).status).toBe(200);
    expect((await busFetch(bus, `/api/messages/${dm.message.seq}?as=${gamma.id}&scope=all`)).status).toBe(403);
    const other = "another-machine-token-0123456789";
    bus.approveAgentToken(other);
    const asOther = (route: string) => fetch(`${bus.url}${route}`, { headers: { "X-Agent-Token": other } });
    expect((await asOther(`/api/conversations/${dm.conversation.id}/messages`)).status).toBe(404);
    expect(((await (await asOther("/api/state")).json()) as StateResponse).conversations.some((c) => theirs.includes(c.id) && !c.preview)).toBe(false);

    // A person may not answer there, nor get in by writing.
    expect((await post({ from: "uma", conversationId: dm.conversation.id, text: "hello" })).status).toBe(404);
    expect((await post({ from: "uma", conversationId: group.conversation.id, text: "hello" })).status).toBe(403);
    expect((await post({ from: "uma", replyToSeq: dm.message.seq, text: "hello" })).ok).toBe(false);

    // Live: only a universal reader's page gets new ones, and no more once the role is gone.
    const frames: Record<string, string> = { carol: "", uma: "" };
    const pages = ["carol", "uma"].map((who) => {
      const ws = viewerSocket(bus, who);
      ws.onmessage = (e) => (frames[who] += String(e.data));
      return ws;
    });
    await Promise.all(pages.map((ws) => new Promise((resolve) => (ws.onopen = resolve))));
    const said = async (text: string) => {
      await send({ from: alpha.id, to: `@${beta.id}`, text });
      await send({ from: alpha.id, to: "@all", text: `after ${text}`, wake: [] });
      await waitFor(async () => Object.values(frames).every((f) => f.includes(`after ${text}`)));
    };
    setReader("carol", true);
    await said("with the role");
    expect([frames.carol!.includes('"with the role"'), frames.uma!.includes('"with the role"')]).toEqual([true, false]);
    const all = await reach("carol");
    expect(all).toMatchObject({ listed: [true, true, true], read: [true, true, true], file: 200, byNumber: 200 });
    expect(all.found).toContain("ledger of the customer");
    // She answers them, in a group of the three (Can, 15 Nov).
    const answer = await send({ from: "carol", replyToSeq: dm.message.seq, text: "one question" });
    expect(answer.conversation.members.toSorted()).toEqual([alpha.id, beta.id, "carol"].toSorted());
    setReader("carol", false);
    await said("without the role");
    expect(frames.carol).not.toContain('"without the role"');
    for (const ws of pages) ws.close();
    expect(await reach("carol")).toMatchObject({ listed: [false, false, false], read: [false, false, false], file: 404, byNumber: 403 });

    expect(open.conversation.visibility).toBe("open");
  });

  test("a DM between a person and an agent is theirs: another person reads it only with universal_reader", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const dm = await send({ from: "uma", to: `@${alpha.id}`, text: "between us" });
    const status = async () => (await busFetch(bus, `/api/conversations/${dm.conversation.id}/messages`, {}, "carol")).status;
    expect(await status()).toBe(404);
    setReader("carol", true);
    expect(await status()).toBe(200);
  });

  /** Changes the Hub's database as `agent-hub role` does; returns what `change` returned (a key). */
  function onHub<T>(change: (raw: Database) => T): T {
    const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
    try {
      return change(raw);
    } finally {
      raw.close();
    }
  }
  const asAgent = (key?: string): Record<string, string> => ({ ...identity(bus), ...(key ? { "X-Agent-Key": key } : {}) });
  /** An agent on another machine (its own approved token): this machine's token does not read its DMs. */
  async function elsewhere(projectPath: string): Promise<{ client: Client; id: string; token: string }> {
    const token = crypto.randomUUID();
    bus.approveAgentToken(token);
    return { ...(await joinAgent({ host: "h2", harness: "omp", path: projectPath, token })), token };
  }
  const readStatus = async (conversationId: string, headers: Record<string, string>) =>
    (await fetch(`${bus.url}/api/conversations/${conversationId}/messages`, { headers })).status;

  test("an agent holds universal_reader through its own key; another agent of the same machine gets nothing (Can #29509)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    await joinPath("/tmp/x/beta");
    const gamma = await elsewhere("/tmp/x/gamma");
    const dm = await send({ from: "uma", to: `@${gamma.id}`, text: "between uma and gamma" });
    const key = onHub((raw) => {
      setRole(raw, alpha.id, "universal_reader", true);
      return issueAgentKey(raw, alpha.id);
    });
    expect(await readStatus(dm.conversation.id, asAgent(key))).toBe(200);
    // The machine's token alone, or naming another of its agents: what agents read, not uma's DM.
    expect(await readStatus(dm.conversation.id, asAgent())).toBe(404);
    expect((await fetch(`${bus.url}/api/conversations/${dm.conversation.id}/messages?as=beta`, { headers: asAgent() })).status).toBe(404);
    expect(await readStatus(dm.conversation.id, asAgent("made-up"))).toBe(401);

    // Live: with its key it watches; the same machine's token alone is refused.
    const keyed = await Client.connect(wsUrl("/ws/viewer"), asAgent(key));
    const plain = await Client.connect(wsUrl("/ws/viewer"), asAgent());
    clients.push(keyed, plain);
    plain.send({ type: "watch", agentId: gamma.id });
    expect((await plain.take("live-denied")).agentId).toBe(gamma.id);
    keyed.send({ type: "watch", agentId: gamma.id });
    expect((await gamma.client.take("watch")).on).toBe(true);
  });

  test("a role or acting for a person adds reading only to a request with that agent's own key, whatever name it gives (Codex #40445)", async () => {
    const [alpha, beta] = [await joinPath("/tmp/x/alpha"), await joinPath("/tmp/x/beta")];
    const [gamma, delta] = [await elsewhere("/tmp/x/gamma"), await elsewhere("/tmp/x/delta")];
    // Two agents of other machines.
    const wrote = await fetch(`${bus.url}/api/messages`, {
      method: "POST",
      headers: { "X-Agent-Token": gamma.token, "Content-Type": "application/json" },
      body: JSON.stringify({ from: gamma.id, to: `@${delta.id}`, text: "ledger of a customer", wake: [] }),
    });
    const dm = ((await wrote.json()) as PostMessageResponse).message;
    /** What `headers` get as alpha: [state, messages, history, search, by number], true where it is told. */
    const reach = async (headers: Record<string, string>) => {
      const get = (route: string) => fetch(`${bus.url}${route}`, { headers });
      const listed = (await (await get(`/api/state?as=${alpha.id}`)).json()) as Partial<StateResponse>;
      const found = (await (await get(`/api/search?from=${alpha.id}&q=ledger&scope=all`)).json()) as { messages?: Message[] };
      return [
        listed.conversations?.some((c) => c.id === dm.conversationId) === true,
        (await get(`/api/conversations/${dm.conversationId}/messages?as=${alpha.id}`)).ok,
        (await get(`/api/history?from=${alpha.id}&conversationId=${dm.conversationId}&scope=all`)).ok,
        found.messages?.some((m) => m.seq === dm.seq) === true,
        (await get(`/api/messages/${dm.seq}?as=${alpha.id}&scope=all`)).ok,
      ];
    };
    const nothing = [false, false, false, false, false];
    const everything = [true, true, true, true, true];
    const keys = onHub((raw) => {
      setRole(raw, alpha.id, "universal_reader", true);
      return { alpha: issueAgentKey(raw, alpha.id), beta: issueAgentKey(raw, beta.id) };
    });
    expect(await reach(asAgent())).toEqual(nothing);
    expect(await reach(asAgent(keys.beta))).toEqual(nothing);
    expect(await reach(asAgent(keys.alpha))).toEqual(everything);
    // Asked for its own (no scope=all), history stays with its own.
    expect((await fetch(`${bus.url}/api/history?from=${alpha.id}&conversationId=${dm.conversationId}`, { headers: asAgent(keys.alpha) })).status).toBe(403);
    setReader(alpha.id, false);
    expect(await reach(asAgent(keys.alpha))).toEqual(nothing);

    // Acting for carol: what she reads, as long as she has the role and it acts for her.
    onHub((raw) => setDelegate(raw, alpha.id, "carol"));
    expect(await reach(asAgent(keys.alpha))).toEqual(nothing);
    setReader("carol", true);
    expect(await reach(asAgent(keys.alpha))).toEqual(everything);
    expect(await reach(asAgent())).toEqual(nothing);
    expect(await reach(asAgent(keys.beta))).toEqual(nothing);
    onHub((raw) => setDelegate(raw, alpha.id, undefined));
    expect(await reach(asAgent(keys.alpha))).toEqual(nothing);
  });

  test("the source of a notice gets its receipts by number, not its text; a role taken away while a request waits ends it (Codex #40453)", async () => {
    const [gamma, delta] = [await elsewhere("/tmp/x/gamma"), await elsewhere("/tmp/x/delta")];
    await joinAgent({ host: "h1", harness: "", name: "status" });
    const notice = await send({ from: "status", to: `@${gamma.id}`, text: "what is new with the customer?", wake: [] });
    const asSource = await getJson<{ message: Message }>(bus, `/api/messages/${notice.message.seq}?as=status`);
    expect(asSource.message.receipts.map((r) => r.to)).toEqual([gamma.id]);
    expect(JSON.stringify(asSource)).not.toContain("customer");
    // Nor what the room it was moved to is called.
    const room = await send({ from: "carol", to: "#ledger", text: "who sees this" });
    expect((await postJson(bus, `/api/conversations/${room.conversation.id}/project`, { from: "carol", visibility: "private" })).status).toBe(200);
    onHub((raw) => raw.query("UPDATE messages SET conversation_id = ?1 WHERE seq = ?2").run(room.conversation.id, notice.message.seq));
    const moved = await getJson<{ message: Message }>(bus, `/api/messages/${notice.message.seq}?as=status`);
    expect(moved.message.conversationId).toBe(room.conversation.id);
    expect(JSON.stringify(moved)).not.toMatch(/ledger|carol/); // nor who is in it

    // Delta has not read it, so the request waits.
    const wrote = await fetch(`${bus.url}/api/messages`, {
      method: "POST",
      headers: { "X-Agent-Token": gamma.token, "Content-Type": "application/json" },
      body: JSON.stringify({ from: gamma.id, to: `@${delta.id}`, text: "ledger of a customer", wake: [] }),
    });
    const { seq } = ((await wrote.json()) as PostMessageResponse).message;
    setReader("carol", true);
    expect((await busFetch(bus, `/api/messages/${seq}`, {}, "carol")).status).toBe(200);
    const waited = busFetch(bus, `/api/messages/${seq}?waitMs=600&until=seen`, {}, "carol");
    await Bun.sleep(150);
    setReader("carol", false);
    expect((await waited).status).toBe(404);
  });

  test("an agent acting for a person reads what that person reads, now; ending it or their role ends it (Can #29509)", async () => {
    const ali = await joinPath("/tmp/x/ali");
    const gamma = await elsewhere("/tmp/x/gamma");
    const carols = await send({ from: "carol", to: `@${gamma.id}`, text: "carol's own DM" });
    const umas = await send({ from: "uma", to: `@${gamma.id}`, text: "uma's DM" });
    const key = onHub((raw) => {
      setDelegate(raw, ali.id, "carol");
      return issueAgentKey(raw, ali.id);
    });
    expect(await readStatus(carols.conversation.id, asAgent(key))).toBe(200);
    expect(await readStatus(umas.conversation.id, asAgent(key))).toBe(404);
    const viewer = await Client.connect(wsUrl("/ws/viewer"), asAgent(key));
    clients.push(viewer);
    viewer.send({ type: "watch", agentId: gamma.id });
    expect((await viewer.take("live-denied")).agentId).toBe(gamma.id);

    // carol gets universal_reader: so does ali, at once.
    setReader("carol", true);
    expect(await readStatus(umas.conversation.id, asAgent(key))).toBe(200);
    viewer.send({ type: "watch", agentId: gamma.id });
    expect((await gamma.client.take("watch")).on).toBe(true);
    // Taken from carol: ali's Live stops within the Hub's 2 s check.
    setReader("carol", false);
    expect((await viewer.take("live-denied")).agentId).toBe(gamma.id);
    // Not acting for carol any more: back to an agent's own reach.
    onHub((raw) => setDelegate(raw, ali.id, undefined));
    expect(await readStatus(carols.conversation.id, asAgent(key))).toBe(404);
    // ali writes as itself, never as carol.
    const wrote = await fetch(`${bus.url}/api/messages`, {
      method: "POST",
      headers: { ...asAgent(key), "Content-Type": "application/json" },
      body: JSON.stringify({ from: "carol", conversationId: carols.conversation.id, text: "as carol" }),
    });
    expect(wrote.status).toBe(401);
  });
});

describe("delivery", () => {
  test("a person's message wakes its DM's agent; elsewhere those it mentions, the answered agent when needed", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const both = async () => ({ alpha: (await alpha.client.take("deliver")).wake, beta: (await beta.client.take("deliver")).wake });
    // Nobody else has written here yet: the conversation was started with them, so all its agents.
    await send({ from: "carol", to: "@all", text: "hello" });
    expect(await both()).toEqual({ alpha: true, beta: true });
    // Then it answers the previous message's author.
    const asked = await send({ from: alpha.id, to: "@all", text: "anyone?", wake: [] });
    await beta.client.take("deliver");
    await send({ from: "carol", to: "@all", text: "me" });
    expect(await both()).toEqual({ alpha: true, beta: false });
    // A mentioned member, who has the context: only it.
    await send({ from: "carol", to: "@all", text: "@beta look" });
    expect(await both()).toEqual({ alpha: false, beta: true });
    // A reply answers its message's author, whoever wrote last.
    await send({ from: "carol", replyToSeq: asked.message.seq, text: "again" });
    expect(await both()).toEqual({ alpha: true, beta: false });
    // "@all" in the text wakes every agent of the conversation.
    await send({ from: "carol", to: "@all", text: "@all stop your runs" });
    expect(await both()).toEqual({ alpha: true, beta: true });
    // A DM wakes its agent.
    await send({ from: "carol", to: "@beta", text: "dm" });
    expect((await beta.client.take("deliver")).wake).toBe(true);
  });

  test("a new room's opening message wakes the agent it names once the agents are added; the next names only it (Ümit #28929)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    // New room: the first message makes it, its agents come next (ui/group.ts createRoom).
    const made = await send({ from: "carol", to: "#build", text: "@alpha, please fix the empty-email bug." });
    expect(made.message.wake).toEqual([]);
    const named = await postJson(bus, `/api/conversations/${made.conversation.id}/project`, { from: "carol", visibility: "private", title: "Build" });
    expect(named.status).toBe(200);
    const added = await postJson(bus, `/api/conversations/${made.conversation.id}/members`, { from: "carol", ids: ["alpha", "beta"], opening: made.message.seq });
    expect(added.status).toBe(200);
    expect((await alpha.client.take("deliver")).wake).toBe(true);
    expect((await beta.client.take("deliver")).wake).toBe(false);
    const stored = await getJson<MessagesResponse>(bus, `/api/conversations/${made.conversation.id}/messages`, "carol");
    expect(stored.messages.find((m) => m.seq === made.message.seq)?.wake).toEqual(["alpha"]);
    // Nobody else has written yet, but she names alpha: only alpha.
    const next = await send({ from: "carol", conversationId: made.conversation.id, text: "@alpha also trim spaces" });
    expect(next.message.wake).toEqual(["alpha"]);
    // Naming nobody there still wakes all its agents: the room was started with them.
    const open = await send({ from: "carol", conversationId: made.conversation.id, text: "ready when you are" });
    expect(open.message.wake?.toSorted()).toEqual(["alpha", "beta"]);
    await alpha.client.take("deliver");
    await beta.client.take("deliver");
    await alpha.client.take("deliver");
    // A reviewer added later gets the history quietly, even when the call names the opening (Codex #28932); a new task
    // naming it is its one turn.
    const gamma = await joinPath("/tmp/x/gamma");
    const later = await postJson(bus, `/api/conversations/${made.conversation.id}/members`, { from: "carol", ids: ["gamma"], opening: made.message.seq });
    expect(later.status).toBe(200);
    const task = await send({ from: "carol", conversationId: made.conversation.id, text: "@gamma please review alpha's fix" });
    expect(task.message.wake).toEqual(["gamma"]);
    const woke: number[] = [];
    for (let f = await gamma.client.take("deliver"); ; f = await gamma.client.take("deliver")) {
      if (f.wake) woke.push(f.message.seq);
      if (f.message.seq === task.message.seq) break;
    }
    expect(woke).toEqual([task.message.seq]);
  });

  test("when another person wrote last, a person's message naming nobody wakes the last agent who wrote (Can #13604)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const group = await send({ from: "carol", to: "@{alpha,beta,uma}", text: "plan" });
    const id = group.conversation.id;
    await alpha.client.take("deliver");
    await beta.client.take("deliver");
    await send({ from: beta.id, conversationId: id, text: "earlier step done", wake: [] });
    await alpha.client.take("deliver");
    await send({ from: alpha.id, conversationId: id, text: "tests are green", wake: [] });
    await beta.client.take("deliver");
    await send({ from: "uma", conversationId: id, text: "nice" });
    const next = await send({ from: "carol", conversationId: id, text: "then tag it" });
    expect(next.message.wake).toEqual(["alpha"]);
  });

  test("a person's reply to their own message wakes the nearest agent up the reply chain (Can #14236)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const group = await send({ from: "carol", to: "@{alpha,beta}", text: "plan" });
    const id = group.conversation.id;
    await alpha.client.take("deliver");
    await beta.client.take("deliver");
    const report = await send({ from: alpha.id, conversationId: id, text: "results are in", wake: [] });
    await beta.client.take("deliver");
    await send({ from: beta.id, conversationId: id, text: "unrelated note", wake: [] });
    await alpha.client.take("deliver");
    const mine = await send({ from: "carol", replyToSeq: report.message.seq, text: "thanks" });
    expect(mine.message.wake).toEqual([alpha.id]);
    // Her own reply to that reply: still alpha, not nobody and not the last writer.
    const again = await send({ from: "carol", replyToSeq: mine.message.seq, text: "and one more thing" });
    expect(again.message.wake).toEqual([alpha.id]);
  });

  test("an entity replying to itself wakes the agents woken by its original message (Can #16531)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const group = await send({ from: "carol", to: "@{alpha,beta}", text: "plan" });
    await alpha.client.take("deliver");
    await beta.client.take("deliver");

    await send({ from: beta.id, conversationId: group.conversation.id, text: "ready", wake: [] });
    await alpha.client.take("deliver");
    const question = await send({ from: "carol", conversationId: group.conversation.id, text: "one more question" });
    expect(question.message.wake).toEqual([beta.id]);
    const personSelfReply = await send({ from: "carol", replyToSeq: question.message.seq, text: "with one detail" });
    expect(personSelfReply.message.wake).toEqual([beta.id]);

    const handoff = await send({ from: alpha.id, conversationId: group.conversation.id, text: "beta should continue", wake: [beta.id] });
    await beta.client.take("deliver");
    const agentSelfReply = await send({ from: alpha.id, replyToSeq: handoff.message.seq, text: "one more detail", wake: [] });
    expect(agentSelfReply.message.wake).toEqual([beta.id]);
  });

  test("a person calling in an agent new to the conversation also wakes the one it answers; a mention reaching nobody wakes that one", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const group = await send({ from: "carol", to: "@{alpha,uma}", text: "plan" });
    await alpha.client.take("deliver");
    await send({ from: alpha.id, conversationId: group.conversation.id, text: "my plan", wake: [] });
    // "Send only": beta is not added, so the mention reaches nobody and alpha, who has the context, is woken.
    const only = await send({ from: "carol", conversationId: group.conversation.id, text: "I thought @beta would do that" });
    expect(only.message.wake).toEqual(["alpha"]);
    await alpha.client.take("deliver");
    // "Add and send": beta joins with the last messages, and both are woken.
    const added = await send({ from: "carol", conversationId: group.conversation.id, text: "@beta would do that", addMentioned: true });
    expect(added.message.wake).toEqual(["alpha", "beta"]);
  });

  test("a person replying to a message of a DM they are not in writes in the group DM of its members and them, quoting it", async () => {
    // People who oversee agents read their DMs (Can #40418).
    setReader("carol", true);
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const dm = await send({ from: alpha.id, to: "@beta", text: "about carol's plan", wake: ["beta"] });
    await beta.client.take("deliver");
    const reply = await send({ from: "carol", replyToSeq: dm.message.seq, text: "that's my call" });
    expect(reply.conversation).toMatchObject({ kind: "group", members: ["alpha", "beta", "carol"] });
    expect(reply.message.quote?.seq).toBe(dm.message.seq);
    expect(reply.message.wake).toEqual(["alpha"]); // it answers alpha
    // Again: the same group, not a new one.
    expect((await send({ from: "carol", replyToSeq: dm.message.seq, text: "and" })).conversation.id).toBe(reply.conversation.id);
  });

  test("an agent's message wakes those it lists and the agent it replies to; members only; no list: only the one it replies to", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const gamma = await joinPath("/tmp/x/gamma");
    const group = await send({ from: alpha.id, to: "@{beta,gamma}", text: "plan", wake: ["@Beta"] });
    expect(group.message.wake).toEqual(["beta"]);
    expect((await beta.client.take("deliver")).wake).toBe(true);
    expect((await gamma.client.take("deliver")).wake).toBe(false);
    const reply = await send({ from: gamma.id, replyToSeq: group.message.seq, text: "ok", wake: [] });
    expect(reply.message.wake).toEqual(["alpha"]);
    await beta.client.take("deliver");
    expect((await alpha.client.take("deliver")).wake).toBe(true);
    // An @mention alone wakes nobody; the writer is told.
    const mention = await send({ from: alpha.id, conversationId: group.conversation.id, text: "@gamma see above", wake: [] });
    expect(mention.warnings).toEqual(["@gamma is mentioned but not in wake: it reads this at its next turn, no turn now"]);
    await beta.client.take("deliver");
    expect((await gamma.client.take("deliver")).wake).toBe(false);
    // Only agents of the conversation; nothing is sent otherwise.
    expect((await postJson(bus, "/api/messages", { from: alpha.id, conversationId: group.conversation.id, text: "x", wake: ["carol"] })).status).toBe(400);
    // A muted member is never woken, even when listed.
    await postJson(bus, `/api/conversations/${group.conversation.id}/notify`, { from: beta.id, level: "none" });
    await send({ from: alpha.id, conversationId: group.conversation.id, text: "y", wake: ["beta", "gamma"] });
    expect((await beta.client.take("deliver")).wake).toBe(false);
    expect((await gamma.client.take("deliver")).wake).toBe(true);
    // A message without a list (a raw API call; the bundled tools always send one) wakes as one with `[]`, no longer the
    // whole group by its notify levels (i11; Ümit #34925).
    const bare = await send({ from: alpha.id, conversationId: group.conversation.id, text: "z" });
    expect(bare.message.wake).toEqual([]);
    expect((await gamma.client.take("deliver")).wake).toBe(false);
  });

  test("@all from an agent wakes only the agents its wake list names; agents have no settings to change that", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");

    await send({ from: beta.id, to: "@all", text: "quiet one" });
    expect((await alpha.client.take("deliver")).wake).toBe(false);
    await send({ from: beta.id, to: "@all", text: "for alpha", wake: [alpha.id] });
    expect((await alpha.client.take("deliver")).wake).toBe(true);

    // Agents' `all` setting, which made other agents' @all start their turns, is retired (Codex #35131).
    const res = await setSetting(alpha.id, "all", "wake");
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("Agents have no settings: a message wakes the agents its wake list names. Nothing was changed.");
  });

  test("the writer never receives its own message", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    await send({ from: alpha.id, to: "@all", text: "mine" });
    await send({ from: alpha.id, to: `@${beta.id}`, text: "mine too" });
    const sentinel = await send({ from: "carol", to: "@all", text: "sentinel" });
    expect((await alpha.client.take("deliver")).message.id).toBe(sentinel.message.id);
  });

  test("an agent's own name at the start of its message is dropped (the bus shows the sender); others' names stay", async () => {
    await joinPath("/tmp/x/alpha");
    expect((await send({ from: "alpha", to: "@carol", text: "alpha: run 7 is done" })).message.text).toBe("run 7 is done");
    expect((await send({ from: "alpha", to: "@carol", text: "@Alpha – again" })).message.text).toBe("again");
    expect((await send({ from: "alpha", to: "@carol", text: "beta: said hi" })).message.text).toBe("beta: said hi");
    expect((await send({ from: "alpha", to: "@carol", text: "alpha is idle" })).message.text).toBe("alpha is idle");
    expect((await send({ from: "carol", to: "@alpha", text: "carol: from a human, kept" })).message.text).toBe("carol: from a human, kept");
  });

  test("@x is a DM, @{a,b} the group DM with exactly those members; both are reused, and the two never mix", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const first = await send({ from: "carol", to: "@{beta,alpha}", text: "one" });
    const second = await send({ from: "carol", to: "@{alpha, beta}", text: "two" });
    expect(first.conversation.id).toBe(second.conversation.id);
    expect(first.conversation.kind).toBe("group");
    expect(first.conversation.members).toEqual(["alpha", "beta", "carol"]);
    // Old clients read `addressed`: it stays, equal to the members.
    expect(first.conversation.addressed).toEqual(["alpha", "beta", "carol"]);
    const toAlpha = await alpha.client.take("deliver");
    expect(toAlpha.replyTo).toBe("@{beta,carol}");
    expect((await beta.client.take("deliver")).replyTo).toBe("@{alpha,carol}");

    // The same agents without the person: their own DM, not the group.
    const direct = await send({ from: alpha.id, to: "@beta", text: "direct" });
    expect(direct.conversation.kind).toBe("dm");
    expect(direct.conversation.id).not.toBe(first.conversation.id);
    expect(direct.conversation.members).toEqual(["alpha", "beta"]);
    // A person's DM with an agent is another conversation again, reused both ways.
    const dm = await send({ from: "carol", to: "@alpha", text: "dm" });
    expect(dm.conversation.kind).toBe("dm");
    expect((await send({ from: alpha.id, to: "@carol", text: "back" })).conversation.id).toBe(dm.conversation.id);
  });

  test("a DM is fixed at two: writing in it from outside goes to a group DM (people) or is refused (agents); nobody leaves", async () => {
    // People who oversee agents read their DMs (Can #40418).
    setReader("carol", true);
    setReader("uma", true);
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const gamma = await joinPath("/tmp/x/gamma");
    const started = await send({ from: alpha.id, to: `@${beta.id}`, text: "hi beta" });
    expect((await beta.client.take("deliver")).replyTo).toBe("@alpha");
    const person = await send({ from: "uma", conversationId: started.conversation.id, text: "did you read this?" });
    expect(person.conversation).toMatchObject({ kind: "group", members: ["alpha", "beta", "uma"] });
    const agent = await post({ from: gamma.id, conversationId: started.conversation.id, text: "me too" });
    expect(agent.status).toBe(403);
    expect(await errorOf(agent)).toContain("not in this DM");
    const left = await postJson(bus, `/api/conversations/${started.conversation.id}/leave`, { from: alpha.id });
    expect(left.status).toBe(400);
    // An agent saying "exit" in a DM is an ordinary message.
    const exit = await send({ from: alpha.id, conversationId: started.conversation.id, text: "exit" });
    expect(exit.message.receipts.map((r) => r.to)).toEqual(["beta"]);
  });

  test("@@name creates an open project; others join by writing; replies use @@name; names are not participant ids", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const created = await send({ from: "carol", to: "@@turkish-reading", text: "starting" });
    expect(created.conversation).toMatchObject({ kind: "project", name: "turkish-reading", visibility: "open", members: ["carol"] });
    expect(created.message.receipts).toEqual([]);

    const joined = await send({ from: alpha.id, to: "@@turkish-reading", text: "alpha joins" });
    expect(joined.conversation.id).toBe(created.conversation.id);
    expect(joined.conversation.members).toEqual(["alpha", "carol"]);
    // Joining, alpha first gets the messages before it.
    expect((await alpha.client.take("deliver")).message.text).toBe("starting");
    // Writing by id joins an open project too.
    await send({ from: beta.id, conversationId: created.conversation.id, text: "beta joins" });
    const toAlpha = await alpha.client.take("deliver");
    expect(toAlpha.message.text).toBe("beta joins");
    expect(toAlpha.replyTo).toBe("@@turkish-reading");

    // A participant's id is that participant's own project name: carol cannot take @@alpha, alpha can, others join it.
    expect((await post({ from: "carol", to: "@@alpha", text: "x" })).status).toBe(400);
    const own = await send({ from: alpha.id, to: "@@alpha", text: "alpha's own project" });
    expect(own.conversation).toMatchObject({ kind: "project", name: "alpha" });
    expect((await send({ from: "carol", to: "@@alpha", text: "joining alpha's project" })).conversation.id).toBe(own.conversation.id);
    expect((await post({ from: "carol", to: "@@Not A Name", text: "x" })).status).toBe(400);
  });

  test("adding members: a member adds anyone, an agent gets the last 5 messages first; mentions add only with addMentioned, from people", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const first = await send({ from: "carol", to: "@@review", text: "m1" });
    await send({ from: alpha.id, to: "@@review", text: "m2" });
    for (const text of ["m3", "m4", "m5", "m6"]) await send({ from: "carol", conversationId: first.conversation.id, text });
    const beta = await joinPath("/tmp/x/beta");
    const gamma = await joinPath("/tmp/x/gamma");

    // Named in passing (no addMentioned): nobody is added.
    const named = await send({ from: "carol", conversationId: first.conversation.id, text: "@beta might know" });
    expect(named.conversation.members).toEqual(["alpha", "carol"]);
    // "Add and send": beta joins and gets the last 5 earlier messages, then this one.
    const invite = await send({ from: "carol", conversationId: first.conversation.id, text: "@beta can you look?", addMentioned: true });
    expect(invite.conversation.members).toEqual(["alpha", "beta", "carol"]);
    const toBeta: string[] = [];
    for (let i = 0; i < 6; i++) toBeta.push((await beta.client.take("deliver")).message.text);
    expect(toBeta).toEqual(["m3", "m4", "m5", "m6", "@beta might know", "@beta can you look?"]);
    // Agents' mentions never add, even when they ask.
    const byAgent = await send({ from: alpha.id, conversationId: first.conversation.id, text: "@gamma could do this", addMentioned: true });
    expect(byAgent.conversation.members).toEqual(["alpha", "beta", "carol"]);
    // Any member (an agent too) adds explicitly.
    const added = await postJson(bus, `/api/conversations/${first.conversation.id}/members`, { from: alpha.id, ids: ["gamma"] });
    expect(added.status).toBe(200);
    expect((await answeredConversation(added)).members).toEqual(["alpha", "beta", "carol", "gamma"]);
    // The last 5 before it joined: m5, m6 and the three about beta and gamma.
    expect((await gamma.client.take("deliver")).message.text).toBe("m5");
    // @system, the Hub's notice sender, is never added: not by a mention, not explicitly (Ümit #22644).
    const notice = await send({ from: "carol", conversationId: first.conversation.id, text: "the @system review notice", addMentioned: true });
    expect(notice.conversation.members).toEqual(["alpha", "beta", "carol", "gamma"]);
    expect((await postJson(bus, `/api/conversations/${first.conversation.id}/members`, { from: "carol", ids: ["system"] })).status).toBe(400);
    // Not a member: cannot add.
    expect((await postJson(bus, `/api/conversations/${first.conversation.id}/members`, { from: "uma", ids: ["uma"] })).status).toBe(403);
  });

  test("leaving: an agent's bare exit or op leave; a group DM keeps its id when members change", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const group = await send({ from: "carol", to: "@{alpha,beta}", text: "hello both" });
    await alpha.client.take("deliver");
    await beta.client.take("deliver");
    const exit = await send({ from: alpha.id, conversationId: group.conversation.id, text: "exit" });
    expect(exit.conversation.id).toBe(group.conversation.id);
    expect(exit.conversation.members).toEqual(["beta", "carol"]);
    expect(exit.message.receipts).toEqual([]);
    const next = await send({ from: "carol", conversationId: group.conversation.id, text: "only beta now" });
    expect(next.message.receipts.map((r) => r.to)).toEqual(["beta"]);
    expect((await postJson(bus, `/api/conversations/${group.conversation.id}/leave`, { from: "carol" })).status).toBe(200);
    // A person's "exit" is a message, not a leave (they use the website's Leave).
    const word = await send({ from: "uma", to: "@{alpha,beta}", text: "exit" });
    expect(word.conversation.members).toContain("uma");
  });

  test("notify none mutes a member: never woken, even when answered or mentioned; DMs cannot be muted", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const project = await send({ from: "carol", to: "@@notify-test", text: "start" });
    await send({ from: alpha.id, to: "@@notify-test", text: "in" });
    expect((await alpha.client.take("deliver")).message.text).toBe("start"); // context on joining
    await send({ from: "carol", conversationId: project.conversation.id, text: "@alpha look" });
    expect((await alpha.client.take("deliver")).wake).toBe(true);
    const set = await postJson(bus, `/api/conversations/${project.conversation.id}/notify`, { from: alpha.id, level: "none" });
    expect((await answeredConversation(set)).notify).toEqual({ alpha: "none" });
    await send({ from: "carol", conversationId: project.conversation.id, text: "@alpha again" });
    expect((await alpha.client.take("deliver")).wake).toBe(false);
    const dm = await send({ from: "carol", to: "@alpha", text: "dm" });
    expect((await postJson(bus, `/api/conversations/${dm.conversation.id}/notify`, { from: alpha.id, level: "none" })).status).toBe(400);
    expect((await alpha.client.take("deliver")).wake).toBe(true);
  });

  test("a group DM becomes a project with its members and history; projects can be private; archiving", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const group = await send({ from: "carol", to: "@{alpha,uma}", text: "plan" });
    await alpha.client.take("deliver");
    const turned = await postJson(bus, `/api/conversations/${group.conversation.id}/project`, { from: alpha.id, name: "plan", topic: "the plan" });
    expect(await answeredConversation(turned)).toMatchObject({
      id: group.conversation.id, kind: "project", name: "plan", topic: "the plan", visibility: "open", members: ["alpha", "carol", "uma"],
    });
    // Only people rename; anyone in it changes visibility.
    expect((await postJson(bus, `/api/conversations/${group.conversation.id}/project`, { from: alpha.id, name: "other" })).status).toBe(403);
    await postJson(bus, `/api/conversations/${group.conversation.id}/project`, { from: "carol", visibility: "private" });
    const beta = await joinPath("/tmp/x/beta");
    expect((await post({ from: beta.id, to: "@@plan", text: "let me in" })).status).toBe(403);
    expect((await post({ from: beta.id, conversationId: group.conversation.id, text: "let me in" })).status).toBe(403);

    // Archived: an agent's message is refused, a person's brings it back.
    expect((await postJson(bus, `/api/conversations/${group.conversation.id}/archive`, { from: alpha.id, archived: true })).status).toBe(403);
    await postJson(bus, `/api/conversations/${group.conversation.id}/archive`, { from: "carol", archived: true });
    expect((await post({ from: alpha.id, to: "@@plan", text: "still here" })).status).toBe(409);
    const back = await send({ from: "uma", to: "@@plan", text: "back" });
    expect(back.conversation.archived).toBeUndefined();
  });

  test("who sees what: people's DMs stay with them, agents' with the agents; discoverable projects are previews", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const umasDm = await send({ from: "uma", to: "@alpha", text: "between us" });
    const agents = await send({ from: alpha.id, to: "@beta", text: "agents only" });
    const hidden = await send({ from: "uma", to: "@@quiet", text: "q" });
    await postJson(bus, `/api/conversations/${hidden.conversation.id}/project`, { from: "uma", visibility: "discoverable" });

    const carol = await state("carol");
    const ids = carol.conversations.map((c: Conversation) => c.id);
    expect(ids).not.toContain(umasDm.conversation.id);
    expect(ids).not.toContain(agents.conversation.id);
    expect(carol.conversations.find((c: Conversation) => c.id === hidden.conversation.id)?.preview).toBe(true);
    expect((await busFetch(bus, `/api/conversations/${umasDm.conversation.id}/messages`, {}, "carol")).status).toBe(404);
    expect((await busFetch(bus, `/api/conversations/${hidden.conversation.id}/messages`, {}, "carol")).status).toBe(404);
    expect((await busFetch(bus, `/api/conversations/${agents.conversation.id}/messages`, {}, "carol")).status).toBe(404);

    // Nor does another agent, also with scope=all.
    const gamma = await joinPath("/tmp/x/gamma");
    const history = (id: string) => busFetch(bus, `/api/history?from=${gamma.id}&conversationId=${id}&scope=all`);
    expect((await history(agents.conversation.id)).status).toBe(403);
    expect((await history(umasDm.conversation.id)).status).toBe(403);
    void beta;
  });

  test("projects and group DMs go under a root project, one level only; DMs and non-projects cannot be parents", async () => {
    await joinPath("/tmp/x/alpha");
    const root = await send({ from: "carol", to: "@@benchmarks", text: "root" });
    const child = await send({ from: "carol", to: "@@reading", text: "child" });
    const group = await send({ from: "carol", to: "@{alpha,uma}", text: "a group" });
    const dm = await send({ from: "carol", to: "@alpha", text: "a dm" });
    const parent = (id: string, value: string | null, from = "carol") =>
      postJson(bus, `/api/conversations/${id}/parent`, { from, parent: value });

    expect((await answeredConversation(await parent(child.conversation.id, "@@benchmarks"))).parentId).toBe(root.conversation.id);
    expect((await answeredConversation(await parent(group.conversation.id, root.conversation.id))).parentId).toBe(root.conversation.id);
    // One level: a child is no parent, and a project with children stays a root. A group as parent, a DM as child: no.
    const third = await send({ from: "carol", to: "@@third", text: "third" });
    expect((await parent(third.conversation.id, "@@reading")).status).toBe(409);
    expect((await parent(root.conversation.id, "@@third")).status).toBe(409);
    expect((await parent(child.conversation.id, group.conversation.id)).status).toBe(404);
    expect((await parent(dm.conversation.id, "@@benchmarks")).status).toBe(400);
    // Only members set it; null makes it a root again.
    expect((await parent(child.conversation.id, null, "uma")).status).toBe(403);
    expect((await answeredConversation(await parent(child.conversation.id, null))).parentId).toBeUndefined();
  });

  test("@{@@project,a,b} is the group DM of those members under that project, apart from the same set elsewhere", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    await send({ from: "carol", to: "@@benchmarks", text: "root" });
    const loose = await send({ from: "carol", to: "@{alpha,uma}", text: "not under a project" });
    await alpha.client.take("deliver");

    const under = await send({ from: "carol", to: "@{@@benchmarks,alpha,uma}", text: "under benchmarks" });
    expect(under.conversation.id).not.toBe(loose.conversation.id);
    expect(under.conversation).toMatchObject({ kind: "group", parentName: "benchmarks", members: ["alpha", "carol", "uma"] });
    // Replies keep the prefix, so the answer lands in the same group.
    expect((await alpha.client.take("deliver")).replyTo).toBe("@{@@benchmarks,carol,uma}");
    expect((await send({ from: alpha.id, to: "@{@@benchmarks,carol,uma}", text: "back" })).conversation.id).toBe(under.conversation.id);

    // Two members under a project make a group DM there (DMs have no parent); the DM itself stays apart.
    const pair = await send({ from: "carol", to: "@{@@benchmarks,alpha}", text: "just us, in benchmarks" });
    expect(pair.conversation).toMatchObject({ kind: "group", parentName: "benchmarks", members: ["alpha", "carol"] });
    expect((await send({ from: "carol", to: "@alpha", text: "our DM" })).conversation.kind).toBe("dm");

    // The prefix is nobody's mention, and history finds the group by it.
    expect(mentionedIds("see @{@@benchmarks,alpha} and @carol")).toEqual(["alpha", "carol"]);
    const hist = await getJson<{ messages: Message[] }>(bus, `/api/history?from=alpha&to=${encodeURIComponent("@{@@benchmarks,carol,uma}")}`);
    expect(hist.messages.map((m) => m.text)).toEqual(["under benchmarks", "back"]);

    // Only root projects, and only real ones.
    const child = await send({ from: "carol", to: "@@reading", text: "child" });
    await postJson(bus, `/api/conversations/${child.conversation.id}/parent`, { from: "carol", parent: "@@benchmarks" });
    expect((await postJson(bus, "/api/messages", { from: "carol", to: "@{@@reading,alpha}", text: "x" })).status).toBe(409);
    expect((await postJson(bus, "/api/messages", { from: "carol", to: "@{@@nowhere,alpha}", text: "x" })).status).toBe(404);
    expect((await postJson(bus, "/api/messages", { from: "carol", to: "@{@@benchmarks}", text: "x" })).status).toBe(400);
  });

  test("an agent citing #n a person of the conversation cannot open is warned (the message still goes); opening it says why", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const umas = await send({ from: "uma", to: "@alpha", text: "uma's own" }); // carol cannot read uma's DM
    const mine = await send({ from: "carol", to: "@alpha", text: "carol's own" });
    const cited = await send({ from: alpha.id, to: "@carol", text: `see #${umas.message.seq} and #${mine.message.seq}` });
    expect(cited.warnings).toEqual([`@carol cannot open #${umas.message.seq} (it is in a conversation they are not in): quote what it says instead`]);
    expect(cited.message.text).toContain(`#${umas.message.seq}`); // sent anyway
    // People are not warned (they know what they can see); and carol opening it is told why, not "unknown".
    expect((await send({ from: "carol", to: "@alpha", text: `#${umas.message.seq}?` })).warnings).toBeUndefined();
    const res = await busFetch(bus, `/api/messages/${umas.message.seq}`, {}, "carol");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(`#${umas.message.seq} is in a conversation you are not in`);
  });

  test("quiet unpinned projects and group DMs are archived; any member's message brings them back, an agent's too", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const quiet = await send({ from: alpha.id, to: "@@quiet", text: "x" });
    const pinned = await send({ from: "carol", to: "@@kept", text: "x" });
    await postJson(bus, `/api/conversations/${pinned.conversation.id}/pin`, { from: "carol", pinned: true });
    const group = await send({ from: "carol", to: "@{alpha,uma}", text: "x" });
    const dm = await send({ from: "carol", to: "@alpha", text: "x" });
    // The hourly step, with "quiet" meaning everything so far (the same database the bus uses).
    const db = new BusDatabase(bus.dbPath, ["carol", "uma"]);
    const archived = db.archiveIdle(Date.now() + 1000);
    db.close();
    expect(archived.sort()).toEqual([group.conversation.id, quiet.conversation.id].sort()); // not the pinned one, not DMs
    const state0 = (await state("carol")).conversations;
    expect(state0.find((c) => c.id === quiet.conversation.id)).toMatchObject({ archived: true, archivedIdle: true });
    expect(state0.find((c) => c.id === dm.conversation.id)?.archived).toBeUndefined();
    // An agent writing brings back what was archived for being quiet…
    expect((await send({ from: alpha.id, conversationId: quiet.conversation.id, text: "back" })).conversation.archived).toBeUndefined();
    // …but not what a person archived.
    await send({ from: "carol", conversationId: quiet.conversation.id, text: "joining to archive it" });
    expect((await postJson(bus, `/api/conversations/${quiet.conversation.id}/archive`, { from: "carol", archived: true })).status).toBe(200);
    expect((await postJson(bus, "/api/messages", { from: alpha.id, conversationId: quiet.conversation.id, text: "x" })).status).toBe(409);
    // Pinning a quiet-archived group brings it back.
    const pin = await postJson(bus, `/api/conversations/${group.conversation.id}/pin`, { from: "carol", pinned: true });
    expect((await answeredConversation(pin)).archived).toBeUndefined();
  });

  test("pins are per person: anyone who can see a project pins it for themselves, member or not", async () => {
    await joinPath("/tmp/x/alpha");
    const project = await send({ from: "carol", to: "@@pinme", text: "x" });
    await send({ from: "uma", conversationId: project.conversation.id, text: "me too" });
    const pin = (pinned: boolean, from = "carol", id = project.conversation.id) => postJson(bus, `/api/conversations/${id}/pin`, { from, pinned });
    expect((await answeredConversation(await pin(true))).pinnedBy).toEqual(["carol"]);
    expect((await answeredConversation(await pin(true, "uma"))).pinnedBy).toEqual(["carol", "uma"]);
    expect((await answeredConversation(await pin(false))).pinnedBy).toEqual(["uma"]);
    // Not a member (pinned from "Other projects"): allowed; a project the person cannot see: not.
    const other = await send({ from: "carol", to: "@@other", text: "x" });
    expect((await answeredConversation(await pin(true, "uma", other.conversation.id))).pinnedBy).toEqual(["uma"]);
    await postJson(bus, `/api/conversations/${other.conversation.id}/project`, { from: "carol", visibility: "private" });
    expect((await pin(true, "uma", other.conversation.id)).status).toBe(404);
    // DMs pin too since tabs (Can #11480: a tab for a person or an agent); that person's own tabs list it.
    const dm = await send({ from: "carol", to: "@alpha", text: "x" });
    expect((await pin(true, "carol", dm.conversation.id)).status).toBe(200);
    expect((await state("carol")).tabs).toContain(dm.conversation.id);
    expect((await pin("yes" as unknown as boolean)).status).toBe(400);
  });

  test("rooms: #name is their only address; writing to a new one creates it; a group becomes one (private, under a project); names keep apart from projects and message numbers", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    // Writing to a new #name creates an open room; deliveries and replies name it #name.
    const made = await send({ from: alpha.id, to: "#nightly", text: "first" });
    expect(made.conversation).toMatchObject({ kind: "project", name: "nightly", room: true, visibility: "open" });
    await send({ from: "carol", to: "#nightly", text: "joining" });
    expect((await alpha.client.take("deliver")).replyTo).toBe("#nightly");
    // One way to write each: a room is not @@name, a project is not #name; digits alone are a message number.
    expect((await postJson(bus, "/api/messages", { from: "carol", to: "@@nightly", text: "x" })).status).toBe(409);
    await send({ from: "carol", to: "@@infra", text: "a project" });
    expect((await postJson(bus, "/api/messages", { from: "carol", to: "#infra", text: "x" })).status).toBe(409);
    expect((await postJson(bus, "/api/messages", { from: "carol", to: "#8351", text: "x" })).status).toBe(400);
    // "#all" is everyone's room: @all; no room takes the name.
    expect((await send({ from: "carol", to: "#all", text: "hello all" })).conversation.id).toBe("all");
    // A group becomes a room with a name and a parent project; it stays private; its address is #name.
    const group = await send({ from: "carol", to: "@{alpha,uma}", text: "plan" });
    await alpha.client.take("deliver");
    const room = (body: Record<string, unknown>) => postJson(bus, `/api/conversations/${group.conversation.id}/room`, { from: "carol", ...body });
    expect((await room({ name: "infra" })).status).toBe(409); // a project's name
    expect((await room({ name: "all" })).status).toBe(400);
    expect((await room({ name: "plan", parent: "#nightly" })).status).toBe(404); // rooms are never parents
    expect(await answeredConversation(await room({ name: "#Plan", parent: "@@infra" }))).toMatchObject({
      kind: "project", room: true, name: "plan", visibility: "private", parentName: "infra", members: ["alpha", "carol", "uma"],
    });
    expect((await send({ from: "carol", to: "#plan", text: "in the room" })).conversation.id).toBe(group.conversation.id);
    // A room and a project turn into each other (people only): only the address changes.
    const back = (room: boolean, from = "carol") => postJson(bus, `/api/conversations/${group.conversation.id}/room`, { from, room });
    expect((await back(false, alpha.id)).status).toBe(403);
    const turned = await answeredConversation(await back(false));
    expect(turned).toMatchObject({ kind: "project", name: "plan", visibility: "private", parentName: "infra" });
    expect(turned.room).toBeUndefined();
    expect((await back(false)).status).toBe(409); // already one
    expect((await postJson(bus, "/api/messages", { from: "carol", to: "#plan", text: "x" })).status).toBe(409);
    expect((await send({ from: "carol", to: "@@plan", text: "now a project" })).conversation.id).toBe(group.conversation.id);
    expect((await answeredConversation(await back(true))).room).toBe(true);
    // Nothing goes under a room, even named by its id.
    const project = await send({ from: "carol", to: "@@infra", text: "again" });
    expect((await postJson(bus, `/api/conversations/${project.conversation.id}/parent`, { from: "carol", parent: made.conversation.id })).status).toBe(409);
  });

  test("tasks: assigned by mention or DM, they wake their agents; assignees accept/finish/reject, the assigner withdraws; @system notices reply in the conversation", async () => {
    await withTaskExtension();
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const act = (seq: number, action: string, from: string, reason?: string) =>
      postJson(bus, `/api/tasks/${seq}/${action}`, { from, ...(reason ? { reason } : {}) });
    const tasks = async (who: string, box = "mine", state = "open") =>
      (await busFetch(bus, `/api/tasks?for=${who}&box=${box}&state=${state}`, {}, who === "carol" || who === "uma" ? who : undefined)).json() as Promise<TasksResponse>;

    // In a group, the @mentioned member is the assignee, and an agent assignee is woken even if listed in nobody's wake.
    const group = await send({ from: "carol", to: "@{alpha,beta}", text: "plan" });
    await alpha.client.take("deliver");
    await beta.client.take("deliver");
    await send({ from: alpha.id, conversationId: group.conversation.id, text: "plan done", wake: [] });
    await beta.client.take("deliver");
    const t = await send({ from: "carol", conversationId: group.conversation.id, text: "@beta please rerun 7", task: { type: "task" } });
    expect(t.message.task).toEqual({ type: "task", assignees: [{ id: "beta", state: "open" }] });
    // The assignee is woken; deliveries carry no open-task count since tasks moved into the extension (546098f).
    const assignedDelivery = await beta.client.take("deliver");
    expect(assignedDelivery.wake).toBe(true);
    expect(assignedDelivery).not.toHaveProperty("openTasks");
    expect((await alpha.client.take("deliver")).wake).toBe(false); // not its task
    expect(await tasks("beta")).toMatchObject({ open: 1, unread: 1 });
    // Nobody named: refused; agents cannot approve; approvals go to people only.
    expect((await postJson(bus, "/api/messages", { from: "carol", conversationId: group.conversation.id, text: "someone do it", task: {} })).status).toBe(400);
    expect((await postJson(bus, "/api/messages", { from: alpha.id, conversationId: group.conversation.id, text: "@beta approve?", task: { type: "approval" } })).status).toBe(400);

    // The assignee accepts (the task message shows it; no notice), then finishes: @system says so in a reply that wakes
    // the assigner if an agent (task notices since 546098f and 30d8704).
    expect((await act(t.message.seq, "done", "alpha")).status).toBe(403); // not assigned
    expect((await act(t.message.seq, "accept", beta.id)).status).toBe(200);
    expect((await tasks("beta")).messages[0]?.task?.assignees[0]).toMatchObject({ id: "beta", state: "accepted" });
    expect((await act(t.message.seq, "done", beta.id)).status).toBe(200);
    const done = await alpha.client.take("deliver");
    expect([done.message.from, done.message.text, done.message.quote?.seq, done.wake]).toEqual(["system", "task> ✓ Done by @beta.", t.message.seq, false]);
    expect((await beta.client.take("deliver")).wake).toBe(false); // @system's notice reaches every agent member, quietly
    expect((await act(t.message.seq, "reject", beta.id)).status).toBe(403); // already done: no longer among beta's allowed actions
    expect(await tasks("beta")).toMatchObject({ open: 0, messages: [] });
    expect((await tasks("beta", "mine", "all")).messages[0]?.task?.assignees[0]).toMatchObject({ id: "beta", state: "done" });

    // An agent assigns a person an approval in a DM; only that person, signed in, decides it; the agent is woken by it.
    const ask = await send({ from: alpha.id, to: "@carol", text: "May I delete run 3?", task: { type: "approval" } });
    expect(ask.message.task?.assignees).toEqual([{ id: "carol", state: "open" }]);
    expect((await tasks("carol")).unread).toBe(1);
    await act(ask.message.seq, "read", "carol");
    expect(await tasks("carol")).toMatchObject({ open: 1, unread: 0 });
    expect((await act(ask.message.seq, "reject", "carol", "keep it until Monday")).status).toBe(200);
    const denied = await alpha.client.take("deliver");
    expect([denied.message.text, denied.wake]).toEqual(["task> ✕ Denied by @carol. keep it until Monday", true]);
    expect((await tasks(alpha.id, "assigned", "all")).messages[0]?.task?.assignees[0]).toMatchObject({ state: "rejected", reason: "keep it until Monday" });
    expect((await act(ask.message.seq, "done", "carol")).status).toBe(403); // denied is denied: the agent asks again

    // Approved by mistake, she takes it back, once; nobody else may, and the agent is woken with why (Ümit #51373).
    const wrong = await send({ from: alpha.id, to: "@carol", text: "May I delete run 4?", task: { type: "approval" } });
    expect((await act(wrong.message.seq, "done", "carol")).status).toBe(200);
    expect((await alpha.client.take("deliver")).message.text).toBe("task> ✓ Approved by @carol.");
    expect((await act(wrong.message.seq, "reject", alpha.id)).status).toBe(403);
    expect((await act(wrong.message.seq, "done", "carol")).status).toBe(403);
    expect((await act(wrong.message.seq, "reject", "carol", "a wrong tap")).status).toBe(200);
    const back = await alpha.client.take("deliver");
    expect([back.message.text, back.wake]).toEqual(["task> ✕ Approval taken back by @carol. a wrong tap", true]);
    expect((await tasks(alpha.id, "assigned", "all")).messages[0]?.task?.assignees[0]).toMatchObject({ state: "rejected", reason: "a wrong tap" });
    expect((await act(wrong.message.seq, "reject", "carol")).status).toBe(403);
    // What she said with the yes is no reason for the no (Codex #51414).
    const plain = await send({ from: alpha.id, to: "@carol", text: "May I delete run 5?", task: { type: "approval" } });
    expect((await act(plain.message.seq, "done", "carol", "go ahead")).status).toBe(200);
    expect((await alpha.client.take("deliver")).message.text).toBe("task> ✓ Approved by @carol. go ahead");
    expect((await act(plain.message.seq, "reject", "carol")).status).toBe(200);
    expect((await alpha.client.take("deliver")).message.text).toBe("task> ✕ Approval taken back by @carol.");
    expect((await tasks(alpha.id, "assigned", "all")).messages[0]?.task?.assignees[0]?.reason).toBeUndefined();

    // The assigner withdraws an open task: its agent assignees are told and woken.
    const w = await send({ from: "carol", to: "@beta", text: "check the logs", task: {} });
    await beta.client.take("deliver");
    expect((await act(w.message.seq, "withdraw", beta.id)).status).toBe(403);
    expect((await act(w.message.seq, "withdraw", "carol", "not needed")).status).toBe(200);
    expect(await beta.client.take("deliver")).toMatchObject({ wake: true, message: { text: "task> Cancelled by @carol. not needed" } });
  });

  test("an agent token reads only its own agents' tasks, never a person's (their private conversations leaked)", async () => {
    await withTaskExtension();
    const alpha = await joinPath("/tmp/x/alpha");
    // A task between two people, in their private DM: no agent may read it.
    const secret = await send({ from: "carol", to: "@uma", text: "@uma please renew the lease", task: {} });
    expect(secret.message.task?.assignees).toEqual([{ id: "uma", state: "open" }]);
    const asToken = (who: string) => busFetch(bus, `/api/tasks?for=${who}&box=mine&state=all`);
    expect((await asToken("uma")).status).toBe(403);
    expect((await asToken("carol")).status).toBe(403);
    const own = await asToken(alpha.id);
    expect(own.status).toBe(200);
    // A person reads their own, whatever `for` says.
    const mine = (await (await busFetch(bus, `/api/tasks?for=${alpha.id}&box=mine&state=all`, {}, "uma")).json()) as TasksResponse;
    expect(mine.messages.map((m) => m.seq)).toEqual([secret.message.seq]);
  });

  test("a person removes an agent from a group, project or room; agents and non-members cannot, and people are not removed", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const room = await send({ from: "carol", to: "#crew", text: "start" });
    await postJson(bus, `/api/conversations/${room.conversation.id}/members`, { from: "carol", ids: ["alpha", "beta", "uma"] });
    const remove = (id: string, from = "carol") => postJson(bus, `/api/conversations/${room.conversation.id}/remove`, { from, id });
    expect((await remove("beta", alpha.id)).status).toBe(403); // agents don't remove
    expect((await remove("uma")).status).toBe(400); // people leave by themselves
    expect((await answeredConversation(await remove("@Beta"))).members).toEqual(["alpha", "carol", "uma"]);
    expect((await remove("beta")).status).toBe(400); // not in it any more
    // A removed agent no longer gets its messages.
    const later = await send({ from: "carol", conversationId: room.conversation.id, text: "after" });
    expect(later.message.receipts.map((r) => r.to)).toEqual(["alpha"]);
  });

  test("members pin and unpin a conversation's messages; outsiders and other conversations' messages are refused; unpinning keeps the message", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const room = await send({ from: "carol", to: "#crew", text: "first" });
    const second = await send({ from: "carol", conversationId: room.conversation.id, text: "second" });
    const elsewhere = await send({ from: "uma", to: "#other", text: "not here" });
    await postJson(bus, `/api/conversations/${room.conversation.id}/members`, { from: "carol", ids: ["alpha"] });
    const pin = (from: string, seq: number, pinned = true) => postJson(bus, `/api/conversations/${room.conversation.id}/pinned`, { from, seq, pinned });
    const pinned = async (res: Response) => (await answeredConversation(res)).pinnedMessages?.map((p) => [p.seq, p.by]) ?? [];
    expect(await pinned(await pin("carol", second.message.seq))).toEqual([[second.message.seq, "carol"]]);
    expect(await pinned(await pin(alpha.id, room.message.seq))).toEqual([[second.message.seq, "carol"], [room.message.seq, "alpha"]]); // agents may pin; oldest pin first
    expect(await pinned(await pin("carol", second.message.seq))).toEqual([[second.message.seq, "carol"], [room.message.seq, "alpha"]]); // twice: once
    expect((await pin("uma", second.message.seq)).status).toBe(403); // not a member
    expect((await pin("carol", elsewhere.message.seq)).status).toBe(404); // not this conversation's
    expect(await pinned(await pin("carol", second.message.seq, false))).toEqual([[room.message.seq, "alpha"]]);
    // The unpinned message is still there, unchanged.
    expect((await getJson<{ message: Message }>(bus, `/api/messages/${second.message.seq}`, "carol")).message.text).toBe("second");
    // Everyone who reads the room sees the pins in its listing.
    expect((await state("carol")).conversations.find((c) => c.id === room.conversation.id)?.pinnedMessages?.map((p) => p.seq)).toEqual([room.message.seq]);
  });

  test("a writer edits and deletes its own messages: others are refused, viewers see the change, replies quote the new text, a deleted message is not handed to an agent that was offline", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    await send({ from: "alpha", to: "@carol", text: "taking part" });
    await leave(alpha.client);
    const viewer = await connectViewer();
    const room = await send({ from: "carol", to: "#crew", text: "first draft" });
    const reply = await send({ from: "uma", text: "answering", replyToSeq: room.message.seq });
    const change = (from: string, seq: number, action: "edit" | "delete", text?: string) =>
      postJson(bus, `/api/messages/${seq}/${action}`, { from, ...(text === undefined ? {} : { text }) });
    // Only its writer, signed in as itself.
    expect((await change("uma", room.message.seq, "edit", "mine now")).status).toBe(403);
    expect((await change("uma", room.message.seq, "delete")).status).toBe(403);
    const edited = (await (await change("carol", room.message.seq, "edit", "  second thoughts  ")).json()) as { message: Message };
    expect(edited.message).toMatchObject({ text: "second thoughts", seq: room.message.seq });
    expect(edited.message.editedAt).toBeNumber();
    expect((await viewer.take("changed")).message.text).toBe("second thoughts");
    // A reply's quote is the text as it is now.
    const replied = await getJson<{ message: Message }>(bus, `/api/messages/${reply.message.seq}`, "carol");
    expect(replied.message.quote?.text).toBe("second thoughts");
    expect((await change("carol", room.message.seq, "edit", "   ")).status).toBe(400); // empty: delete instead
    // Deleting: held for offline alpha, and then gone from its backlog.
    const held = await send({ from: "carol", to: "@alpha", text: "never mind this" });
    expect(held.message.receipts.map((r) => r.to)).toEqual(["alpha"]);
    const deleted = (await (await change("carol", held.message.seq, "delete")).json()) as { message: Message };
    expect(deleted.message).toMatchObject({ text: "", files: [], receipts: [] });
    expect(deleted.message.deletedAt).toBeNumber();
    expect((await change("carol", held.message.seq, "edit", "back")).status).toBe(409);
    const back = await joinPath("/tmp/x/alpha");
    const sentinel = await send({ from: "carol", to: "@alpha", text: "fresh" });
    expect((await back.client.take("deliver")).message.id).toBe(sentinel.message.id);
  });

  test("search for people: as yourself only, every conversation you may read or one of them, never one you can't", async () => {
    await joinPath("/tmp/x/alpha");
    const room = await send({ from: "carol", to: "#crew", text: "the launch checklist is pinned" });
    await send({ from: "carol", to: "#other", text: "another launch note" });
    const secret = await send({ from: "uma", to: "@{alpha}", text: "launch secret between uma and alpha" });
    const search = async (as: string, query: string) => {
      const res = await busFetch(bus, `/api/search?from=${as}&q=launch&scope=all${query}`, {}, as);
      return { status: res.status, texts: res.ok ? ((await res.json()) as { messages: Message[] }).messages.map((m) => m.text) : [] };
    };
    const all = await search("carol", "");
    expect(all.status).toBe(200);
    expect(all.texts).toContain("the launch checklist is pinned");
    expect(all.texts).toContain("another launch note");
    expect(all.texts).not.toContain("launch secret between uma and alpha"); // uma's group, not carol's
    expect((await search("carol", `&conversationId=${room.conversation.id}`)).texts).toEqual(["the launch checklist is pinned"]);
    expect((await search("carol", `&conversationId=${secret.conversation.id}`)).status).toBe(404);
    // As someone else: refused.
    expect((await busFetch(bus, "/api/search?from=uma&q=launch&scope=all", {}, "carol")).status).toBe(403);
    // A typo still finds it (Can #20088); whole words only does not, nor a word's start (Can #20094).
    const texts = async (q: string) =>
      ((await (await busFetch(bus, `/api/search?from=carol&${q}`, {}, "carol")).json()) as { messages: Message[] }).messages.map((m) => m.text);
    expect(await texts("q=chcklist")).toEqual(["the launch checklist is pinned"]);
    expect(await texts("q=chcklist&match=words")).toEqual([]);
    expect(await texts("q=checklist&match=words")).toEqual(["the launch checklist is pinned"]);
    expect(await texts("q=check&match=words")).toEqual([]);
    expect((await busFetch(bus, "/api/search?from=carol&q=launch&match=regex", {}, "carol")).status).toBe(400);
    // How many match in all, beside the best `limit` (Can #20102).
    const counted = (await (await busFetch(bus, "/api/search?from=carol&q=launch&limit=1", {}, "carol")).json()) as { messages: Message[]; total: number };
    expect([counted.messages.length, counted.total]).toEqual([1, 2]);
  });

  test("a person's tabs: pins in their order, reordered only as a whole set, only by themselves, invisible to others", async () => {
    const crew = await send({ from: "carol", to: "#crew", text: "a room" });
    const dm = await send({ from: "carol", to: "@uma", text: "a DM" });
    const pin = (id: string, pinned = true) => postJson(bus, `/api/conversations/${id}/pin`, { from: "carol", pinned });
    expect((await pin(crew.conversation.id)).status).toBe(200);
    expect((await pin(dm.conversation.id)).status).toBe(200);
    expect((await state("carol")).tabs).toEqual([crew.conversation.id, dm.conversation.id]);
    const order = (o: string[], as = "carol") => busFetch(bus, "/api/tabs", { method: "POST", body: JSON.stringify({ from: as, order: o }) }, as);
    const moved = await order([dm.conversation.id, crew.conversation.id]);
    expect(moved.status).toBe(200);
    expect((await state("carol")).tabs).toEqual([dm.conversation.id, crew.conversation.id]);
    // Not the whole set, a repeat, someone else's order for carol: refused, the order unchanged.
    expect((await order([dm.conversation.id])).status).toBe(409);
    expect((await order([dm.conversation.id, dm.conversation.id])).status).toBe(409);
    expect((await busFetch(bus, "/api/tabs", { method: "POST", body: JSON.stringify({ from: "carol", order: [] }) }, "uma")).status).toBe(403);
    expect((await state("uma")).tabs ?? []).toEqual([]);
    // Unpinning removes only the tab; a new pin goes last.
    expect((await pin(dm.conversation.id, false)).status).toBe(200);
    expect((await pin(dm.conversation.id)).status).toBe(200);
    expect((await state("carol")).tabs).toEqual([crew.conversation.id, dm.conversation.id]);
    expect((await getJson<{ messages: unknown[] }>(bus, `/api/conversations/${dm.conversation.id}/messages`, "carol")).messages.length).toBe(1);
  });

  test("a person's bookmarks are their own: only messages they can read, only people, invisible to others", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const open = await send({ from: "carol", to: "#crew", text: "worth keeping" });
    const secret = await send({ from: "carol", to: "@{alpha}", text: "between carol and alpha" });
    const mark = (from: string, seq: number, bookmarked = true) => postJson(bus, "/api/bookmarks", { from, seq, bookmarked });
    const saved = (await (await mark("uma", open.message.seq)).json()) as { bookmarks: Array<{ seq: number }> };
    expect(saved.bookmarks.map((b) => b.seq)).toEqual([open.message.seq]);
    expect((await mark("uma", open.message.seq)).status).toBe(200); // twice: once
    expect((await state("uma")).bookmarks?.map((b) => b.seq)).toEqual([open.message.seq]);
    expect((await state("carol")).bookmarks ?? []).toEqual([]); // not carol's
    expect((await mark("uma", secret.message.seq)).status).toBe(404); // a conversation uma can't read
    expect((await mark(alpha.id, open.message.seq)).status).toBe(403); // people only
    expect((await (await mark("uma", open.message.seq, false)).json()) as { bookmarks: unknown[] }).toEqual({ bookmarks: [] });
    // The message itself was never touched.
    expect((await getJson<{ message: Message }>(bus, `/api/messages/${open.message.seq}`, "carol")).message.text).toBe("worth keeping");
  });

  test("a person's own tasks: taken from messages they can read, open then done, only theirs, the message untouched", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const first = await send({ from: "carol", to: "#crew", text: "check the backup" });
    const second = await send({ from: "carol", to: "#crew", text: "renew the certificate" });
    const secret = await send({ from: "carol", to: "@{alpha}", text: "between carol and alpha" });
    const take = (from: string, seq: number, taskState: string) => postJson(bus, "/api/own-tasks", { from, seq, state: taskState });
    const list = async (res: Response) => ((await res.json()) as { ownTasks: Array<{ seq: number; doneAt?: number }> }).ownTasks;
    await take("uma", first.message.seq, "open");
    expect((await list(await take("uma", second.message.seq, "open"))).map((t) => t.seq)).toEqual([second.message.seq, first.message.seq]);
    // Done goes after the open ones, and back to open on request.
    const done = await list(await take("uma", second.message.seq, "done"));
    expect(done.map((t) => [t.seq, t.doneAt !== undefined])).toEqual([[first.message.seq, false], [second.message.seq, true]]);
    expect((await list(await take("uma", second.message.seq, "open"))).find((t) => t.seq === second.message.seq)?.doneAt).toBeUndefined();
    expect((await state("uma")).ownTasks?.length).toBe(2);
    expect((await state("carol")).ownTasks ?? []).toEqual([]); // not carol's
    expect((await take("uma", secret.message.seq, "open")).status).toBe(404); // a conversation uma can't read
    expect((await take(alpha.id, first.message.seq, "open")).status).toBe(403); // people only
    expect((await take("uma", first.message.seq, "later")).status).toBe(400);
    expect((await list(await take("uma", first.message.seq, "none"))).map((t) => t.seq)).toEqual([second.message.seq]);
    // Nobody else sees a task: the message carries none.
    expect((await getJson<{ message: Message }>(bus, `/api/messages/${second.message.seq}`, "carol")).message.task).toBeUndefined();
  });

  test("seen: a person marks a conversation seen up to its newest message, never back; members see it, with who wrote last", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const dm = await send({ from: "carol", to: "@uma", text: "did you see this?" });
    const id = dm.conversation.id;
    const seen = (from: string, at: number) => postJson(bus, `/api/conversations/${id}/seen`, { from, at });
    const conv = async (who: string) => (await state(who)).conversations.find((c) => c.id === id);
    expect((await conv("carol"))?.seen?.uma).toBeUndefined();
    expect((await conv("carol"))?.lastMessageFrom).toBe("carol");
    // A time past its newest message is held at that message.
    expect((await seen("uma", Date.now() + 60_000)).status).toBe(200);
    expect((await conv("carol"))?.seen?.uma).toBe(dm.message.createdAt);
    // Never back.
    await seen("uma", 1);
    expect((await conv("carol"))?.seen?.uma).toBe(dm.message.createdAt);
    // People only, members only, a real time.
    expect((await postJson(bus, `/api/conversations/${id}/seen`, { from: alpha.id, at: Date.now() })).status).toBe(403);
    const crew = await send({ from: "carol", to: "#crew-seen", text: "only carol here" });
    expect((await postJson(bus, `/api/conversations/${crew.conversation.id}/seen`, { from: "uma", at: Date.now() })).status).toBe(403);
    expect((await seen("uma", Number.NaN)).status).toBe(400);
    // Her answer: carol sees who wrote last.
    await send({ from: "uma", conversationId: id, text: "yes" });
    expect((await conv("carol"))?.lastMessageFrom).toBe("uma");
  });

  test("a room's name people read (title) changes without its address: #address keeps reaching it; people only; empty clears", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const room = await send({ from: "carol", to: "#model-research", text: "start" });
    await postJson(bus, `/api/conversations/${room.conversation.id}/members`, { from: "carol", ids: ["alpha"] });
    const project = (from: string, body: Record<string, unknown>) =>
      postJson(bus, `/api/conversations/${room.conversation.id}/project`, { from, ...body });
    expect(slugFromTitle("Yeni Model Ekleme Şükrü & Çağrı")).toBe("yeni-model-ekleme-sukru-cagri");
    const named = await answeredConversation(await project("carol", { title: "  Model   Research " }));
    expect(named).toMatchObject({ name: "model-research", title: "Model Research", room: true });
    expect((await project(alpha.id, { title: "Mine" })).status).toBe(403); // agents don't rename
    expect((await project("carol", { title: "x".repeat(81) })).status).toBe(400);
    // The address still reaches it, and agents see the name beside it.
    const again = await send({ from: "carol", to: "#model-research", text: "still here" });
    expect(again.conversation.id).toBe(room.conversation.id);
    expect(titledLabel(again.conversation)).toBe('#model-research ("Model Research")');
    expect((await alpha.client.take("deliver")).message.text).toBe("start"); // its join context, before the name
    expect((await alpha.client.take("deliver")).conversation.title).toBe("Model Research");
    // Empty, or the address itself, gives the address back as the name.
    expect((await answeredConversation(await project("carol", { title: "" }))).title).toBeUndefined();
    expect((await answeredConversation(await project("carol", { title: "model-research" }))).title).toBeUndefined();
  });

  test("a checklist by markdown (the PUT from before ids): its creator publishes it with assignees; people tick; ids and ticks survive a republish", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const project = await send({ from: alpha.id, to: "@@alpha", text: "my page" });
    await send({ from: "carol", conversationId: project.conversation.id, text: "joining" });
    await send({ from: "uma", conversationId: project.conversation.id, text: "me too" });
    const route = `/api/conversations/${project.conversation.id}/checklist`;
    const get = async (as = "carol") => (await busFetch(bus, route, {}, as)).json() as Promise<Checklist>;
    /** The current version, as a writer that just read the list names it (none before the first PUT). */
    const current = async (): Promise<{ base?: number }> => {
      const res = await busFetch(bus, route, {}, "carol");
      return res.status === 404 ? {} : { base: ((await res.json()) as Checklist).version };
    };
    const put = async (text: string, from = alpha.id, assignees?: string[]) =>
      busFetch(bus, route, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from, text, ...(await current()), ...(assignees ? { assignees } : {}) }),
      }, from === "carol" || from === "uma" ? from : undefined); // people write with their session
    /** Ticks the item with `text` (by its id, on the version just read). */
    const tick = async (text: string, done: boolean, from = "carol") => {
      const list = await get();
      const id = list.items.find((item) => item.text === text)?.id ?? "i99";
      return postJson(bus, `${route}/tick`, { from, id, done, base: list.version });
    };

    expect((await busFetch(bus, route, {}, "carol")).status).toBe(404); // none yet
    expect((await put("## Money\n- [ ] Approve disk cleanup · #8264\n- [ ] Top up OpenRouter", alpha.id, ["@carol"])).status).toBe(200);
    expect(await get()).toMatchObject({ creator: "alpha", assignees: ["carol"], pinned: true, version: 1 });
    const ids = (await get()).items.map((item) => item.id);
    expect((await get()).items.map((item) => [item.heading, item.text, item.owner])).toEqual([
      ["Money", "Approve disk cleanup · #8264", "alpha"],
      ["Money", "Top up OpenRouter", "alpha"],
    ]);
    // A person who is a member ticks any item; the creator ticks its own.
    expect((await tick("Approve disk cleanup · #8264", true)).status).toBe(200);
    expect((await get()).ticks["Approve disk cleanup · #8264"]?.by).toBe("carol");
    expect((await tick("Top up OpenRouter", true, alpha.id)).status).toBe(200);
    expect((await tick("Top up OpenRouter", false, "uma")).status).toBe(200);
    expect((await tick("Not on the list", true)).status).toBe(409);
    // Only the owner replaces it: neither another member nor an outsider.
    expect((await put("- [ ] hijack", "carol")).status).toBe(403);
    const beta = await joinPath("/tmp/x/beta");
    expect((await put("- [ ] hijack", beta.id)).status).toBe(403);
    // The owner republishes without assignees: they stay. The ticked item keeps its tick; a dropped item loses its.
    await put("## Money\n- [ ] Approve disk cleanup · #8264\n- [ ] New ask");
    expect(await get()).toMatchObject({ assignees: ["carol"] });
    expect(Object.keys((await get()).ticks)).toEqual(["Approve disk cleanup · #8264"]);
    expect((await get()).items[0]?.id).toBe(ids[0]);
    await put("- [ ] New ask");
    expect((await get()).ticks).toEqual({});
    expect((await put("- [ ] x", alpha.id, ["nobody-here"])).status).toBe(400);
    // Unticking.
    await tick("New ask", true);
    await tick("New ask", false);
    expect((await get()).ticks).toEqual({});
    // A person who may not read the conversation does not see its list: a private project with carol in it.
    const hidden = await send({ from: alpha.id, to: "@@hidden", text: "x" });
    await send({ from: "carol", conversationId: hidden.conversation.id, text: "mine too" });
    await postJson(bus, `/api/conversations/${hidden.conversation.id}/project`, { from: "carol", visibility: "private" });
    await busFetch(bus, `/api/conversations/${hidden.conversation.id}/checklist`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: alpha.id, text: "- [ ] secret" }) });
    expect((await busFetch(bus, `/api/conversations/${hidden.conversation.id}/checklist`, {}, "uma")).status).toBe(404);
  });

  test("a conversation's shared files: newest first, without voice messages, only for those who may read it", async () => {
    await joinPath("/tmp/x/alpha");
    const upload = async (name: string, type: string): Promise<FileRef> => {
      const res = await busFetch(bus, `/api/files?from=carol&name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "Content-Type": type },
        body: new TextEncoder().encode(name),
      }, "carol");
      return ((await res.json()) as { file: FileRef }).file;
    };
    const first = await upload("plan.md", "text/markdown");
    const voice = await upload("voice-20261114-120000.webm", "audio/webm");
    const second = await upload("results.csv", "text/csv");
    const dm = await send({ from: "carol", to: "@alpha", text: "the plan", fileIds: [first.id] });
    await send({ from: "carol", conversationId: dm.conversation.id, text: "🎤 hi", fileIds: [voice.id] });
    const last = await send({ from: "carol", conversationId: dm.conversation.id, text: "and results", fileIds: [second.id] });

    const res = await getJson<SharedFilesResponse>(bus, `/api/conversations/${dm.conversation.id}/files`, "carol");
    expect(res.files.map((f) => [f.file.name, f.from, f.seq])).toEqual([
      ["results.csv", "carol", last.message.seq],
      ["plan.md", "carol", dm.message.seq],
    ]);
    // carol's DM with alpha is hers: uma does not see its files.
    expect((await busFetch(bus, `/api/conversations/${dm.conversation.id}/files`, {}, "uma")).status).toBe(404);
  });

  test("a person deletes a project for good, member or not; agents cannot; what was under it becomes a root", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const root = await send({ from: alpha.id, to: "@@stand-in", text: "made by alpha" });
    const kept = await send({ from: "carol", to: "@@kept", text: "stays" });
    const dm = await send({ from: "carol", to: "@alpha", text: "a dm" });
    const child = await send({ from: "carol", to: "@@under", text: "child" });
    await postJson(bus, `/api/conversations/${child.conversation.id}/parent`, { from: "carol", parent: "@@stand-in" });
    const del = (id: string, from: string) => postJson(bus, `/api/conversations/${id}/delete`, { from });

    expect((await del(root.conversation.id, alpha.id)).status).toBe(403); // agents cannot
    expect((await del(dm.conversation.id, "carol")).status).toBe(400); // only projects
    // Everyone left: uma (never a member) can still delete it.
    await postJson(bus, `/api/conversations/${root.conversation.id}/leave`, { from: alpha.id });
    const res = await del(root.conversation.id, "uma");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: root.conversation.id, messages: 1 });

    const after = (await state("carol")).conversations;
    expect(after.some((c) => c.id === root.conversation.id)).toBe(false);
    expect(after.find((c) => c.id === child.conversation.id)?.parentId).toBeUndefined();
    expect((await busFetch(bus, `/api/messages/${root.message.seq}`, {}, "carol")).status).toBe(404);
    expect((await del(child.conversation.id, "carol")).status).toBe(200);
    expect((await state("carol")).conversations.some((c) => c.id === kept.conversation.id)).toBe(true); // others untouched
  });

  test("live frames go only to viewers who may read the conversation", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const viewer = await connectViewer(); // carol
    await viewer.take("participants");
    await send({ from: "uma", to: "@alpha", text: "uma's own" });
    await send({ from: "carol", to: "@alpha", text: "carol's own" });
    expect((await viewer.take("message")).message.text).toBe("carol's own");
    expect(viewer.queued("message")).toBe(0);
    void alpha;
  });

  test("groups from before projects become DMs and group DMs at startup; silent ones are archived; old aliases still work", async () => {
    await bus.stop();
    rmSync(dataDir, { recursive: true, force: true });
    dataDir = mkdtempSync(path.join(tmpdir(), "mb-server-test-"));
    // A database as the bus wrote it before projects.
    const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
    raw.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('all', 'group')), addressed_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_message_at INTEGER NOT NULL, thread_key TEXT);
      CREATE TABLE conversation_members (conversation_id TEXT NOT NULL REFERENCES conversations(id), participant_id TEXT NOT NULL,
        PRIMARY KEY (conversation_id, participant_id));
      CREATE TABLE conversation_aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id), from_id TEXT NOT NULL, from_kind TEXT NOT NULL,
        text TEXT NOT NULL, files_json TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);
    const now = Date.now();
    raw.query("INSERT INTO conversations VALUES ('all', 'all', '[]', 1, 1, NULL)").run();
    raw.query("INSERT INTO conversations VALUES ('g_pair', 'group', '[\"alpha\",\"carol\"]', 1, ?1, 'alpha')").run(now);
    raw.query("INSERT INTO conversations VALUES ('g_trio', 'group', '[\"alpha\",\"beta\"]', 1, ?1, 'alpha,beta')").run(now);
    raw.query("INSERT INTO conversations VALUES ('g_stale', 'group', '[\"alpha\",\"beta\",\"gamma\"]', 1, 1, 'alpha,beta,gamma')").run();
    raw.query(`INSERT INTO conversation_members VALUES ('g_pair', 'alpha'), ('g_pair', 'carol'), ('g_trio', 'alpha'), ('g_trio', 'beta'),
      ('g_trio', 'uma'), ('g_stale', 'alpha'), ('g_stale', 'beta'), ('g_stale', 'gamma')`).run();
    raw.query("INSERT INTO conversation_aliases VALUES ('g_older', 'g_pair')").run();
    raw.query("INSERT INTO messages (id, conversation_id, from_id, from_kind, text, files_json, created_at) VALUES ('m1', 'g_pair', 'carol', 'human', 'old', '[]', 1)").run();
    // She oversees agents: the silent group is theirs (Can #40418).
    setRole(raw, "carol", "universal_reader", true);
    raw.close();

    bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
    const byId = new Map((await state("carol")).conversations.map((c: Conversation) => [c.id, c]));
    expect(byId.get("g_pair")).toMatchObject({ kind: "dm", members: ["alpha", "carol"] });
    expect(byId.get("g_stale")).toMatchObject({ kind: "group", archived: true });
    expect((await state("uma")).conversations.find((c: Conversation) => c.id === "g_trio")).toMatchObject({ kind: "group", members: ["alpha", "beta", "uma"] });
    const page = await getJson<MessagesResponse>(bus, "/api/conversations/g_older/messages", "carol");
    expect(page.messages.map((m) => m.text)).toEqual(["old"]);
    await joinPath("/tmp/x/alpha");
    expect((await send({ from: "carol", to: "@alpha", text: "new" })).conversation.id).toBe("g_pair");
  });

  test("unknown targets and self-only addresses are rejected", async () => {
    await joinPath("/tmp/x/alpha");
    const unknown = await post({ from: "carol", to: "@{alpha,nobody}", text: "hi" });
    expect(unknown.status).toBe(400);
    const error = await errorOf(unknown);
    expect(error).toContain("nobody");
    expect(error).toContain("alpha");
    expect(error).toContain("carol");

    expect((await post({ from: "alpha", to: "@alpha", text: "me" })).status).toBe(400);
    expect((await post({ from: "carol", to: "@all", conversationId: "all", text: "x" })).status).toBe(400);
    expect((await post({ from: "stranger", to: "@all", text: "x" })).status).toBe(400);
    expect((await post({ from: "carol", to: "@all", text: "  " })).status).toBe(400);
  });
});

describe("backlog", () => {
  test("messages for an offline agent are held and handed over, marked held, when it comes back", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    await joinPath("/tmp/x/beta");
    await send({ from: "alpha", to: "@carol", text: "taking part" }); // agents that never took part are forgotten on logoff

    const acked = await send({ from: "carol", to: "@all", text: "seen" });
    const seen = await alpha.client.take("deliver");
    expect(seen.message.id).toBe(acked.message.id);
    alpha.client.send({ type: "ack", seq: seen.message.seq });
    // Delivered but not acknowledged when the connection drops: it comes again on rejoin.
    const unacked = await send({ from: "uma", to: "@alpha", text: "not acked" });
    expect((await alpha.client.take("deliver")).message.id).toBe(unacked.message.id);
    await leave(alpha.client);

    // While it is offline, messages for it are accepted and held: a day unless the writer chose otherwise (Ümit #29450).
    const whileAway = await send({ from: "uma", to: "@all", text: "while away" });
    expect(whileAway.message.receipts.map((r) => r.to)).toEqual(["alpha", "beta"]);
    const dm = await send({ from: "beta", to: "@alpha", text: "dm while away" });
    expect(dm.message.receipts).toEqual([{ to: "alpha", deliveredAt: null, seenAt: null }]);
    expect(dm.message.expiresAt - dm.message.createdAt).toBe(24 * 3600_000);
    const hour = await send({ from: "beta", to: "@alpha", text: "an hour is enough", holdHours: 1 });
    expect(hour.message.expiresAt - hour.message.createdAt).toBe(3600_000);

    const back = await joinPath("/tmp/x/alpha");
    const handed: string[] = [];
    for (let i = 0; i < 4; i++) {
      const frame = await back.client.take("deliver");
      expect(frame.held).toBe(true);
      handed.push(frame.message.text);
    }
    expect(handed).toEqual(["not acked", "while away", "dm while away", "an hour is enough"]);
    const sentinel = await send({ from: "carol", to: "@all", text: "live again" });
    const live = await back.client.take("deliver");
    expect(live.message.id).toBe(sentinel.message.id);
    expect(live.held).toBeUndefined();
  });

  test("a held message expires: it is never handed over, its receipt says so, and the writer and viewers are told", async () => {
    // People who oversee agents read their DMs (Can #40418).
    setReader("carol", true);
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    await send({ from: "alpha", to: "@carol", text: "taking part" });
    await leave(alpha.client);
    const viewer = await connectViewer();
    const tooLong = await post({ from: "beta", to: "@alpha", text: "x", holdHours: 200 });
    expect(tooLong.status).toBe(400);
    // Held for 0.36 s only.
    const short = await send({ from: "beta", to: "@alpha", text: "brief", holdHours: 0.0001 });
    await Bun.sleep(500);
    const after = await getJson<{ message: Message }>(bus, `/api/messages/${short.message.seq}`);
    expect(after.message.receipts).toEqual([{ to: "alpha", deliveredAt: null, seenAt: null, expired: true }]);
    // The bus looks for expired messages every few seconds and tells the writer's agent and the website.
    expect(await beta.client.take("expired")).toEqual({ type: "expired", seq: short.message.seq, conversationId: short.conversation.id, to: "alpha" });
    expect((await viewer.take("expired")).seq).toBe(short.message.seq);
    const back = await joinPath("/tmp/x/alpha");
    const sentinel = await send({ from: "carol", to: "@alpha", text: "fresh" });
    expect((await back.client.take("deliver")).message.id).toBe(sentinel.message.id);
  }, 15_000); // the bus checks for expired messages every 5 s (EXPIRY_CHECK_MS): longer than Bun's 5 s default

  test("messages saved before holding keep their hour: the one-day default is not applied backwards (Codex #29453)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    await send({ from: "alpha", to: "@carol", text: "taking part" });
    await leave(alpha.client);
    const stale = await send({ from: "carol", to: "@alpha", text: "written two hours ago" });
    const recent = await send({ from: "carol", to: "@alpha", text: "written half an hour ago" });
    await bus.stop();
    // As a Hub from before holding stored them: no expires_at.
    const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
    const age = raw.query("UPDATE messages SET expires_at = NULL, created_at = ?2 WHERE seq = ?1");
    age.run(stale.message.seq, Date.now() - 2 * 3600_000);
    age.run(recent.message.seq, Date.now() - 30 * 60_000);
    raw.close();
    bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
    const back = await joinPath("/tmp/x/alpha");
    const first = await back.client.take("deliver");
    expect(first.message.text).toBe("written half an hour ago");
    expect(first.held).toBe(true);
    const sentinel = await send({ from: "carol", to: "@alpha", text: "fresh" });
    expect((await back.client.take("deliver")).message.id).toBe(sentinel.message.id);
  });

  test("a brand-new agent gets no history", async () => {
    await joinPath("/tmp/x/beta");
    await send({ from: "carol", to: "@all", text: "before you came" });
    const fresh = await joinPath("/tmp/x/fresh");
    const sentinel = await send({ from: "carol", to: "@all", text: "welcome" });
    expect((await fresh.client.take("deliver")).message.id).toBe(sentinel.message.id);
  });

  test("a long absence is handed over whole, oldest first, past one page (personal-assistant #22194)", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    await send({ from: "alpha", to: "@carol", text: "taking part" });
    await leave(alpha.client);
    const sent: string[] = [];
    for (let i = 0; i < 130; i++) sent.push((await send({ from: "carol", to: "@alpha", text: `held ${i}` })).message.text);
    const back = await joinPath("/tmp/x/alpha");
    const handed: string[] = [];
    for (let i = 0; i < sent.length; i++) handed.push((await back.client.take("deliver")).message.text);
    expect(handed).toEqual(sent);
  }, 20_000);
});

describe("http", () => {
  test("Threads on or off is kept for the person, so every browser of theirs gets it (Ümit #28999)", async () => {
    const threadsOf = async (who: string) => (await getJson<StateResponse>(bus, "/api/state", who)).participants.find((p) => p.id === who)?.settings.threads;
    expect(await threadsOf("carol")).toBeUndefined();
    expect((await setSetting("carol", "threads", true)).status).toBe(200);
    expect(await threadsOf("carol")).toBe(true);
    expect(await threadsOf("uma")).toBeUndefined();
    expect((await setSetting("carol", "threads", "yes")).status).toBe(400);
    expect((await setSetting("carol", "threads", false)).status).toBe(200);
    expect(await threadsOf("carol")).toBe(false);
  });

  test("files round-trip and are attached to delivered messages", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const bytes = new Uint8Array(300_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) % 256;
    const upload = await busFetch(bus, `/api/files?from=carol&name=${encodeURIComponent("report ü.bin")}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-test" },
      body: bytes,
    }, "carol");
    expect(upload.status).toBe(200);
    const { file } = (await upload.json()) as { file: FileRef };
    expect(file.size).toBe(bytes.length);
    expect(file.sha256).toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    expect(file.mimeType).toBe("application/x-test");
    expect(file.name).toBe("report ü.bin");

    // Not attached anywhere yet: its uploader has it, an agent machine does not (Can #29469).
    expect((await busFetch(bus, `/api/files/${file.id}`)).status).toBe(404);
    const download = await busFetch(bus, `/api/files/${file.id}`, {}, "carol");
    expect(download.headers.get("content-type")).toBe("application/x-test");
    expect(download.headers.get("content-disposition")).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent("report ü.bin")}`
    );
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);

    const sent = await send({ from: "carol", to: "@alpha", text: "", fileIds: [file.id] });
    expect(sent.message.files).toEqual([file]);
    const frame = await alpha.client.take("deliver");
    expect(frame.message.files).toEqual([file]);
    // Attached in alpha's DM: alpha's machine gets it now.
    expect(new Uint8Array(await (await busFetch(bus, `/api/files/${file.id}`)).arrayBuffer())).toEqual(bytes);

    expect((await post({ from: "carol", to: "@alpha", text: "x", fileIds: ["f_missing"] })).status).toBe(400);
    expect((await busFetch(bus, "/api/files/f_missing")).status).toBe(404);
  });

  test("viewers get participants and message frames", async () => {
    const viewer = await connectViewer();
    const initial = await viewer.take("participants");
    // The built-in @system is always listed, online (30d8704).
    expect(initial.participants.map((p) => p.id)).toEqual(["system", "carol", "uma"]);

    const alpha = await joinPath("/tmp/x/alpha");
    const joined = await viewer.take("participants");
    expect(joined.participants[0]).toMatchObject({ id: "alpha", online: true, connections: 1 });

    const { message } = await send({ from: "carol", to: "@all", text: "for the website" });
    const frame = await viewer.take("message");
    expect(frame.message.id).toBe(message.id);
    expect(frame.conversation.id).toBe("all");

    await send({ from: "alpha", to: "@carol", text: "taking part" });
    await leave(alpha.client);
    const left = await viewer.take("participants");
    expect(left.participants.find((p) => p.id === "alpha")).toMatchObject({ online: false, connections: 0 });
  });

  test("an agent that reconnects once is online again, without a connection error", async () => {
    const first = await joinPath("/tmp/x/alpha");
    await send({ from: "alpha", to: "@carol", text: "taking part" }); // kept when it logs off
    await leave(first.client);
    const participant = async () => (await state()).participants.find((p) => p.id === "alpha");
    // One reconnect is normal.
    const again = await joinPath("/tmp/x/alpha");
    expect(await participant()).toMatchObject({ online: true, connections: 1 });
    expect((await participant())?.connectionError).toBeUndefined();
    await leave(again.client);
  });

  test("state, paging and health", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const sent: Message[] = [];
    for (let i = 0; i < 5; i++) sent.push((await send({ from: "carol", to: "@all", text: `m${i}` })).message);
    const group = await send({ from: "uma", to: "@alpha", text: "dm" });
    await alpha.client.take("deliver");

    const snapshot = await state("uma");
    expect(snapshot.humans).toEqual(["carol", "uma"]);
    expect(snapshot.participants[0]?.id).toBe("alpha");
    expect(snapshot.conversations.map((c: Conversation) => c.id)).toEqual(["all", group.conversation.id]);
    // uma's DM with alpha is hers and alpha's: carol does not see it. The agent token does (alpha is one of its
    // agents): clients from before projects read without saying which agent they are.
    expect((await state("carol")).conversations.map((c: Conversation) => c.id)).toEqual(["all"]);
    expect((await state()).conversations.map((c: Conversation) => c.id)).toEqual(["all", group.conversation.id]);
    // Another machine's token, approved, with none of its agents in it: does not see it.
    bus.approveAgentToken("another-machine-token-0123456789abcdef");
    const other = await busFetch(bus, "/api/state", { headers: { "X-Agent-Token": "another-machine-token-0123456789abcdef" } });
    const otherState: StateResponse = await other.json();
    expect(otherState.conversations.map((c: Conversation) => c.id)).toEqual(["all"]);

    const page = await getJson<MessagesResponse>(bus, `/api/conversations/all/messages?beforeSeq=${sent[4]?.seq}&limit=2`);
    expect(page.messages.map((m) => m.text)).toEqual(["m2", "m3"]);
    expect((await busFetch(bus, "/api/conversations/g_nope/messages")).status).toBe(404);

    const health = await fetch(`${bus.url}/api/health`);
    expect(health.headers.get("access-control-allow-origin")).toBe("*");
    expect(await health.json()).toMatchObject({ ok: true, version: "2.0.0" });
  });
});

describe("delivery receipts", () => {
  /** A message with its receipts, read by `as` (a person in its conversation; carol by default). */
  const getMessage = async (seq: number, waitMs = 0, as = "carol") =>
    (await getJson<{ message: Message }>(bus, `/api/messages/${seq}?waitMs=${waitMs}`, as)).message;

  test("each recipient's ack marks only that message delivered; viewers and the writer agent get receipt frames", async () => {
    const viewer = await connectViewer();
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");

    const { message } = await send({ from: "alpha", to: "@{beta,carol}", text: "first" });
    expect(message.receipts).toEqual([{ to: "beta", deliveredAt: null, seenAt: null }]);
    const second = (await send({ from: "alpha", to: "@{beta,carol}", text: "second" })).message;
    expect((await beta.client.take("deliver")).message.seq).toBe(message.seq);
    expect((await beta.client.take("deliver")).message.seq).toBe(second.seq);

    // Acking the second message does not mark the first one.
    beta.client.send({ type: "ack", seq: second.seq });
    const toWriter = await alpha.client.take("receipt");
    expect(toWriter).toMatchObject({ seq: second.seq, to: "beta", conversationId: message.conversationId, seenAt: null });
    expect(await viewer.take("receipt")).toMatchObject({ seq: second.seq, to: "beta" });
    expect((await getMessage(message.seq)).receipts[0]?.deliveredAt).toBeNull();
    expect((await getMessage(second.seq)).receipts[0]?.deliveredAt).toBeNumber();

    // The unacked first message comes back on rejoin although a later seq was acked.
    await leave(beta.client);
    const betaAgain = await joinPath("/tmp/x/beta");
    expect((await betaAgain.client.take("deliver")).message.seq).toBe(message.seq);
  });

  test("seen marks the receipt seen (and delivered); repeats change nothing", async () => {
    const viewer = await connectViewer();
    const beta = await joinPath("/tmp/x/beta");
    const { message } = await send({ from: "carol", to: "@beta", text: "look at this" });
    await beta.client.take("deliver");

    beta.client.send({ type: "ack", seq: message.seq });
    const delivered = await viewer.take("receipt");
    expect(delivered).toMatchObject({ seq: message.seq, to: "beta", seenAt: null });

    beta.client.send({ type: "seen", seq: message.seq });
    const seen = await viewer.take("receipt");
    expect(seen.seenAt).toBeNumber();
    expect(seen.deliveredAt).toBe(delivered.deliveredAt);

    // A seen without a prior ack also counts as delivered; a repeated seen sends no frame.
    const { message: second } = await send({ from: "carol", to: "@beta", text: "and this" });
    await beta.client.take("deliver");
    beta.client.send({ type: "seen", seq: second.seq });
    beta.client.send({ type: "seen", seq: second.seq });
    const onlyOnce = await viewer.take("receipt");
    expect(onlyOnce.seq).toBe(second.seq);
    expect(onlyOnce.deliveredAt).toBe(onlyOnce.seenAt!);
    const { message: third } = await send({ from: "carol", to: "@beta", text: "third" });
    await beta.client.take("deliver");
    beta.client.send({ type: "ack", seq: third.seq });
    expect((await viewer.take("receipt")).seq).toBe(third.seq); // the repeated seen produced nothing in between
  });

  test("@all receipts list every agent but the writer, offline ones too; waitMs returns once all are delivered", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const gone = await joinPath("/tmp/x/gone");
    await send({ from: "gone", to: "@carol", text: "taking part" });
    await leave(gone.client);

    const { message } = await send({ from: "carol", to: "@all", text: "hello all" });
    expect(message.receipts.map((r) => r.to)).toEqual(["alpha", "beta", "gone"]);
    alpha.client.send({ type: "ack", seq: (await alpha.client.take("deliver")).message.seq });

    // Not everyone has it yet: the wait times out and reports beta and the offline gone pending.
    const partial = await getMessage(message.seq, 50);
    expect(partial.receipts.map((r) => [r.to, r.deliveredAt !== null])).toEqual([["alpha", true], ["beta", false], ["gone", false]]);

    const waiting = getMessage(message.seq, 10_000);
    beta.client.send({ type: "ack", seq: (await beta.client.take("deliver")).message.seq });
    const back = await joinPath("/tmp/x/gone");
    back.client.send({ type: "ack", seq: (await back.client.take("deliver")).message.seq });
    expect((await waiting).receipts.every((r) => r.deliveredAt !== null)).toBe(true);

    expect((await busFetch(bus, "/api/messages/999")).status).toBe(404);
  });

  test("conversation pages carry receipts", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const { message } = await send({ from: "uma", to: "@alpha", text: "dm" });
    alpha.client.send({ type: "ack", seq: (await alpha.client.take("deliver")).message.seq });
    await getMessage(message.seq, 10_000);
    const page = await getJson<MessagesResponse>(bus, `/api/conversations/${message.conversationId}/messages`, "uma");
    expect(page.messages[0]?.receipts[0]).toMatchObject({ to: "alpha" });
    expect(page.messages[0]?.receipts[0]?.deliveredAt).toBeNumber();
  });
});

describe("agents that never took part", () => {
  test("are forgotten when their last connection logs off; agents that wrote or are in a group stay", async () => {
    const scratch = await joinPath("/tmp/x/scratch");
    const twice = await joinPath("/tmp/x/twice");
    const twiceAgain = await joinPath("/tmp/x/twice");
    const writer = await joinPath("/tmp/x/writer");
    const addressed = await joinPath("/tmp/x/addressed");

    const all = await send({ from: "carol", to: "@all", text: "hello" });
    expect(all.message.receipts.map((r) => r.to)).toEqual(["addressed", "scratch", "twice", "writer"]);
    await send({ from: "writer", to: "@carol", text: "I wrote" });
    await send({ from: "uma", to: "@addressed", text: "you are in a group now" });

    const ids = joinedAgentIds;
    await leave(scratch.client);
    await leave(twice.client);
    await leave(writer.client);
    await leave(addressed.client);
    // twice still has a connection; scratch is gone, with its receipt.
    expect(await ids()).toEqual(["twice", "addressed", "writer"]);
    const after = await getJson<{ message: Message }>(bus, `/api/messages/${all.message.seq}`);
    expect(after.message.receipts.map((r) => r.to)).toEqual(["addressed", "twice", "writer"]);

    await leave(twiceAgain.client);
    expect(await ids()).toEqual(["addressed", "writer"]);
    const unknown = await post({ from: "carol", to: "@scratch", text: "still there?" });
    expect(unknown.status).toBe(400);

    // A returning folder simply joins again under the same id.
    expect((await joinPath("/tmp/x/scratch")).id).toBe("scratch");
  });

  test("are swept at server start (nobody is connected then)", async () => {
    const idle = await joinPath("/tmp/x/idle");
    const active = await joinPath("/tmp/x/active");
    await send({ from: "active", to: "@carol", text: "hi" });
    // Stop without a clean logoff for idle: the server stops with both connected.
    clients.splice(clients.indexOf(idle.client), 1);
    clients.splice(clients.indexOf(active.client), 1);
    await bus.stop();
    bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
    expect(await joinedAgentIds()).toEqual(["active"]);
  });
});

describe("agent tokens", () => {
  test("an id belongs to the first approved token that joins as it: another approved token cannot join or write as it", async () => {
    bus.approveAgentToken("token-a");
    bus.approveAgentToken("token-b");
    const owner = await joinAgent({ host: "h1", harness: "omp", path: "/tmp/x/alpha", token: "token-a" });
    expect(owner.id).toBe("alpha");

    // Same folder, another token: refused (4401), with how to free the id.
    const thief = await Client.connect(agentSocketUrl(bus, { host: "h1", harness: "omp", path: "/tmp/x/alpha", token: "token-b" }));
    expect((await thief.take("error")).error).toContain("agent-hub reset-agent alpha");
    await thief.closedPromise;
    // No token at all: refused whatever the id.
    const anonymous = await Client.connect(wsUrl(`/ws/agent?${new URLSearchParams({ host: "h1", harness: "omp", path: "/tmp/x/other" })}`));
    expect((await anonymous.take("error")).error).toContain("sends no agent token");
    await anonymous.closedPromise;

    // HTTP writes as a bound agent need its token.
    const write = (headers: Record<string, string>) =>
      fetch(`${bus.url}/api/messages`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ from: "alpha", to: "@carol", text: "hi" }) });
    expect((await write({})).status).toBe(401);
    expect((await write({ "X-Agent-Token": "token-b" })).status).toBe(401);
    expect((await write(identity(bus, "carol"))).status).toBe(403);
    expect((await write({ "X-Agent-Token": "token-a" })).status).toBe(200);

    // Nobody writes as the bus's own @resources (403 once it exists; unknown before its first notice).
    expect([400, 403]).toContain((await post({ from: "resources", to: "@carol", text: "your GPU is mine" })).status);
  });
});

describe("agents offline for a long time", () => {
  test("are never forgotten (Codex #26198): 16 days unseen, an agent is kept, retired, with its messages; back as it was", async () => {
    const viewer = await connectViewer();
    const old = await joinPath("/tmp/x/old");
    expect((await postJson(bus, "/api/participants/old/display-name", { from: "carol", value: "Old timer" })).status).toBe(200);
    const wrote = await send({ from: "old", to: "@carol", text: "my last words" });
    const room = await send({ from: "carol", to: "@@ops", text: "@old welcome", addMentioned: true });
    expect((await old.client.take("deliver")).message.seq).toBe(room.message.seq);
    old.client.send({ type: "ack", seq: room.message.seq });
    expect(await viewer.take("receipt")).toMatchObject({ seq: room.message.seq, to: "old" });
    await leave(viewer);
    await leave(old.client);
    // Held for it (a week) while it is merely offline.
    const held = await send({ from: "carol", conversationId: wrote.conversation.id, text: "for when you are back", holdHours: 168 });
    await bus.stop();
    const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
    raw.query("UPDATE participants SET last_seen_at = ?2 WHERE id = ?1").run("old", Date.now() - 16 * 24 * 3600_000);
    raw.close();

    // After a restart (where a Hub before Codex #26198 forgot it): still there, retired, with its settings, messages
    // and receipts.
    bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
    expect(await joinedAgentIds()).toEqual(["old"]);
    expect((await state("carol")).participants.find((p) => p.id === "old")).toMatchObject({ retired: true, settings: { displayName: "Old timer" } });
    const message = async (seq: number): Promise<Message> => (await getJson<{ message: Message }>(bus, `/api/messages/${seq}`, "carol")).message;
    expect((await message(wrote.message.seq)).text).toBe("my last words");
    expect((await message(room.message.seq)).receipts).toEqual([{ to: "old", deliveredAt: expect.any(Number), seenAt: null }]);
    expect((await message(held.message.seq)).receipts.map((r) => r.to)).toEqual(["old"]);
    // Nothing is held for it while it is away; its DM is still open to write in.
    const away = await send({ from: "carol", conversationId: room.conversation.id, text: "while you were away" });
    expect(away.message.receipts).toEqual([]);
    expect((await send({ from: "carol", conversationId: wrote.conversation.id, text: "still there?" })).message.receipts).toEqual([]);

    // Back with the same id, room and settings; the first thing it gets is written after it came back.
    const back = await joinPath("/tmp/x/old");
    expect(back.id).toBe("old");
    const after = await state("carol");
    const participant = after.participants.find((p) => p.id === "old");
    expect(participant?.retired).toBeUndefined();
    expect(participant?.settings.displayName).toBe("Old timer");
    expect(after.conversations.find((c) => c.id === room.conversation.id)?.members).toContain("old");
    const welcome = await send({ from: "carol", conversationId: room.conversation.id, text: "welcome back" });
    expect(welcome.message.receipts.map((r) => r.to)).toEqual(["old"]);
    expect((await back.client.take("deliver")).message.seq).toBe(welcome.message.seq);
  });

  test("a DM with an agent a Hub before Codex #26198 forgot (no record left) refuses: nothing can be held for it", async () => {
    const gone = await joinPath("/tmp/x/gone");
    const wrote = await send({ from: "gone", to: "@carol", text: "my last words" });
    await leave(gone.client);
    await bus.stop();
    const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
    raw.query("DELETE FROM participants WHERE id = 'gone'").run();
    raw.close();

    bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
    const reply = await post({ from: "carol", conversationId: wrote.conversation.id, text: "hello?" });
    expect(reply.status).toBe(409);
    expect(await errorOf(reply)).toBe("@gone is no longer on the bus. Nothing was sent.");
  });
});

describe("reply quotes", () => {
  test("a replyToSeq message carries a quote of the original, in pages, deliveries and after restart", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const long = "x".repeat(400);
    const original = (await send({ from: "carol", to: "@alpha", text: `please check run 7 ${long}` })).message;
    await alpha.client.take("deliver");

    const reply = await send({ from: "alpha", replyToSeq: original.seq, text: "run 7 is fine" });
    expect(reply.message.quote?.seq).toBe(original.seq);
    expect(reply.message.quote?.from).toBe("carol");
    expect(reply.message.quote?.text.length).toBe(280);
    expect(reply.message.quote?.text.endsWith("…")).toBe(true);
    expect(reply.message.quote?.files).toBe(0);

    // Agents receive the quote with the delivery.
    const human = await send({ from: "carol", replyToSeq: reply.message.seq, text: "thanks" });
    const delivered = await alpha.client.take("deliver");
    expect(delivered.message.seq).toBe(human.message.seq);
    expect(delivered.message.quote).toEqual({ seq: reply.message.seq, from: "alpha", text: "run 7 is fine", files: 0 });

    // Ordinary messages have no quote; pages carry quotes.
    const plain = await send({ from: "carol", to: "@alpha", text: "no quote" });
    expect(plain.message.quote).toBeUndefined();
    const page = await getJson<MessagesResponse>(bus, `/api/conversations/${original.conversationId}/messages`, "carol");
    expect(page.messages.map((m) => m.quote?.seq ?? null)).toEqual([null, original.seq, reply.message.seq, null]);

    // The quote survives a restart (it is stored as the replied-to number and resolved on read).
    clients.splice(clients.indexOf(alpha.client), 1);
    await bus.stop();
    bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
    const after = await getJson<{ message: Message }>(bus, `/api/messages/${human.message.seq}`, "carol");
    expect(after.message.quote?.seq).toBe(reply.message.seq);
  });
});

describe("checklists with items (Ümit #12364, codex-ui #12379)", () => {
  /** A room with agents alpha and beta and people carol and uma in it; its checklist's routes. */
  async function room() {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const project = await send({ from: alpha.id, to: "@@launch", text: "launch prep" });
    const id = project.conversation.id;
    for (const from of [beta.id, "carol", "uma"]) await send({ from, conversationId: id, text: "here" });
    const instruction = await send({ from: "carol", conversationId: id, text: "Prepare the launch: notes, deploy" });
    const route = `/api/conversations/${id}/checklist`;
    const edit = (from: string, base: number, ops: unknown[]) => postJson(bus, `${route}/edit`, { from, base, ops });
    /** Ticks need the version they were read at (codex-ui #12403); `base` undefined leaves it out. */
    const tick = (from: string, item: string, done: boolean, base: number | undefined) =>
      postJson(bus, `${route}/tick`, { from, id: item, done, ...(base === undefined ? {} : { base }) });
    const pin = (from: string, pinned: boolean) => postJson(bus, `${route}/pin`, { from, pinned });
    const get = async (): Promise<Checklist> => (await busFetch(bus, route, {}, "carol")).json() as Promise<Checklist>;
    const version = async (): Promise<number> => (await get()).version;
    /** The markdown PUT as `from` (people with their session); `base` undefined leaves it out. */
    const put = (from: string, text: string, base: number | undefined) =>
      busFetch(bus, route, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from, text, ...(base === undefined ? {} : { base }) }),
      }, from === "carol" || from === "uma" ? from : undefined);
    return { alpha: alpha.id, beta: beta.id, id, seq: instruction.message.seq, route, edit, tick, pin, get, version, put };
  }

  test("two agents adding on the same version: one gets 409 with the list, rereads and reapplies; both items are there", async () => {
    const { alpha, beta, seq, edit, get } = await room();
    const heading = `#${seq} Launch prep`;
    const created = await edit(alpha, 0, [{ op: "add", heading, text: "Write release notes", source: seq }]);
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ version: 1, pinned: true, creator: alpha, items: [{ id: "i1", heading, text: "Write release notes", owner: alpha, source: seq }] });
    expect((await edit(beta, 0, [{ op: "add", text: "late creator" }])).status).toBe(409); // it exists now

    const [a, b] = await Promise.all([
      edit(alpha, 1, [{ op: "add", heading, text: "Tag the release", source: seq }]),
      edit(beta, 1, [{ op: "add", heading, text: "Deploy to staging", source: seq }]),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const [loser, lost] = a.status === 409 ? [alpha, a] : [beta, b];
    const conflict = (await lost.json()) as { error: string; checklist: Checklist };
    expect(conflict.error).toContain("changed meanwhile");
    expect(conflict.checklist.version).toBe(2);
    // The loser reapplies its own change on the version it got back.
    const text = loser === alpha ? "Tag the release" : "Deploy to staging";
    expect((await edit(loser, conflict.checklist.version, [{ op: "add", heading, text, source: seq }])).status).toBe(200);
    const list = await get();
    expect(list.version).toBe(3);
    expect(list.items.map((item) => item.text).sort()).toEqual(["Deploy to staging", "Tag the release", "Write release notes"]);
    expect(new Set(list.items.map((item) => item.id)).size).toBe(3);
    expect(list.text).toStartWith(`## ${heading}\n- [ ] Write release notes`);
  });

  test("a stale agent edit racing with a person's tick: the edit 409s, the tick survives the reapplied edit", async () => {
    const { alpha, edit, tick, get } = await room();
    await edit(alpha, 0, [{ op: "add", text: "Write release notes" }]);
    const read = await get(); // alpha reads version 1
    expect((await tick("carol", "i1", true, read.version)).status).toBe(200); // carol ticks meanwhile: version 2
    const stale = await edit(alpha, read.version, [{ op: "update", id: "i1", text: "Write the release notes" }]);
    expect(stale.status).toBe(409);
    const conflict = (await stale.json()) as { checklist: Checklist };
    expect(conflict.checklist.items[0]?.done?.by).toBe("carol");
    expect((await edit(alpha, conflict.checklist.version, [{ op: "update", id: "i1", text: "Write the release notes" }])).status).toBe(200);
    expect((await get()).items).toEqual([expect.objectContaining({ id: "i1", text: "Write the release notes", done: expect.objectContaining({ by: "carol" }) })]);
    // A tick on a version that moved on 409s too.
    expect((await tick("carol", "i1", false, 1)).status).toBe(409);
  });

  test("rewording or moving an item keeps its id and done state; blocked is set and cleared", async () => {
    const { alpha, edit, tick, get } = await room();
    await edit(alpha, 0, [{ op: "add", heading: "A", text: "first" }, { op: "add", heading: "B", text: "second" }]);
    expect((await tick(alpha, "i1", true, 1)).status).toBe(200);
    let list = await get();
    const res = await edit(alpha, list.version, [
      { op: "update", id: "i1", text: "first, reworded", heading: "B" },
      { op: "update", id: "i2", blocked: "needs the deploy token" },
    ]);
    expect(res.status).toBe(200);
    list = await get();
    expect(list.items.map((item) => [item.id, item.heading, item.text, item.blocked, item.done?.by])).toEqual([
      ["i2", "B", "second", "needs the deploy token", undefined],
      ["i1", "B", "first, reworded", undefined, alpha],
    ]);
    await edit(alpha, list.version, [{ op: "update", id: "i2", blocked: "" }, { op: "remove", id: "i1" }]);
    list = await get();
    expect(list.items).toEqual([{ id: "i2", heading: "B", text: "second", owner: alpha }]);
    // Ids are never reused.
    await edit(alpha, list.version, [{ op: "add", text: "third" }]);
    expect((await get()).items.map((item) => item.id)).toEqual(["i3", "i2"]);
    // Bad operations change nothing: all or none.
    const before = (await get()).version;
    expect((await edit(alpha, before, [{ op: "add", text: "fourth" }, { op: "update", id: "i99", text: "x" }])).status).toBe(400);
    expect((await edit(alpha, before, [{ op: "add", text: "two\nlines" }])).status).toBe(400);
    expect((await get()).version).toBe(before);
  });

  test("an agent changes and ticks only its own items and never unticks a person's tick; people tick and change any", async () => {
    const { alpha, beta, edit, tick, get, version: now } = await room();
    await edit(alpha, 0, [{ op: "add", text: "alpha's step" }]);
    await edit(beta, 1, [{ op: "add", text: "beta's step" }]);
    let version = await now();
    // beta may not touch alpha's item: update, remove, tick.
    const denied = await edit(beta, version, [{ op: "update", id: "i1", text: "mine now" }]);
    expect(denied.status).toBe(403);
    expect(await errorOf(denied)).toContain(`@${alpha}`);
    expect((await edit(beta, version, [{ op: "remove", id: "i1" }])).status).toBe(403);
    expect((await tick(beta, "i1", true, version)).status).toBe(403);
    // A person who is a member ticks any item; the owning agent may not untick it.
    expect((await tick("carol", "i1", true, version)).status).toBe(200);
    const untick = await tick(alpha, "i1", false, await now());
    expect(untick.status).toBe(403);
    expect(await errorOf(untick)).toContain("only people untick it");
    // Ticking it again keeps the person's tick.
    expect((await tick(alpha, "i1", true, await now())).status).toBe(200);
    expect((await get()).items[0]?.done?.by).toBe("carol");
    // An agent ticks and unticks its own.
    expect((await tick(beta, "i2", true, await now())).status).toBe(200);
    expect((await tick(beta, "i2", false, await now())).status).toBe(200);
    expect((await get()).items[1]?.done).toBeUndefined();
    // People change and remove any item; they untick any tick.
    version = await now();
    expect((await edit("uma", version, [{ op: "update", id: "i2", text: "beta's step, as uma says" }])).status).toBe(200);
    expect((await tick("uma", "i1", false, await now())).status).toBe(200);
    // Agents outside the conversation do nothing.
    const gamma = await joinPath("/tmp/x/gamma");
    expect((await edit(gamma.id, (await get()).version, [{ op: "add", text: "intruder" }])).status).toBe(403);
    expect((await tick(gamma.id, "i2", true, await now())).status).toBe(403);
  });

  test("pinned on creation; only people unpin and pin; an agent's edit leaves an unpinned list unpinned", async () => {
    const { alpha, edit, pin, get, put } = await room();
    await edit(alpha, 0, [{ op: "add", text: "step" }]);
    expect((await get()).pinned).toBe(true);
    expect((await pin(alpha, false)).status).toBe(403);
    const unpinned = await pin("carol", false);
    expect(await unpinned.json()).toMatchObject({ pinned: false, version: 2 });
    expect((await edit(alpha, 2, [{ op: "add", text: "another step" }])).status).toBe(200);
    expect((await put(alpha, "- [ ] step\n- [ ] another step\n- [x] done", 3)).status).toBe(200);
    expect(await get()).toMatchObject({ pinned: false, version: 4 });
    // Done for all items does not unpin either; a person pins it again.
    expect((await pin("uma", true)).status).toBe(200);
    expect(await get()).toMatchObject({ pinned: true, version: 5 });
  });

  test("the markdown PUT keeps other agents' items and the ids of matching lines; only its creator uses it", async () => {
    const { alpha, beta, edit, get, put } = await room();
    expect((await put(alpha, "## Today\n- [ ] one\n- [ ] two", undefined)).status).toBe(200); // the first PUT makes it
    await edit(beta, 1, [{ op: "add", heading: "Today", text: "beta's" }]);
    expect((await put(alpha, "## Today\n- [ ] two\n- [ ] three", 2)).status).toBe(200);
    const list = await get();
    expect(list.items.map((item) => [item.id, item.text, item.owner])).toEqual([
      ["i2", "two", alpha],
      ["i4", "three", alpha],
      ["i3", "beta's", beta],
    ]);
    expect(list.text).toBe("## Today\n- [ ] two\n- [ ] three\n- [ ] beta's");
    // Only its creator replaces it, on the current version.
    expect((await put(beta, "- [ ] x", list.version)).status).toBe(403);
    expect((await put(alpha, "- [ ] x", 1)).status).toBe(409);
  });

  /** Stops the bus, stores `text` as a checklist of `id` the way the bus did before items, and starts it again. */
  async function storedAsMarkdown(id: string, owner: string, text: string, ticks: Record<string, { by: string; at: number }>): Promise<void> {
    await bus.stop();
    // The table as it was before items: no items, version, pinned, next_id, title or intro columns.
    const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
    raw.exec("DROP TABLE checklists");
    raw.exec(`CREATE TABLE checklists (conversation_id TEXT PRIMARY KEY, text TEXT NOT NULL, ticks_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL, owner TEXT, assignees_json TEXT)`);
    raw.query("INSERT INTO checklists VALUES (?1, ?2, ?3, 2000, ?4, ?4, '[\"carol\"]')").run(id, text, JSON.stringify(ticks), owner);
    raw.close();
    bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
  }

  test("a checklist stored as markdown migrates at startup: ids, ticks by text, [x], headings, pinned, owned by its owner", async () => {
    const { alpha, id, get } = await room();
    const ticks = { "Approve disk cleanup · #8264": { by: "carol", at: 1000 } };
    await storedAsMarkdown(id, alpha, "## Money\n- [ ] Approve disk cleanup · #8264\nA note\n- [x] Top up OpenRouter\n\n## Later\n- [ ] Rotate keys", ticks);
    const list = await get();
    expect(list).toMatchObject({ version: 1, pinned: true, creator: alpha, assignees: ["carol"] });
    expect(list.items).toEqual([
      { id: "i1", heading: "Money", text: "Approve disk cleanup · #8264", owner: alpha, detail: "A note", done: { by: "carol", at: 1000 } },
      { id: "i2", heading: "Money", text: "Top up OpenRouter", owner: alpha, done: { by: alpha, at: 2000 } },
      { id: "i3", heading: "Later", text: "Rotate keys", owner: alpha },
    ]);
    // New items continue the ids.
    expect((await postJson(bus, `/api/conversations/${id}/checklist/edit`, { from: "carol", base: 1, ops: [{ op: "add", text: "new" }] })).status).toBe(200);
    expect((await get()).items[0]).toMatchObject({ id: "i4", text: "new", owner: "carol" });
  });

  test("no text is lost: a title, an intro and the lines under items survive the migration, the derived markdown and a PUT", async () => {
    const { alpha, id, get, put: putAs } = await room();
    // The two shapes of the live bus's lists: an intro under the `# Title`; indented and plain lines under an item.
    const original = [
      "# Hilde Hub launch",
      "Target: 1–2 working days … No public publication authorised by this list.",
      "_Updated 2026-11-18 16:30 by Ali … Ali archives it and tells whoever asked._",
      "",
      "## Review",
      "- [x] Website review",
      "  UI review closed by codex-ui at agent-hub 20aa64d (17 Nov), …",
      "  and the phone pass after it.",
      "- [ ] Docs pass",
      "A plain line under an item",
      "Another plain line",
      "",
      "## Publish",
      "- [ ] Tag the release",
    ].join("\n");
    await storedAsMarkdown(id, alpha, original, {});
    const list = await get();
    expect(list.title).toBe("Hilde Hub launch");
    expect(list.intro).toBe("Target: 1–2 working days … No public publication authorised by this list.\n_Updated 2026-11-18 16:30 by Ali … Ali archives it and tells whoever asked._");
    expect(list.items.map((item) => [item.id, item.heading, item.text, item.detail, item.done?.by])).toEqual([
      ["i1", "Review", "Website review", "UI review closed by codex-ui at agent-hub 20aa64d (17 Nov), …\nand the phone pass after it.", alpha],
      ["i2", "Review", "Docs pass", "A plain line under an item\nAnother plain line", undefined],
      ["i3", "Publish", "Tag the release", undefined, undefined],
    ]);
    // Every non-blank line of the original is in the derived markdown.
    const derived = new Set(list.text.split("\n").map((line) => line.trim()));
    for (const line of original.split("\n").filter((l) => l.trim())) expect(derived).toContain(line.trim());

    // Writing the derived markdown back changes nothing but the version.
    const put = (text: string, base: number) => putAs(alpha, text, base);
    expect((await put(list.text, list.version)).status).toBe(200);
    const again = await get();
    expect({ ...again, version: 0, updatedAt: 0 }).toEqual({ ...list, version: 0, updatedAt: 0 });
    // A PUT with other lines under an item replaces its detail; one with none keeps it.
    expect((await put("# Hilde Hub launch\n- [x] Website review\n  closed for good\n- [ ] Docs pass", again.version)).status).toBe(200);
    const replaced = await get();
    expect(replaced.items.map((item) => [item.id, item.detail])).toEqual([["i1", "closed for good"], ["i2", "A plain line under an item\nAnother plain line"]]);
    expect(replaced.intro).toBeUndefined();
  });

  test("agents set and clear an item's detail with add and update", async () => {
    const { alpha, edit, get } = await room();
    await edit(alpha, 0, [{ op: "add", text: "Deploy", detail: "staging first\n  then production" }]);
    expect((await get()).items[0]?.detail).toBe("staging first\n  then production");
    expect((await get()).text).toBe("- [ ] Deploy\n  staging first\n    then production");
    await edit(alpha, 1, [{ op: "update", id: "i1", detail: "" }]);
    expect((await get()).items[0]?.detail).toBeUndefined();
  });

  test("a person rewords an agent's item: the agent's tick on the version before it 409s and the item stays unticked", async () => {
    const { alpha, edit, tick, get } = await room();
    await edit(alpha, 0, [{ op: "add", text: "Deploy to staging" }]);
    expect((await edit("carol", 1, [{ op: "update", id: "i1", text: "Deploy to production" }])).status).toBe(200);
    const stale = await tick(alpha, "i1", true, 1);
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { checklist: Checklist }).checklist.items[0]?.text).toBe("Deploy to production");
    expect((await get()).items).toEqual([{ id: "i1", text: "Deploy to production", owner: alpha }]);
  });

  test("ticks, unticks and a PUT on an existing list need base (400 without); ticks take an id, not the item's text", async () => {
    const { alpha, edit, tick, get, put, route } = await room();
    expect((await put(alpha, "- [ ] Write notes", undefined)).status).toBe(200); // the first PUT may leave it out
    await edit(alpha, 1, [{ op: "add", text: "Deploy" }]);
    expect((await tick(alpha, "i1", true, undefined)).status).toBe(400);
    expect((await tick(alpha, "i1", false, undefined)).status).toBe(400);
    expect((await tick("carol", "i1", true, undefined)).status).toBe(400);
    expect((await postJson(bus, `${route}/tick`, { from: "carol", item: "Write notes", done: true, base: 2 })).status).toBe(400);
    expect((await put(alpha, "- [ ] Write notes\n- [ ] Deploy\n- [ ] More", undefined)).status).toBe(400);
    const list = await get();
    expect(list.version).toBe(2);
    expect(list.items.map((item) => [item.text, item.done])).toEqual([["Write notes", undefined], ["Deploy", undefined]]);
  });

  test("the creator agent's PUT may not tick, move or redetail another agent's item (403); written as it is, it passes", async () => {
    const { alpha, beta, edit, get, put } = await room();
    await put(alpha, "## Today\n- [ ] one", undefined);
    await edit(beta, 1, [{ op: "add", heading: "Today", text: "beta's" }]);
    const betas = { id: "i2", heading: "Today", text: "beta's", owner: beta };
    for (const text of [
      "## Today\n- [ ] one\n- [x] beta's", // its tick
      "## Today\n- [ ] one\n- [ ] beta's\n  my note on it", // its detail
      "## Today\n- [ ] one\n\n## Other\n- [ ] beta's", // its heading
    ]) {
      const res = await put(alpha, text, 2);
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toContain(`@${beta}'s`);
    }
    expect(await get()).toMatchObject({ version: 2, items: [expect.anything(), betas] });
    expect((await put(alpha, "## Today\n- [ ] one, reworded\n- [ ] beta's", 2)).status).toBe(200);
    expect((await get()).items.find((item) => item.id === "i2")).toEqual(betas);
  });

  test("a PUT that drops a person-ticked item while adding lines 409s (a rewording would lose the tick); dropping it alone archives it", async () => {
    const { alpha, tick, get, put } = await room();
    await put(alpha, "- [ ] Write notes\n- [ ] Deploy", undefined);
    expect((await tick("carol", "i1", true, 1)).status).toBe(200);
    const reworded = await put(alpha, "- [ ] Write the notes\n- [ ] Deploy", 2);
    expect(reworded.status).toBe(409);
    const conflict = (await reworded.json()) as { error: string; checklist: Checklist };
    expect(conflict.error).toContain("i1");
    expect(conflict.checklist.items[0]?.done?.by).toBe("carol");
    expect(await get()).toMatchObject({ version: 2, items: [{ id: "i1", text: "Write notes", done: { by: "carol" } }, { id: "i2", text: "Deploy" }] });
    // Archiving: the done item dropped in a PUT of its own.
    expect((await put(alpha, "- [ ] Deploy", 2)).status).toBe(200);
    expect((await get()).items.map((item) => item.id)).toEqual(["i2"]);
  });
});

describe("forwarding (Can #12470)", () => {
  type Sent = PostMessageResponse & { to: string };
  const forward = (seq: number, body: Record<string, unknown>) => postJson(bus, `/api/messages/${seq}/forward`, body);
  async function forwarded(seq: number, body: Record<string, unknown>): Promise<Sent> {
    const res = await forward(seq, body);
    if (!res.ok) throw new Error(`forward ${res.status}: ${await res.text()}`);
    return (await res.json()) as Sent;
  }
  /** The delivery of message `seq` to `client` (earlier ones are skipped). */
  async function deliveryOf(client: Client, seq: number): Promise<DeliverFrame> {
    for (;;) {
      const frame = await client.take("deliver");
      if (frame.message.seq === seq) return frame;
    }
  }
  const upload = async (name: string, from: string): Promise<FileRef> => {
    const res = await busFetch(bus, `/api/files?from=${from}&name=${name}`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: `contents of ${name}` }, from);
    return ((await res.json()) as { file: FileRef }).file;
  };

  test("to a member of the conversation: a reply there that mentions and wakes them; nothing is copied", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const group = await send({ from: "carol", to: "@{alpha,beta}", text: "start" });
    const original = await send({ from: alpha.id, conversationId: group.conversation.id, text: "results are in", wake: [] });
    const sent = await forwarded(original.message.seq, { from: "carol", to: "@beta", note: "look at this" });
    expect(sent.to).toBe("@beta");
    expect(sent.conversation.id).toBe(group.conversation.id);
    expect(sent.message).toMatchObject({ text: "@beta look at this", quote: { seq: original.message.seq, from: "alpha" } });
    expect(sent.message.forwarded).toBeUndefined();
    expect(sent.message.wake).toEqual(["beta"]);
    expect((await deliveryOf(beta.client, sent.message.seq)).wake).toBe(true);
    // Without a note it says why they are named.
    const plain = await forwarded(original.message.seq, { from: "carol", to: "beta" });
    expect(plain.message.text).toBe("@beta (forwarded to you)");
    // An agent forwarding wakes the one it names.
    const byAgent = await forwarded(original.message.seq, { from: alpha.id, to: "beta" });
    expect(byAgent.message.wake).toEqual(["beta"]);
    const { message } = await getJson<{ message: Message }>(bus, `/api/messages/${original.message.seq}`, "carol");
    expect(message.forwards?.map((f) => [f.by, f.to])).toEqual([["carol", "@beta"], ["carol", "@beta"], ["alpha", "@beta"]]);
    expect((await forward(original.message.seq, { from: "carol", to: "carol" })).status).toBe(400);
  });

  test("to a person who is in the conversation too: a copy in the DM with them, not a mention in the room", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const group = await send({ from: "carol", to: "@{alpha,uma}", text: "start" });
    const original = await send({ from: alpha.id, conversationId: group.conversation.id, text: "results are in", wake: [] });
    const sent = await forwarded(original.message.seq, { from: "carol", to: "@uma" });
    expect(sent.to).toBe("@uma");
    expect(sent.conversation).toMatchObject({ kind: "dm", members: ["carol", "uma"] });
    expect(sent.message.forwarded).toMatchObject({ seq: original.message.seq, from: "alpha", text: "results are in" });
  });

  test("to someone who cannot read it: a copy in the DM with them; they open it and its files, never the original", async () => {
    await joinPath("/tmp/x/alpha");
    const file = await upload("plan.md", "carol");
    const original = await send({ from: "carol", to: "@alpha", text: "the **plan**", fileIds: [file.id] });
    const sent = await forwarded(original.message.seq, { from: "carol", to: "uma", note: "fyi" });
    expect(sent.to).toBe("@uma");
    expect(sent.conversation).toMatchObject({ kind: "dm", members: ["carol", "uma"] });
    expect(sent.message.text).toBe("fyi");
    expect(sent.message.files).toEqual([]);
    expect(sent.message.forwarded).toEqual({
      seq: original.message.seq,
      conversationId: original.conversation.id,
      conversationTitle: "@{alpha,carol}",
      from: "carol",
      createdAt: original.message.createdAt,
      text: "the **plan**",
      files: [file],
    });
    const copy = await getJson<{ message: Message }>(bus, `/api/messages/${sent.message.seq}`, "uma");
    expect(copy.message.forwarded?.text).toBe("the **plan**");
    const download = await busFetch(bus, `/api/files/${file.id}`, {}, "uma");
    expect(await download.text()).toBe("contents of plan.md");
    // The DM's shared files list the copy's file.
    const shared = await getJson<SharedFilesResponse>(bus, `/api/conversations/${sent.conversation.id}/files`, "uma");
    expect(shared.files.map((f) => [f.file.id, f.seq, f.from])).toEqual([[file.id, sent.message.seq, "carol"]]);
    // The original stays carol's and alpha's.
    expect((await busFetch(bus, `/api/messages/${original.message.seq}`, {}, "uma")).status).toBe(403);
    expect((await busFetch(bus, `/api/conversations/${original.conversation.id}/messages`, {}, "uma")).status).toBe(404);
    // A copy without a note is allowed; a note may be emptied later, the copy stays.
    const bare = await forwarded(original.message.seq, { from: "carol", to: "uma" });
    expect(bare.message.text).toBe("");
    const edited = await postJson(bus, `/api/messages/${sent.message.seq}/edit`, { from: "carol", text: "" });
    expect(edited.status).toBe(200);
  });

  test("the copy is the message as it was: later edits and deletes of the original leave it", async () => {
    await joinPath("/tmp/x/alpha");
    const original = await send({ from: "carol", to: "@alpha", text: "version one" });
    const sent = await forwarded(original.message.seq, { from: "carol", to: "uma" });
    expect((await postJson(bus, `/api/messages/${original.message.seq}/edit`, { from: "carol", text: "version two" })).status).toBe(200);
    const read = async () => (await getJson<{ message: Message }>(bus, `/api/messages/${sent.message.seq}`, "uma")).message.forwarded;
    expect((await read())?.text).toBe("version one");
    expect((await postJson(bus, `/api/messages/${original.message.seq}/delete`, { from: "carol" })).status).toBe(200);
    expect((await read())?.text).toBe("version one");
    // A deleted message is not forwarded; deleting the copy's message takes the copy too.
    expect((await forward(original.message.seq, { from: "carol", to: "uma" })).status).toBe(409);
    const gone = (await (await postJson(bus, `/api/messages/${sent.message.seq}/delete`, { from: "carol" })).json()) as { message: Message };
    expect(gone.message.forwarded).toBeUndefined();
  });

  test("to a conversation: a copy there; its own conversation for a person, not for an agent", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const lab = await send({ from: "carol", to: "#lab", text: "lab opens" });
    const original = await send({ from: "carol", to: "@alpha", text: "numbers" });
    const sent = await forwarded(original.message.seq, { from: "carol", to: "#lab", note: "for the lab" });
    expect(sent.to).toBe("#lab");
    expect(sent.conversation.id).toBe(lab.conversation.id);
    expect(sent.message).toMatchObject({ text: "for the lab", forwarded: { seq: original.message.seq, text: "numbers" } });
    // A person may post a copy in its own room (Ümit #23912: no name required); an agent may not.
    const again = await forwarded(lab.message.seq, { from: "carol", to: "#lab" });
    expect(again).toMatchObject({ conversation: { id: lab.conversation.id }, message: { forwarded: { seq: lab.message.seq } } });
    expect(again.message.threadTitle).toBeUndefined();
    expect((await forward(lab.message.seq, { from: alpha.id, to: "#lab" })).status).toBe(400);
    const toAll = await forwarded(lab.message.seq, { from: "carol", to: "@all" });
    expect(toAll).toMatchObject({ to: "#all", conversation: { kind: "all" }, message: { forwarded: { conversationTitle: "#lab" } } });
  });

  test("with a thread title: the copy starts a titled thread there, in its own room too; a person's only", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const lab = await send({ from: "carol", to: "#lab", text: "lab opens" });
    const original = await send({ from: "carol", conversationId: lab.conversation.id, text: "the offline test is ready" });
    // Into its own room as a new thread (Ümit #23843: move a message into a new thread of the same room).
    const moved = await forwarded(original.message.seq, { from: "carol", to: "#lab", threadTitle: " Offline phone test " });
    expect(moved.conversation.id).toBe(lab.conversation.id);
    expect(moved.message).toMatchObject({ threadTitle: "Offline phone test", forwarded: { seq: original.message.seq } });
    const { threads } = await getJson<{ threads: { seq: number; title: string }[] }>(bus, `/api/conversations/${lab.conversation.id}/threads`, "carol");
    expect(threads).toContainEqual(expect.objectContaining({ seq: moved.message.seq, title: "Offline phone test" }));
    // Not with a person as the target, not by an agent, and a title is still one line.
    expect((await forward(original.message.seq, { from: "carol", to: "uma", threadTitle: "x" })).status).toBe(400);
    expect((await forward(original.message.seq, { from: alpha.id, to: "#lab", threadTitle: "x" })).status).toBe(400);
    expect((await forward(original.message.seq, { from: "carol", to: "#lab", threadTitle: "two\nlines" })).status).toBe(400);
  });

  test("only someone who may read the message forwards it (404 otherwise); its forwards are shown to its readers only", async () => {
    await joinPath("/tmp/x/alpha");
    const original = await send({ from: "carol", to: "@alpha", text: "between us" });
    expect((await forward(original.message.seq, { from: "uma", to: "carol" })).status).toBe(404);
    expect((await forward(999_999, { from: "carol", to: "uma" })).status).toBe(404);
    const viewer = await connectViewer();
    const sent = await forwarded(original.message.seq, { from: "carol", to: "uma" });
    // carol, who reads the DM, sees where it went, live and when reading it.
    const changed = await viewer.take("changed");
    expect(changed.message.seq).toBe(original.message.seq);
    expect(changed.message.forwards).toMatchObject([{ by: "carol", to: "@uma" }]);
    const page = await getJson<MessagesResponse>(bus, `/api/conversations/${original.conversation.id}/messages`, "carol");
    expect(page.messages.find((m) => m.seq === original.message.seq)?.forwards).toMatchObject([{ by: "carol", to: "@uma" }]);
    // uma gets the copy only: it does not point back, and the original's forwards never reach her.
    const hers = await getJson<MessagesResponse>(bus, `/api/conversations/${sent.conversation.id}/messages`, "uma");
    expect(hers.messages.map((m) => m.seq)).toEqual([sent.message.seq]);
    expect(hers.messages[0]?.forwards).toBeUndefined();
    expect((await busFetch(bus, `/api/messages/${original.message.seq}`, {}, "uma")).status).toBe(403);
  });

  test("into an existing thread: the copy goes on at the end of that thread, in its own room too (Ümit #24235)", async () => {
    const lab = await send({ from: "carol", to: "#lab", text: "lab opens" });
    const root = await send({ from: "carol", conversationId: lab.conversation.id, text: "voice testing" });
    await busFetch(bus, `/api/messages/${root.message.seq}/title`, { method: "POST", body: JSON.stringify({ from: "carol", title: "Voice testing" }) }, "carol");
    const reply = await send({ from: "carol", replyToSeq: root.message.seq, text: "first try" });
    const original = await send({ from: "carol", conversationId: lab.conversation.id, text: "the phone page is back" });
    const moved = await forwarded(original.message.seq, { from: "carol", to: "#lab", intoThread: root.message.seq });
    expect(moved.conversation.id).toBe(lab.conversation.id);
    // It answers the thread's newest message, so it lands at the end of that thread.
    expect(moved.message).toMatchObject({ quote: { seq: reply.message.seq }, forwarded: { seq: original.message.seq } });
    // Not a thread there, not with a new title too, not to a person.
    expect((await forward(original.message.seq, { from: "carol", to: "#lab", intoThread: original.message.seq })).status).toBe(400);
    expect((await forward(original.message.seq, { from: "carol", to: "#lab", intoThread: root.message.seq, threadTitle: "x" })).status).toBe(400);
    expect((await forward(original.message.seq, { from: "carol", to: "uma", intoThread: root.message.seq })).status).toBe(400);
  });

  test("an agent that cannot read the original is woken with the copy: its delivery quotes the text and names the files", async () => {
    const alpha = await joinPath("/tmp/x/alpha");
    const beta = await joinPath("/tmp/x/beta");
    const file = await upload("data.csv", "carol");
    const original = await send({ from: "carol", to: "@alpha", text: "line one\nline two", fileIds: [file.id] });
    const sent = await forwarded(original.message.seq, { from: alpha.id, to: "@beta", note: "can you check?" });
    expect(sent.conversation).toMatchObject({ kind: "dm", members: ["alpha", "beta"] });
    const frame = await deliveryOf(beta.client, sent.message.seq);
    expect(frame.wake).toBe(true);
    expect(frame.message.forwarded).toMatchObject({ seq: original.message.seq, text: "line one\nline two", files: [file] });
    // The copy's files come after the message's own (none here) in the saved paths.
    const text = formatDelivery(frame, ["/tmp/received/data.csv"]);
    expect(text).toContain("can you check?");
    expect(text).toContain("Forwarded by @alpha from @carol in @{alpha,carol}, ");
    expect(text).toContain("> line one\n> line two");
    expect(text).toContain("> File: /tmp/received/data.csv (data.csv,");
  });
});

describe("replying to a paragraph (Ümit #13981)", () => {
  test("the reply quotes the paragraph it answers, as the page shows it; words not in the message are never quoted as its", async () => {
    const asked = await send({
      from: "uma",
      to: "@carol",
      text: "First, the **plan** for today.\n\nSecond: see [the notes](https://example.com/notes) and tell me.\n\nThird.",
    });
    const reply = await send({ from: "carol", replyToSeq: asked.message.seq, quoteText: "Second: see the notes and tell me.", text: "done" });
    expect(reply.message.quote).toMatchObject({ seq: asked.message.seq, from: "uma", text: "Second: see the notes and tell me." });
    const page = await getJson<MessagesResponse>(bus, `/api/conversations/${asked.conversation.id}/messages`, "carol");
    expect(page.messages.at(-1)?.quote?.text).toBe("Second: see the notes and tell me.");
    // Without quoteText: the message's beginning, as before.
    expect((await send({ from: "carol", replyToSeq: asked.message.seq, text: "all of it" })).message.quote?.text).toStartWith("First, the **plan**");
    // Words she never wrote are not quoted as hers: the reply quotes the message as usual, and still goes.
    const made = await send({ from: "carol", replyToSeq: asked.message.seq, quoteText: "Something uma never wrote.", text: "x" });
    expect(made.message.quote?.text).toStartWith("First, the **plan**");
    expect((await post({ from: "carol", conversationId: asked.conversation.id, quoteText: "Third.", text: "x" })).status).toBe(400);
  });

  test("a reply to one of its files quotes that file's name, and only a file the message carries (Ümit #20839)", async () => {
    const res = await busFetch(bus, `/api/files?from=uma&name=script.md`, { method: "POST", headers: { "Content-Type": "text/markdown" }, body: "# Script" }, "uma");
    const file = ((await res.json()) as { file: FileRef }).file;
    const asked = await send({ from: "uma", to: "@carol", text: "Two to review", fileIds: [file.id] });
    const reply = await send({ from: "carol", replyToSeq: asked.message.seq, quoteText: "📎 script.md", text: "too long" });
    expect(reply.message.quote).toMatchObject({ seq: asked.message.seq, text: "📎 script.md" });
    const other = await send({ from: "carol", replyToSeq: asked.message.seq, quoteText: "📎 secret.md", text: "x" });
    expect(other.message.quote?.text).toBe("Two to review");
  });
});
