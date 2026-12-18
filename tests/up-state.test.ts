// What `agent-hub up` restores is kept by the Hub from the agents' connections (Can #33240): an agent that joins is to be
// restored; one whose last session the person quit (frame `leaving`, then close) is not; one lost any other way (a
// reboot, a crash, the network) still is.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BusServerHandle } from "@agent-bus/server";
import type { Participant, StateResponse } from "@agent-bus/protocol";
import { BusConnection } from "../packages/client/src/connection";
import { getJson, startBus } from "./helpers";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function hub(dataDir = mkdtempSync(path.join(tmpdir(), "up-state-"))): { bus: BusServerHandle; dataDir: string } {
  const bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"] });
  cleanups.push(() => bus.stop());
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  return { bus, dataDir };
}

/** An omp session in `folder` that has written a message (an agent that never took part is forgotten on logoff). */
async function session(bus: BusServerHandle, folder: string): Promise<BusConnection> {
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({ url: bus.url, host: "box", harness: "omp", path: folder, onJoined: (id) => joined.resolve(id), onDeliver: async () => {} });
  cleanups.push(() => conn.close());
  conn.connect();
  await joined.promise;
  await conn.write({ to: "@carol" }, "hello", { wake: [] });
  return conn;
}

async function agent(bus: BusServerHandle, id: string): Promise<Participant | undefined> {
  return (await getJson<StateResponse>(bus, "/api/state", "carol")).participants.find((p) => p.id === id);
}

/** The agent once `ready` holds for it (connections settle asynchronously). */
async function until(bus: BusServerHandle, id: string, ready: (p: Participant) => boolean): Promise<Participant> {
  const end = Date.now() + 5_000;
  for (;;) {
    const p = await agent(bus, id);
    if (p && ready(p)) return p;
    if (Date.now() > end) throw new Error(`@${id} never got there: ${JSON.stringify(p)}`);
    await Bun.sleep(25);
  }
}

test("quitting a session takes the agent out of what up restores; joining again puts it back", async () => {
  const { bus } = hub();
  const first = await session(bus, "/work/shop");
  expect((await until(bus, "shop", (p) => p.online)).quitAt).toBeUndefined();

  first.leave();
  const quit = await until(bus, "shop", (p) => !p.online);
  expect(quit.quitAt).toBeNumber();

  await session(bus, "/work/shop");
  expect((await until(bus, "shop", (p) => p.online)).quitAt).toBeUndefined();
});

test("a session lost without leaving stays to be restored", async () => {
  const { bus } = hub();
  const conn = await session(bus, "/work/lost");
  conn.close();
  expect((await until(bus, "lost", (p) => !p.online)).quitAt).toBeUndefined();
});

test("quitting one of two sessions keeps the agent to be restored when the other is lost", async () => {
  const { bus } = hub();
  const a = await session(bus, "/work/two");
  const b = await session(bus, "/work/two");
  await until(bus, "two", (p) => p.connections === 2);
  a.leave();
  expect((await until(bus, "two", (p) => p.connections === 1)).quitAt).toBeUndefined();
  b.close();
  expect((await until(bus, "two", (p) => !p.online)).quitAt).toBeUndefined();
});

test("a Hub from before this state counts every agent as closed until it joins again", async () => {
  const { bus, dataDir } = hub();
  const conn = await session(bus, "/work/old");
  conn.close();
  await until(bus, "old", (p) => !p.online);
  await bus.stop();
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.exec("ALTER TABLE participants DROP COLUMN quit_at");
  db.close();

  const again = hub(dataDir).bus;
  expect((await agent(again, "old"))?.quitAt).toBeNumber();
  await session(again, "/work/old");
  expect((await until(again, "old", (p) => p.online)).quitAt).toBeUndefined();
});
