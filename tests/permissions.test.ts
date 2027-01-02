// A tool's "may I run this?" relayed to a person (Ümit #33599; Codex #33748, #33749, #33751, #33752): the approval's
// message says only that the agent asks to run something; the command is shown only to the signed-in person asked and
// dropped once decided; ✓ needs the request's id and counts only before the deadline; a request nobody decides expires
// and its approval is withdrawn, also when the extension was away; an interrupted decision settles from the approval;
// the hook (agent-hub permission) answers Deny for anything but a ✓ by the person asked, from its Hub, seen in time.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, PermissionDetail, PermissionRequestBody, PermissionRequestCreated, PermissionStatus } from "@agent-bus/protocol";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { permissionHook } from "../packages/cli/src/permission";
import { setRole } from "../packages/server/src/auth";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `relay-${crypto.randomUUID()}`;
const OTHER_TOKEN = `other-${crypto.randomUUID()}`;
const FOLDER = "/work/relay";
const QWEN_FOLDER = "/work/relayq";
let dataDir: string;
let taskExt: TaskExtension;
let proxy: ReturnType<typeof Bun.serve>;
/** The Tasks service, as the Hub reaches it: an answer held back (ms), lost once after doing it, or refused. */
const faults = { delayDone: 0, loseDone: 0, refuseCancel: false, loseCancel: 0, lookupDown: false, delayLookup: 0, holdDone: undefined as Promise<void> | undefined, doneHeld: undefined as (() => void) | undefined };
let hub: TestHub;
let agent: { id: string; connection: BusConnection; deliveries: Delivery[] };
let qwen: { id: string; connection: BusConnection };
let other: { id: string; connection: BusConnection };
let tokenFile: string;

async function join(token: string, folder: string, harness: string, deliveries: Delivery[] = []): Promise<{ id: string; connection: BusConnection }> {
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness, path: folder, token, onDeliver: async (d) => void deliveries.push(d), onJoined: (id) => joined.resolve(id) });
  connection.connect();
  return { id: await joined.promise, connection };
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "permissions-"));
  taskExt = await startTaskExtension(dataDir);
  proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (faults.refuseCancel && url.pathname === "/actions/cancel") return new Response("down", { status: 503 });
      if (faults.lookupDown && url.pathname === "/operations/lookup") return new Response("down", { status: 503 });
      if (faults.delayLookup && url.pathname === "/operations/lookup") await Bun.sleep(faults.delayLookup);
      if (faults.delayDone && url.pathname === "/actions/done") await Bun.sleep(faults.delayDone);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const answer = await fetch(`${taskExt.url.replace(/\/$/, "")}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      // Done by Tasks, its answer lost on the way back (`loseDone`/`loseCancel` times).
      // Done by Tasks, its answer held back until released.
      if (faults.holdDone && url.pathname === "/actions/done" && answer.ok) {
        const text = await answer.text();
        faults.doneHeld?.();
        await faults.holdDone;
        return new Response(text, { status: answer.status, headers: { "Content-Type": "application/json" } });
      }
      if (faults.loseDone > 0 && url.pathname === "/actions/done" && answer.ok) {
        faults.loseDone--;
        return new Response("connection reset", { status: 503 });
      }
      if (faults.loseCancel > 0 && url.pathname === "/actions/cancel" && answer.ok) {
        faults.loseCancel--;
        return new Response("connection reset", { status: 503 });
      }
      return answer;
    },
  });
  hub = startHub({ humans: ["maya", "uma"], dataDir, taskExtension: `http://127.0.0.1:${proxy.port}` });
  hub.approveAgent(TOKEN);
  hub.approveAgent(OTHER_TOKEN);
  // The Hub loads the Tasks service's manifest after it starts listening; an ask before that is refused (503) as if
  // approvals were not supported. Ready once the Hub lists Tasks' "task" command to a signed-in person.
  await until(async () => {
    const state = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") })).json()) as { commands?: { name: string }[] };
    return (state.commands ?? []).some((c) => c.name === "task");
  }, 10_000);
  const deliveries: Delivery[] = [];
  agent = { ...(await join(TOKEN, FOLDER, "codex", deliveries)), deliveries };
  qwen = await join(TOKEN, QWEN_FOLDER, "qwen");
  other = await join(OTHER_TOKEN, "/work/other", "codex");
  tokenFile = path.join(dataDir, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
}, 30_000);

afterAll(async () => {
  for (const a of [agent, qwen, other]) a?.connection.close();
  await hub?.stop();
  proxy?.stop(true);
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const request = (over: Partial<PermissionRequestBody> = {}): PermissionRequestBody => ({
  path: FOLDER,
  to: "maya",
  tool: "Bash",
  command: "echo hub-probe-secret >> /tmp/x",
  cwd: FOLDER,
  session: "s-1",
  harness: "codex",
  waitMs: 30_000,
  ...over,
});
const ask = async (body: PermissionRequestBody, headers: Record<string, string> = { "X-Agent-Token": TOKEN }) =>
  fetch(`${hub.url}/api/permissions`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const asked = async (body: PermissionRequestBody = request()): Promise<PermissionRequestCreated> => {
  const res = await ask(body);
  expect(res.status).toBe(200);
  return (await res.json()) as PermissionRequestCreated;
};
const status = async (id: string, token = TOKEN) => fetch(`${hub.url}/api/permissions/${id}/status`, { headers: { "X-Agent-Token": token } });
const stateOf = async (id: string): Promise<PermissionStatus> => (await (await status(id)).json()) as PermissionStatus;
const detail = (seq: number, headers: Record<string, string>) => fetch(`${hub.url}/api/permissions?task=${seq}`, { headers });
const decide = (seq: number, action: "done" | "reject" | "read", person: string, extra: Record<string, unknown> = {}) =>
  fetch(`${hub.url}/api/tasks/${seq}/${action}`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as(person) }, body: JSON.stringify({ from: person, ...extra }) });
const message = async (seq: number): Promise<Message> => (await agent.connection.message(seq)).message;
const raw = <T>(work: (db: Database) => T): T => {
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  try {
    return work(db);
  } finally {
    db.close();
  }
};
async function until(ready: () => Promise<boolean>, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await ready()) return;
  throw new Error("not in time");
}

test("the message says only that it asks; the command is for the person asked alone; ✓ needs the request's id; the hook sees it allowed", async () => {
  const created = await asked();
  const posted = await message(created.seq);
  expect(JSON.stringify(posted)).not.toContain("hub-probe-secret");
  expect(posted.task?.assignees.map((a) => [a.id, a.state])).toEqual([["maya", "open"]]);
  // Maya, signed in, sees it whole, never cached; Uma (even reading every conversation) and agents do not.
  const res = await detail(created.seq, hub.as("maya"));
  expect(res.headers.get("cache-control")).toBe("no-store");
  const seen = (await res.json()) as PermissionDetail;
  expect([seen.id, seen.command, seen.cwd, seen.agent, seen.state]).toEqual([created.id, "echo hub-probe-secret >> /tmp/x", FOLDER, agent.id, "pending"]);
  expect((await detail(created.seq, hub.as("uma"))).status).toBe(404);
  raw((db) => setRole(db, "uma", "universal_reader", true));
  expect((await detail(created.seq, hub.as("uma"))).status).toBe(404);
  expect((await detail(created.seq, { "X-Agent-Token": TOKEN })).status).toBe(403);
  expect((await detail(created.seq, { "X-Agent-Token": OTHER_TOKEN })).status).toBe(403);
  // Its state is for its own machine's hook only.
  expect((await status(created.id, OTHER_TOKEN)).status).toBe(404);
  expect((await status(created.id)).headers.get("cache-control")).toBe("no-store");
  // ✓ without the id the card showed, or with another, is refused: nothing approves it unseen.
  expect((await decide(created.seq, "done", "maya")).status).toBe(409);
  expect((await decide(created.seq, "done", "maya", { permission_id: crypto.randomUUID() })).status).toBe(409);
  expect((await stateOf(created.id)).state).toBe("pending");
  const before = agent.deliveries.length;
  expect((await decide(created.seq, "done", "maya", { permission_id: created.id })).status).toBe(200);
  expect(await stateOf(created.id)).toEqual({ id: created.id, state: "allowed", by: "maya" });
  // Decided: the command is no longer kept; a second decision is refused.
  const after = (await (await detail(created.seq, hub.as("maya"))).json()) as PermissionDetail;
  expect([after.state, after.command, after.cwd]).toEqual(["allowed", undefined, undefined]);
  expect((await decide(created.seq, "reject", "maya")).status).not.toBe(200);
  // Its notice wakes nobody: the hook waits for the answer, the agent's session is not started.
  await Bun.sleep(300);
  expect(agent.deliveries.slice(before).filter((d) => d.wake)).toEqual([]);
});

test("nobody decides: it expires at its deadline, its approval is withdrawn, a late ✓ or ✕ is refused", async () => {
  const created = await asked(request({ waitMs: 1000 }));
  await Bun.sleep(2600);
  expect((await stateOf(created.id)).state).toBe("expired");
  expect((await message(created.seq)).task?.assignees[0]?.state).toBe("withdrawn");
  expect((await decide(created.seq, "done", "maya", { permission_id: created.id })).status).not.toBe(200);
  expect((await decide(created.seq, "reject", "maya")).status).not.toBe(200);
  expect((await stateOf(created.id)).state).toBe("expired");
});

test("two identical calls are two requests, each decided on its own; ✕ denies; a hook that gives up withdraws its own", async () => {
  const [first, second, third] = [await asked(), await asked(), await asked()];
  expect(new Set([first.id, second.id, third.id]).size).toBe(3);
  expect(new Set([first.seq, second.seq, third.seq]).size).toBe(3);
  expect((await decide(first.seq, "reject", "maya", { reason: "not now" })).status).toBe(200);
  // The first's id does not approve the second.
  expect((await decide(second.seq, "done", "maya", { permission_id: first.id })).status).toBe(409);
  expect((await decide(second.seq, "done", "maya", { permission_id: second.id })).status).toBe(200);
  expect(await stateOf(first.id)).toEqual({ id: first.id, state: "denied", by: "maya" });
  expect(await stateOf(second.id)).toEqual({ id: second.id, state: "allowed", by: "maya" });
  const gone = await fetch(`${hub.url}/api/permissions/${third.id}/withdraw`, { method: "POST", headers: { "X-Agent-Token": TOKEN } });
  expect(((await gone.json()) as PermissionStatus).state).toBe("withdrawn");
  expect((await message(third.seq)).task?.assignees[0]?.state).toBe("withdrawn");
  expect((await decide(third.seq, "done", "maya", { permission_id: third.id })).status).not.toBe(200);
  // A withdraw after a decision changes nothing.
  const late = await fetch(`${hub.url}/api/permissions/${second.id}/withdraw`, { method: "POST", headers: { "X-Agent-Token": TOKEN } });
  expect(((await late.json()) as PermissionStatus).state).toBe("allowed");
});

test("refused before anything is posted: too long to show whole, not the session's own folder or tool, an agent asked, a person posting", async () => {
  expect((await ask(request({ command: "x".repeat(9000) }))).status).toBe(413);
  expect((await ask(request({ path: "/work/nobody" }))).status).toBe(403);
  // A folder inside the agent's is not its session's.
  expect((await ask(request({ path: `${FOLDER}/sub` }))).status).toBe(403);
  // Another tool's session in that folder is not this agent.
  expect((await ask(request({ harness: "qwen" }))).status).toBe(403);
  expect((await ask(request({ to: other.id }))).status).toBe(400);
  expect((await ask(request({ waitMs: 10 }))).status).toBe(400);
  expect((await ask(request(), hub.as("maya"))).status).toBe(403);
});

test("the Tasks service slow: not confirmed, kept taken, then settled from what Tasks made; its answer lost once: replayed, decided once", async () => {
  const slow = await asked();
  faults.delayDone = 2500;
  try {
    expect((await decide(slow.seq, "done", "maya", { permission_id: slow.id })).status).toBe(502);
  } finally {
    faults.delayDone = 0;
  }
  // Tasks made it after the Hub stopped waiting: the Hub finds that very decision, never a second one.
  expect((await stateOf(slow.id)).state).toBe("deciding");
  await until(async () => (await stateOf(slow.id)).state === "allowed", 12_000);
  const lost = await asked();
  faults.loseDone = 1;
  expect((await decide(lost.seq, "done", "maya", { permission_id: lost.id })).status).toBe(200);
  expect(faults.loseDone).toBe(0);
  expect(await stateOf(lost.id)).toEqual({ id: lost.id, state: "allowed", by: "maya" });
  expect((await message(lost.seq)).task?.assignees[0]?.state).toBe("done");
  expect([await mayDo(slow.seq), await mayDo(lost.seq)]).toEqual([[[], []], [[], []]]);
}, 30_000);

test("an interrupted decision settles from the approval; an expiry while Tasks is away withdraws the approval once it is back", async () => {
  const open = await asked();
  const approved = await asked();
  expect((await decide(approved.seq, "done", "maya", { permission_id: approved.id })).status).toBe(200);
  // As if the Hub had stopped after taking each for a decision a minute ago.
  raw((db) => db.query("UPDATE permission_requests SET state = 'deciding', decided_at = ?2 WHERE id IN (?1, ?3)").run(open.id, Date.now() - 60_000, approved.id));
  await until(async () => (await stateOf(open.id)).state === "pending" && (await stateOf(approved.id)).state === "allowed");

  faults.refuseCancel = true;
  const away = await asked(request({ waitMs: 1000 }));
  try {
    await until(async () => (await stateOf(away.id)).state === "expired");
    await Bun.sleep(1200);
    expect((await message(away.seq)).task?.assignees[0]?.state).toBe("open");
  } finally {
    faults.refuseCancel = false;
  }
  await until(async () => (await message(away.seq)).task?.assignees[0]?.state === "withdrawn");
  expect((await decide(away.seq, "done", "maya", { permission_id: away.id })).status).not.toBe(200);
}, 30_000);

const qwenCall = (command: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "q-1", cwd: QWEN_FOLDER, hook_event_name: "PermissionRequest", tool_name: "run_shell_command", tool_input: { command }, ...over });

/** Decides the next request asked of Maya as her card would (with the id it showed), `wait` ms before its deadline. */
async function answerNext(action: "done" | "reject", beforeDeadline?: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const inbox = (await (await fetch(`${hub.url}/api/tasks?box=mine&state=open`, { headers: hub.as("maya") })).json()) as { messages: Message[] };
    const open = inbox.messages.find((m) => m.from === qwen.id && m.task?.type === "approval");
    if (open) {
      const seen = (await (await detail(open.seq, hub.as("maya"))).json()) as PermissionDetail;
      if (beforeDeadline !== undefined) await Bun.sleep(Math.max(0, seen.expiresAt - beforeDeadline - Date.now()));
      expect((await decide(open.seq, action, "maya", action === "done" ? { permission_id: seen.id } : {})).status).toBe(200);
      return;
    }
    await Bun.sleep(100);
  }
  throw new Error("no request came");
}
const hookFor = (input: string, budget = 9000, url = hub.url, signal?: AbortSignal) =>
  permissionHook("qwen", "maya", url, input, { deadline: performance.now() + budget, token: TOKEN, ...(signal ? { signal } : {}) }).then((a) => a.hookSpecificOutput.decision);

test("the hook: Allow for a ✓ in time, even in its last moment; ✕, no answer, an unreachable Hub, what it cannot show: Deny", async () => {
  const allowed = hookFor(qwenCall("echo one"));
  await answerNext("done");
  expect(await allowed).toEqual({ behavior: "allow" });
  // Approved 300 ms before the Hub's deadline: still seen in time.
  const last = hookFor(qwenCall("echo last"));
  await answerNext("done", 300);
  expect(await last).toEqual({ behavior: "allow" });
  const denied = hookFor(qwenCall("echo two"));
  await answerNext("reject");
  expect(await denied).toEqual({ behavior: "deny", message: "Denied in Agent Hub by @maya." });
  expect(await hookFor(qwenCall("echo three"), 8000)).toEqual({ behavior: "deny", message: "Nobody decided in Agent Hub in time. Denied." });
  // Its approval is withdrawn: nothing is left to approve.
  const left = (await (await fetch(`${hub.url}/api/tasks?box=mine&state=open`, { headers: hub.as("maya") })).json()) as { messages: Message[] };
  expect(left.messages.filter((m) => m.from === qwen.id)).toEqual([]);
  expect((await hookFor(qwenCall("echo four"), 9000, "http://127.0.0.1:9")).behavior).toBe("deny");
  for (const input of [
    JSON.stringify({ session_id: "q-1", cwd: QWEN_FOLDER, tool_name: "write_file", tool_input: { file_path: "/tmp/a" } }),
    qwenCall("echo", { session_id: undefined }),
    qwenCall("echo", { tool_input: { command: "echo", sandbox: "off" } }),
    qwenCall("echo", { agent_id: "helper-1" }),
    qwenCall("echo", { tool_input: { command: "echo", directory: "sub" } }),
    qwenCall("echo", { tool_input: { command: "echo", is_background: true } }),
    "not json",
  ]) {
    expect((await hookFor(input)).behavior).toBe("deny");
  }
}, 60_000);

/** A Hub that answers as told, to check what the hook trusts. */
function fakeHub(answer: (url: URL) => Promise<Response> | Response): { url: string; stop: () => void; withdrawn: () => number } {
  let withdrawn = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/withdraw")) withdrawn++;
      return answer(url);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true), withdrawn: () => withdrawn };
}

test("the hook trusts only its Hub's own answer: no redirect, no malformed success, a ✓ only by the person asked for this request; a slow Hub, a stop: Deny", async () => {
  const id = crypto.randomUUID();
  const created = Response.json({ id, seq: 7, expiresAt: Date.now() + 5000 });
  const cases: Array<[string, (url: URL) => Response | Promise<Response>]> = [
    ["redirect", (url) => (url.pathname === "/api/permissions" ? Response.redirect(`${hub.url}/api/permissions`, 307) : new Response("", { status: 404 }))],
    ["malformed", () => Response.json({ id: "x" })],
    ["no by", (url) => (url.pathname === "/api/permissions" ? created.clone() : Response.json({ id, state: "allowed" }))],
    ["someone else", (url) => (url.pathname === "/api/permissions" ? created.clone() : Response.json({ id, state: "allowed", by: "eve" }))],
    ["another request", (url) => (url.pathname === "/api/permissions" ? created.clone() : Response.json({ id: crypto.randomUUID(), state: "allowed", by: "maya" }))],
    ["slow", async (url) => {
      if (url.pathname === "/api/permissions") await Bun.sleep(1800);
      return url.pathname === "/api/permissions" ? created.clone() : Response.json({ id, state: "allowed", by: "maya" });
    }],
  ];
  for (const [name, answer] of cases) {
    const fake = fakeHub(answer);
    try {
      const got = await hookFor(qwenCall("echo fake"), 7000, fake.url);
      expect([name, got.behavior]).toEqual([name, "deny"]);
      if (name === "slow") expect(fake.withdrawn()).toBe(1);
    } finally {
      fake.stop();
    }
  }
  // Stopped while waiting: Deny, and the request withdrawn.
  const stop = new AbortController();
  const waiting = hookFor(qwenCall("echo stop"), 9000, hub.url, stop.signal);
  await Bun.sleep(800);
  stop.abort();
  expect(await waiting).toEqual({ behavior: "deny", message: "Stopped before anyone decided in Agent Hub. Denied." });
}, 60_000);

test("the command: stopped while its stdin is still open, it answers Deny at once and exits 0", async () => {
  const child = Bun.spawn(["bun", path.join(import.meta.dir, "../packages/cli/src/bin.ts"), "permission", "--tool", "qwen", "--to", "maya", "--url", hub.url], {
    env: { ...process.env, AGENT_HUB_TOKEN_FILE: tokenFile },
    stdin: "pipe",
    stdout: "pipe",
  });
  await Bun.sleep(1500);
  child.kill("SIGTERM");
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(code).toBe(0);
  expect(JSON.parse(out).hookSpecificOutput.decision).toEqual({ behavior: "deny", message: "Stopped before anyone decided in Agent Hub. Denied." });
  // An address that is not the owner's choice of a safe one: a Deny too.
  const bad = Bun.spawn(["bun", path.join(import.meta.dir, "../packages/cli/src/bin.ts"), "permission", "--tool", "qwen", "--to", "maya", "--url", "http://example.com"], { stdin: new Blob([qwenCall("echo")]), stdout: "pipe", stderr: "pipe" });
  expect(JSON.parse(await new Response(bad.stdout).text()).hookSpecificOutput.decision.behavior).toBe("deny");
}, 30_000);

test("answers lost after Tasks made them: a ✓ whose both answers were lost is found and settled, in time or noted as too late; a lost withdrawal is found too", async () => {
  // In time: taken, Tasks made it, both answers lost; the Hub asks Tasks for that decision and settles it allowed.
  const kept = await asked();
  faults.loseDone = 2;
  expect((await decide(kept.seq, "done", "maya", { permission_id: kept.id })).status).toBe(502);
  expect((await stateOf(kept.id)).state).toBe("deciding");
  // Her Inbox says meanwhile that she has read it (Codex #51425).
  expect((await decide(kept.seq, "read", "maya")).status).toBe(200);
  expect(await mayDo(kept.seq)).toEqual([[], []]);
  await until(async () => (await stateOf(kept.id)).state === "allowed", 12_000);
  expect((await message(kept.seq)).task?.assignees[0]?.state).toBe("done");
  // Too late for the hook: never an Allow; the approval shows it was approved, with why nothing came of it.
  const late = await asked(request({ waitMs: 1000 }));
  faults.loseDone = 2;
  expect((await decide(late.seq, "done", "maya", { permission_id: late.id })).status).toBe(502);
  await until(async () => (await stateOf(late.id)).state !== "deciding", 12_000);
  expect((await stateOf(late.id)).state).toBe("expired");
  // The task and its note are settled after the approval, asynchronously: waited for, not sampled.
  await until(async () => (await message(late.seq)).task?.assignees[0]?.state === "done", 8000);
  const tooLate = async () =>
    (await agent.connection.history({ conversationId: (await message(late.seq)).conversationId }, 50, false)).messages.some(
      (m) => m.quote?.seq === late.seq && m.text.includes("This came too late: the tool had been told no."),
    );
  await until(tooLate, 8000);
  expect((await message(late.seq)).task?.assignees[0]?.state).toBe("done");
  expect(await tooLate()).toBe(true);
  expect([await mayDo(kept.seq), await mayDo(late.seq)]).toEqual([[[], []], [[], []]]);
  // A withdrawal made by Tasks whose answer was lost: found again (the same one), the approval withdrawn in both.
  faults.loseCancel = 1;
  const away = await asked(request({ waitMs: 1000 }));
  await until(async () => (await message(away.seq)).task?.assignees[0]?.state === "withdrawn", 8000);
  expect(faults.loseCancel).toBe(0);
  expect((await stateOf(away.id)).state).toBe("expired");
}, 60_000);

/** What maya may still do with approval `seq`, by its message and by her Inbox's copy: nothing once a tool ran (Codex #51414). */
const mayDo = async (seq: number): Promise<string[][]> => {
  const { messages } = (await (await fetch(`${hub.url}/api/tasks?box=mine&state=all`, { headers: hub.as("maya") })).json()) as { messages: Message[] };
  return [await message(seq), messages.find((m) => m.seq === seq)].map((m) => m!.ext!.task!.allowed.maya ?? []);
};

const tooLateNotes = async (seq: number) =>
  (await agent.connection.history({ conversationId: (await message(seq)).conversationId }, 200, false)).messages.filter(
    (m) => m.quote?.seq === seq && m.text.includes("This came too late")
  ).length;

test("both answers lost and Tasks away past the deadline: what it asked is dropped, never allowed; once back, the approval shows it, as too late", async () => {
  const away = await asked(request({ waitMs: 1500 }));
  faults.loseDone = 2;
  faults.lookupDown = true;
  try {
    expect((await decide(away.seq, "done", "maya", { permission_id: away.id })).status).toBe(502);
    expect((await stateOf(away.id)).state).toBe("deciding");
    await until(async () => (await stateOf(away.id)).state === "expired", 10_000);
    const seen = (await (await detail(away.seq, hub.as("maya"))).json()) as PermissionDetail;
    expect([seen.state, seen.command, seen.cwd]).toEqual(["expired", undefined, undefined]);
    await Bun.sleep(1500);
    expect((await stateOf(away.id)).state).toBe("expired");
  } finally {
    faults.lookupDown = false;
  }
  await until(async () => (await message(away.seq)).task?.assignees[0]?.state === "done", 10_000);
  expect((await stateOf(away.id)).state).toBe("expired");
  expect(await tooLateNotes(away.seq)).toBe(1);
}, 40_000);

test("a lookup that starts before the hook stops looking and answers after: expired, never allowed, shown once whatever sweeps overlap", async () => {
  const edge = await asked(request({ waitMs: 5500 }));
  faults.loseDone = 2;
  // Answered after the hook stops looking, within the Hub's bound on asking.
  faults.delayLookup = 1800;
  try {
    expect((await decide(edge.seq, "done", "maya", { permission_id: edge.id })).status).toBe(502);
    await until(async () => (await stateOf(edge.id)).state !== "deciding", 15_000);
    expect((await stateOf(edge.id)).state).toBe("expired");
    await until(async () => (await message(edge.seq)).task?.assignees[0]?.state === "done", 10_000);
    await Bun.sleep(3000);
  } finally {
    faults.delayLookup = 0;
  }
  expect((await stateOf(edge.id)).state).toBe("expired");
  expect(await tooLateNotes(edge.seq)).toBe(1);
}, 40_000);

test("a Hub whose Tasks service cannot look a decision up relays nothing", async () => {
  const old = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const answer = await fetch(`${taskExt.url.replace(/\/$/, "")}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      if (url.pathname !== "/bus-extension.json") return answer;
      const { features: _, ...manifest } = (await answer.json()) as Record<string, unknown>;
      return Response.json(manifest);
    },
  });
  const oldDir = mkdtempSync(path.join(tmpdir(), "permissions-old-"));
  const oldHub = startHub({ humans: ["maya"], dataDir: oldDir, taskExtension: `http://127.0.0.1:${old.port}` });
  oldHub.approveAgent(TOKEN);
  const joined = Promise.withResolvers<string>();
  const c = new BusConnection({ url: oldHub.url, host: "test-host", harness: "codex", path: FOLDER, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  c.connect();
  await joined.promise;
  try {
    await Bun.sleep(300);
    const res = await fetch(`${oldHub.url}/api/permissions`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request()) });
    expect(res.status).toBe(503);
  } finally {
    c.close();
    await oldHub.stop();
    old.stop(true);
    rmSync(oldDir, { recursive: true, force: true });
  }
}, 30_000);

test("a ✓ made by Tasks whose answer comes back after the hook gave up: the approval shows it once, as too late; the request stays withdrawn", async () => {
  const held = await asked();
  const release = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  faults.holdDone = release.promise;
  faults.doneHeld = () => committed.resolve();
  const deciding = decide(held.seq, "done", "maya", { permission_id: held.id });
  try {
    // Tasks has made it (the proxy read its answer, and holds it). The hook gives up meanwhile.
    await committed.promise;
    expect((await stateOf(held.id)).state).toBe("deciding");
    const gone = await fetch(`${hub.url}/api/permissions/${held.id}/withdraw`, { method: "POST", headers: { "X-Agent-Token": TOKEN } });
    expect(((await gone.json()) as PermissionStatus).state).toBe("withdrawn");
    await until(async () => (await message(held.seq)).task?.assignees[0]?.state === "done");
  } finally {
    faults.holdDone = undefined;
    faults.doneHeld = undefined;
    release.resolve();
  }
  expect((await deciding).status).toBe(409);
  await Bun.sleep(1500);
  expect((await stateOf(held.id)).state).toBe("withdrawn");
  expect(await tooLateNotes(held.seq)).toBe(1);
}, 30_000);
