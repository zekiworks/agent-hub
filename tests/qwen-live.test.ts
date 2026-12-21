// Live for Qwen Code (Ümit #33501, #33599; Codex #33774, #33775): the bridge shows its Qwen process's current session,
// read from that session's own transcript in its own project: prompts, replies and tool calls with their results; never
// the model's thoughts, never another session's records; a session recorded for an earlier process with the same pid,
// a transcript of another project, or one reached through a symlink is not read; nothing is read once nobody watches,
// and nothing of a session stays once it is no longer the recorded one. The Inbox hook records the session for the Qwen
// process that runs it, and still delivers the Inbox when it cannot.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ActivityEvent } from "@agent-bus/protocol";
import { setRole } from "../packages/server/src/auth";
import { processStart, QwenLive } from "../packages/universal-mcp/src/qwen-live";
import { post, startHub, type TestHub } from "./support/hub";

let base: string;
let home: string;
let project: string;
let chats: string;
const SESSION = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-8888-7777-6666-555555555555";
const saved = { QWEN_HOME: process.env.QWEN_HOME };
/** Stand-ins for Qwen processes: live pids with a start time. */
const sleepers: Array<ReturnType<typeof Bun.spawn>> = [];

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "qwen-live-"));
  home = path.join(base, "home");
  mkdirSync(path.join(home, ".agent-hub"), { recursive: true });
  project = path.join(base, "work", "shop");
  mkdirSync(project, { recursive: true });
  chats = path.join(base, "qwen", "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), "chats");
  mkdirSync(chats, { recursive: true });
  process.env.QWEN_HOME = path.join(base, "qwen");
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const sleeper of sleepers) sleeper.kill();
  rmSync(base, { recursive: true, force: true });
});

const at = (n: number) => new Date(Date.UTC(2026, 11, 18, 12, 0, n)).toISOString();
function append(file: string, ...records: object[]): void {
  appendFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
}
const user = (session: string, uuid: string, text: string, n: number) => ({ type: "user", subtype: null, sessionId: session, uuid, timestamp: at(n), message: { role: "user", parts: [{ text }] } });
const reply = (session: string, uuid: string, n: number, parts: object[]) => ({ type: "assistant", sessionId: session, uuid, timestamp: at(n), message: { role: "model", parts } });
const result = (session: string, uuid: string, n: number, callId: string, status: string, resultDisplay: unknown) => ({
  type: "tool_result",
  sessionId: session,
  uuid,
  timestamp: at(n),
  toolCallResult: { callId, status, resultDisplay },
});
const transcriptOf = (session: string, dir = chats) => path.join(dir, `${session}.jsonl`);

/** A live stand-in Qwen process. */
function qwenProcess(): number {
  const sleeper = Bun.spawn(["sleep", "60"]);
  sleepers.push(sleeper);
  return sleeper.pid;
}
/** Where the Inbox hook records Qwen process `pid`'s session under `home` (os.homedir() does not follow HOME in Bun). */
const bindingOf = (pid: number) => path.join(home, ".agent-hub", "run", "qwen-sessions", `${pid}.json`);
/** Records `session` for Qwen process `pid` as the Inbox hook does (`start`: when it started). */
function bind(pid: number, session: string, start = processStart(pid)): void {
  mkdirSync(path.dirname(bindingOf(pid)), { recursive: true });
  writeFileSync(bindingOf(pid), JSON.stringify({ session, pid, start }));
}

/** A watched QwenLive of Qwen process `pid` in `cwd`; every send, and every event flattened (the latest per id). */
function watched(pid: number, cwd = project) {
  const sent: Array<{ events: ActivityEvent[]; replay: boolean }> = [];
  const live = new QwenLive((events, replay) => sent.push({ events, replay }), pid, cwd, bindingOf(pid));
  live.watch(true);
  const seen = () => [...new Map(sent.flatMap((s) => s.events).map((e) => [e.id, e])).values()];
  return { live, sent, seen, all: () => JSON.stringify(sent) };
}
const settle = () => Bun.sleep(900);
const shown = (events: ActivityEvent[]) => events.map((e) => (e.kind === "tool" ? [e.kind, e.name, e.input, e.output, e.state] : [e.kind, e.text]));

describe("reading the transcript", () => {
  test("prompts, replies and tool calls with their results; never a thought (nor a call in one), never another session's record", async () => {
    const pid = qwenProcess();
    append(
      transcriptOf(SESSION),
      user(SESSION, "u1", "Fix the coupon bug", 1),
      reply(SESSION, "a1", 2, [
        { text: "The user wants SAVE20 fixed; I will read the cart first.", thought: true },
        { thought: true, functionCall: { id: "call_t", name: "run_shell_command", args: { command: "cat ~/.secret-plan" } } },
        { text: "Looking at the cart." },
        { functionCall: { id: "call_1", name: "run_shell_command", args: { command: "bun test" } } },
      ]),
      result(SESSION, "rt", 3, "call_t", "success", "hidden thought output"),
      result(SESSION, "r1", 3, "call_1", "success", { type: "shell_result", output: "113 pass", exitCode: 0 }),
      user(OTHER, "x1", "a prompt of another session", 4),
      reply(SESSION, "a2", 5, [{ functionCall: { id: "call_2", name: "run_shell_command", args: { command: "rm -rf /tmp/x" } } }]),
      result(SESSION, "r2", 6, "call_2", "error", "Denied in Agent Hub by @maya.")
    );
    bind(pid, SESSION);
    const { live, seen, all } = watched(pid);
    try {
      await settle();
      expect(shown(seen())).toEqual([
        ["user", "Fix the coupon bug"],
        ["assistant", "Looking at the cart."],
        ["tool", "run_shell_command", "bun test", "113 pass", "done"],
        ["tool", "run_shell_command", "rm -rf /tmp/x", "Denied in Agent Hub by @maya.", "error"],
      ]);
      // What comes next is shown as it is written, also a record that arrives in two writes.
      append(transcriptOf(SESSION), reply(SESSION, "a3", 7, [{ text: "Done.", thought: false }]));
      const late = JSON.stringify(reply(SESSION, "a4", 8, [{ thought: true, text: "late thought" }, { text: "Half and half." }]));
      appendFileSync(transcriptOf(SESSION), late.slice(0, 40));
      await settle();
      expect(seen().at(-1)).toMatchObject({ kind: "assistant", text: "Done." });
      appendFileSync(transcriptOf(SESSION), `${late.slice(40)}\n`);
      await settle();
      expect(seen().at(-1)).toMatchObject({ kind: "assistant", text: "Half and half." });
      for (const hidden of ["read the cart first", "secret-plan", "call_t", "hidden thought output", "another session", "late thought"]) expect(all()).not.toContain(hidden);
    } finally {
      live.watch(false);
    }
  });

  test("a long transcript is read from its last 512 KB, starting at a whole record", async () => {
    const pid = qwenProcess();
    const session = "bbbbbbbb-0000-0000-0000-000000000000";
    const filler = "x".repeat(4000);
    for (let i = 0; i < 200; i++) append(transcriptOf(session), user(session, `f${i}`, `${i} ${filler}`, 1));
    append(transcriptOf(session), user(session, "last", "the latest prompt", 2));
    bind(pid, session);
    const { live, seen } = watched(pid);
    try {
      await settle();
      const events = seen();
      expect(events.at(-1)).toMatchObject({ kind: "user", text: "the latest prompt" });
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) expect(event.kind === "user" && (event.text === "the latest prompt" || /^\d+ x{4000}$/.test(event.text))).toBe(true);
    } finally {
      live.watch(false);
    }
  });

  test("two Qwen sessions in one project at once: each bridge shows its own", async () => {
    const [one, two] = [qwenProcess(), qwenProcess()];
    const [a, b] = ["aaaaaaaa-0000-0000-0000-000000000001", "aaaaaaaa-0000-0000-0000-000000000002"];
    append(transcriptOf(a), user(a, "a1", "prompt of session one", 1));
    append(transcriptOf(b), user(b, "b1", "prompt of session two", 1));
    bind(one, a);
    bind(two, b);
    const first = watched(one);
    const second = watched(two);
    try {
      await settle();
      expect(shown(first.seen())).toEqual([["user", "prompt of session one"]]);
      expect(shown(second.seen())).toEqual([["user", "prompt of session two"]]);
    } finally {
      first.live.watch(false);
      second.live.watch(false);
    }
  });

  test("a new session of the same Qwen is shown from its own start; once none is recorded, nothing stays; unwatched, nothing is read", async () => {
    const pid = qwenProcess();
    const [first, second] = ["cccccccc-0000-0000-0000-000000000001", "cccccccc-0000-0000-0000-000000000002"];
    append(transcriptOf(first), user(first, "f1", "first session prompt", 1));
    append(transcriptOf(second), user(second, "s1", "second session prompt", 2));
    bind(pid, first);
    const { live, sent, all } = watched(pid);
    try {
      await settle();
      expect(all()).toContain("first session prompt");
      bind(pid, second);
      await settle();
      const switched = sent.findIndex((s) => JSON.stringify(s).includes("second session prompt"));
      expect(switched).toBeGreaterThan(-1);
      expect(JSON.stringify(sent.slice(switched))).not.toContain("first session prompt");

      // The record goes (or stops counting): viewers get an empty replay, and so does the next one.
      unlinkSync(bindingOf(pid));
      await settle();
      expect(sent.at(-1)).toEqual({ events: [], replay: true });
      live.watch(true);
      expect(sent.at(-1)).toEqual({ events: [], replay: true });

      bind(pid, second);
      await settle();
      expect(JSON.stringify(sent.at(-1))).toContain("second session prompt");
      live.watch(false);
      const count = sent.length;
      append(transcriptOf(second), user(second, "s2", "after nobody watches", 3));
      await settle();
      expect(sent.length).toBe(count);
    } finally {
      live.watch(false);
    }
  });

  test("not read: a session recorded for an earlier process with the same pid, another project's transcript, a symlinked one", async () => {
    const pid = qwenProcess();
    const session = "dddddddd-0000-0000-0000-000000000000";
    append(transcriptOf(session), user(session, "p1", "stale prompt", 1));
    // An earlier Qwen with this pid recorded it: its start differs.
    bind(pid, session, "proc:1");
    let view = watched(pid);
    await settle();
    view.live.watch(false);
    expect(view.all()).not.toContain("prompt");

    // This Qwen's own session, but this bridge runs in another project.
    bind(pid, session);
    const elsewhere = path.join(base, "work", "other");
    mkdirSync(elsewhere, { recursive: true });
    view = watched(pid, elsewhere);
    await settle();
    view.live.watch(false);
    expect(view.all()).not.toContain("prompt");

    // The transcript named for the session is a symlink to another file.
    const linked = "eeeeeeee-0000-0000-0000-000000000000";
    const target = path.join(chats, "ffffffff-0000-0000-0000-000000000000.jsonl");
    append(target, user(linked, "l1", "linked prompt", 1));
    symlinkSync(target, transcriptOf(linked));
    bind(pid, linked);
    view = watched(pid);
    await settle();
    view.live.watch(false);
    expect(view.all()).not.toContain("prompt");
  });
});

describe("the hook and the bridge", () => {
  let hub: TestHub;
  let tokenFile: string;
  const record = () => path.join(import.meta.dir, "../packages/universal-mcp/src/inbox-hook.ts");
  const bridge = () => path.join(import.meta.dir, "../packages/universal-mcp/src/server.ts");

  beforeAll(() => {
    hub = startHub({ humans: ["maya"] });
    const token = `qwen-live-${crypto.randomUUID()}`;
    hub.approveAgent(token);
    tokenFile = path.join(base, "token");
    writeFileSync(tokenFile, token, { mode: 0o600 });
  });
  afterAll(async () => {
    await hub.stop();
  });

  const env = (homeDir: string) => ({ ...process.env, HOME: homeDir, QWEN_HOME: path.join(base, "qwen"), AGENT_HUB_TOKEN_FILE: tokenFile, AGENT_HUB_JOIN_FROM_TMP: "1" });

  /**
   * Runs the Inbox hook as Qwen does (a `qwen` process, through a shell), with `input` on stdin; the stand-in's pid and
   * start (taken while it still runs), and the hook's output.
   */
  async function runHook(homeDir: string, input: object): Promise<{ pid: number; start?: string; out: string; err: string }> {
    const bin = path.join(base, "bin");
    mkdirSync(bin, { recursive: true });
    const qwen = path.join(bin, "qwen");
    const out = path.join(base, "hook-out.txt");
    const command = `${process.execPath} ${record()} --harness qwen --url ${hub.url}`;
    writeFileSync(qwen, `#!/bin/sh\necho $$\nprintf '%s' '${JSON.stringify(input)}' | sh -c '${command}' > ${out}\necho hook-done\nread _\n`);
    chmodSync(qwen, 0o755);
    const child = Bun.spawn([qwen], { cwd: project, env: env(homeDir), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader();
    let said = "";
    while (!said.includes("hook-done\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      said += new TextDecoder().decode(chunk.value);
    }
    const pid = Number(said.split("\n")[0]);
    const start = processStart(pid);
    child.stdin.end();
    await child.exited;
    return { pid, start, out: readFileSync(out, "utf8"), err: await new Response(child.stderr).text() };
  }

  test("the hook records the session for the Qwen process that runs it, with its start; and still delivers the Inbox when it cannot record", async () => {
    // A record of a Qwen process that is gone: the hook removes it after writing its own.
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    bind(gone.pid, OTHER, "proc:1");
    const { pid, start } = await runHook(home, { session_id: SESSION, transcript_path: transcriptOf(SESSION) });
    expect(existsSync(bindingOf(gone.pid))).toBe(false);
    const file = bindingOf(pid);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ session: SESSION, pid, start });
    expect(start).toBeDefined();
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // Not run by Qwen: nothing recorded.
    const plain = Bun.spawn(["sh", "-c", `printf '%s' '${JSON.stringify({ session_id: SESSION })}' | ${process.execPath} ${record()} --harness qwen --url ${hub.url}`], {
      cwd: project,
      env: env(path.join(base, "home2")),
    });
    await plain.exited;
    expect(existsSync(path.join(base, "home2", ".agent-hub", "run", "qwen-sessions"))).toBe(false);

    // Where the session cannot be recorded, the Inbox is still delivered.
    const blocked = path.join(base, "home3");
    mkdirSync(path.join(blocked, ".agent-hub"), { recursive: true });
    writeFileSync(path.join(blocked, ".agent-hub", "run"), "not a folder");
    // The agent is on the Hub through its bridge, which leaves a quiet message unseen for the hook.
    const bridge = startBridge(SESSION);
    try {
      await online();
      await post(hub, "/api/messages", "maya", { from: "maya", to: "@shop", text: "Please check the coupon totals.", wake: [] });
    } finally {
      bridge.kill("SIGKILL");
    }
    const run = await runHook(blocked, { session_id: SESSION });
    expect(run.out).toContain("Please check the coupon totals.");
    expect(run.err).toContain("Live cannot record this Qwen session");

    // A records folder it can write but not list (Codex #33779): its own record is written, the Inbox still delivered.
    const unlisted = path.join(base, "home4");
    const records = path.join(unlisted, ".agent-hub", "run", "qwen-sessions");
    mkdirSync(records, { recursive: true });
    chmodSync(records, 0o300);
    try {
      await post(hub, "/api/messages", "maya", { from: "maya", to: "@shop", text: "And the shipping totals.", wake: [] });
      const listed = await runHook(unlisted, { session_id: SESSION });
      expect(listed.out).toContain("And the shipping totals.");
      expect(JSON.parse(readFileSync(path.join(records, `${listed.pid}.json`), "utf8")).session).toBe(SESSION);
    } finally {
      chmodSync(records, 0o700);
    }
    }, 30_000);

  test("Qwen restarted by its launcher as `node --expose-gc …/cli.js` is the process the hook records, the one its bridge runs under", async () => {
    // Qwen Code 0.28 installed with npm restarts itself in a child process with runtime options; that child starts the
    // bridge and runs the hook. Recorded for the launcher instead, Live showed nothing (Ümit #37367).
    const cli = path.join(base, "lib", "node_modules", "@qwen-code", "qwen-code", "cli.js");
    mkdirSync(path.dirname(cli), { recursive: true });
    const command = `${process.execPath} ${record()} --harness qwen --url ${hub.url}`;
    writeFileSync(
      cli,
      `const { spawnSync } = require("node:child_process");
console.log(process.pid);
spawnSync("sh", ["-c", ${JSON.stringify(command)}], { input: ${JSON.stringify(JSON.stringify({ session_id: SESSION }))}, stdio: ["pipe", "ignore", "inherit"] });
console.log("hook-done");
for await (const _ of process.stdin) break;
`
    );
    const launcher = path.join(base, "launcher", "qwen");
    mkdirSync(path.dirname(launcher), { recursive: true });
    // The launcher stays the restarted Qwen's parent, as Qwen's own does.
    writeFileSync(launcher, `#!/bin/sh\n${process.execPath} --smol ${cli}\n`);
    chmodSync(launcher, 0o755);
    const child = Bun.spawn([launcher], { cwd: project, env: env(home), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader();
    let said = "";
    while (!said.includes("hook-done\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      said += new TextDecoder().decode(chunk.value);
    }
    const restarted = Number(said.split("\n")[0]);
    const start = processStart(restarted);
    child.stdin.end();
    await child.exited;
    expect(start).toBeDefined();
    expect(JSON.parse(readFileSync(bindingOf(restarted), "utf8"))).toEqual({ session: SESSION, pid: restarted, start });
    expect(existsSync(bindingOf(child.pid))).toBe(false);
  }, 30_000);

  /** The bridge as Qwen starts it (its parent here: this test process), in the project, for `session`. */
  function startBridge(session: string) {
    bind(process.pid, session);
    return Bun.spawn([process.execPath, bridge(), "--harness", "qwen", "--url", hub.url], { cwd: project, env: env(home), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  }

  /** A viewer of maya's on the Hub, with universal_reader (`reader`), collecting frames. */
  async function viewer() {
    setReader(true);
    const frames: Array<{ type: string; events?: ActivityEvent[] }> = [];
    const ws = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.onmessage = (event) => frames.push(JSON.parse(String(event.data)));
    ws.send(JSON.stringify({ type: "auth", session: hub.session("maya") }));
    const until = async (ready: () => boolean, ms = 5000) => {
      for (let waited = 0; !ready() && waited < ms; waited += 100) await Bun.sleep(100);
      return ready();
    };
    return { ws, frames, until, live: () => JSON.stringify(frames.filter((f) => f.type === "activity")) };
  }
  function setReader(on: boolean): void {
    const raw = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
    setRole(raw, "maya", "universal_reader", on);
    raw.close();
  }
  async function online(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const state = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") })).json()) as { participants: Array<{ id: string; connections?: number }> };
      // Connected (not "online": several short connections in a row read as a flapping agent).
      if (state.participants.some((p) => p.id === "shop" && (p.connections ?? 0) > 0)) return;
      await Bun.sleep(100);
    }
    throw new Error("the bridge did not come online");
  }

  test("a viewer whose Live is taken away gets nothing more; the bridge, watched, leaves on end of input and on SIGTERM", async () => {
    const session = "abababab-0000-0000-0000-000000000000";
    append(transcriptOf(session), user(session, "w1", "watched prompt", 1));
    for (const end of ["eof", "sigterm"] as const) {
      const child = startBridge(session);
      try {
        await online();
        const view = await viewer();
        view.ws.send(JSON.stringify({ type: "watch", agentId: "shop" }));
        expect(await view.until(() => view.live().includes("watched prompt"))).toBe(true);
        if (end === "eof") {
          setReader(false);
          expect(await view.until(() => view.frames.some((f) => f.type === "live-denied"))).toBe(true);
          const before = view.live();
          append(transcriptOf(session), user(session, "w2", "after Live was taken away", 2));
          await settle();
          expect(view.live()).toBe(before);
          setReader(true);
          view.ws.send(JSON.stringify({ type: "watch", agentId: "shop" }));
          expect(await view.until(() => view.live().includes("after Live was taken away"))).toBe(true);
          child.stdin.end();
        } else {
          child.kill("SIGTERM");
        }
        const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
        expect(exited).toBe(true);
        // A clean exit, not a crash on the way out.
        expect(child.exitCode).toBe(0);
        view.ws.close();
      } finally {
        child.kill("SIGKILL");
      }
    }
    }, 40_000);
});
