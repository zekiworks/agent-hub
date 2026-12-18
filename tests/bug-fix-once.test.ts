// A commit's FIXES= closes its bug once (Ümit #33571, Codex #33574, #33582): reported first for review and later from
// the main branch, it closes then, with no second commit> notice; when closing fails (the Tasks service refuses), the
// next report closes it, also when Tasks closed it and only its answer was lost (Codex #33614); a bug a person reopened is
// not closed again by the same commit.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugCommitRequest, Message, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection } from "../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const TOKEN = `fix-once-${crypto.randomUUID()}`;
const FOLDER = "/work/fixer";
let dataDir: string;
let taskExt: TaskExtension;
let proxy: ReturnType<typeof Bun.serve>;
/** The Tasks service refuses to close bugs while set. */
let refuseFixed = false;
/** Tasks closes the next bug, but its answer is lost on the way back. */
let loseFixedAnswer = false;
let hub: TestHub;
let fixer: { id: string; connection: BusConnection };
let shop: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "fix-once-"));
  taskExt = await startTaskExtension(dataDir);
  proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (refuseFixed && url.pathname === "/actions/fixed") return new Response("down", { status: 503 });
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const answer = await fetch(`${taskExt.url.replace(/\/$/, "")}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      if (loseFixedAnswer && url.pathname === "/actions/fixed" && answer.ok) {
        loseFixedAnswer = false;
        return new Response("connection reset", { status: 503 });
      }
      return answer;
    },
  });
  hub = startHub({ humans: ["maya"], dataDir, taskExtension: `http://127.0.0.1:${proxy.port}` });
  hub.approveAgent(TOKEN);
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", path: FOLDER, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  fixer = { id: await joined.promise, connection };
  shop = (await connection.write({ to: "@@shop" }, "here", { wake: [] })).conversation.id;
}, 30_000);

afterAll(async () => {
  fixer?.connection.close();
  await hub?.stop();
  proxy?.stop(true);
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const bug = async (text: string) => (await fixer.connection.write({ to: "@@shop" }, text, { wake: [], task: { type: "bug" } })).message.seq;
const report = async (seq: number, sha: string, fixes: boolean) => {
  const request: BugCommitRequest = { sha, subject: "Fix it", body: "", files: ["M a.ts"], repo: "acme/shop", path: FOLDER, fixes };
  const res = await fetch(`${hub.url}/api/bugs/${seq}/commits`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request) });
  return { status: res.status, body: (await res.json()) as { posted?: boolean; closed?: boolean; error?: string } };
};
const status = async (seq: number) => (await fixer.connection.message(seq)).message.task?.bug?.status;
const notices = async (seq: number, start = "commit> ") =>
  (await fixer.connection.history({ conversationId: shop }, 300, false)).messages.filter((m: Message) => m.quote?.seq === seq && m.text.startsWith(start)).length;

test("reported on review, then from main: closed then, once, with one commit> notice", async () => {
  const seq = await bug("Cart total off by a cent");
  const sha = "a".repeat(40);
  expect((await report(seq, sha, false)).body).toEqual({ posted: true, closed: false });
  expect(await status(seq)).toBe("open");
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: true });
  expect(await status(seq)).toBe("fixed");
  expect(await notices(seq)).toBe(1);
});

test("a close the Tasks service refused is made on the next report; a reopened bug stays open", async () => {
  const seq = await bug("Coupon field too narrow");
  const sha = "b".repeat(40);
  refuseFixed = true;
  try {
    expect((await report(seq, sha, true)).status).toBe(502);
  } finally {
    refuseFixed = false;
  }
  expect(await status(seq)).toBe("open");
  // The same commit from main again: now it closes, and is not posted a second time.
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: true });
  expect(await status(seq)).toBe("fixed");
  expect(await notices(seq)).toBe(1);
  // A person reopens it; the commit seen on main again closes nothing.
  await fixer.connection.extensionAction("task", seq, "reopen");
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: false });
  expect(await status(seq)).toBe("open");
});

test("a bug closed by a person meanwhile counts as closed by the commit: reopened later, the commit does not close it", async () => {
  const seq = await bug("Logo blurry on retina");
  const sha = "c".repeat(40);
  await report(seq, sha, false);
  await fixer.connection.extensionAction("task", seq, "fixed");
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: false });
  await fixer.connection.extensionAction("task", seq, "reopen");
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: false });
  expect(await status(seq)).toBe("open");
});

test("closed by Tasks with its answer lost: the next report gets that close, once, both stores fixed; a reopen then stands", async () => {
  const seq = await bug("Receipt e-mail missing VAT");
  const sha = "d".repeat(40);
  loseFixedAnswer = true;
  expect((await report(seq, sha, true)).status).toBe(502);
  expect(loseFixedAnswer).toBe(false);
  expect(await status(seq)).toBe("open");
  // Tasks has it fixed; the report again is given that answer, not "already fixed".
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: true });
  expect(await status(seq)).toBe("fixed");
  expect(await notices(seq, "task> ✓ Fixed by")).toBe(1);
  expect(await notices(seq)).toBe(1);
  // Both agree it is fixed: reopening is accepted (Tasks refuses to reopen an open bug), and the commit closes it no more.
  await fixer.connection.extensionAction("task", seq, "reopen");
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: false });
  expect(await status(seq)).toBe("open");
  expect(await notices(seq, "task> ✓ Fixed by")).toBe(1);
});

test("closed by Tasks with its answer lost, then reopened: the report again says not closed, and it stays open", async () => {
  const seq = await bug("Search box loses focus");
  const sha = "e".repeat(40);
  loseFixedAnswer = true;
  expect((await report(seq, sha, true)).status).toBe(502);
  // Reopened in Tasks (where it is fixed; the Hub, showing it open, offers no reopen) before the commit is reported again.
  const secret = readFileSync(path.join(dataDir, "task-extension.secret"), "utf8").trim();
  const body = JSON.stringify({ v: 1, seq, caller: { id: "maya", kind: "person", verified: true }, annotation: {}, input: {} });
  const reopened = await fetch(`${taskExt.url.replace(/\/$/, "")}/actions/reopen`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Bus-Signature": createHmac("sha256", secret).update(body).digest("base64url") },
    body,
  });
  expect(reopened.status).toBe(200);
  expect((await report(seq, sha, true)).body).toEqual({ posted: false, closed: false });
  expect(await status(seq)).toBe("open");
  expect(await notices(seq, "task> ✓ Fixed by")).toBe(0);
});
