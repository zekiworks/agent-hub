// An omp agent whose run has ended and now only waits for its background work (a job, a watcher) shows as idle on the
// Hub, and as busy again while that work's result runs the next turn.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import messageBus from "../../packages/omp-extension/src/index";
import { startHub, type TestHub } from "../support/hub";

/**
 * A stand-in for the omp process the extension is loaded into. It keeps omp's contract: the session is streaming from
 * `agent_start` until the run stops, `ctx.isIdle()` is true exactly when it is not streaming, and every handler gets
 * the event and that context. omp emits `agent_end` with `awaitingAsyncWork` only once the run has stopped streaming.
 */
class OmpHost {
  private streaming = false;
  private readonly handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  private readonly ctx: Record<string, unknown>;

  constructor(cwd: string) {
    this.ctx = { cwd, agent: { kind: "main" }, isIdle: () => !this.streaming, ui: { notify() {} } };
    // omp's injected zod builder: any schema call chains.
    const schema: unknown = new Proxy(() => schema, { get: () => () => schema });
    const api = {
      zod: new Proxy({}, { get: () => () => schema }),
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
      },
      registerTool() {},
      sendUserMessage() {},
      sendMessage() {},
    };
    (messageBus as unknown as (api: unknown) => void)(api);
  }

  private emit(name: string, event: unknown = {}): void {
    for (const handler of this.handlers.get(name) ?? []) handler(event, this.ctx);
  }

  startSession(): void {
    this.emit("session_start", {});
  }

  /** A run starts (a prompt, or a background job's result) and uses a tool. */
  runStarts(tool: string, intent: string): void {
    this.streaming = true;
    this.emit("agent_start");
    this.emit("tool_execution_start", { toolCallId: `${tool}-1`, toolName: tool, intent });
    this.emit("tool_execution_end", { toolCallId: `${tool}-1` });
  }

  /** The run stops; background work it started is still running, and its result will start the next run. */
  runPausesForBackgroundWork(): void {
    this.streaming = false;
    this.emit("agent_end", { willContinue: true, awaitingAsyncWork: true });
  }

  /** The run is over, nothing left to wait for. */
  runEnds(): void {
    this.streaming = false;
    this.emit("agent_end", {});
  }

  shutdown(): void {
    this.emit("session_shutdown", {});
  }
}

const ENV = ["URL", "TOKEN_FILE", "JOIN_FROM_TMP"].flatMap((n) => [`AGENT_HUB_${n}`, `AGENT_BUS_${n}`]);
const savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
let hub: TestHub;
let scratch: string;
let omp: OmpHost | undefined;
let viewer: WebSocket;
/** The omp agent's state as the website last got it, and whoever waits for it to change. */
let shown: string | undefined;
const onShown = new Set<() => void>();

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  // carol's website: the Hub pushes the participant list, with each agent's status, over this socket.
  viewer = new WebSocket(`${hub.url.replace(/^http/, "ws")}/ws/viewer`, { headers: hub.as("carol") } as never);
  viewer.addEventListener("message", (e) => {
    const frame = JSON.parse(String(e.data)) as { type: string; participants?: Participant[] };
    if (frame.type !== "participants" || !frame.participants) return;
    shown = frame.participants.find((p) => p.kind === "agent" && p.harness === "omp" && p.online)?.status?.state;
    for (const notify of onShown) notify();
  });
  const opened = Promise.withResolvers<void>();
  viewer.addEventListener("open", () => opened.resolve(), { once: true });
  await opened.promise;
  scratch = mkdtempSync(path.join(tmpdir(), "omp-background-work-"));
  // The extension finds the Hub and this machine's agent token through the environment, as an installed omp does.
  const token = `omp-background-${crypto.randomUUID()}`;
  writeFileSync(path.join(scratch, "agent-token"), `${token}\n`);
  hub.approveAgent(token);
  for (const prefix of ["AGENT_HUB_", "AGENT_BUS_"]) {
    process.env[`${prefix}URL`] = hub.url;
    process.env[`${prefix}TOKEN_FILE`] = path.join(scratch, "agent-token");
    process.env[`${prefix}JOIN_FROM_TMP`] = "1"; // the project folder lives under the temp dir
  }
});

afterAll(async () => {
  omp?.shutdown();
  viewer.close();
  await hub.stop();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
  rmSync(hub.dataDir, { recursive: true, force: true });
});

type Participant = { kind: string; harness?: string; online?: boolean; status?: { state: string } };

/** Waits up to `ms` for the website to show the agent as `state`; returns the state it shows by then. */
async function shownWithin(state: "idle" | "busy", ms: number): Promise<string | undefined> {
  if (shown === state) return shown;
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => shown === state && resolve();
  onShown.add(check);
  // Deadline only: "never shows idle" is the reported bug, so the test reports it instead of hanging.
  const deadline = setTimeout(resolve, ms);
  await promise;
  clearTimeout(deadline);
  onShown.delete(check);
  return shown;
}

test("omp agent waiting only on background work shows idle, then busy for the work's result turn_case095", async () => {
  const project = path.join(scratch, "nightly-export");
  mkdirSync(project);
  omp = new OmpHost(project);
  omp.startSession();
  expect(await shownWithin("idle", 5000)).toBe("idle");

  omp.runStarts("bash", "Starting the nightly export in the background");
  expect(await shownWithin("busy", 3000)).toBe("busy");

  // The model is done; omp now just waits for the export job. Nothing is working: the Hub must not show busy.
  omp.runPausesForBackgroundWork();
  expect(await shownWithin("idle", 3000)).toBe("idle");

  // The job finishes and its result starts the next run: busy again, then idle when that run ends.
  omp.runStarts("read", "Checking the export's output");
  expect(await shownWithin("busy", 3000)).toBe("busy");
  omp.runEnds();
  expect(await shownWithin("idle", 3000)).toBe("idle");
}, 20_000);
