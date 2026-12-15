// An agent woken in a thread that still has no title is asked to title it again, even after an earlier ask was ignored.
import { afterEach, expect, test } from "bun:test";
import { BusConnection, type Delivery } from "../../packages/client/src/connection";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `thread-title-${crypto.randomUUID()}`;

let hub: TestHub | undefined;
const connections: BusConnection[] = [];

afterEach(async () => {
  for (const c of connections.splice(0)) c.close();
  await hub?.stop();
  hub = undefined;
});

/** Agent `name` on the shared client; `next()` resolves with its deliveries in order. */
async function join(name: string): Promise<{ id: string; next: () => Promise<Delivery> }> {
  const queue: Delivery[] = [];
  let waiting: ((d: Delivery) => void) | undefined;
  const joined = Promise.withResolvers<string>();
  hub!.approveAgent(TOKEN);
  const connection = new BusConnection({
    url: hub!.url,
    host: "test-host",
    harness: "test",
    name,
    token: TOKEN,
    onDeliver: async (delivery: Delivery) => {
      if (waiting) {
        const r = waiting;
        waiting = undefined;
        r(delivery);
      } else queue.push(delivery);
    },
    onJoined: (id: string) => joined.resolve(id),
  } as never);
  connection.connect();
  connections.push(connection);
  const id = await joined.promise;
  return {
    id,
    next() {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      const { promise, resolve } = Promise.withResolvers<Delivery>();
      waiting = resolve;
      return promise;
    },
  };
}

interface Posted {
  message: { seq: number };
}

test("an agent woken again in a still untitled thread is asked for a title again_case215", async () => {
  hub = startHub({ humans: ["carol"] });
  const alpha = await join("alpha");

  const plan = await post<Posted>(hub, "/api/messages", "carol", { from: "carol", to: `@${alpha.id}`, text: "plan the release" });
  await alpha.next();
  const root = plan.message.seq;

  // carol keeps the thread going; alpha is woken by each reply and never titles the thread.
  const asks: (number | undefined)[] = [];
  let last = root;
  for (const text of ["ship it after review", "and tag it", "any news?"]) {
    const reply = await post<Posted>(hub, "/api/messages", "carol", { from: "carol", replyToSeq: last, text });
    last = reply.message.seq;
    const delivery = await alpha.next();
    expect(delivery.wake).toBe(true);
    asks.push(delivery.titleThread);
  }
  // It was asked at least once, and the latest waking delivery still asks since the thread has no title.
  expect(asks).toContain(root);
  expect(asks.at(-1)).toBe(root);

  // Once titled, it is no longer asked.
  await post(hub, `/api/messages/${root}/title`, "carol", { from: "carol", title: "Release plan" });
  await post<Posted>(hub, "/api/messages", "carol", { from: "carol", replyToSeq: last, text: "one more thing" });
  expect((await alpha.next()).titleThread).toBeUndefined();
}, 15000);
