// `agent-hub serve --tasks` (Ümit #33323, #34016): one Hub process brings its Tasks service with it, so an installed Hub
// has bugs, approvals and Inbox tasks; the service comes back if it ends, and never outlives the Hub.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HumanAuth } from "../packages/server/src/auth";
import { startBus } from "./helpers";

const BIN = path.join(import.meta.dir, "../packages/cli/src/bin.ts");
const dirs: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];

afterEach(() => {
  for (const p of procs.splice(0)) p.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A Hub from the CLI on a free port; resolves with its URL and the Tasks service's, from what it prints. */
async function serve(...extra: string[]) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "serve-tasks-"));
  dirs.push(dataDir);
  const proc = Bun.spawn([process.execPath, "run", BIN, "serve", "--host", "127.0.0.1", "--port", "0", "--humans", "carol", "--data-dir", dataDir, ...extra], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, TASK_EXT_SECRET_FILE: path.join(dataDir, "not-this-one.secret") },
  });
  procs.push(proc);
  let out = "";
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const lines = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      out += decoder.decode(value, { stream: true });
    }
  })();
  for (let i = 0; i < 200 && !/Agent Hub listening on (\S+)/.test(out); i++) await Bun.sleep(50);
  const url = /Agent Hub listening on (\S+)/.exec(out)?.[1];
  if (!url) throw new Error(`no Hub: ${out}${await new Response(proc.stderr).text()}`);
  const db = new Database(path.join(dataDir, "message-bus.sqlite"), { strict: true });
  db.exec("PRAGMA busy_timeout = 5000;"); // The running Hub writes, too.
  const session = new HumanAuth(db, { rpId: "localhost", origins: () => [], humans: ["carol"] }).signIn("carol", "test");
  db.close();
  const tasks = () => fetch(`${url}/api/tasks`, { headers: { Authorization: `Bearer ${session}` } });
  return { proc, url, dataDir, tasks, out: () => out, lines };
}

/** The pids of the Tasks services whose parent is `pid`. */
function tasksOf(pid: number): number[] {
  const ps = Bun.spawnSync(["pgrep", "-P", String(pid), "-f", "task-ext/src/server.ts"]).stdout.toString();
  return ps.split(/\s+/).filter(Boolean).map(Number);
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("serve --tasks: the Hub has its Tasks service on its own data, which comes back if it ends; without it there is none", async () => {
  const plain = await serve();
  expect((await plain.tasks()).status).toBe(503);

  const hub = await serve("--tasks");
  const res = await hub.tasks();
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ open: 0 });
  // Its database and secret are in the Hub's data folder (not TASK_EXT_SECRET_FILE from the environment).
  expect(await Bun.file(path.join(hub.dataDir, "task-ext", "tasks.sqlite")).exists()).toBe(true);
  expect(await Bun.file(path.join(hub.dataDir, "task-extension.secret")).exists()).toBe(true);
  expect(await Bun.file(path.join(hub.dataDir, "not-this-one.secret")).exists()).toBe(false);

  const [first] = tasksOf(hub.proc.pid);
  expect(first).toBeGreaterThan(0);
  process.kill(first!, "SIGKILL");
  let again: number[] = [];
  for (let i = 0; i < 100 && (again.length === 0 || again[0] === first); i++) {
    await Bun.sleep(100);
    again = tasksOf(hub.proc.pid);
  }
  expect(again[0]).not.toBe(first);
  let status = 0;
  for (let i = 0; i < 50 && status !== 200; i++) {
    await Bun.sleep(100);
    status = (await hub.tasks()).status;
  }
  expect(status).toBe(200);
}, 60_000);

test("serve --tasks: while its Tasks service is down and another process holds its port, the Hub sends that process nothing", async () => {
  const hub = await serve("--tasks");
  expect((await hub.tasks()).status).toBe(200);
  const port = Number(/task-ext on http:\/\/127\.0\.0\.1:(\d+)/.exec(hub.out())?.[1]);
  expect(port).toBeGreaterThan(0);
  const [first] = tasksOf(hub.proc.pid);
  process.kill(first!, "SIGKILL");
  for (let i = 0; i < 50 && alive(first!); i++) await Bun.sleep(20);
  // Another process takes the port before the service is started again (2 s later).
  const heard: string[] = [];
  let squatter: ReturnType<typeof Bun.serve> | undefined;
  for (let i = 0; i < 50 && !squatter; i++) {
    try {
      squatter = Bun.serve({ hostname: "127.0.0.1", port, fetch: (req) => (heard.push(new URL(req.url).pathname), Response.json({ open: 99 })) });
    } catch {
      await Bun.sleep(20);
    }
  }
  expect(squatter).toBeDefined();
  try {
    for (let i = 0; i < 5; i++) {
      expect((await hub.tasks()).status).toBe(503);
      await Bun.sleep(600);
    }
    expect(heard).toEqual([]);
  } finally {
    squatter?.stop(true);
  }
  // Once the port is free the service listens there again, and the Hub uses it.
  let status = 0;
  for (let i = 0; i < 150 && status !== 200; i++) {
    await Bun.sleep(100);
    status = (await hub.tasks()).status;
  }
  expect(status).toBe(200);
  expect(heard).toEqual([]);
}, 60_000);

test("serve --tasks: stopping the Hub stops its Tasks service; a Hub killed outright leaves it for a second at most", async () => {
  const stopped = await serve("--tasks");
  const [a] = tasksOf(stopped.proc.pid);
  stopped.proc.kill("SIGTERM");
  expect(await stopped.proc.exited).toBe(0);
  expect(alive(a!)).toBe(false);

  const killed = await serve("--tasks");
  const [b] = tasksOf(killed.proc.pid);
  killed.proc.kill("SIGKILL");
  await killed.proc.exited;
  for (let i = 0; i < 30 && alive(b!); i++) await Bun.sleep(100);
  expect(alive(b!)).toBe(false);
}, 60_000);

test("serve --tasks with --existing-data on a folder without a Hub starts nothing and creates nothing there", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "serve-tasks-"));
  dirs.push(dataDir);
  const empty = path.join(dataDir, "unmounted");
  const run = Bun.spawnSync([process.execPath, "run", BIN, "serve", "--port", "0", "--humans", "carol", "--data-dir", empty, "--existing-data", "--tasks"], { stderr: "pipe" });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("No Hub database");
  expect(await Bun.file(path.join(empty, "task-ext", "tasks.sqlite")).exists()).toBe(false);
  expect(Bun.spawnSync(["test", "-e", empty]).exitCode).toBe(1);
}, 30_000);

test("tasks the Hub holds reach a Tasks service that starts after the Hub (or comes back mid-replay): the replay is tried again", async () => {
  const { startHub } = await import("./support/hub");
  const { BusConnection } = await import("../packages/client/src/connection");
  const dataDir = mkdtempSync(path.join(tmpdir(), "serve-tasks-replay-"));
  dirs.push(dataDir);
  const ext = (port: number) => {
    const proc = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../packages/task-ext/src/server.ts")], {
      env: { ...process.env, TASK_EXT_PORT: String(port), AGENT_HUB_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "inherit",
    });
    procs.push(proc);
    return proc;
  };
  const freePort = (): number => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port as number;
    probe.stop(true);
    return port;
  };
  const token = `replay-${crypto.randomUUID()}`;
  const bugsOf = async (hub: { url: string; as(human: string): Record<string, string> }) =>
    ((await (await fetch(`${hub.url}/api/bugs`, { headers: hub.as("maya") })).json()) as { messages?: { seq: number }[] }).messages ?? [];

  // A bug filed while the Hub had its Tasks service.
  const port = freePort();
  let tasks = ext(port);
  await Bun.sleep(1500);
  const first = startHub({ humans: ["maya"], dataDir, taskExtension: `http://127.0.0.1:${port}` });
  first.approveAgent(token);
  const joined = Promise.withResolvers<string>();
  const agent = new BusConnection({ url: first.url, host: "h", harness: "omp", path: "/work/shop", token, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  agent.connect();
  await joined.promise;
  await agent.write({ to: "@@shop" }, "here", { wake: [] });
  const bug = (await agent.write({ to: "@@shop" }, "Coupons apply to gift cards", { wake: [], task: { type: "bug" } })).message.seq;
  expect((await bugsOf(first)).map((b) => b.seq)).toContain(bug);
  agent.close();
  await first.stop();
  tasks.kill();
  await tasks.exited;

  // Its database lost; the Hub starts before its Tasks service is there, which comes a few seconds later.
  rmSync(path.join(dataDir, "task-ext"), { recursive: true, force: true });
  const second = startHub({ humans: ["maya"], dataDir, taskExtension: `http://127.0.0.1:${port}` });
  try {
    await Bun.sleep(1500);
    tasks = ext(port);
    let seen: number[] = [];
    for (let i = 0; i < 100 && !seen.includes(bug); i++) {
      await Bun.sleep(200);
      seen = (await bugsOf(second).catch(() => [])).map((b) => b.seq);
    }
    expect(seen).toContain(bug);
  } finally {
    await second.stop();
  }
}, 60_000);

test("a Hub whose Tasks service is not ready asks its address nothing, not even for its manifest, until it is", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "serve-tasks-ready-"));
  dirs.push(dataDir);
  const heard: string[] = [];
  const squatter = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (heard.push(new URL(req.url).pathname), new Response("no", { status: 500 })) });
  let ready = false;
  const bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"], taskExtension: `http://127.0.0.1:${squatter.port}`, taskExtensionReady: () => ready });
  try {
    // The Hub's start tries again (1 s, then 2 s): none of it reaches the address.
    await Bun.sleep(3500);
    expect(heard).toEqual([]);
    ready = true;
    for (let i = 0; i < 100 && heard.length === 0; i++) await Bun.sleep(100);
    expect(heard[0]).toBe("/bus-extension.json");
  } finally {
    await bus.stop();
    squatter.stop(true);
  }
}, 30_000);
