// @system's reminders (Can #24370): a person's "@system ping me|@id <when> <text>" is answered by @system with when it
// will ping (✕ Cancel for the asker), and at that time @system posts the text in the same conversation, a reply to the
// person's message that mentions the targets (an agent target is woken). Times are read in the Hub's time zone.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentServerFrame, Message, PostMessageResponse, ReminderNoticeData, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { formatDay, formatWhen, parseReminder, systemCommand, whenOf } from "../packages/server/src/reminders";
import { spokenMentions } from "../packages/server/src/spoken";
import { agentSocketUrl, getJson, postJson, startBus, viewerSocket } from "./helpers";

const TZ = "Europe/Zurich";
/** Friday 4 Dec 2026, 22:53 in Zurich (CET, UTC+1). */
const FRIDAY = Date.UTC(2026, 11, 4, 21, 53);
/** A Zurich wall-clock time in December (UTC+1) as a moment. */
const cet = (mo: number, d: number, h: number, mi = 0, y = 2026): number => Date.UTC(y, mo - 1, d, h - 1, mi);
const MIN = 60_000;

test.each([
  ["in 5 minutes", FRIDAY + 5 * MIN],
  ["in an hour", FRIDAY + 60 * MIN],
  ["in half an hour", FRIDAY + 30 * MIN],
  ["in an hour and a half", FRIDAY + 90 * MIN],
  ["in 2 days", FRIDAY + 2 * 1440 * MIN],
  ["one hour later", FRIDAY + 60 * MIN],
  ["an hour from now", FRIDAY + 60 * MIN],
  ["30 minutes later", FRIDAY + 30 * MIN],
  ["2 days later", FRIDAY + 2 * 1440 * MIN],
  ["today at 23:30", cet(12, 4, 23, 30)],
  ["tonight at 11", cet(12, 4, 23)],
  ["tomorrow", cet(12, 5, 9)],
  ["tomorrow morning", cet(12, 5, 9)],
  ["tomorrow afternoon", cet(12, 5, 14)],
  ["tomorrow evening", cet(12, 5, 18)],
  ["tomorrow at 15:00", cet(12, 5, 15)],
  ["tomorrow at 3pm", cet(12, 5, 15)],
  ["tomorrow at 3:30 pm", cet(12, 5, 15, 30)],
  ["tomorrow at 9", cet(12, 5, 9)],
  // A time without a day: its next occurrence.
  ["at 9", cet(12, 5, 9)],
  ["at 23:00", cet(12, 4, 23)],
  ["on Monday", cet(12, 7, 9)],
  ["on Monday morning", cet(12, 7, 9)],
  ["next Monday", cet(12, 7, 9)],
  ["Monday at 3pm", cet(12, 7, 15)],
  ["monday evening at 7", cet(12, 7, 19)],
  // Today is Friday: without a time the next one; with a time still ahead, today's.
  ["friday", cet(12, 11, 9)],
  ["friday at 23:30", cet(12, 4, 23, 30)],
  ["next friday at 23:30", cet(12, 11, 23, 30)],
  ["on 8 Dec", cet(12, 8, 9)],
  ["8 December", cet(12, 8, 9)],
  ["Dec 8", cet(12, 8, 9)],
  ["Dec 8th at 10", cet(12, 8, 10)],
  // A date gone by this year is next year's.
  ["on 3 Dec", cet(12, 3, 9, 0, 2027)],
  // Summer time (CEST, UTC+2) from 28 Mar 2027.
  ["on 29 March at 10", Date.UTC(2027, 2, 29, 8, 0)],
  ["someday", undefined],
  ["31 Feb", undefined],
  ["at the office", undefined],
] as const)("when %p", (said, due) => {
  expect(whenOf(said, FRIDAY, TZ)).toBe(due);
});

test("the request: targets, the text quoted or the rest, and what is refused", () => {
  expect(parseReminder("ping me tomorrow at 9 “Start the test”", FRIDAY, TZ)).toEqual({ ok: true, targets: ["me"], dueAt: cet(12, 5, 9), text: "Start the test" });
  expect(parseReminder("ping @message-bus on Monday morning 'Run the bench'", FRIDAY, TZ)).toEqual({ ok: true, targets: ["message-bus"], dueAt: cet(12, 7, 9), text: "Run the bench" });
  expect(parseReminder("remind @a, @b and @c in 5 minutes about the build", FRIDAY, TZ)).toEqual({ ok: true, targets: ["a", "b", "c"], dueAt: FRIDAY + 5 * MIN, text: "the build" });
  expect(parseReminder("remind me to call Ana tomorrow at 9", FRIDAY, TZ)).toEqual({ ok: true, targets: ["me"], dueAt: cet(12, 5, 9), text: "call Ana" });
  expect(parseReminder("ping me in 1 minute start the test", FRIDAY, TZ)).toMatchObject({ ok: true, text: "start the test" });
  expect(parseReminder("ping me “Start the test”", FRIDAY, TZ)).toEqual({ ok: false, why: "when" });
  expect(parseReminder("ping me tomorrow", FRIDAY, TZ)).toEqual({ ok: false, why: "text" });
  expect(parseReminder("ping me today “x”", FRIDAY, TZ)).toEqual({ ok: false, why: "past", dueAt: cet(12, 4, 9) });
  expect(parseReminder("ping me in 400 days “x”", FRIDAY, TZ)).toMatchObject({ ok: false, why: "far" });
  expect(formatWhen(cet(12, 7, 9), TZ, FRIDAY)).toBe("Mon 7 Dec, 09:00");
  expect(formatWhen(cet(12, 3, 9, 0, 2027), TZ, FRIDAY)).toBe("Fri 3 Dec 2027, 09:00");
  expect(systemCommand("🎤 @system, ping me tomorrow start")).toEqual({ kind: "remind", rest: "ping me tomorrow start" });
  expect(systemCommand("@system: my reminders")).toEqual({ kind: "list" });
  expect(systemCommand("@system hello")).toBeUndefined();
  expect(systemCommand("@systematic ping me")).toBeUndefined();
});

test("said aloud: a voice message's \"At system, ping me …\" asks too", () => {
  const names = [{ id: "system" }, { id: "message-bus" }, { id: "can", person: true }];
  for (const said of ["At system, ping me tomorrow at nine start the test.", "System, ping me tomorrow at nine start the test."]) {
    const command = systemCommand(`🎤 ${spokenMentions(said, names)}`);
    expect(command?.kind).toBe("remind");
    expect(command?.kind === "remind" && parseReminder(command.rest, FRIDAY, TZ)).toEqual({ ok: true, targets: ["me"], dueAt: cet(12, 5, 9), text: "start the test." });
  }
});

// ---- On a Hub ----
// The Hub looks for due reminders on a real interval (checkMs 20) against the moved clock: a test waits for what is
// posted (`until`), and a short sleep shows that nothing more was.

let dataDir = "";
let bus: BusServerHandle | undefined;
let clock = Date.now();
const sockets: WebSocket[] = [];
let worker: AgentServerFrame[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-reminders-test-"));
  clock = Date.now();
  worker = [];
});

afterEach(async () => {
  for (const ws of sockets) ws.close();
  sockets.length = 0;
  await bus?.stop();
  bus = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

function start(): BusServerHandle {
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "umit"], reminders: { now: () => clock, timeZone: TZ, checkMs: 20 } });
  return bus;
}

async function joinAgent(b: BusServerHandle, id: string, frames?: AgentServerFrame[]): Promise<void> {
  const ws = new WebSocket(agentSocketUrl(b, { host: "studio", harness: "omp", name: id }));
  sockets.push(ws);
  if (frames) ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as AgentServerFrame));
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  await Bun.sleep(100);
}

async function send(b: BusServerHandle, body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(b, "/api/messages", body);
  if (!res.ok) throw new Error(`send ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

const messagesOf = async (b: BusServerHandle, id: string): Promise<Message[]> =>
  (await getJson<{ messages: Message[] }>(b, `/api/conversations/${id}/messages?limit=100`, "can")).messages;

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

const reminds = (messages: Message[]): Message[] => messages.filter((m) => m.from === "system" && m.systemSource === "remind");

/** #lab with can, umit and the agent worker (whose frames `worker` collects); @outsider is on the Hub, not in #lab. */
async function lab(b: BusServerHandle): Promise<string> {
  await joinAgent(b, "worker", worker);
  await joinAgent(b, "outsider");
  const id = (await send(b, { from: "can", to: "#lab", text: "Lab." })).conversation.id;
  expect((await postJson(b, `/api/conversations/${id}/members`, { from: "can", ids: ["umit", "worker"] })).status).toBe(200);
  await send(b, { from: "worker", conversationId: id, text: "Ready.", wake: [] });
  return id;
}

test("a person asks: @system confirms, waking nobody, then pings the agent at the time, waking it", async () => {
  const b = start();
  const id = await lab(b);
  const asked = await send(b, { from: "can", conversationId: id, text: "@system, ping @worker in 2 minutes “Run the bench”" });
  expect(asked.message.wake).toEqual([]);
  const [confirm] = reminds(await until(b, id, (ms) => reminds(ms).length === 1));
  expect(confirm?.text).toBe(`remind> ⏰ ${formatWhen(clock + 2 * MIN, TZ, clock)} → @worker: “Run the bench”`);
  expect(confirm?.quote?.seq).toBe(asked.message.seq);
  expect(confirm?.wake).toEqual([]);
  expect(confirm?.ext?.remind).toMatchObject({ state: "pending", allowed: { can: ["cancel"] } });
  expect(asked.conversation.members).not.toContain("system");

  const askedAt = clock;
  clock += 2 * MIN + 1000;
  const messages = await until(b, id, (ms) => reminds(ms).length === 2);
  const ping = reminds(messages)[1];
  expect(ping?.text).toBe(`remind> @worker Run the bench (asked by @can, ${formatDay(askedAt, TZ)})`);
  expect(ping?.quote?.seq).toBe(asked.message.seq);
  expect(ping?.wake).toEqual(["worker"]);
  expect(messages.find((m) => m.seq === confirm!.seq)?.ext?.remind?.state).toBe("sent");
  await Bun.sleep(100);
  const delivered = worker.filter((f): f is Extract<AgentServerFrame, { type: "deliver" }> => f.type === "deliver");
  expect(delivered.find((f) => f.message.seq === ping!.seq)?.wake).toBe(true);
  expect(delivered.find((f) => f.message.seq === asked.message.seq)?.wake).toBe(false);
  expect(delivered.find((f) => f.message.seq === confirm!.seq)?.wake).toBe(false);
});

test("a person target gets the ping as a mention (the voice form works too)", async () => {
  const b = start();
  const id = await lab(b);
  const frames: ViewerServerFrame[] = [];
  const viewer = viewerSocket(b, "umit");
  sockets.push(viewer);
  viewer.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as ViewerServerFrame));
  await new Promise((resolve) => viewer.addEventListener("open", resolve, { once: true }));
  await send(b, { from: "can", conversationId: id, text: "🎤 @system, ping @umit in 1 minute stand-up starts" });
  await until(b, id, (ms) => reminds(ms).length === 1);
  clock += MIN + 1000;
  const ping = reminds(await until(b, id, (ms) => reminds(ms).length === 2))[1];
  expect(ping?.text).toStartWith("remind> @umit stand-up starts (asked by @can, ");
  await Bun.sleep(100);
  expect(frames.some((f) => f.type === "message" && f.message.seq === ping!.seq)).toBe(true);
});

test("an agent's '@system ping' is an ordinary message; a target outside the conversation is refused", async () => {
  const b = start();
  const id = await lab(b);
  await send(b, { from: "worker", conversationId: id, text: "@system ping me in 1 minute “loop”", wake: [] });
  await send(b, { from: "can", conversationId: id, text: "@system ping @outsider in 1 minute “x”" });
  await send(b, { from: "can", conversationId: id, text: "@system ping me someday “x”" });
  const said = reminds(await until(b, id, (ms) => reminds(ms).length === 2)).map((m) => m.text);
  expect(said).toEqual([
    "remind> @outsider is not in this conversation",
    "remind> I could not tell when. Say it like: @system ping me tomorrow at 9 “Start the test”",
  ]);
  clock += 2 * MIN;
  await Bun.sleep(150);
  expect(reminds(await messagesOf(b, id))).toHaveLength(2);
});

test("only the person who asked cancels; deleting the message cancels too; their list shows what waits", async () => {
  const b = start();
  const id = await lab(b);
  const first = await send(b, { from: "can", conversationId: id, text: "@system ping me in 1 minute “first”" });
  const second = await send(b, { from: "can", conversationId: id, text: "@system ping me in 1 minute “second”" });
  await send(b, { from: "can", conversationId: id, text: "@system ping me in 5 minutes “third”" });
  const confirms = reminds(await until(b, id, (ms) => reminds(ms).length === 3));
  const reminderId = (confirms[0]!.ext!.remind!.data as ReminderNoticeData).id!;
  expect((await postJson(b, `/api/reminders/${reminderId}/cancel`, { from: "umit" })).status).toBe(403);
  expect((await postJson(b, `/api/reminders/${reminderId}/cancel`, { from: "can" })).status).toBe(200);
  expect((await postJson(b, `/api/reminders/${reminderId}/cancel`, { from: "can" })).status).toBe(409);
  expect((await postJson(b, `/api/messages/${second.message.seq}/delete`, { from: "can" })).status).toBe(200);
  await send(b, { from: "can", conversationId: id, text: "@system my reminders" });
  const listed = reminds(await until(b, id, (ms) => reminds(ms).length === 4))[3];
  expect(listed?.text).toStartWith("remind> Your reminders here:\n- ⏰ ");
  expect(listed?.text).toEndWith("→ @can: “third”");
  expect((listed?.ext?.remind?.data as ReminderNoticeData).reminders).toHaveLength(1);

  clock += 2 * MIN;
  await Bun.sleep(150);
  const messages = await messagesOf(b, id);
  expect(reminds(messages)).toHaveLength(4);
  expect(messages.find((m) => m.seq === confirms[0]!.seq)?.ext?.remind?.state).toBe("cancelled");
  expect(messages.find((m) => m.seq === confirms[1]!.seq)?.ext?.remind?.state).toBe("cancelled");
  expect(first.message.seq).toBeLessThan(second.message.seq);
});

test("a reminder due while the Hub was down is posted at its start, saying it is late", async () => {
  let b = start();
  const id = await lab(b);
  await send(b, { from: "can", conversationId: id, text: "@system ping me in 1 minute “Start the test”" });
  await until(b, id, (ms) => reminds(ms).length === 1);
  const due = clock + MIN;
  await b.stop();
  for (const ws of sockets) ws.close();
  sockets.length = 0;
  clock += 10 * MIN;
  b = start();
  const ping = reminds(await until(b, id, (ms) => reminds(ms).length === 2))[1];
  expect(ping?.text).toBe(`remind> @can Start the test (asked by @can, ${formatDay(due, TZ)}) (late: was due ${formatWhen(due, TZ, clock)})`);
});

test("Friday 4 Dec 2026 22:53: 'on Monday morning' is Mon 7 Dec 09:00, 'on 8 Dec' is Tue 8 Dec 09:00 (Codex #24376)", async () => {
  clock = FRIDAY;
  const b = start();
  const id = await lab(b);
  await send(b, { from: "can", conversationId: id, text: "@system, ping @worker on Monday morning “Run the bench”" });
  await send(b, { from: "can", conversationId: id, text: "@system ping me on 8 Dec “Start the test”" });
  const [monday, tuesday] = reminds(await until(b, id, (ms) => reminds(ms).length === 2));
  expect(monday?.text).toBe("remind> ⏰ Mon 7 Dec, 09:00 → @worker: “Run the bench”");
  expect((monday?.ext?.remind?.data as ReminderNoticeData).dueAt).toBe(Date.UTC(2026, 11, 7, 8, 0));
  expect(tuesday?.text).toBe("remind> ⏰ Tue 8 Dec, 09:00 → @can: “Start the test”");
  expect((tuesday?.ext?.remind?.data as ReminderNoticeData).dueAt).toBe(Date.UTC(2026, 11, 8, 8, 0));
});
