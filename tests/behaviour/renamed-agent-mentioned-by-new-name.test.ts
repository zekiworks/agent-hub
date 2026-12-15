// A person's @mention of an agent's new display name ("@Trainer", "@trainer") reaches and wakes that agent like its id.
import { afterEach, expect, test } from "bun:test";
import { BusConnection } from "../../packages/client/src/connection";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `renamed-mention-${crypto.randomUUID()}`;

interface Delivered {
  seq: number;
  wake: boolean;
}

interface Agent {
  id: string;
  connection: BusConnection;
  /** The delivery of message `seq` to this agent; rejects when none arrives within `ms`. */
  delivery(seq: number, ms?: number): Promise<Delivered>;
}

interface Sent {
  message: { seq: number };
  conversation: { id: string; members: string[] };
}

let hub: TestHub | undefined;
const agents: Agent[] = [];

afterEach(async () => {
  for (const agent of agents.splice(0)) agent.connection.close();
  await hub?.stop();
  hub = undefined;
});

/** Agent `name` connected through the shared client, recording every delivery (message number and whether it wakes). */
async function join(name: string): Promise<Agent> {
  const got = new Map<number, Delivered>();
  const waiters = new Map<number, (d: Delivered) => void>();
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub!.url,
    host: "test-host",
    harness: "test",
    name,
    token: TOKEN,
    onDeliver: async (frame: { message: { seq: number }; wake: boolean }) => {
      const d = { seq: frame.message.seq, wake: frame.wake };
      got.set(d.seq, d);
      waiters.get(d.seq)?.(d);
    },
    onJoined: (id: string) => joined.resolve(id),
  } as never);
  connection.connect();
  const agent: Agent = {
    id: await joined.promise,
    connection,
    delivery(seq, ms = 3000) {
      const known = got.get(seq);
      if (known) return Promise.resolve(known);
      const { promise, resolve, reject } = Promise.withResolvers<Delivered>();
      const timer = setTimeout(() => reject(new Error(`@${name} never got message #${seq}`)), ms);
      waiters.set(seq, (d) => (clearTimeout(timer), resolve(d)));
      return promise;
    },
  };
  agents.push(agent);
  return agent;
}

/** A Hub with person carol and agents ml-train and beta online; carol has renamed ml-train "Trainer". */
async function setUp(): Promise<{ trainer: Agent; beta: Agent }> {
  hub = startHub({ humans: ["carol"] });
  hub.approveAgent(TOKEN);
  const trainer = await join("ml-train");
  const beta = await join("beta");
  await post(hub, `/api/participants/${trainer.id}/display-name`, "carol", { from: "carol", value: "Trainer" });
  return { trainer, beta };
}

function carolWrites(body: Record<string, unknown>): Promise<Sent> {
  return post<Sent>(hub!, "/api/messages", "carol", { from: "carol", ...body });
}

/** `from` (an agent) writes `body` through the Hub's HTTP API. */
async function agentWrites(from: string, body: Record<string, unknown>): Promise<Sent> {
  const res = await fetch(`${hub!.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from, ...body }),
  });
  if (!res.ok) throw new Error(`@${from} could not write: ${res.status} ${await res.text()}`);
  return (await res.json()) as Sent;
}

test("a person mentioning a renamed agent by its new name adds it to the project and wakes it_case282", async () => {
  const { trainer } = await setUp();
  const sent = await carolWrites({ to: "@@launch", text: "@Trainer how far along?", addMentioned: true });
  expect(sent.conversation.members).toContain(trainer.id);
  expect(await trainer.delivery(sent.message.seq)).toEqual({ seq: sent.message.seq, wake: true });
}, 15_000);

test("in an ongoing conversation, a lowercase mention of the new name wakes the renamed agent, not the last speaker_case282", async () => {
  const { trainer, beta } = await setUp();
  const start = await carolWrites({ to: "@@launch", text: `@${trainer.id} @${beta.id} kickoff`, addMentioned: true });
  const id = start.conversation.id;
  expect(start.conversation.members).toEqual(expect.arrayContaining([trainer.id, beta.id]));
  await Promise.all([trainer.delivery(start.message.seq), beta.delivery(start.message.seq)]);
  const reply = await agentWrites(beta.id, { conversationId: id, text: "beta is here" });
  await trainer.delivery(reply.message.seq);

  // Control: a message naming nobody wakes beta (who wrote last), not ml-train.
  const hi = await carolWrites({ conversationId: id, text: "hi" });
  expect(await trainer.delivery(hi.message.seq)).toEqual({ seq: hi.message.seq, wake: false });
  expect(await beta.delivery(hi.message.seq)).toEqual({ seq: hi.message.seq, wake: true });

  // The new name, in lowercase, wakes ml-train instead.
  const again = await carolWrites({ conversationId: id, text: "@trainer again" });
  expect(await trainer.delivery(again.message.seq)).toEqual({ seq: again.message.seq, wake: true });
  expect(await beta.delivery(again.message.seq)).toEqual({ seq: again.message.seq, wake: false });
}, 15_000);

test("e-mail addresses, unknown names and agent ids are not taken for a renamed agent's name_case282", async () => {
  const { trainer, beta } = await setUp();
  // A third agent whose display name is beta's id: "@beta" still means beta.
  const gamma = await join("gamma");
  await post(hub!, `/api/participants/${gamma.id}/display-name`, "carol", { from: "carol", value: beta.id });

  const sent = await carolWrites({
    to: "@@launch",
    text: `@${beta.id} please mail me@example.com, and ask @nobody`,
    addMentioned: true,
  });
  expect(sent.conversation.members).toContain(beta.id);
  expect(await beta.delivery(sent.message.seq)).toEqual({ seq: sent.message.seq, wake: true });
  expect(sent.conversation.members).not.toContain(trainer.id);
  expect(sent.conversation.members).not.toContain(gamma.id);
}, 15_000);
