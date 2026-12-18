// Live for Grok Build (Ümit #33501, #33599): the bridge shows the session Grok started it for (GROK_SESSION_ID), read
// from that session's updates.jsonl: prompts, replies and tool calls with their results; never the model's thoughts,
// never another session's updates; not read where the session's folder is ambiguous or reached through a symlink; and
// nothing once nobody watches.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ActivityEvent } from "@agent-bus/protocol";
import { setRole } from "../packages/server/src/auth";
import { GrokLive } from "../packages/universal-mcp/src/grok-live";
import { startHub, type TestHub } from "./support/hub";

let base: string;
let sessions: string;
let project: string;
const saved = process.env.GROK_HOME;

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "grok-live-"));
  project = path.join(base, "work", "shop");
  mkdirSync(project, { recursive: true });
  sessions = path.join(base, "grok", "sessions");
  process.env.GROK_HOME = path.join(base, "grok");
});

afterAll(() => {
  if (saved === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = saved;
  rmSync(base, { recursive: true, force: true });
});

/** Session `session`'s updates.jsonl in project folder `project` (Grok's URL-encoded working directory). */
function updatesFile(session: string, folder = encodeURIComponent(project)): string {
  const dir = path.join(sessions, folder, session);
  mkdirSync(dir, { recursive: true });
  return path.join(dir, "updates.jsonl");
}
const envelope = (session: string, update: object, t = 1797600000) => ({ timestamp: t, method: "session/update", params: { sessionId: session, update } });
const chunk = (session: string, kind: string, text: string) => envelope(session, { sessionUpdate: kind, content: { type: "text", text } });
const call = (session: string, id: string, command: string) => envelope(session, { sessionUpdate: "tool_call", toolCallId: id, title: "run_command", kind: "execute", status: "pending", rawInput: { command } });
const done = (session: string, id: string, status: string, content: object[]) => envelope(session, { sessionUpdate: "tool_call_update", toolCallId: id, status, content });
const text = (value: string) => ({ type: "content", content: { type: "text", text: value } });
function append(file: string, ...records: object[]): void {
  appendFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
}

function watched(session: string | undefined) {
  const sent: Array<{ events: ActivityEvent[]; replay: boolean }> = [];
  const live = new GrokLive((events, replay) => sent.push({ events, replay }), session);
  live.watch(true);
  const seen = () => [...new Map(sent.flatMap((s) => s.events).map((e) => [e.id, e])).values()];
  return { live, sent, seen, all: () => JSON.stringify(sent) };
}
const settle = () => Bun.sleep(900);
const shown = (events: ActivityEvent[]) => events.map((e) => (e.kind === "tool" ? [e.kind, e.name, e.input, e.output, e.state] : [e.kind, e.text]));

describe("reading updates.jsonl", () => {
  test("prompts, replies and tool calls with their results, chunks joined; never a thought, never another session's update", async () => {
    const S = "11111111-2222-3333-4444-555555555555";
    const file = updatesFile(S);
    append(
      file,
      chunk(S, "user_message_chunk", "Fix the coupon "),
      chunk(S, "user_message_chunk", "bug"),
      chunk(S, "agent_thought_chunk", "The user wants SAVE20 fixed; I will read the cart first."),
      chunk(S, "agent_message_chunk", "Looking at "),
      chunk(S, "agent_thought_chunk", "secret plan"),
      chunk(S, "agent_message_chunk", "the cart."),
      call(S, "c1", "bun test"),
      done(S, "c1", "completed", [text("113 pass")]),
      chunk("99999999-8888-7777-6666-555555555555", "user_message_chunk", "a prompt of another session"),
      call(S, "c2", "rm -rf /tmp/x"),
      done(S, "c2", "failed", [text("Denied in Agent Hub by @maya.")]),
      envelope(S, { sessionUpdate: "tool_call", toolCallId: "c3", title: "edit", status: "pending", rawInput: { path: "src/cart.ts" } }),
      done(S, "c3", "completed", [{ type: "diff", path: "/work/shop/src/cart.ts", oldText: "a", newText: "b" }]),
      { timestamp: 1797600001, method: "_x.ai/session/update", params: { sessionId: S, update: { sessionUpdate: "turn_completed" } } }
    );
    const { live, seen, all } = watched(S);
    try {
      await settle();
      expect(shown(seen())).toEqual([
        ["user", "Fix the coupon bug"],
        ["assistant", "Looking at the cart."],
        ["tool", "run_command", "bun test", "113 pass", "done"],
        ["tool", "run_command", "rm -rf /tmp/x", "Denied in Agent Hub by @maya.", "error"],
        ["tool", "edit", "src/cart.ts", "Edited /work/shop/src/cart.ts", "done"],
      ]);
      // What comes next is shown as it is written, also an update that arrives in two writes.
      append(file, chunk(S, "user_message_chunk", "Thanks."));
      const late = JSON.stringify(chunk(S, "agent_message_chunk", "You're welcome."));
      appendFileSync(file, late.slice(0, 30));
      await settle();
      expect(seen().at(-1)).toMatchObject({ kind: "user", text: "Thanks." });
      appendFileSync(file, `${late.slice(30)}\n`);
      await settle();
      expect(seen().at(-1)).toMatchObject({ kind: "assistant", text: "You're welcome." });
      // Two replies separated only by the end of a turn are two entries; a cancelled turn ends the tool it left running.
      const turnEnd = (stop_reason: string) => ({ timestamp: 1797600002, method: "_x.ai/session/update", params: { sessionId: S, update: { sessionUpdate: "turn_completed", stop_reason } } });
      // A background job of one turn outlives its normal end; cancelling the next turn ends only that turn's tool.
      append(file, turnEnd("end_turn"), chunk(S, "agent_message_chunk", "Next turn."), call(S, "bg", "bun run dev"), turnEnd("end_turn"));
      append(file, call(S, "c4", "sleep 100"), turnEnd("cancelled"));
      await settle();
      expect(shown(seen()).slice(-4)).toEqual([
        ["assistant", "You're welcome."],
        ["assistant", "Next turn."],
        ["tool", "run_command", "bun run dev", "", "running"],
        ["tool", "run_command", "sleep 100", "Cancelled", "error"],
      ]);
      for (const hidden of ["read the cart first", "secret plan", "another session"]) expect(all()).not.toContain(hidden);
      // Nobody watches: nothing of the session is kept (Codex #33789).
      append(file, chunk(S, "agent_message_chunk", "half a reply"));
      await settle();
      live.watch(false);
      const kept = live as unknown as { message?: unknown; tools: Map<string, unknown> };
      expect(kept.message).toBeUndefined();
      expect(kept.tools.size).toBe(0);
    } finally {
      live.watch(false);
    }
  });

  test("not read: no or a malformed session id, a session folder under two projects, a symlinked updates.jsonl; unwatched, nothing", async () => {
    for (const session of [undefined, "../../etc"]) {
      const view = watched(session);
      await settle();
      view.live.watch(false);
      expect(view.seen()).toEqual([]);
    }

    const twice = "aaaaaaaa-0000-0000-0000-000000000000";
    append(updatesFile(twice), chunk(twice, "user_message_chunk", "prompt here"));
    append(updatesFile(twice, encodeURIComponent("/elsewhere")), chunk(twice, "user_message_chunk", "prompt there"));
    let view = watched(twice);
    await settle();
    view.live.watch(false);
    expect(view.all()).not.toContain("prompt");

    const linked = "bbbbbbbb-0000-0000-0000-000000000000";
    const target = path.join(base, "elsewhere.jsonl");
    append(target, chunk(linked, "user_message_chunk", "linked prompt"));
    mkdirSync(path.dirname(updatesFile(linked)), { recursive: true });
    symlinkSync(target, updatesFile(linked));
    view = watched(linked);
    await settle();
    view.live.watch(false);
    expect(view.all()).not.toContain("prompt");

    const quiet = "cccccccc-0000-0000-0000-000000000000";
    append(updatesFile(quiet), chunk(quiet, "user_message_chunk", "first prompt"));
    view = watched(quiet);
    await settle();
    expect(view.all()).toContain("first prompt");
    view.live.watch(false);
    const count = view.sent.length;
    append(updatesFile(quiet), chunk(quiet, "user_message_chunk", "after nobody watches"));
    await settle();
    expect(view.sent.length).toBe(count);
  }, 20_000);

  test("the file appearing late, moving to another project between two reads, or turning ambiguous: shown as it is now, nothing of the old kept", async () => {
    const S = "dddddddd-0000-0000-0000-000000000000";
    const view = watched(S);
    try {
      await settle();
      expect(view.seen()).toEqual([]);
      const first = updatesFile(S, "project-a");
      append(first, chunk(S, "user_message_chunk", "prompt in A"));
      await settle();
      expect(shown(view.seen())).toEqual([["user", "prompt in A"]]);

      // A goes and B comes at once (no read in between sees neither).
      rmSync(path.dirname(first), { recursive: true });
      append(updatesFile(S, "project-b"), chunk(S, "user_message_chunk", "prompt in B"));
      await settle();
      const restart = view.sent.findLastIndex((s) => s.replay && s.events.length === 0);
      expect(restart).toBeGreaterThan(-1);
      const after = JSON.stringify(view.sent.slice(restart));
      expect(after).toContain("prompt in B");
      expect(after).not.toContain("prompt in A");
      view.live.watch(true);
      expect(JSON.stringify(view.sent.at(-1))).not.toContain("prompt in A");
      expect(JSON.stringify(view.sent.at(-1))).toContain("prompt in B");

      // A second folder of the session appears: not shown any more, for this viewer or the next.
      append(updatesFile(S, "project-c"), chunk(S, "user_message_chunk", "prompt in C"));
      await settle();
      expect(view.sent.at(-1)).toEqual({ events: [], replay: true });
      view.live.watch(true);
      expect(view.sent.at(-1)).toEqual({ events: [], replay: true });
    } finally {
      view.live.watch(false);
    }
  }, 20_000);
});

describe("the bridge", () => {
  let hub: TestHub;
  let tokenFile: string;

  beforeAll(() => {
    hub = startHub({ humans: ["maya"] });
    const token = `grok-live-${crypto.randomUUID()}`;
    hub.approveAgent(token);
    tokenFile = path.join(base, "token");
    writeFileSync(tokenFile, token, { mode: 0o600 });
  });
  afterAll(async () => {
    await hub.stop();
  });

  /** A bridge as a Grok leader starts it for session `session` (its parent here: this test process), in the project. */
  function bridge(session: string) {
    return Bun.spawn([process.execPath, path.join(import.meta.dir, "../packages/universal-mcp/src/server.ts"), "--harness", "grok", "--url", hub.url], {
      cwd: project,
      env: { ...process.env, HOME: path.join(base, "home"), GROK_HOME: path.join(base, "grok"), GROK_SESSION_ID: session, AGENT_HUB_TOKEN_FILE: tokenFile, AGENT_HUB_JOIN_FROM_TMP: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  /** The shop agent's Hub sessions, once there are `count` of them. */
  async function hubSessions(count: number): Promise<number[]> {
    let found: number[] = [];
    for (let i = 0; i < 100; i++) {
      const state = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") })).json()) as { participants: Array<{ id: string; sessions?: Array<{ n: number }> }> };
      found = (state.participants.find((p) => p.id === "shop")?.sessions ?? []).map((s) => s.n);
      if (found.length === count) return found;
      await Bun.sleep(100);
    }
    throw new Error(`shop has ${found.length} sessions, not ${count}`);
  }
  function setReader(on: boolean): void {
    const raw = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
    setRole(raw, "maya", "universal_reader", on);
    raw.close();
  }
  /** A viewer of maya's watching Hub session `n` of the shop agent. */
  async function viewer(n: number) {
    const frames: Array<{ type: string }> = [];
    const ws = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.onmessage = (event) => frames.push(JSON.parse(String(event.data)));
    ws.send(JSON.stringify({ type: "auth", session: hub.session("maya") }));
    ws.send(JSON.stringify({ type: "watch", agentId: "shop", session: n }));
    const live = () => JSON.stringify(frames.filter((f) => f.type === "activity"));
    const until = async (ready: () => boolean) => {
      for (let i = 0; i < 50 && !ready(); i++) await Bun.sleep(100);
      return ready();
    };
    return { ws, frames, live, until };
  }

  test("two Grok sessions of one leader in one folder: a Hub session and a Live each; a duplicate bridge shares; revoked, nothing more; watched, it leaves on SIGTERM", async () => {
    const [A, B] = ["abababab-0000-0000-0000-00000000000a", "abababab-0000-0000-0000-00000000000b"];
    append(updatesFile(A), chunk(A, "user_message_chunk", "prompt of session A"));
    append(updatesFile(B), chunk(B, "user_message_chunk", "prompt of session B"));
    setReader(true);
    const children = [bridge(A)];
    try {
      const [nA] = await hubSessions(1);
      children.push(bridge(B));
      const nB = (await hubSessions(2)).find((n) => n !== nA)!;
      // The same session's bridge started again by the leader is a twin of the first, not a third Hub session.
      children.push(bridge(A));
      await Bun.sleep(1500);
      expect(await hubSessions(2)).toHaveLength(2);

      const viewA = await viewer(nA!);
      const viewB = await viewer(nB);
      expect(await viewA.until(() => viewA.live().includes("prompt of session A"))).toBe(true);
      expect(await viewB.until(() => viewB.live().includes("prompt of session B"))).toBe(true);
      expect(viewA.live()).not.toContain("session B");
      expect(viewB.live()).not.toContain("session A");

      // Live taken away while watching: nothing more.
      setReader(false);
      expect(await viewA.until(() => viewA.frames.some((f) => f.type === "live-denied"))).toBe(true);
      const before = viewA.live();
      append(updatesFile(A), chunk(A, "user_message_chunk", "after Live was taken away"));
      await settle();
      expect(viewA.live()).toBe(before);

      // Given back and watched: SIGTERM ends the watched bridges, cleanly.
      setReader(true);
      viewA.ws.send(JSON.stringify({ type: "watch", agentId: "shop", session: nA }));
      expect(await viewA.until(() => viewA.live().includes("after Live was taken away"))).toBe(true);
      for (const child of children) child.kill("SIGTERM");
      for (const child of children) {
        const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
        expect(exited).toBe(true);
        expect(child.exitCode).toBe(0);
      }
      viewA.ws.close();
      viewB.ws.close();
    } finally {
      for (const child of children) child.kill("SIGKILL");
    }
  }, 40_000);
});
