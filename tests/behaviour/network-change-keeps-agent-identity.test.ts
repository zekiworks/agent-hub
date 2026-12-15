// An agent whose machine moves to another network (its hostname changes domain or case) rejoins the Hub as the same
// agent, while another machine working in a folder with the same path still gets an agent of its own.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startHub, type TestHub } from "../support/hub";

const repo = path.resolve(import.meta.dir, "../..");
const project = "/Users/someone/code/proj";
let hub: TestHub;
let scratch: string;
const homes: Record<string, string> = {};

// One harness session as its own process: the machine's hostname is `hostname`, its home (and agent token) `home`.
// It connects the way the omp extension in this checkout does, writes once so the agent is kept, and prints its id.
const session = `
import { BusConnection } from ${JSON.stringify(path.join(repo, "packages/client/src/connection.ts"))};
import * as os from "node:os";
const passesHost = ${readFileSync(path.join(repo, "packages/omp-extension/src/index.ts"), "utf8").includes("host: os.hostname()")};
const joined = Promise.withResolvers<string>();
const opts: Record<string, unknown> = { url: process.env.HUB_URL, harness: "omp", path: ${JSON.stringify(project)}, onDeliver: async () => {}, onJoined: joined.resolve };
if (passesHost) opts.host = os.hostname();
const conn = new BusConnection(opts as never);
conn.connect();
const id = await joined.promise;
// Today's client takes write options; older ones took file ids there.
const write = conn.write.bind(conn) as (...a: unknown[]) => Promise<unknown>;
await write({ to: "@carol" }, "taking part", { wake: [] }).catch(() => write({ to: "@carol" }, "taking part"));
console.log("JOINED " + id);
conn.close();
process.exit(0);
`;
// Gives the session process the machine's hostname, as a real machine on that network would report it.
const hostnamePreload = `
import { mock } from "bun:test";
import * as real from "node:os";
const name = process.env.MACHINE_HOSTNAME!;
const os = { ...real, hostname: () => name };
mock.module("node:os", () => ({ ...os, default: os }));
mock.module("os", () => ({ ...os, default: os }));
`;

async function runSession(machine: "A" | "B", hostname: string): Promise<string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^AGENT_(HUB|BUS)_/.test(k)) env[k] = v;
  Object.assign(env, { HOME: homes[machine], HUB_URL: hub.url, MACHINE_HOSTNAME: hostname });
  const proc = Bun.spawn(["bun", "--preload", path.join(scratch, "hostname.ts"), path.join(scratch, "session.ts")], {
    env,
    cwd: scratch,
    stdout: "pipe",
    stderr: "pipe",
  });
  // Watchdog only: a session that never joins is killed so the test reports it instead of hanging.
  const timer = setTimeout(() => proc.kill(), 10_000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  clearTimeout(timer);
  const id = /^JOINED (.+)$/m.exec(out)?.[1];
  if (!id) throw new Error(`session on ${hostname} did not join:\n${out}\n${err}`);
  return id;
}

async function agentsInProject(): Promise<string[]> {
  const res = await fetch(`${hub.url}/api/state?as=carol`, { headers: hub.as("carol") });
  const state = (await res.json()) as { participants: { id: string; kind: string; path?: string }[] };
  return state.participants.filter((p) => p.kind === "agent" && p.path === project).map((p) => p.id);
}

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "network-change-"));
  writeFileSync(path.join(scratch, "session.ts"), session);
  writeFileSync(path.join(scratch, "hostname.ts"), hostnamePreload);
  hub = startHub({ humans: ["carol"] });
  for (const machine of ["A", "B"]) {
    const token = `machine-${machine}-${crypto.randomUUID()}`;
    homes[machine] = path.join(scratch, `home-${machine}`);
    mkdirSync(path.join(homes[machine], ".agent-bus"), { recursive: true });
    writeFileSync(path.join(homes[machine], ".agent-bus", "agent-token"), token, { mode: 0o600 });
    hub.approveAgent(token);
  }
});
afterAll(async () => {
  await hub.stop();
  rmSync(scratch, { recursive: true, force: true });
  rmSync(hub.dataDir, { recursive: true, force: true });
});

test("machine changing networks keeps its agent identity_case027", async () => {
  const first = await runSession("A", "MacBook-Pro-2.local");
  // Same laptop, now on the home network.
  expect(await runSession("A", "macbook-pro-2.home")).toBe(first);
  expect(await agentsInProject()).toEqual([first]);
  // A different machine, with its own token, in a folder at the same path is another agent.
  const other = await runSession("B", "other-mac.home");
  expect(other).not.toBe(first);
  expect((await agentsInProject()).sort()).toEqual([first, other].sort());
}, 30_000);
