// A message to a group reaches the group's online agents at once even while one of its agents is offline.
import { afterEach, expect, test } from "bun:test";
import { BusConnection } from "../../packages/client/src/connection";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `group-offline-${crypto.randomUUID()}`;

interface Agent {
  id: string;
  connection: BusConnection;
  /** Resolves once a delivery with exactly `text` has reached this agent; rejects after `ms`. */
  receives(text: string, ms?: number): Promise<void>;
}

let hub: TestHub | undefined;
const agents: Agent[] = [];

afterEach(async () => {
  for (const agent of agents.splice(0)) agent.connection.close();
  await hub?.stop();
  hub = undefined;
});

/** Agent `name` connected through the shared client, recording what is delivered to it. */
async function join(name: string): Promise<Agent> {
  const got: string[] = [];
  const waiters: { text: string; resolve: () => void }[] = [];
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub!.url,
    host: "test-host",
    harness: "test",
    name,
    token: TOKEN,
    onDeliver: async (delivery: { message: { text: string } }) => {
      got.push(delivery.message.text);
      for (const w of waiters.filter((w) => w.text === delivery.message.text)) w.resolve();
    },
    onJoined: (joinedId: string) => joined.resolve(joinedId),
  } as never);
  connection.connect();
  const agent: Agent = {
    id: await joined.promise,
    connection,
    receives(text, ms = 5000) {
      if (got.includes(text)) return Promise.resolve();
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(() => reject(new Error(`@${name} never got "${text}"; it got ${JSON.stringify(got)}`)), ms);
      waiters.push({ text, resolve: () => (clearTimeout(timer), resolve()) });
      return promise;
    },
  };
  agents.push(agent);
  return agent;
}

/** `from` (an agent) writes `body` through the Hub's HTTP API; throws with the Hub's answer when it is refused. */
async function agentWrites(from: string, body: Record<string, unknown>): Promise<{ conversation: { id: string } }> {
  const res = await fetch(`${hub!.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from, ...body }),
  });
  if (!res.ok) throw new Error(`@${from} could not write: ${res.status} ${await res.text()}`);
  return (await res.json()) as { conversation: { id: string } };
}

/**
 * Resolves once `watcher` sees `id` as not online (or no longer listed). The client has no participants event to await,
 * so this checks the list it keeps every 10 ms.
 */
async function seenOffline(watcher: Agent, id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (watcher.connection.participants.some((p) => p.id === id && p.online)) {
    if (Date.now() > deadline) throw new Error(`@${id} still shows online`);
    await Bun.sleep(10);
  }
}

test("a group message reaches its online agents while one agent of the group is offline_case006", async () => {
  hub = startHub({ humans: ["carol"] });
  hub.approveAgent(TOKEN);
  const alpha = await join("alpha");
  const beta = await join("beta");
  const gamma = await join("gamma");
  // alpha takes part on the Hub, then goes offline.
  await agentWrites(alpha.id, { to: "@carol", text: "alpha was here" });
  alpha.connection.close();
  await seenOffline(beta, alpha.id);

  // A person writes to the group of all three.
  const sent = await post(hub, "/api/messages", "carol", {
    from: "carol",
    to: `@{${alpha.id},${beta.id},${gamma.id}}`,
    text: "plan for today",
  });
  await Promise.all([beta.receives("plan for today"), gamma.receives("plan for today")]);

  // An agent of the group answers in it; the other online agent gets the answer.
  await agentWrites(gamma.id, { conversationId: sent.conversation.id, text: "gamma is on it" });
  await beta.receives("gamma is on it");
}, 20_000);
