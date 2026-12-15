// A client that reads with only its agent token (no `as`) can still read messages in its own agents' conversations,
// while another machine's token cannot.
import { afterEach, expect, test } from "bun:test";
import { BusConnection } from "../../packages/client/src/connection";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `own-reads-${crypto.randomUUID()}`;
const OTHER_TOKEN = `other-machine-${crypto.randomUUID()}`;

let hub: TestHub | undefined;
const connections: BusConnection[] = [];

afterEach(async () => {
  for (const c of connections.splice(0)) c.close();
  await hub?.stop();
  hub = undefined;
});

/** Agent `name` connected with `TOKEN` through the shared client; resolves with its id once the Hub let it in. */
async function join(name: string): Promise<string> {
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub!.url,
    host: "test-host",
    harness: "test",
    name,
    token: TOKEN,
    onDeliver: async () => {},
    onJoined: (id: string) => joined.resolve(id),
  } as never);
  connection.connect();
  connections.push(connection);
  return joined.promise;
}

/** GET `route` with only an agent token, as clients that never name the reader do. */
async function readWithToken(route: string, token: string): Promise<{ status: number; text?: string }> {
  const res = await fetch(`${hub!.url}${route}`, { headers: { "X-Agent-Token": token } });
  const body = (await res.json().catch(() => null)) as { message?: { text?: string } } | null;
  return { status: res.status, text: body?.message?.text };
}

test("an agent token without `as` reads its own agent's DM messages, another token cannot_case025", async () => {
  hub = startHub({ humans: ["carol", "uma"] });
  hub.approveAgent(TOKEN);
  hub.approveAgent(OTHER_TOKEN);
  const alpha = await join("alpha");

  // A person DMs the agent; the agent answers through the HTTP API with its token.
  const dm = await post<{ message: { seq: number } }>(hub, "/api/messages", "uma", { from: "uma", to: `@${alpha}`, text: "dm to alpha" });
  const res = await fetch(`${hub.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: alpha, to: "@uma", text: "reply from alpha" }),
  });
  expect(res.status).toBe(200);
  const reply = (await res.json()) as { message: { seq: number } };

  // Reading the person's message by its number.
  const read = await readWithToken(`/api/messages/${dm.message.seq}`, TOKEN);
  expect(read.status).toBe(200);
  expect(read.text).toBe("dm to alpha");

  // Waiting for its own reply to be seen, as a client does after sending.
  const waited = await readWithToken(`/api/messages/${reply.message.seq}?waitMs=500&until=seen`, TOKEN);
  expect(waited.status).toBe(200);
  expect(waited.text).toBe("reply from alpha");

  // A token none of whose agents are in the DM is still refused (403 or 404 depending on the Hub) and sees no text.
  for (const seq of [dm.message.seq, reply.message.seq]) {
    const other = await readWithToken(`/api/messages/${seq}`, OTHER_TOKEN);
    expect([403, 404]).toContain(other.status);
    expect(other.text).toBeUndefined();
  }
}, 20_000);
