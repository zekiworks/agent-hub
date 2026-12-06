// Retired agents (Can #26164, #26173): an agent not seen for RETIRED_AFTER_DAYS is no recipient of any message (no
// receipt, nothing held), /api/state marks it `retired`, nothing is deleted, and once it joins again it is as before
// and gets what is written from then on, without a backlog.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RETIRED_AFTER_DAYS, type Message, type Participant, type PostMessageResponse, type ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { getJson, postJson, startBus, viewerSocket } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
const closers: Array<() => void> = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-retired-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"] });
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

interface TestAgent {
  id: string;
  conn: BusConnection;
  next: () => Promise<Delivery>;
}

async function agent(name: string): Promise<TestAgent> {
  const queue: Delivery[] = [];
  let waiting: ((delivery: Delivery) => void) | undefined;
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({
    url: bus.url,
    host: "h1",
    harness: "omp",
    path: `/work/retired/${name}`,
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
  return { id, conn, next };
}

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

async function participant(id: string): Promise<Participant | undefined> {
  return (await getJson<{ participants: Participant[] }>(bus, "/api/state", "carol")).participants.find((p) => p.id === id);
}

/** Disconnects `who`, waiting for the Hub to see it offline. */
async function disconnect(who: TestAgent): Promise<void> {
  const viewer = viewerSocket(bus, "carol");
  closers.push(() => viewer.close());
  const opened = Promise.withResolvers<void>();
  const offline = Promise.withResolvers<void>();
  viewer.addEventListener("open", () => opened.resolve(), { once: true });
  viewer.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as ViewerServerFrame;
    if (frame.type === "participants" && frame.participants.some((p) => p.id === who.id && !p.online)) offline.resolve();
  });
  await opened.promise;
  who.conn.close();
  await offline.promise;
  viewer.close();
}

/** Moves `id`'s last seen `days` back, as if it had left that long ago. */
function backdate(id: string, days: number): void {
  const db = new Database(bus.dbPath);
  db.query("UPDATE participants SET last_seen_at = ?2 WHERE id = ?1").run(id, Date.now() - days * 24 * 3600_000);
  db.close();
}

const receivers = (res: PostMessageResponse): string[] => res.message.receipts.map((r) => r.to).sort();

// A day past RETIRED_AFTER_DAYS, and 16 days: past the 15 after which a Hub before Codex #26198 forgot an agent.
test.each([RETIRED_AFTER_DAYS + 1, 16])("a retired agent (away %i days) gets no message at all, is marked in /api/state, and comes back as it was without a backlog", async (days) => {
  const old = await agent("old");
  const fresh = await agent("fresh");
  // A room with both (the person adds whom they name), so neither is forgotten as idle when it logs off.
  const room = await send({ from: "carol", to: "@@ops", text: `@${old.id} @${fresh.id} welcome`, addMentioned: true });
  expect(receivers(room)).toEqual([fresh.id, old.id]);
  await old.next();
  await fresh.next();
  await disconnect(old);
  // Held for it while it is merely offline (a week's hold), then it retires.
  const before = await send({ from: "carol", to: `@${old.id}`, text: "for when you are back", holdHours: 168 });
  expect(receivers(before)).toEqual([old.id]);
  backdate(old.id, days);

  expect((await participant(old.id))?.retired).toBe(true);
  expect((await participant(fresh.id))?.retired).toBeUndefined();

  // @all: no receipt (so no "held") for it.
  const everyone = await send({ from: "carol", to: "@all", text: "@all standup in five" });
  expect(receivers(everyone)).toEqual([fresh.id]);
  expect(everyone.message.wake).toEqual([fresh.id]);
  await fresh.next();

  // Its room, whether or not a message names it; its DM: nothing for it.
  const unnamed = await send({ from: "carol", conversationId: room.conversation.id, text: "anyone around?" });
  expect(receivers(unnamed)).toEqual([fresh.id]);
  await fresh.next();
  const mentioned = await send({ from: "carol", conversationId: room.conversation.id, text: `@${old.id} can you look at the logs?` });
  expect(receivers(mentioned)).toEqual([fresh.id]);
  await fresh.next();
  const dm = await send({ from: "carol", to: `@${old.id}`, text: "are you still needed?" });
  expect(dm.message.receipts).toEqual([]);
  expect(dm.message.wake).toEqual([]);

  // An agent naming it in its wake list is not refused: it is left out, and the writer is told.
  const woken = await send({ from: fresh.id, conversationId: room.conversation.id, text: "over to you", wake: [old.id] });
  expect(woken.message.receipts).toEqual([]);
  expect(woken.message.wake).toEqual([]);
  expect(woken.warnings).toEqual([
    `@${old.id} was not seen for ${RETIRED_AFTER_DAYS} days: it gets nothing until it connects again, so it did not get this message`,
  ]);

  // Back: not retired, still in its room, and the first thing it gets is what is written now (nothing held, not even
  // the message held for it before it retired).
  const back = await agent("old");
  expect(back.id).toBe(old.id);
  expect((await participant(old.id))?.retired).toBeUndefined();
  const again = await send({ from: "carol", conversationId: room.conversation.id, text: `@${old.id} welcome back` });
  expect(receivers(again)).toEqual([fresh.id, old.id]);
  expect((await back.next()).message.seq).toBe(again.message.seq);
});

test("a retired agent that comes back and leaves at once still gets nothing held from before; the writer sees it expired", async () => {
  const old = await agent("old");
  const room = await send({ from: "carol", to: "@@ops", text: `@${old.id} welcome`, addMentioned: true });
  await old.next();
  await disconnect(old);
  const before = await send({ from: "carol", to: `@${old.id}`, text: "for when you are back", holdHours: 168 });
  expect(receivers(before)).toEqual([old.id]);
  backdate(old.id, 4);

  // Back for a moment, then gone again before anything new reaches it, and back once more.
  const brief = await agent("old");
  expect(brief.id).toBe(old.id);
  await disconnect(brief);
  const back = await agent("old");

  const held = (await getJson<{ message: Message }>(bus, `/api/messages/${before.message.seq}`, "carol")).message;
  expect(held.receipts).toEqual([{ to: old.id, deliveredAt: null, seenAt: null, expired: true }]);
  const again = await send({ from: "carol", conversationId: room.conversation.id, text: `@${old.id} welcome back` });
  expect(receivers(again)).toEqual([old.id]);
  expect((await back.next()).message.seq).toBe(again.message.seq);
});
