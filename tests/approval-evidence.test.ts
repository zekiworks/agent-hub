// An approval tied to a commit (Ümit #33337, Codex #33424, #33427): its evidence is checked when it is asked (a bug of
// the conversation, a commit reported to that bug by its full hash in that repository, the newest there), kept as a
// snapshot, and a newer commit reported to the bug means it cannot be approved: it must be asked again. A receipt
// never lands while such an approval is being decided.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApprovalEvidenceStatus, BugCommitRequest, Message, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `evidence-test-${crypto.randomUUID()}`;
const FOLDER = "/work/inkling";
const REPO = "acme/shop";
const sha = (n: number): string => n.toString(16).padStart(40, "a");

let dataDir: string;
let taskExt: TaskExtension;
let proxy: ReturnType<typeof Bun.serve>;
/** How long the task extension takes to answer a "done", or to make a task (to see what waits for it). */
let doneDelay = 0;
let createDelay = 0;
/** Answer as an older task extension would: without the approval's evidence. */
let stripEvidence = false;
let hub: TestHub;
let ink: { id: string; connection: BusConnection };
let shop: string;
let bug: number;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "approval-evidence-"));
  taskExt = await startTaskExtension(dataDir);
  // The task extension behind a pass-through that can make "done" slow.
  proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/actions/done" && doneDelay > 0) await Bun.sleep(doneDelay);
      if (url.pathname === "/commands/task" && createDelay > 0) await Bun.sleep(createDelay);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const answer = await fetch(`${taskExt.url.replace(/\/$/, "")}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      if (!(stripEvidence && url.pathname === "/commands/task" && answer.ok)) return answer;
      const json = (await answer.json()) as { post: { annotation: { data: { evidence?: unknown } } } };
      delete json.post.annotation.data.evidence;
      return Response.json(json);
    },
  });
  hub = startHub({ humans: ["maya"], dataDir, taskExtension: `http://127.0.0.1:${proxy.port}` });
  hub.approveAgent(TOKEN);
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", path: FOLDER, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  ink = { id: await joined.promise, connection };
  const made = await as<PostMessageResponse>("maya", "/api/messages", { to: "@@shop", text: "start" });
  if (!made.body?.conversation) throw new Error(`start: ${made.status} ${JSON.stringify(made.body)}`);
  shop = made.body.conversation.id;
  await ink.connection.write({ to: "@@shop" }, "here", { wake: [] });
  bug = (await ink.connection.write({ to: "@@shop" }, "Coupons apply to gift cards", { wake: [], task: { type: "bug" } })).message.seq;
}, 30_000);

afterAll(async () => {
  ink?.connection.close();
  await hub?.stop();
  proxy?.stop(true);
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function as<T = any>(human: string, route: string, body?: Record<string, unknown>): Promise<{ status: number; body: T }> {
  const res = await fetch(`${hub.url}${route}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...hub.as(human) },
    ...(body ? { body: JSON.stringify({ from: human, ...body }) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

/** The agent's write as the message-bus API takes it: status and answer (or error). */
async function ask(evidence: unknown, type = "approval"): Promise<{ status: number; body: any }> {
  const res = await fetch(`${hub.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: ink.id, to: "@@shop", text: "@maya May I merge the coupon fix?", task: { type, evidence } }),
  });
  return { status: res.status, body: await res.json() };
}

/** What the commit hook posts after a commit naming the bug. */
async function report(commit: string, repo = REPO): Promise<number> {
  const request: BugCommitRequest = { sha: commit, subject: "Leave gift cards out of coupons", body: "", files: ["M cart.ts"], repo, path: FOLDER, fixes: false };
  const res = await fetch(`${hub.url}/api/bugs/${bug}/commits`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request) });
  expect(res.status).toBe(200);
  return Date.now();
}

const status = async (seq: number) => (await as<ApprovalEvidenceStatus>("maya", `/api/tasks/${seq}/evidence`)).body;

test("evidence is checked when the approval is asked: malformed, elsewhere or not reported is refused, never kept as a plain approval", async () => {
  expect((await ask({ bug, repo: REPO, commit: "abc1234" })).status).toBe(400); // a short hash
  expect((await ask({ bug, repo: REPO, commit: sha(1), branch: "main" })).status).toBe(400); // unknown field
  expect((await ask({ bug, repo: REPO, commit: sha(1), tests: { command: "bun test", passed: 3 } })).status).toBe(400);
  expect((await ask({ bug, repo: REPO, commit: sha(1) }, "task")).status).toBe(400); // only approvals carry it
  const elsewhere = (await ink.connection.write({ to: "@@shop" }, "an ordinary message", { wake: [] })).message.seq;
  expect((await ask({ bug: elsewhere, repo: REPO, commit: sha(1) })).status).toBe(400); // not a bug
  const notYet = await ask({ bug, repo: REPO, commit: sha(1) });
  expect(notYet.status).toBe(409);
  expect(notYet.body.error).toContain("is not reported to bug");
  // Nothing was posted by any of them.
  expect((await as<{ open: number }>("maya", "/api/tasks?box=mine")).body.open).toBe(0);
});

test("asked for the newest reported commit, kept as a snapshot; a newer commit stops its approval until asked again", async () => {
  await report(sha(1));
  // The same hash in another repository is not that commit.
  expect((await ask({ bug, repo: "acme/other", commit: sha(1) })).status).toBe(409);
  const asked = await ask({ bug, repo: REPO, commit: sha(1), tests: { command: "bun test", passed: 113, failed: 0 } });
  expect(asked.status).toBe(200);
  const first = (asked.body as PostMessageResponse).message.seq;
  expect((asked.body as PostMessageResponse).message.task?.evidence).toMatchObject({
    bug,
    repo: REPO,
    commit: sha(1),
    receipt: { sha: sha(1), repo: REPO, by: ink.id, tool: "omp" },
    tests: { command: "bun test", passed: 113, failed: 0 },
    reportedBy: ink.id,
  });
  expect(await status(first)).toMatchObject({ stale: false, latest: { sha: sha(1) } });

  // A newer commit reported to the bug: the first cannot be approved, and asking for the old one again is refused.
  await report(sha(2));
  expect(await status(first)).toMatchObject({ stale: true, latest: { sha: sha(2), by: ink.id } });
  const refused = await as<{ error: string }>("maya", `/api/tasks/${first}/done`, {});
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain(`Ask again for ${sha(2)}`);
  expect((await ask({ bug, repo: REPO, commit: sha(1) })).status).toBe(409);
  // Denying it still works; the snapshot is as it was.
  expect((await as("maya", `/api/tasks/${first}/reject`, { reason: "superseded" })).status).toBe(200);
  const kept = (await as<{ message: Message }>("maya", `/api/messages/${first}`)).body.message;
  expect(kept.task?.evidence?.commit).toBe(sha(1));

  // Asked again for the newest: approved, and the decision names the repository and the full hash.
  const second = (await ask({ bug, repo: REPO, commit: sha(2) })).body as PostMessageResponse;
  expect((await as("maya", `/api/tasks/${second.message.seq}/done`, { review_revision: 0 })).status).toBe(200);
  const history = (await as<{ messages: Message[] }>("maya", `/api/conversations/${shop}/messages?limit=10`)).body.messages;
  expect(history.some((m) => m.quote?.seq === second.message.seq && m.text.includes(`For ${REPO} at ${sha(2)}.`))).toBe(true);
}, 20_000);

test("a commit reported while its bug's approval is being decided waits for the decision", async () => {
  const third = ((await ask({ bug, repo: REPO, commit: sha(2) })).body as PostMessageResponse).message.seq;
  doneDelay = 600;
  try {
    let decidedAt = 0;
    const decided = as("maya", `/api/tasks/${third}/done`, { review_revision: 0 }).then((r) => {
      decidedAt = Date.now();
      return r.status;
    });
    await Bun.sleep(150);
    const reportedAt = await report(sha(3));
    expect(await decided).toBe(200);
    // The receipt was held until the approval of sha(2) was recorded, not slipped in during it.
    expect(reportedAt).toBeGreaterThanOrEqual(decidedAt);
    expect(await status(third)).toMatchObject({ stale: true, latest: { sha: sha(3) } });
  } finally {
    doneDelay = 0;
  }
}, 20_000);

test("an approval without evidence works as before", async () => {
  const plain = await ask(undefined);
  expect(plain.status).toBe(200);
  const seq = (plain.body as PostMessageResponse).message.seq;
  expect((await as("maya", `/api/tasks/${seq}/evidence`)).status).toBe(404);
  expect((await as("maya", `/api/tasks/${seq}/done`, {})).status).toBe(200);
});

test("the message-bus tool sends the evidence with the approval, and refuses part of it", async () => {
  const tool = new BusTool(ink.connection);
  await expect(tool.run({ op: "write", to: "@@shop", message: "@maya May I merge?", task: "approval", bug, commit: sha(3) }, "/tmp")).rejects.toThrow(
    "needs `bug`, `repo` and `commit` together"
  );
  await tool.run(
    { op: "write", to: "@@shop", message: "@maya May I merge the third fix?", task: "approval", bug, repo: REPO, commit: sha(3), tests_command: "bun test", tests_passed: 114, tests_failed: 0 },
    "/tmp"
  );
  const latest = (await as<{ messages: Message[] }>("maya", `/api/conversations/${shop}/messages?limit=5`)).body.messages.findLast((m) => m.task?.type === "approval");
  expect(latest?.task?.evidence).toMatchObject({ bug, repo: REPO, commit: sha(3), tests: { command: "bun test", passed: 114, failed: 0 } });
});

/** The approvals in @@shop now. */
const approvals = async (): Promise<number> =>
  (await as<{ messages: Message[] }>("maya", `/api/conversations/${shop}/messages?limit=100`)).body.messages.filter((m) => m.task?.type === "approval").length;

test("a bug's own task or an older task extension that drops the evidence posts nothing", async () => {
  const before = await approvals();
  const res = await fetch(`${hub.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN },
    body: JSON.stringify({ from: ink.id, to: "@@shop", text: "Another bug", task: { type: "bug", evidence: { bug, repo: REPO, commit: sha(3) } } }),
  });
  expect(res.status).toBe(400);
  stripEvidence = true;
  try {
    const dropped = await ask({ bug, repo: REPO, commit: sha(3) });
    expect(dropped.status).toBe(502);
    expect(dropped.body.error).toContain("did not keep the approval's evidence");
  } finally {
    stripEvidence = false;
  }
  expect(await approvals()).toBe(before);
});

test("a commit reported while the approval is being made: it is not posted, already superseded", async () => {
  const before = await approvals();
  createDelay = 600;
  try {
    const asked = ask({ bug, repo: REPO, commit: sha(3) });
    await Bun.sleep(150);
    await report(sha(4));
    const answer = await asked;
    expect(answer.status).toBe(409);
    expect(answer.body.error).toContain(`while this was asked: ${sha(4)}`);
  } finally {
    createDelay = 0;
  }
  expect(await approvals()).toBe(before);
});

test("the same hash reported in a fork and then in the repository is a newer commit there", async () => {
  const forkBug = (await ink.connection.write({ to: "@@shop" }, "Totals round wrong", { wake: [], task: { type: "bug" } })).message.seq;
  const post = async (commit: string, repo: string) => {
    const request: BugCommitRequest = { sha: commit, subject: "Round totals", body: "", files: ["M totals.ts"], repo, path: FOLDER, fixes: false };
    const res = await fetch(`${hub.url}/api/bugs/${forkBug}/commits`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request) });
    return ((await res.json()) as { posted: boolean }).posted;
  };
  expect(await post(sha(10), REPO)).toBe(true);
  const first = ((await ask({ bug: forkBug, repo: REPO, commit: sha(10) })).body as PostMessageResponse).message.seq;
  expect(await post(sha(11), "fork/shop")).toBe(true);
  expect(await status(first)).toMatchObject({ stale: false });
  // The fork's commit, now pushed to the repository, is reported there too: a receipt of its own, and A is superseded.
  expect(await post(sha(11), REPO)).toBe(true);
  expect(await status(first)).toMatchObject({ stale: true, latest: { sha: sha(11), repo: REPO } });
  expect((await as("maya", `/api/tasks/${first}/done`, {})).status).toBe(409);
  expect((await ask({ bug: forkBug, repo: REPO, commit: sha(10) })).status).toBe(409);
});
