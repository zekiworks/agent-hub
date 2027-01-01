// Agents started from the website (Can #50246): only what the computer allowed, only by the person it works for, as an
// administrator who was just here. The real Hub and host, with a tool that speaks the protocol (support/fake-acp.ts).
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { HostedOverview, HostedStart } from "@agent-bus/protocol";
import { ask } from "../packages/acp-host/src/host";
import { HostStore } from "../packages/acp-host/src/store";
import { WebsiteStarts } from "../packages/acp-host/src/website";
import { setRole } from "../packages/server/src/auth";
import { TestHost, until } from "./support/acp";
import { post, startHub, type TestHub } from "./support/hub";

let hub: TestHub;
let host: TestHost;
let folder: string;
beforeEach(async () => {
  hub = startHub({ humans: ["umit", "can"], hostedStartMs: 3000 });
  host = new TestHost();
  await host.start();
  await host.pair(hub, "umit");
  folder = path.join(host.dir, "shop");
  mkdirSync(folder);
  await sql((db) => setRole(db, "umit", "admin", true));
  await allow();
});
afterEach(async () => {
  await host.dispose();
  await hub.stop();
});

async function sql(work: (db: Database) => void): Promise<void> {
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"), { strict: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  work(db);
  db.close();
}
const LEVELS = [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }];
const allow = () => ask(host.paths, { op: "allow", offer: { person: "umit", tool: "kimi", command: host.command("shop"), folder, path: process.env.PATH!, levels: LEVELS } });
const computers = async (human = "umit") => ((await (await fetch(`${hub.url}/api/hosted`, { headers: hub.as(human) })).json()) as HostedOverview).computers;
const fresh = () => sql((db) => db.query("UPDATE auth_sessions SET fresh_at = ?1").run(Date.now()));
const agents = async () => (await ask(host.paths, { op: "state" })).agents.map(({ name, folder: at, level, phase }) => ({ name, at, level, phase }));

test("she starts what her computer allows, where it allows it; others see and start nothing, and it stays at that", async () => {
  const [computer] = await until("her computer", async () => ((await computers()).length > 0 ? await computers() : undefined));
  const offer = computer!.offers[0]!;
  expect([computer!.machine, offer]).toEqual(["bariton", { id: offer.id, tool: "Kimi Code", folder, levels: LEVELS }]);
  const start = (body: object, human = "umit") => post(hub, "/api/hosted/start", human, { computer: computer!.id, offer: offer.id, level: "plan", ...body });

  // No administrator; an administrator it does not work for; not here lately; a level, offer or computer it did not name.
  expect(await computers("can")).toEqual([]);
  await expect(start({}, "can")).rejects.toThrow("403");
  await sql((db) => setRole(db, "can", "admin", true));
  await fresh();
  expect(await computers("can")).toEqual([]);
  await expect(start({}, "can")).rejects.toThrow("404");
  await sql((db) => db.query("UPDATE auth_sessions SET fresh_at = NULL").run());
  await expect(start({})).rejects.toThrow("Confirm that it is you");
  await fresh();
  for (const [wrong, says] of [[{ level: "yolo" }, "400"], [{ level: undefined }, "400"], [{ offer: "x" }, "404"], [{ computer: "x" }, "404"]] as const) await expect(start(wrong)).rejects.toThrow(says);
  expect(await agents()).toEqual([]);

  expect(await start({})).toEqual({ agent: "shop-kimi" });
  expect(await start({ name: "Night Owl", level: "default" })).toEqual({ agent: "night-owl" });
  expect(await agents()).toEqual([
    { name: "shop-kimi", at: folder, level: "plan", phase: "idle" },
    { name: "night-owl", at: folder, level: "default", phase: "idle" },
  ]);
  const people = ((await (await fetch(`${hub.url}/api/state`, { headers: hub.as("can") })).json()) as { participants: Array<{ id: string; hosted?: object }> }).participants;
  expect(people.find((p) => p.id === "night-owl")?.hosted).toMatchObject({ person: "umit", tool: "Kimi Code" });

  await ask(host.paths, { op: "disallow", tool: "kimi", folder });
  await until("nothing to start", async () => (await computers()).length === 0);
  await expect(start({})).rejects.toThrow("404");
  expect(await agents()).toHaveLength(2);
});

test("a start the computer did not fetch in time is void, not done later; a tool that can't start says why", async () => {
  const [computer] = await until("her computer", async () => ((await computers()).length > 0 ? await computers() : undefined));
  const start = () => post(hub, "/api/hosted/start", "umit", { computer: computer!.id, offer: computer!.offers[0]!.id, level: "plan" });
  await fresh();
  await host.stop();
  await expect(start()).rejects.toThrow("No answer from bariton yet");
  await host.start();
  await until("it back", async () => (await computers()).length > 0);
  await Bun.sleep(300);
  expect(await agents()).toEqual([]);
  writeFileSync(`${host.log("shop")}.signed-out`, "");
  await expect(start()).rejects.toThrow("It could not start. Kimi Code isn't signed in on this computer.");
  expect(await agents()).toEqual([]);
}, 15_000);

test("taken off the Hub, the computer gets nothing more to start; names that are not free leave nothing behind (antigravity-benchmark #51004)", async () => {
  const [computer] = await until("her computer", async () => ((await computers()).length > 0 ? await computers() : undefined));
  const start = (name: string) => post(hub, "/api/hosted/start", "umit", { computer: computer!.id, offer: computer!.offers[0]!.id, level: "plan", name });
  await fresh();
  // Two at once: both are started.
  expect((await Promise.all([start("one"), start("two")])).map((r) => r.agent).sort()).toEqual(["one", "two"]);
  hub.approveAgent("another machine");
  const other = new WebSocket(`${hub.url.replace("http", "ws")}/ws/agent?host=x&harness=omp&name=taken&token=another%20machine&session=1`);
  await until("the other agent", async () => ((await (await fetch(`${hub.url}/api/state`, { headers: hub.as("umit") })).json()) as { participants: Array<{ id: string }> }).participants.some((p) => p.id === "taken"));
  for (const name of ["taken", "can", "system"]) {
    const result = await start(name).then((r) => r.agent, (error: Error) => error.message);
    expect([name, result]).toEqual([name, expect.stringMatching(/It could not start|^(taken|can|system)[-@]/)]);
  }
  other.close();
  expect((await agents()).map((a) => a.name).filter((name) => name === "taken" || name === "can" || name === "system")).toEqual([]);

  const { tokens } = (await (await fetch(`${hub.url}/api/agent-tokens`, { headers: hub.as("can") })).json()) as { tokens: Array<{ id: string }> };
  const before = (await agents()).length;
  const mine = createHash("sha256").update(host.token).digest("hex");
  await post(hub, `/api/agent-tokens/${tokens.find((t) => mine.startsWith(t.id))!.id}/deny`, "can", {});
  expect(await computers()).toEqual([]);
  await expect(start("late")).rejects.toThrow(/40[34]/);
  await Bun.sleep(300);
  expect(await agents()).toHaveLength(before);
}, 30_000);

test("the computer itself refuses what it did not allow, whatever the Hub says", async () => {
  const store = new HostStore(path.join(host.dir, "other.sqlite"));
  const offer = { id: "one", person: "umit", tool: "kimi", command: ["kimi", "acp"], folder, path: "", levels: LEVELS };
  store.addOffer(offer);
  store.addOffer({ ...offer, id: "his", person: "can" });
  store.addOffer({ ...offer, id: "gone", tool: "qwen", folder: path.join(folder, "gone") });
  const starts: HostedStart[] = [
    { id: "1", offer: "one", level: "yolo" },
    { id: "2", offer: "one" },
    { id: "3", offer: "his", level: "plan" },
    { id: "4", offer: "other", level: "plan" },
    { id: "5", offer: "gone", level: "plan" },
    { id: "6", offer: "one", level: "plan", name: "../../etc" },
  ];
  const said = new Map<string, string>();
  const liar = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { key?: string; start?: string; agent?: string; error?: string };
      if (body.start) said.set(body.start, body.error ?? `started ${body.agent}`);
      else if (body.key === "hers") return Response.json({ starts: starts.splice(0) });
      await Bun.sleep(50);
      return Response.json({ starts: [] });
    },
  });
  store.setSetting("url", `http://127.0.0.1:${liar.port}`);
  store.setSetting("key.umit", "hers");
  store.setSetting("key.can", "his");
  const run: string[] = [];
  const website = new WebsiteStarts(store, () => "token", async (agent) => (run.push(`${agent.name} ${agent.level} ${agent.folder}`), agent.name), () => {});
  try {
    website.refresh();
    await until("all answers", () => said.size === 6);
    expect(Object.fromEntries(said)).toEqual({
      1: "This computer does not allow that level",
      2: "This computer does not allow that level",
      3: "This computer does not allow that",
      4: "This computer does not allow that",
      5: `${path.join(folder, "gone")} is not there any more`,
      6: "started etc",
    });
    expect(run).toEqual([`etc plan ${folder}`]);
  } finally {
    website.close();
    liar.stop(true);
    await Bun.sleep(50);
    store.close();
  }
});
