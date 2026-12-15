// Qwen Code's before-turn Inbox hook hands the model its unseen message, marks it seen and ends at once: it schedules
// no timer or delay of its own, since Qwen owns the hook's deadline.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { BusConnection } from "../../packages/client/src/connection";
import { post, startHub, type TestHub } from "../support/hub";

// The hook script Qwen runs before every turn (named after Qwen in older checkouts).
const HOOK = ["inbox-hook.ts", "qwen-hook.ts"]
  .map((file) => path.resolve(import.meta.dir, "../../packages/universal-mcp/src", file))
  .find((file) => existsSync(file))!;

// Loaded into the hook process before the hook: records every timer, interval and sleep the process schedules.
const RECORD_TIMERS = `
const timers = require("node:timers");
const promises = require("node:timers/promises");
const scheduled = [];
const record = (kind, delay) => scheduled.push({ kind, delay: Number(delay ?? 0), at: new Error().stack.split("\\n").slice(3, 5).join(" | ").trim() });
for (const kind of ["setTimeout", "setInterval"]) {
  const original = globalThis[kind];
  const wrapped = Object.assign((fn, delay, ...rest) => (record(kind, delay), original(fn, delay, ...rest)), original);
  globalThis[kind] = wrapped;
  timers[kind] = wrapped;
  const promised = promises[kind];
  promises[kind] = (delay, ...rest) => (record("timers/promises " + kind, delay), promised(delay, ...rest));
}
const sleep = Bun.sleep;
Bun.sleep = (ms) => (record("Bun.sleep", ms), sleep(ms));
process.on("exit", () => require("node:fs").writeFileSync(process.env.TIMER_LOG, JSON.stringify(scheduled)));
`;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timers: { kind: string; delay: number; at: string }[];
}

test("the Qwen Inbox hook delivers, marks seen and ends without scheduling a timer_case191", async () => {
  const hub: TestHub = startHub({ humans: ["carol"] });
  cleanups.push(() => hub.stop());
  const work = mkdtempSync(path.join(tmpdir(), "qwen-inbox-hook-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const project = path.join(work, "billing-service");
  mkdirSync(project);

  const token = `qwen-hook-${crypto.randomUUID()}`;
  hub.approveAgent(token);
  const tokenFile = path.join(work, "agent-token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const preload = path.join(work, "record-timers.cjs");
  writeFileSync(preload, RECORD_TIMERS);
  const timerLog = path.join(work, "timers.json");

  // The Qwen session's Agent Hub bridge keeps the session's agent online in the project between turns.
  const joined = Promise.withResolvers<string>();
  const session = new BusConnection({
    url: hub.url,
    host: hostname(),
    harness: "qwen",
    path: realpathSync(project),
    token,
    onDeliver: async () => {},
    onJoined: (id: string) => joined.resolve(id),
  });
  session.connect();
  cleanups.push(() => session.close());
  const agent = await joined.promise;

  // One prompt submitted in Qwen: the hook runs in the project folder with the Hub's address, and must end by itself.
  const runHook = async (): Promise<HookRun> => {
    rmSync(timerLog, { force: true });
    const hook = Bun.spawn([process.execPath, "--preload", preload, HOOK, "--harness", "qwen", "--url", hub.url], {
      cwd: project,
      env: {
        ...process.env,
        HOME: work,
        AGENT_BUS_TOKEN_FILE: tokenFile,
        AGENT_HUB_TOKEN_FILE: tokenFile,
        AGENT_BUS_JOIN_FROM_TMP: "1",
        AGENT_HUB_JOIN_FROM_TMP: "1",
        TIMER_LOG: timerLog,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    // A hook that never ends would hang Qwen's turn; this bounds the test instead.
    const deadline = setTimeout(() => hook.kill("SIGKILL"), 10_000);
    const [code, stdout, stderr] = await Promise.all([hook.exited, new Response(hook.stdout).text(), new Response(hook.stderr).text()]);
    clearTimeout(deadline);
    const timers = existsSync(timerLog) ? JSON.parse(readFileSync(timerLog, "utf8")) : [];
    return { code, stdout, stderr, timers };
  };

  // A turn with nothing waiting.
  const first = await runHook();
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toBe("");

  // Carol writes to the agent between turns; the next prompt's hook hands that message to the model.
  const { message } = await post<{ message: { seq: number } }>(hub, "/api/messages", "carol", {
    from: "carol",
    to: `@${agent}`,
    text: "Check the deploy schedule",
  });
  const turn = await runHook();
  expect(turn.code, turn.stderr).toBe(0);
  expect(turn.stdout).toContain("Check the deploy schedule");

  // The hook has exited, so its mark either reached the Hub or never will; the Hub answers once it has stored it.
  const res = await fetch(`${hub.url}/api/messages/${message.seq}?until=seen&waitMs=3000`, { headers: hub.as("carol") });
  const { message: after } = (await res.json()) as { message: { receipts: { to: string; seenAt: number | null }[] } };
  expect(after.receipts.find((r) => r.to === agent)?.seenAt ?? null, "the delivered message is not marked seen").not.toBeNull();

  // Neither turn kept a timer, interval or sleep of its own: no join timeout, no delay before closing.
  expect(first.timers).toEqual([]);
  expect(turn.timers).toEqual([]);
}, 30_000);
