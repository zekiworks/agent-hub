// Scheduled work (Ümit #33323 item 4: "every weekday at 2 am, @inkling runs the full test suite"): a person who is a
// member sets up a scheduled task (an agent of the conversation, what to do, weekdays, a time in a time zone); at each
// due time the Hub posts it there as a plain task for the agent, from that person, marked "⏰ Scheduled run". At most one
// run a day; none while the last is open (one quiet notice); a run missed while the Hub was down is posted once at its
// start if at most 12 hours late, else skipped with a notice. Each test runs a Hub with the real Tasks service and a
// clock it moves; the Hub looks for due runs on a real interval (20 ms), so a test waits for what is posted (`until`),
// and a short sleep shows that nothing more was.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentServerFrame, Message, PostMessageResponse, ScheduledTaskResponse, ScheduledWorkResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { epochAt } from "../packages/server/src/reminders";
import { renameAgent } from "../packages/server/src/rename";
import { nextRunAt, scheduledWhen } from "../packages/server/src/scheduled";
import { agentSocketUrl, getJson, postJson, startBus, startTaskExtension, type TaskExtension } from "./helpers";

const TZ = "Europe/Istanbul";
/** An Istanbul wall-clock time (UTC+3 all year) in December 2026: Monday is the 21st, Friday the 25th. */
const ist = (d: number, h: number, mi = 0): number => Date.UTC(2026, 11, d, h - 3, mi);
const MIN = 60_000;
const SUITE = "Run the full test suite";

let dataDir = "";
let taskExt: TaskExtension | undefined;
let bus: BusServerHandle | undefined;
let clock = 0;
const sockets: WebSocket[] = [];
let inkling: AgentServerFrame[] = [];
/** Between the Hub and the Tasks service (`start(at, { between: true })`): stops it. */
let stopBetween: (() => void) | undefined;
/** Arms holding the Hub's next call that makes a task (a run's): `waits()` says it is held, `release` is when it goes on. */
let hold: { waits: () => void; release: Promise<void> } | undefined;

afterEach(async () => {
  for (const ws of sockets) ws.close();
  sockets.length = 0;
  await bus?.stop();
  bus = undefined;
  stopBetween?.();
  stopBetween = undefined;
  hold = undefined;
  await taskExt?.stop();
  taskExt = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

/**
 * A Hub with the Tasks service (unless `tasks` is false) in a fresh data folder, its clock at `at`. `between`: the Hub
 * reaches the service through a relay here that can hold a run's task while the test changes things (`hold`).
 */
async function start(at: number, options: { tasks?: boolean; between?: boolean } = {}): Promise<BusServerHandle> {
  dataDir = mkdtempSync(path.join(tmpdir(), "scheduled-work-test-"));
  clock = at;
  inkling = [];
  if (options.tasks === false) return restart();
  const service = await startTaskExtension(dataDir);
  taskExt = service;
  if (!options.between) return restart();
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.text() : undefined;
      const held = url.pathname === "/commands/task" ? hold : undefined;
      if (held) {
        hold = undefined;
        held.waits();
        await held.release;
      }
      const res = await fetch(`${service.url}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    },
  });
  stopBetween = () => relay.stop(true);
  return restart(`http://127.0.0.1:${relay.port}`);
}

/** The Hub (again) on the same data folder and Tasks service. */
function restart(tasksAt = taskExt?.url): BusServerHandle {
  bus = startBus({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    humans: ["carol", "dave", "erin"],
    ...(tasksAt ? { taskExtension: tasksAt } : {}),
    scheduled: { now: () => clock, checkMs: 20 },
  });
  return bus;
}

/** Holds the next run's task in the relay: `held` once it waits there, `release()` lets it go on to the Tasks service. */
function holdNextTask(): { held: Promise<void>; release: () => void } {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  hold = { waits: () => held.resolve(), release: release.promise };
  return { held: held.promise, release: () => release.resolve() };
}

async function joinAgent(b: BusServerHandle, id: string, frames?: AgentServerFrame[]): Promise<void> {
  const ws = new WebSocket(agentSocketUrl(b, { host: "studio", harness: "omp", name: id }));
  sockets.push(ws);
  if (frames) ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as AgentServerFrame));
  const open = Promise.withResolvers<void>();
  ws.addEventListener("open", () => open.resolve(), { once: true });
  await open.promise;
  await Bun.sleep(100);
}

async function ok<T>(res: Promise<Response>): Promise<T> {
  const answer = await res;
  if (!answer.ok) throw new Error(`${answer.status}: ${await answer.text()}`);
  return (await answer.json()) as T;
}

/** #lab with carol and dave (people) and the agents inkling (whose frames `inkling` collects) and owl. */
async function lab(b: BusServerHandle): Promise<string> {
  await joinAgent(b, "inkling", inkling);
  await joinAgent(b, "owl");
  const id = (await ok<PostMessageResponse>(postJson(b, "/api/messages", { from: "carol", to: "#lab", text: "Lab." }))).conversation.id;
  await ok(postJson(b, `/api/conversations/${id}/members`, { from: "carol", ids: ["dave", "inkling", "owl"] }));
  return id;
}

const weekdays = (conversationId: string, extra: Record<string, unknown> = {}) => ({
  from: "carol",
  conversationId,
  assignee: "inkling",
  text: SUITE,
  days: [1, 2, 3, 4, 5],
  time: "02:00",
  timeZone: TZ,
  ...extra,
});

const messagesOf = async (b: BusServerHandle, id: string): Promise<Message[]> =>
  (await getJson<{ messages: Message[] }>(b, `/api/conversations/${id}/messages?limit=200`, "carol")).messages;

/** The messages of `id` once `ready` holds for them (3 s at most). */
async function until(b: BusServerHandle, id: string, ready: (messages: Message[]) => boolean): Promise<Message[]> {
  const end = Date.now() + 3000;
  let messages = await messagesOf(b, id);
  while (!ready(messages) && Date.now() < end) {
    await Bun.sleep(20);
    messages = await messagesOf(b, id);
  }
  return messages;
}

const runs = (messages: Message[]): Message[] => messages.filter((m) => m.from === "carol" && m.task);
const notices = (messages: Message[]): Message[] => messages.filter((m) => m.from === "system" && m.systemSource === "scheduled");
const listOf = async (b: BusServerHandle, id: string) => (await getJson<ScheduledWorkResponse>(b, `/api/conversations/${id}/scheduled`, "carol")).scheduled;

test("how a scheduled task's days and time read", () => {
  expect(scheduledWhen(0b0111110, 120, TZ)).toBe("Mon–Fri 02:00 (Europe/Istanbul)");
  expect(scheduledWhen(0b1111111, 570, "Europe/Zurich")).toBe("Every day 09:30 (Europe/Zurich)");
  expect(scheduledWhen(0b1000001 | 0b0101010, 1080, "UTC")).toBe("Mon, Wed, Fri, Sat, Sun 18:00 (UTC)");
});

test("Europe/Zurich, every day at 02:30: the night the clocks go forward runs once, just after the jump; the night they go back, once", () => {
  const daily = 0b1111111;
  // 29 Mar 2026: 02:00 CET becomes 03:00 CEST, so 02:30 is not on the clock: 03:30 CEST (01:30 UTC), then 02:30 CEST.
  const spring = nextRunAt(daily, 150, "Europe/Zurich", Date.UTC(2026, 2, 28, 12));
  expect(spring).toBe(Date.UTC(2026, 2, 29, 1, 30));
  expect(nextRunAt(daily, 150, "Europe/Zurich", spring)).toBe(Date.UTC(2026, 2, 30, 0, 30));
  // 25 Oct 2026: 03:00 CEST becomes 02:00 CET, so 02:30 comes twice: the first (CEST), and the next run is the next night's.
  const autumn = nextRunAt(daily, 150, "Europe/Zurich", Date.UTC(2026, 9, 24, 12));
  expect(autumn).toBe(Date.UTC(2026, 9, 25, 0, 30));
  expect(nextRunAt(daily, 150, "Europe/Zurich", autumn)).toBe(Date.UTC(2026, 9, 26, 1, 30));
});

test("west of UTC too: New York's 02:30 on the night the clocks go forward is 03:30 EDT, and 01:30 on the night they go back is its first, EDT (Codex #35127)", () => {
  const NY = "America/New_York";
  // 14 Mar 2027: 02:00 EST becomes 03:00 EDT.
  expect(epochAt(2027, 3, 14, 2, 30, NY)).toBe(Date.UTC(2027, 2, 14, 7, 30));
  // 7 Nov 2027: 02:00 EDT becomes 01:00 EST, so 01:30 comes twice.
  expect(epochAt(2027, 11, 7, 1, 30, NY)).toBe(Date.UTC(2027, 10, 7, 5, 30));
  // Ordinary days either side.
  expect(epochAt(2027, 3, 13, 2, 30, NY)).toBe(Date.UTC(2027, 2, 13, 7, 30));
  expect(epochAt(2027, 3, 15, 2, 30, NY)).toBe(Date.UTC(2027, 2, 15, 6, 30));
  const daily = 0b1111111;
  const spring = nextRunAt(daily, 150, NY, Date.UTC(2027, 2, 13, 12));
  expect(spring).toBe(Date.UTC(2027, 2, 14, 7, 30));
  expect(nextRunAt(daily, 150, NY, spring)).toBe(Date.UTC(2027, 2, 15, 6, 30));
});

test("a weekday 02:00 Istanbul task is posted at 02:00 Istanbul time as a task from the person who set it up, waking its agent, and next on Monday", async () => {
  const b = await start(ist(25, 1));
  const id = await lab(b);
  const set = await ok<ScheduledTaskResponse>(postJson(b, "/api/scheduled", weekdays(id)));
  expect(set.scheduled).toMatchObject({ owner: "carol", assignee: "inkling", when: "Mon–Fri 02:00 (Europe/Istanbul)", nextAt: ist(25, 2), days: [1, 2, 3, 4, 5] });
  // The room hears of it, quietly.
  const [setUp] = notices(await until(b, id, (ms) => notices(ms).length === 1));
  expect(setUp?.text).toBe(`scheduled> @carol set up scheduled work: Mon–Fri 02:00 (Europe/Istanbul) → @inkling: “${SUITE}”. Each run is a task from @carol.`);
  expect(setUp?.wake).toEqual([]);

  clock = ist(25, 1, 59);
  await Bun.sleep(100);
  expect(runs(await messagesOf(b, id))).toHaveLength(0);

  clock = ist(25, 2) + 1000;
  const [run] = runs(await until(b, id, (ms) => runs(ms).length === 1));
  expect(run?.text).toBe(`${SUITE}\n\n⏰ Scheduled run · Mon–Fri 02:00 (Europe/Istanbul)`);
  expect(run?.task).toMatchObject({ type: "task", assignees: [{ id: "inkling", state: "open" }] });
  expect(run?.wake).toEqual(["inkling"]);
  // Not a message the person wrote just now from a signed-in browser: no passkey mark.
  expect(run?.verified).toBeUndefined();
  await Bun.sleep(100);
  const delivered = inkling.filter((f): f is Extract<AgentServerFrame, { type: "deliver" }> => f.type === "deliver");
  expect(delivered.find((f) => f.message.seq === run!.seq)?.wake).toBe(true);
  const [listed] = await listOf(b, id);
  expect(listed?.runs).toEqual([{ dueAt: ist(25, 2), at: ist(25, 2) + 1000, outcome: "posted", seq: run!.seq, state: "open" }]);
  expect(listed?.nextAt).toBe(ist(28, 2));

  await ok(postJson(b, `/api/tasks/${run!.seq}/done`, { from: "inkling" }));
  expect((await listOf(b, id))[0]?.runs[0]?.state).toBe("done");
  // Saturday and Sunday pass without a run.
  clock = ist(26, 2) + 1000;
  await Bun.sleep(100);
  clock = ist(27, 23);
  await Bun.sleep(100);
  expect(runs(await messagesOf(b, id))).toHaveLength(1);
  clock = ist(28, 2) + 1000;
  expect(runs(await until(b, id, (ms) => runs(ms).length === 2))).toHaveLength(2);
}, 20_000);

test("while the last run is still open the next is skipped with one quiet notice, and once the agent marks it done the next run is posted", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  await ok(postJson(b, "/api/scheduled", weekdays(id, { days: [0, 1, 2, 3, 4, 5, 6] })));
  clock = ist(21, 2) + 1000;
  const [first] = runs(await until(b, id, (ms) => runs(ms).length === 1));

  clock = ist(22, 2) + 1000;
  const skipped = notices(await until(b, id, (ms) => notices(ms).length === 2))[1];
  expect(skipped?.text).toBe(`scheduled> Skipped the Tue 22 Dec, 02:00 run: the last run #${first!.seq} is still open.`);
  expect(skipped?.quote?.seq).toBe(first!.seq);
  expect(skipped?.wake).toEqual([]);

  // Another night with it still open: skipped again, without a second notice.
  clock = ist(23, 2) + 1000;
  await Bun.sleep(150);
  const messages = await messagesOf(b, id);
  expect(runs(messages)).toHaveLength(1);
  expect(notices(messages)).toHaveLength(2);
  expect((await listOf(b, id))[0]?.runs.map((r) => r.outcome)).toEqual(["open", "open", "posted"]);

  await ok(postJson(b, `/api/tasks/${first!.seq}/done`, { from: "inkling" }));
  clock = ist(24, 2) + 1000;
  const second = runs(await until(b, id, (ms) => runs(ms).length === 2))[1];
  expect(second?.task?.assignees[0]?.state).toBe("open");
}, 20_000);

/** Stops the Hub as if it went down: its sockets close with it. */
async function down(b: BusServerHandle): Promise<void> {
  await b.stop();
  for (const ws of sockets) ws.close();
  sockets.length = 0;
}

test("a run due while the Hub was down is posted once at its start, its latest due time, saying it is late; more than 12 hours late it is skipped with a notice", async () => {
  let b = await start(ist(21, 1));
  const id = await lab(b);
  await ok(postJson(b, "/api/scheduled", weekdays(id, { days: [0, 1, 2, 3, 4, 5, 6] })));
  await down(b);

  // Down Monday to Thursday, back at 05:00 on Thursday: Thursday's run, three hours late, not Monday's (Codex #35127).
  clock = ist(24, 5);
  b = restart();
  const [late] = runs(await until(b, id, (ms) => runs(ms).length === 1));
  expect(late?.text).toBe(`${SUITE}\n\n⏰ Scheduled run · Every day 02:00 (Europe/Istanbul) (late: was due Thu 24 Dec, 02:00)`);
  await Bun.sleep(100);
  expect(runs(await messagesOf(b, id))).toHaveLength(1);
  expect((await listOf(b, id))[0]).toMatchObject({ nextAt: ist(25, 2), runs: [{ outcome: "posted", dueAt: ist(24, 2) }] });
  await joinAgent(b, "inkling");
  await ok(postJson(b, `/api/tasks/${late!.seq}/done`, { from: "inkling" }));
  await down(b);

  // Back on Saturday afternoon: Saturday's run is more than 12 hours late.
  clock = ist(26, 15);
  b = restart();
  const missed = notices(await until(b, id, (ms) => notices(ms).length === 2))[1];
  expect(missed?.text).toBe(
    `scheduled> Skipped the Sat 26 Dec, 02:00 run of Every day 02:00 (Europe/Istanbul) → @inkling: “${SUITE}”: Agent Hub was not running then, and it is more than 12 hours later now.`
  );
  expect(missed?.wake).toEqual([]);
  await Bun.sleep(100);
  expect(runs(await messagesOf(b, id))).toHaveLength(1);
  expect((await listOf(b, id))[0]).toMatchObject({ nextAt: ist(27, 2), runs: [{ outcome: "missed", dueAt: ist(26, 2) }, { outcome: "posted" }] });
}, 20_000);

test("one run a local day: run at 09:00 and moved to 10:00 the same day, it next runs at 10:00 the day after (Codex #35127)", async () => {
  const b = await start(ist(21, 8));
  const id = await lab(b);
  const { scheduled } = await ok<ScheduledTaskResponse>(postJson(b, "/api/scheduled", weekdays(id, { days: [0, 1, 2, 3, 4, 5, 6], time: "09:00" })));
  clock = ist(21, 9) + 1000;
  const [run] = runs(await until(b, id, (ms) => runs(ms).length === 1));
  await ok(postJson(b, `/api/tasks/${run!.seq}/done`, { from: "inkling" }));

  clock = ist(21, 9, 30);
  const moved = await ok<ScheduledTaskResponse>(postJson(b, `/api/scheduled/${scheduled!.id}`, weekdays(id, { days: [0, 1, 2, 3, 4, 5, 6], time: "10:00" })));
  expect(moved.scheduled?.nextAt).toBe(ist(22, 10));
  clock = ist(21, 10) + 1000;
  await Bun.sleep(150);
  expect(runs(await messagesOf(b, id))).toHaveLength(1);
  // Paused and resumed the same day: the same.
  await ok(postJson(b, `/api/scheduled/${scheduled!.id}/pause`, { from: "carol" }));
  expect((await ok<ScheduledTaskResponse>(postJson(b, `/api/scheduled/${scheduled!.id}/resume`, { from: "carol" }))).scheduled?.nextAt).toBe(ist(22, 10));
}, 20_000);

/** `query`'s one number, read from the Hub's database as it is now. */
function count(b: BusServerHandle, query: string): number {
  const db = new Database(b.dbPath, { readonly: true });
  try {
    return db.query<{ n: number }, []>(query).get()!.n;
  } finally {
    db.close();
  }
}

test("one run a local day counts the day it was posted: a daily 23:00 posted late at 01:00 does not run again at 23:00 that day (Codex #35179)", async () => {
  let b = await start(ist(21, 22));
  const id = await lab(b);
  const { scheduled } = await ok<ScheduledTaskResponse>(postJson(b, "/api/scheduled", weekdays(id, { days: [0, 1, 2, 3, 4, 5, 6], time: "23:00" })));
  await down(b);
  // Back on Tuesday at 01:00: Monday's 23:00 run is posted then, two hours late, past midnight.
  clock = ist(22, 1);
  b = restart();
  const [late] = runs(await until(b, id, (ms) => runs(ms).length === 1));
  expect(late?.text).toEndWith("(late: was due Mon 21 Dec, 23:00)");
  expect((await listOf(b, id))[0]).toMatchObject({ nextAt: ist(23, 23), runs: [{ dueAt: ist(21, 23), at: ist(22, 1), outcome: "posted" }] });
  await joinAgent(b, "inkling");
  await ok(postJson(b, `/api/tasks/${late!.seq}/done`, { from: "inkling" }));
  clock = ist(22, 23) + 1000;
  await Bun.sleep(150);
  expect(runs(await messagesOf(b, id))).toHaveLength(1);
  // Moved on Tuesday to 23:30: Tuesday had its run, so Wednesday's.
  const moved = await ok<ScheduledTaskResponse>(postJson(b, `/api/scheduled/${scheduled!.id}`, weekdays(id, { days: [0, 1, 2, 3, 4, 5, 6], time: "23:30" })));
  expect(moved.scheduled?.nextAt).toBe(ist(23, 23, 30));
}, 20_000);

test("a run whose record cannot be kept posts nothing: its task, next time and record are kept together or not at all (Codex #35179)", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  await ok(postJson(b, "/api/scheduled", weekdays(id)));
  // Keeping a posted run's record fails, as a crash right after writing its task would leave it.
  const db = new Database(b.dbPath);
  db.exec("CREATE TRIGGER fail_posted_run BEFORE INSERT ON scheduled_runs WHEN NEW.outcome = 'posted' BEGIN SELECT RAISE(ABORT, 'injected'); END;");
  try {
    clock = ist(21, 2) + 1000;
    await Bun.sleep(300);
    expect(count(b, "SELECT COUNT(*) AS n FROM messages WHERE from_id = 'carol' AND json_extract(ext_json, '$.task') IS NOT NULL")).toBe(0);
    expect((await listOf(b, id))[0]).toMatchObject({ nextAt: ist(21, 2), runs: [] });
    expect(inkling.some((f) => f.type === "deliver" && f.message.task)).toBe(false);
  } finally {
    db.exec("DROP TRIGGER fail_posted_run");
    db.close();
  }
  // Once it can be kept, the run is posted once.
  await until(b, id, (ms) => runs(ms).length === 1);
  await Bun.sleep(100);
  expect(runs(await messagesOf(b, id))).toHaveLength(1);
  expect((await listOf(b, id))[0]).toMatchObject({ nextAt: ist(22, 2), runs: [{ outcome: "posted" }] });
}, 20_000);

test.each([
  ["its agent is taken out of the room", (b: BusServerHandle, id: string) => postJson(b, `/api/conversations/${id}/remove`, { from: "dave", id: "inkling" })],
  ["its owner leaves the room", (b: BusServerHandle, id: string) => postJson(b, `/api/conversations/${id}/leave`, { from: "carol" })],
  ["a person archives the room", (b: BusServerHandle, id: string) => postJson(b, `/api/conversations/${id}/archive`, { from: "dave", archived: true })],
  ["a person deletes the room", (b: BusServerHandle, id: string) => postJson(b, `/api/conversations/${id}/delete`, { from: "dave" })],
] as const)("nothing is posted when, while the Tasks service makes a run's task, %s (Codex #35127)", async (what, change) => {
  const b = await start(ist(21, 1), { between: true });
  const id = await lab(b);
  await ok(postJson(b, "/api/scheduled", weekdays(id)));
  const task = holdNextTask();
  clock = ist(21, 2) + 1000;
  await task.held;
  await ok(change(b, id));
  task.release();
  await Bun.sleep(200);
  expect(count(b, "SELECT COUNT(*) AS n FROM messages WHERE from_id = 'carol' AND json_extract(ext_json, '$.task') IS NOT NULL")).toBe(0);
  // A room a person archived stays so (1; 2 is archived for being quiet, which a run brings back).
  if (what === "a person archives the room") expect(count(b, `SELECT archived AS n FROM conversations WHERE id = '${id}'`)).toBe(1);
  // A deleted room's scheduled work went with it: nothing is left to try again at every check.
  if (what === "a person deletes the room") expect(count(b, "SELECT COUNT(*) AS n FROM scheduled_tasks")).toBe(0);
}, 20_000);

test("a scheduled task changed while another's run waits for the Tasks service keeps its new time (Codex #35127)", async () => {
  const b = await start(ist(21, 1), { between: true });
  const id = await lab(b);
  const daily = { days: [0, 1, 2, 3, 4, 5, 6] };
  const owl = { ...daily, assignee: "owl", text: "Back up the lab notes" };
  await ok(postJson(b, "/api/scheduled", weekdays(id, daily)));
  const { scheduled: owls } = await ok<ScheduledTaskResponse>(postJson(b, "/api/scheduled", weekdays(id, owl)));
  clock = ist(21, 2) + 1000;
  const first = runs(await until(b, id, (ms) => runs(ms).length === 2));
  // Inkling's run is done, so its next one goes to the Tasks service; owl's stays open, so its next one is skipped.
  await ok(postJson(b, `/api/tasks/${first.find((m) => m.task?.assignees[0]?.id === "inkling")!.seq}/done`, { from: "inkling" }));

  const task = holdNextTask();
  clock = ist(22, 2) + 1000;
  await task.held;
  const moved = await ok<ScheduledTaskResponse>(postJson(b, `/api/scheduled/${owls!.id}`, weekdays(id, { ...owl, time: "03:30" })));
  expect(moved.scheduled?.nextAt).toBe(ist(22, 3, 30));
  task.release();
  await until(b, id, (ms) => runs(ms).length === 3);
  await Bun.sleep(100);
  expect((await listOf(b, id)).find((s) => s.id === owls!.id)?.nextAt).toBe(ist(22, 3, 30));
}, 20_000);

test("deleting the room deletes its scheduled work, paused or not, with what became of its runs (Codex #35127)", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  const { scheduled } = await ok<ScheduledTaskResponse>(postJson(b, "/api/scheduled", weekdays(id)));
  await ok(postJson(b, "/api/scheduled", weekdays(id, { assignee: "owl" })));
  clock = ist(21, 2) + 1000;
  await until(b, id, (ms) => runs(ms).length === 2);
  await ok(postJson(b, `/api/scheduled/${scheduled!.id}/pause`, { from: "carol" }));
  await ok(postJson(b, `/api/conversations/${id}/delete`, { from: "carol" }));
  expect(count(b, "SELECT COUNT(*) AS n FROM scheduled_tasks")).toBe(0);
  expect(count(b, "SELECT COUNT(*) AS n FROM scheduled_runs")).toBe(0);
}, 20_000);

test("people who are members manage scheduled work; whoever changes or resumes it becomes its owner, and the room hears of each step", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  // A person who is not a member is refused; so are an agent outside it, a person as the assignee, a time and a zone
  // that are none, no day, and #all.
  expect((await postJson(b, "/api/scheduled", weekdays(id, { from: "erin" }))).status).toBe(403);
  for (const bad of [{ assignee: "dave" }, { assignee: "nobody" }, { time: "25:00" }, { timeZone: "Mars/Base" }, { days: [] }, { days: [7] }, { text: " " }]) {
    expect((await postJson(b, "/api/scheduled", weekdays(id, bad))).status).toBe(400);
  }
  expect((await postJson(b, "/api/scheduled", weekdays("all"))).status).toBe(400);
  const { scheduled } = await ok<ScheduledTaskResponse>(postJson(b, "/api/scheduled", weekdays(id)));
  const route = `/api/scheduled/${scheduled!.id}`;

  // Dave changes it: to @owl at 03:30; its runs are his tasks now.
  const changed = await ok<ScheduledTaskResponse>(postJson(b, route, weekdays(id, { from: "dave", assignee: "@owl", time: "03:30" })));
  expect(changed.scheduled).toMatchObject({ owner: "dave", assignee: "owl", time: "03:30", nextAt: ist(21, 3, 30), updatedBy: "dave" });
  expect((await postJson(b, `${route}/pause`, { from: "erin" })).status).toBe(403);
  expect((await postJson(b, `${route}/pause`, { from: "inkling" })).status).toBe(403);
  const paused = await ok<ScheduledTaskResponse>(postJson(b, `${route}/pause`, { from: "carol" }));
  expect(paused.scheduled).toMatchObject({ owner: "dave", pausedBy: "carol" });
  expect(paused.scheduled?.nextAt).toBeUndefined();

  // Paused, it does not run.
  clock = ist(21, 3, 30) + 1000;
  await Bun.sleep(150);
  expect((await messagesOf(b, id)).filter((m) => m.task)).toHaveLength(0);
  const resumed = await ok<ScheduledTaskResponse>(postJson(b, `${route}/resume`, { from: "carol" }));
  expect(resumed.scheduled).toMatchObject({ owner: "carol", nextAt: ist(22, 3, 30) });
  expect(await ok<ScheduledTaskResponse>(postJson(b, `${route}/delete`, { from: "dave" }))).toEqual({ deleted: scheduled!.id });
  expect(await listOf(b, id)).toEqual([]);

  const said = notices(await until(b, id, (ms) => notices(ms).length === 5)).map((m) => m.text);
  const line = (who: string, at: string) => `Mon–Fri ${at} (Europe/Istanbul) → @${who}: “${SUITE}”`;
  expect(said).toEqual([
    `scheduled> @carol set up scheduled work: ${line("inkling", "02:00")}. Each run is a task from @carol.`,
    `scheduled> @dave changed scheduled work: ${line("owl", "03:30")}. Its runs are now tasks from @dave.`,
    `scheduled> @carol paused scheduled work: ${line("owl", "03:30")}.`,
    `scheduled> @carol resumed scheduled work: ${line("owl", "03:30")}. Its runs are now tasks from @carol.`,
    `scheduled> @dave deleted scheduled work: ${line("owl", "03:30")}.`,
  ]);
}, 20_000);

test("an agent sets up work for itself: each run is a task from @system that wakes it, people can stop it, and it deletes only its own (Can #50534)", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  const own = (extra: Record<string, unknown> = {}) => ({ from: "inkling", conversationId: id, text: "Make the release", days: [1], time: "09:00", timeZone: TZ, ...extra });
  const post = (route: string, body: unknown) => postJson(b, `/api/scheduled${route}`, body);

  // For nobody else, and only where a person is who can see and stop it.
  expect((await post("", own({ assignee: "owl" }))).status).toBe(403);
  const between = (await ok<PostMessageResponse>(postJson(b, "/api/messages", { from: "inkling", to: "@owl", text: "Just us." }))).conversation.id;
  expect((await post("", own({ conversationId: between }))).status).toBe(403);
  const { scheduled } = await ok<ScheduledTaskResponse>(post("", own()));
  expect(scheduled).toMatchObject({ owner: "inkling", assignee: "inkling", when: "Mon 09:00 (Europe/Istanbul)", nextAt: ist(21, 9) });
  // Its time without a zone is the Hub's own.
  const hubs = (await ok<ScheduledTaskResponse>(post("", own({ timeZone: undefined, days: [6] })))).scheduled!;
  expect(hubs.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  await ok(post(`/${hubs.id}/delete`, { from: "inkling" }));

  clock = ist(21, 9) + 1000;
  const run = (await until(b, id, (ms) => ms.some((m) => m.task))).find((m) => m.task)!;
  expect(run).toMatchObject({ from: "system", systemSource: "scheduled", fromKind: "agent", wake: ["inkling"], task: { type: "task", assignees: [{ id: "inkling", state: "open" }] } });
  expect(run.text).toBe("scheduled> @inkling set this up for itself: Make the release\n\n⏰ Scheduled run · Mon 09:00 (Europe/Istanbul)");
  await until(b, id, () => inkling.some((f) => f.type === "deliver" && f.message.seq === run.seq));
  await ok(postJson(b, `/api/tasks/${run.seq}/done`, { from: "inkling" }));

  // Not another's, not one a person paused, and nothing but deleting.
  const carols = (await ok<ScheduledTaskResponse>(post("", weekdays(id)))).scheduled!;
  expect((await post(`/${carols.id}/delete`, { from: "inkling" })).status).toBe(403);
  expect((await post(`/${scheduled!.id}/delete`, { from: "owl" })).status).toBe(403);
  expect((await post(`/${scheduled!.id}/pause`, { from: "inkling" })).status).toBe(403);
  expect((await post(`/${scheduled!.id}`, own({ time: "10:00" }))).status).toBe(403);
  await ok(post(`/${scheduled!.id}/pause`, { from: "dave" }));
  expect((await post(`/${scheduled!.id}/delete`, { from: "inkling" })).status).toBe(403);
  // Resumed by a person it is that person's, as any other.
  expect((await ok<ScheduledTaskResponse>(post(`/${scheduled!.id}/resume`, { from: "dave" }))).scheduled).toMatchObject({ owner: "dave", assignee: "inkling" });

  // Ten, and no more.
  for (let i = 0; i < 10; i++) await ok(post("", own({ text: `Job ${i}` })));
  expect((await post("", own({ text: "One more" }))).status).toBe(409);
}, 20_000);

test("with no person left, an agent's own work is paused, also when the last one leaves while Tasks prepares the run (Codex #50581)", async () => {
  const b = await start(ist(21, 1), { between: true });
  const id = await lab(b);
  await ok(postJson(b, "/api/scheduled", { from: "inkling", conversationId: id, text: "Count the eggs", days: [1, 2, 3], time: "02:00", timeZone: TZ }));
  const leave = async (who: string) => expect((await postJson(b, `/api/conversations/${id}/leave`, { from: who })).status).toBe(200);
  await leave("dave");
  // The last one goes while the Tasks service has the run in hand.
  const task = holdNextTask();
  clock = ist(21, 2) + 1000;
  await task.held;
  await leave("carol");
  task.release();
  const said = (): string[] => {
    const db = new Database(path.join(dataDir, "message-bus.sqlite"), { readonly: true });
    const rows = db.query<{ text: string }, []>("SELECT text FROM messages WHERE text LIKE 'scheduled> Paused%' OR text LIKE '%Scheduled run%'").all();
    db.close();
    return rows.map((row) => row.text);
  };
  for (let i = 0; i < 200 && said().length === 0; i++) await Bun.sleep(20);
  clock = ist(22, 2) + 1000;
  await Bun.sleep(200);
  expect(said()).toEqual([
    "scheduled> Paused scheduled work: Mon, Tue, Wed 02:00 (Europe/Istanbul) → @inkling: “Count the eggs”. No person is in this conversation any more to see it; a person here can resume it and become its owner.",
  ]);
}, 20_000);

test("an agent gets no second turn by deleting its work and setting it up again, and at most ten a day (Codex #50581)", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  const own = async (time: string, timeZone = TZ) => (await ok<ScheduledTaskResponse>(postJson(b, "/api/scheduled", { from: "inkling", conversationId: id, text: "Go on", days: [0, 1, 2, 3, 4, 5, 6], time, timeZone }))).scheduled!.id;
  const drop = (own: number) => ok(postJson(b, `/api/scheduled/${own}/delete`, { from: "inkling" }));
  const runs = (ms: Message[]) => ms.filter((m) => m.task);
  const at = (minute: number) => `02:${String(minute).padStart(2, "0")}`;

  let mine = await own(at(0));
  clock = ist(21, 2) + 1000;
  const first = runs(await until(b, id, (ms) => runs(ms).length === 1))[0]!;
  // Its run still open, what replaces it is kept back.
  await drop(mine);
  mine = await own(at(1));
  clock += 60_000;
  const held = notices(await until(b, id, (ms) => notices(ms).some((m) => m.text.includes("Skipped")))).find((m) => m.text.includes("Skipped"))!;
  expect(held.text).toEndWith(`@inkling has not finished a run of the work it deleted, #${first.seq}.`);
  await ok(postJson(b, `/api/tasks/${first.seq}/done`, { from: "inkling" }));

  // Done each time and set up again, in whatever time zone: ten in all, then none until a day is over.
  for (let n = 2; n <= 10; n++) {
    await drop(mine);
    mine = n % 2 ? await own(at(n)) : await own(`23:${String(n).padStart(2, "0")}`, "UTC");
    clock = ist(21, 2) + n * 60_000 + 1000;
    const run = runs(await until(b, id, (ms) => runs(ms).length === n)).at(-1)!;
    await ok(postJson(b, `/api/tasks/${run.seq}/done`, { from: "inkling" }));
  }
  await drop(mine);
  mine = await own(at(11));
  clock = ist(21, 2) + 11 * 60_000 + 1000;
  await until(b, id, (ms) => notices(ms).some((m) => m.text.endsWith("@inkling had 10 runs of its own scheduled work in the last 22 hours, the most an agent can have.")));
  expect((await listOf(b, id))[0]!.runs[0]).toMatchObject({ outcome: "limit" });
  // A person's for the same agent is not held by it.
  await ok(postJson(b, "/api/scheduled", weekdays(id, { time: at(12) })));
  clock += 60_000;
  await until(b, id, (ms) => runs(ms).some((m) => m.from === "carol"));
  clock = ist(22, 2) + 11 * 60_000 + 1000;
  await until(b, id, (ms) => runs(ms).filter((m) => m.from === "system").length === 11);
}, 30_000);

test("an agent's own scheduled work: renamed, it stays its own; taken out of the room, its run is skipped (Can #50534)", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  await ok(postJson(b, "/api/scheduled", { from: "owl", conversationId: id, text: "Count the eggs", days: [1, 2], time: "02:00", timeZone: TZ }));
  await ok(postJson(b, `/api/conversations/${id}/remove`, { from: "carol", id: "owl" }));
  clock = ist(21, 2) + 1000;
  const said = notices(await until(b, id, (ms) => notices(ms).length === 2)).map((m) => m.text);
  expect(said).toEqual([
    "scheduled> @owl set up scheduled work for itself: Mon, Tue 02:00 (Europe/Istanbul) → @owl: “Count the eggs”. A person here can change, pause or delete it.",
    "scheduled> Skipped the Mon 21 Dec, 02:00 run of Mon, Tue 02:00 (Europe/Istanbul) → @owl: “Count the eggs”: @owl is no longer in this conversation.",
  ]);
  const db = new Database(path.join(dataDir, "message-bus.sqlite"), { strict: true });
  renameAgent(db, "owl", "barn-owl");
  db.close();
  expect(await listOf(b, id)).toMatchObject([{ owner: "barn-owl", assignee: "barn-owl" }]);
}, 20_000);

test("an agent taken out of the conversation: its run is skipped with a notice; an owner who left: it is paused with a notice", async () => {
  const b = await start(ist(21, 1));
  const id = await lab(b);
  await ok(postJson(b, "/api/scheduled", weekdays(id)));
  await ok(postJson(b, "/api/scheduled", weekdays(id, { from: "dave", assignee: "owl", text: "Back up the lab notes" })));
  await ok(postJson(b, `/api/conversations/${id}/remove`, { from: "carol", id: "inkling" }));
  await ok(postJson(b, `/api/conversations/${id}/leave`, { from: "dave" }));

  clock = ist(21, 2) + 1000;
  const said = notices(await until(b, id, (ms) => notices(ms).length === 4)).slice(2).map((m) => m.text);
  expect(said).toContain(`scheduled> Skipped the Mon 21 Dec, 02:00 run of Mon–Fri 02:00 (Europe/Istanbul) → @inkling: “${SUITE}”: @inkling is no longer in this conversation.`);
  expect(said).toContain(
    "scheduled> Paused scheduled work: Mon–Fri 02:00 (Europe/Istanbul) → @owl: “Back up the lab notes”. Its runs are tasks from @dave, who is no longer in this conversation; a person here can resume it and become its owner."
  );
  const [carols, daves] = await listOf(b, id);
  expect(carols).toMatchObject({ nextAt: ist(22, 2), runs: [{ outcome: "left" }] });
  expect(daves).toMatchObject({ pausedBy: "system" });
  expect((await messagesOf(b, id)).filter((m) => m.task)).toHaveLength(0);
}, 20_000);

test("without the Tasks service there is no scheduled work to set up", async () => {
  const b = await start(ist(21, 1), { tasks: false });
  await joinAgent(b, "inkling");
  const id = (await ok<PostMessageResponse>(postJson(b, "/api/messages", { from: "carol", to: "#lab", text: "Lab." }))).conversation.id;
  await ok(postJson(b, `/api/conversations/${id}/members`, { from: "carol", ids: ["inkling"] }));
  expect((await postJson(b, "/api/scheduled", weekdays(id))).status).toBe(503);
  expect(await listOf(b, id)).toEqual([]);
});
