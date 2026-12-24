/**
 * Can #41243: "a mention added via the edit message action is ignored". An agent a person's edit newly @mentions gets
 * the message again with its new text and a turn, also when it was away; one the message woke already, or an agent's own
 * edit, starts none. A person newly mentioned is alerted on their devices, once.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Message, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../../packages/client/src/connection";
import { formatDelivery } from "../../packages/client/src/tool";
import { post, startHub, type TestHub } from "../support/hub";
import { startPushService, type PushService } from "../support/push";

const TOKEN = `mention-by-edit-${crypto.randomUUID()}`;
let hub: TestHub;
let push: PushService;
const connections: BusConnection[] = [];
const got = new Map<string, Delivery[]>();

beforeEach(() => {
  push = startPushService();
  hub = startHub({ humans: ["carol", "uma"], pushAnyEndpoint: true });
  hub.approveAgent(TOKEN);
});

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close();
  got.clear();
  take.clear();
  await hub.stop();
  push.stop();
});

/** What `agent(name)` does with a delivery, before it is acknowledged; throwing, it is not. */
const take = new Map<string, (delivery: Delivery) => Promise<void>>();

/** An agent, or with `session` one more window of it, whose deliveries are kept under that name. */
async function agent(name: string, session?: string): Promise<{ id: string; connection: BusConnection }> {
  const deliveries: Delivery[] = [];
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub.url,
    host: "studio",
    harness: "omp",
    path: `/work/${name}`,
    token: TOKEN,
    onDeliver: async (delivery) => {
      deliveries.push(delivery);
      await take.get(session ?? name)?.(delivery);
    },
    onJoined: (id) => joined.resolve(id),
  });
  connection.connect();
  connections.push(connection);
  const id = await joined.promise;
  got.set(session ?? id, deliveries);
  return { id, connection };
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 5_000; !done(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(`timed out: ${what}`);
}

const say = async (from: string, text: string, where: Record<string, unknown>): Promise<Message> =>
  (await post<PostMessageResponse>(hub, "/api/messages", from, { from, text, ...where })).message;
const edit = async (message: Message, text: string, more: Record<string, unknown> = {}): Promise<Message> =>
  (await post<{ message: Message }>(hub, `/api/messages/${message.seq}/edit`, message.from, { from: message.from, text, ...more })).message;
const asAgent = (route: string, body: unknown): Promise<Response> =>
  fetch(`${hub.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(body) });
const of = (id: string, message: Message): Delivery[] => (got.get(id) ?? []).filter((delivery) => delivery.message.seq === message.seq);

/** @@ops with carol, uma and the agents coder and tester; coder wrote last, so carol's messages wake it. */
async function room(): Promise<{ coder: { id: string; connection: BusConnection }; tester: { id: string; connection: BusConnection } }> {
  const coder = await agent("coder");
  const tester = await agent("tester");
  await say("carol", `@${coder.id} @${tester.id} start`, { to: "@@ops", addMentioned: true });
  await say("uma", "here", { to: "@@ops" });
  await tester.connection.write({ to: "@@ops" }, "ready", { wake: [] });
  await coder.connection.write({ to: "@@ops" }, "ready", { wake: [] });
  return { coder, tester };
}

test("an agent an edit newly mentions gets the message again, as it is now, with a turn; the one it woke already does not", async () => {
  const { coder, tester } = await room();
  const message = await say("carol", "the build is red", { to: "@@ops" });
  expect(message.wake).toEqual([coder.id]);
  await until(() => of(tester.id, message).length === 1 && of(coder.id, message).length === 1, "the message");
  expect(of(tester.id, message)[0]!.wake).toBe(false);

  const edited = await edit(message, `the build is red, @${tester.id} please look, @${coder.id} too`);
  expect(edited.wake).toEqual([coder.id, tester.id]);
  await until(() => of(tester.id, message).length === 2, "the edited message");
  const again = of(tester.id, message)[1]!;
  expect(again.wake).toBe(true);
  expect(formatDelivery(again, [], tester.id)).toContain(`the build is red, @${tester.id} please look`);

  // Edited once more, naming nobody new: no other turn, for either.
  await edit(message, `the build is still red, @${tester.id} please look, @${coder.id} too`);
  await say("carol", "that is all", { to: "@@ops" });
  await until(() => got.get(tester.id)!.at(-1)!.message.text === "that is all" && got.get(coder.id)!.at(-1)!.message.text === "that is all", "the last message");
  expect(of(tester.id, message)).toHaveLength(2);
  expect(of(coder.id, message)).toHaveLength(1);
});

test("@all added by an edit wakes the agents not woken yet, but none that muted the conversation", async () => {
  const { coder, tester } = await room();
  const third = await agent("writer");
  const message = await say("carol", "lunch", { to: "@@ops" });
  await post(hub, `/api/conversations/${message.conversationId}/members`, "carol", { from: "carol", ids: [third.id] });
  expect((await asAgent(`/api/conversations/${message.conversationId}/notify`, { from: third.id, level: "none" })).status).toBe(200);
  expect((await edit(message, "@all lunch")).wake).toEqual([coder.id, tester.id]);
});

test("an agent that was away gets it with its turn when it is back", async () => {
  const { tester } = await room();
  const message = await say("carol", "the build is red", { to: "@@ops" });
  await until(() => of(tester.id, message).length === 1, "the message");
  tester.connection.close();
  await Bun.sleep(200); // the Hub notices that it left
  await edit(message, `@${tester.id} the build is red`);
  const back = await agent("tester");
  expect(back.id).toBe(tester.id);
  await until(() => of(back.id, message).length === 1, "the held message");
  expect(of(back.id, message)[0]!.wake).toBe(true);
  expect(of(back.id, message)[0]!.message.text).toBe(`@${tester.id} the build is red`);
});

test("the edited message comes again after a lost connection, however late the first copy was acknowledged", async () => {
  const { tester } = await room();
  const first = Promise.withResolvers<void>();
  take.set("tester", async ({ wake, message }) => {
    if (message.text === "the build is red") await first.promise;
    if (wake) throw new Error("the session is gone");
  });
  const message = await say("carol", "the build is red", { to: "@@ops" });
  await until(() => of(tester.id, message).length === 1, "the message");
  await edit(message, `@${tester.id} the build is red`);
  // Only now is the first copy acknowledged; the new one fails.
  first.resolve();
  await until(() => of(tester.id, message).length === 2, "the edited message");
  tester.connection.markSeen(message.seq);
  await Bun.sleep(100);
  tester.connection.close();
  await Bun.sleep(200); // the Hub notices that it left
  take.clear();
  const back = await agent("tester");
  await until(() => of(back.id, message).length === 1, "the edited message once more");
  expect(of(back.id, message).map((delivery) => [delivery.wake, delivery.message.text])).toEqual([[true, `@${tester.id} the build is red`]]);
});

test("it comes again too when the window that had it goes away, and the other one had not acknowledged the first copy", async () => {
  await room();
  connections.at(-1)!.close(); // room()'s tester: two windows of it instead
  await Bun.sleep(200);
  const one = await agent("tester", "one");
  const first = Promise.withResolvers<void>();
  const fails = async ({ wake, message }: Delivery): Promise<void> => {
    if (message.text === "the build is red") await first.promise;
    if (wake) throw new Error("the session is gone");
  };
  take.set("one", fails);
  take.set("two", fails);
  const message = await say("carol", "the build is red", { to: "@@ops" });
  await until(() => of("one", message).length === 1, "the message in the first window");
  // The second window is the one used last now: the edited message goes there, fails, and it closes.
  const two = await agent("tester", "two");
  expect(two.id).toBe(one.id);
  await edit(message, `@${one.id} the build is red`);
  await until(() => of("two", message).some((delivery) => delivery.wake), "the edited message in the second window");
  two.connection.close();
  await Bun.sleep(200);
  // The first window's late word on the first copy, and its own failure with the new one.
  expect(of("one", message)).toHaveLength(1);
  first.resolve();
  await until(() => of("one", message).length === 2, "the edited message in the first window");
  await Bun.sleep(100);
  one.connection.close();
  await Bun.sleep(200);
  take.clear();
  await agent("tester", "three");
  await until(() => of("three", message).length === 1, "the edited message once more");
  expect(of("three", message).map((delivery) => [delivery.wake, delivery.message.text])).toEqual([[true, `@${one.id} the build is red`]]);
});

test("the edited message counts as delivered and seen once its own copy is", async () => {
  const { tester } = await room();
  const message = await say("carol", "the build is red", { to: "@@ops" });
  await until(() => of(tester.id, message).length === 1, "the message");
  tester.connection.markSeen(message.seq);
  const receipt = async () =>
    ((await (await fetch(`${hub.url}/api/conversations/${message.conversationId}/messages`, { headers: hub.as("carol") })).json()) as { messages: Message[] }).messages.find((m) => m.seq === message.seq)!.receipts.find((r) => r.to === tester.id)!;
  while (!(await receipt()).seenAt) await Bun.sleep(10);
  const hold = Promise.withResolvers<void>();
  take.set("tester", () => hold.promise);
  await edit(message, `@${tester.id} the build is red`);
  await until(() => of(tester.id, message).length === 2, "the edited message");
  expect(await receipt()).toMatchObject({ deliveredAt: null, seenAt: null });
  hold.resolve();
  while (!(await receipt()).deliveredAt) await Bun.sleep(10);
  expect((await receipt()).seenAt).toBeNull();
  tester.connection.markSeen(message.seq);
  while (!(await receipt()).seenAt) await Bun.sleep(10);
}, 10_000);

test("someone who is not in the conversation is told only when the writer adds them, and gets only the text as it is now", async () => {
  const { coder } = await room();
  const outsider = await agent("outsider");
  const message = await say("carol", "the build is red", { to: "@@ops" });
  expect((await edit(message, `@${outsider.id} the build is red`)).wake).toEqual([coder.id]);
  // Taken out and put back in, with the answer "add them".
  await edit(message, "never mind the build");
  expect((await edit(message, `@${outsider.id} the build is red again`, { addMentioned: [outsider.id] })).wake).toEqual([coder.id, outsider.id]);
  await say("carol", "that is all", { to: "@@ops" });
  await until(() => got.get(outsider.id)!.at(-1)?.message.text === "that is all", "the last message");
  expect(of(outsider.id, message).map((delivery) => [delivery.wake, delivery.message.text])).toEqual([[true, `@${outsider.id} the build is red again`]]);
  // What was said before it is there as for anyone who joins.
  expect(got.get(outsider.id)!.map((delivery) => delivery.message.text)).toContain("ready");
});

test("only the people the writer was asked about are added, by an edit and by a new message", async () => {
  await room();
  const asked = await agent("asked");
  const extra = await agent("extra");
  const members = async (): Promise<string[]> =>
    ((await (await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") })).json()) as { conversations: Array<{ name?: string; members: string[] }> }).conversations.find((c) => c.name === "ops")!.members;
  const message = await say("carol", "review", { to: "@@ops" });
  // "@extra-2" is a session of extra: the page asked about @asked alone.
  await edit(message, `review @${asked.id} and @${extra.id}-2 please`, { addMentioned: [asked.id] });
  expect(await members()).toContain(asked.id);
  expect(await members()).not.toContain(extra.id);
  await say("carol", `@uma and @${extra.id}-2`, { to: "@@ops", addMentioned: ["uma"] });
  expect(await members()).not.toContain(extra.id);
});

test("an agent that passed the message on gets no second turn from an edit that names it", async () => {
  const { coder, tester } = await room();
  const message = await say("carol", "the build is red", { to: "@@ops" });
  await until(() => of(coder.id, message).length === 1 && of(tester.id, message).length === 1, "the message");
  await coder.connection.handOff(message.seq, [tester.id]);
  await until(() => of(tester.id, message).length === 2, "the handoff");
  expect((await edit(message, `@${coder.id} the build is red`)).wake).toEqual([tester.id]);
  await say("carol", "that is all", { to: "@@ops" });
  await until(() => got.get(coder.id)!.at(-1)!.message.text === "that is all", "the last message");
  expect(of(coder.id, message)).toHaveLength(1);
});

test("an agent's own edit wakes no agent, but alerts the person it newly mentions", async () => {
  const { coder, tester } = await room();
  await push.subscribe(hub, "uma");
  const { message } = await coder.connection.write({ to: "@@ops" }, "done", { wake: [] });
  const res = await asAgent(`/api/messages/${message.seq}/edit`, { from: coder.id, text: `done, @${tester.id} and @uma` });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { message: Message }).message.wake).toEqual([]);
  await until(() => push.received("uma").length === 1, "uma's notification");
  expect(push.received("uma")[0]!.body).toContain("and @uma");
});

test("a person an edit newly mentions is notified, once; one it named or answered before is not again", async () => {
  await room();
  await push.subscribe(hub, "uma");
  const message = await say("carol", "the build is red", { to: "@@ops" });
  const named = await say("carol", "@uma the tests too", { to: "@@ops" });
  await until(() => push.received("uma").length === 1, "the new message's notification");
  await edit(message, "@uma the build is red");
  await until(() => push.received("uma").length === 2, "the edit's notification");
  expect(push.received("uma")[1]!.body).toBe("@uma the build is red");
  await edit(message, "@uma the build is green");
  await edit(named, "@uma the tests are red too");
  await Bun.sleep(300);
  expect(push.received("uma")).toHaveLength(2);
});
