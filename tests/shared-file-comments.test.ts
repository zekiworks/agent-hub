// Comments on any shared file (Ümit #25020): whoever may read the conversation comments on a file shared there, for
// video or audio at a moment of it; @system tells the conversation as `file> …`, waking the agent that shared the file,
// never a person and never the commenter. The Shared files list carries each file's comments.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentServerFrame, FileCommentResponse, FileRef, PostMessageResponse, SharedFilesResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { agentSocketUrl, busFetch, getJson, postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle | undefined;
const sockets: WebSocket[] = [];
let worker: AgentServerFrame[] = [];
let helper: AgentServerFrame[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-shared-comments-test-"));
  worker = [];
  helper = [];
});

afterEach(async () => {
  for (const ws of sockets) ws.close();
  sockets.length = 0;
  await bus?.stop();
  bus = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

/** Connects agent `id` and resolves once the Hub says it joined (its frames go to `frames`). */
async function joinAgent(b: BusServerHandle, id: string, frames: AgentServerFrame[] = []): Promise<void> {
  const ws = new WebSocket(agentSocketUrl(b, { host: "studio", harness: "omp", name: id }));
  sockets.push(ws);
  const { promise, resolve } = Promise.withResolvers<void>();
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as AgentServerFrame;
    frames.push(frame);
    if (frame.type === "joined") resolve();
  });
  await promise;
}

/** The deliveries in `frames`, once every seq of `seqs` has arrived. */
async function deliveries(frames: AgentServerFrame[], seqs: number[]): Promise<Extract<AgentServerFrame, { type: "deliver" }>[]> {
  const delivered = () => frames.filter((f): f is Extract<AgentServerFrame, { type: "deliver" }> => f.type === "deliver");
  for (let tries = 0; tries < 200 && !seqs.every((seq) => delivered().some((f) => f.message.seq === seq)); tries++) await Bun.sleep(10);
  return delivered();
}

async function ok<T>(res: Response | Promise<Response>): Promise<T> {
  const answer = await res;
  if (!answer.ok) throw new Error(`HTTP ${answer.status}: ${await answer.text()}`);
  return (await answer.json()) as T;
}

/** A file `from` uploads and shares in conversation `id`; the message's #n with it. */
async function share(b: BusServerHandle, id: string, from: string, name: string, type: string): Promise<{ file: FileRef; seq: number }> {
  const route = `/api/files?from=${from}&name=${encodeURIComponent(name)}`;
  const { file } = await ok<{ file: FileRef }>(busFetch(b, route, { method: "POST", headers: { "Content-Type": type }, body: `${name} bytes` }, from));
  const { message } = await ok<PostMessageResponse>(postJson(b, "/api/messages", { from, conversationId: id, text: `Here is ${name}`, fileIds: [file.id], wake: [] }));
  return { file, seq: message.seq };
}

const comment = (b: BusServerHandle, id: string, fileId: string, body: Record<string, unknown>): Promise<Response> =>
  postJson(b, `/api/conversations/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}/comments`, body);

/** A group DM of can, umit and the agents worker and helper; the agent outsider and the person ana are not in it. */
async function group(): Promise<{ b: BusServerHandle; id: string }> {
  const b = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "umit", "ana"] });
  bus = b;
  await joinAgent(b, "worker", worker);
  await joinAgent(b, "helper", helper);
  await joinAgent(b, "outsider");
  const id = (await ok<PostMessageResponse>(postJson(b, "/api/messages", { from: "can", to: "@{umit,worker,helper}", text: "Files here." }))).conversation.id;
  return { b, id };
}

test("a member comments on a shared video at a moment; @system wakes the agent that shared it, not the commenter", async () => {
  const { b, id } = await group();
  const clip = await share(b, id, "worker", "clip.mp4", "video/mp4");

  const at = await ok<FileCommentResponse>(comment(b, id, clip.file.id, { from: "umit", text: "The cut at the start is abrupt.", atMs: 3_200 }));
  expect(at.comment).toMatchObject({ from: "umit", text: "The cut at the start is abrupt.", atMs: 3_200 });
  expect(at.notice).toMatchObject({ from: "system", systemSource: "file", wake: ["worker"] });
  expect(at.notice.text).toBe(`file> @umit on clip.mp4 #${clip.seq} (at 0:03): The cut at the start is abrupt. @worker`);
  // The agent on its own file: nobody is woken or named.
  const own = await ok<FileCommentResponse>(comment(b, id, clip.file.id, { from: "worker", text: "Trimming it now" }));
  expect(own.comment.atMs).toBeUndefined();
  expect(own.notice.text).toBe(`file> @worker on clip.mp4 #${clip.seq}: Trimming it now`);
  expect(own.notice.wake).toEqual([]);

  const toWorker = await deliveries(worker, [at.notice.seq, own.notice.seq]);
  expect(toWorker.find((f) => f.message.seq === at.notice.seq)?.wake).toBe(true);
  expect(toWorker.find((f) => f.message.seq === own.notice.seq)?.wake).toBe(false);
  // Another agent of the conversation gets the notice without being woken.
  const toHelper = await deliveries(helper, [at.notice.seq]);
  expect(toHelper.find((f) => f.message.seq === at.notice.seq)?.wake).toBe(false);

  // The list carries the comments, oldest first, the moment kept.
  const { files } = await getJson<SharedFilesResponse>(b, `/api/conversations/${id}/files`, "can");
  expect(files.find((f) => f.file.id === clip.file.id)?.comments.map((c) => [c.from, c.text, c.atMs])).toEqual([
    ["umit", "The cut at the start is abrupt.", 3_200],
    ["worker", "Trimming it now", undefined],
  ]);
});

test("a file a person shared: an agent's comment wakes nobody and names nobody", async () => {
  const { b, id } = await group();
  const notes = await share(b, id, "umit", "notes.md", "text/markdown");
  const answer = await ok<FileCommentResponse>(comment(b, id, notes.file.id, { from: "helper", text: "Typo in line 3" }));
  expect(answer.notice.text).toBe(`file> @helper on notes.md #${notes.seq}: Typo in line 3`);
  expect(answer.notice.wake).toEqual([]);
  // A moment only on video or audio; an empty comment is refused.
  expect((await comment(b, id, notes.file.id, { from: "can", text: "x", atMs: 1000 })).status).toBe(400);
  expect((await comment(b, id, notes.file.id, { from: "can", text: "   " })).status).toBe(400);
  const { files } = await getJson<SharedFilesResponse>(b, `/api/conversations/${id}/files`, "umit");
  expect(files[0]!.comments).toHaveLength(1);
});

test("a comment knows its @system notice, for Reply and Forward; one made before that finds it again (Ümit #27762)", async () => {
  const { b, id } = await group();
  const notes = await share(b, id, "umit", "notes.md", "text/markdown");
  const made = await ok<FileCommentResponse>(comment(b, id, notes.file.id, { from: "can", text: "Line 3 is wrong" }));
  expect(made.comment.noticeSeq).toBe(made.notice.seq);
  const listed = async (h: BusServerHandle) => (await getJson<SharedFilesResponse>(h, `/api/conversations/${id}/files`, "umit")).files[0]!.comments[0]!.noticeSeq;
  expect(await listed(b)).toBe(made.notice.seq);
  // A database from before: the comment without the number; the Hub finds its notice by conversation, source and time.
  await b.stop();
  const { Database } = await import("bun:sqlite");
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.exec("UPDATE shared_file_comments SET notice_seq = NULL");
  db.close();
  const again = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "umit", "ana"] });
  bus = again;
  expect(await listed(again)).toBe(made.notice.seq);
});

test("only members comment: 403 for others, 404 for a file not shared there or an unknown conversation", async () => {
  const { b, id } = await group();
  const clip = await share(b, id, "worker", "clip.mp4", "video/mp4");
  const elsewhere = (await ok<PostMessageResponse>(postJson(b, "/api/messages", { from: "can", to: "@ana", text: "Just us." }))).conversation.id;
  const other = await share(b, elsewhere, "can", "private.md", "text/markdown");

  expect((await comment(b, id, clip.file.id, { from: "ana", text: "Nice" })).status).toBe(403);
  expect((await comment(b, id, clip.file.id, { from: "outsider", text: "Nice" })).status).toBe(403);
  // Shared in another conversation only, or no file at all.
  expect((await comment(b, id, other.file.id, { from: "can", text: "Leak?" })).status).toBe(404);
  expect((await comment(b, id, "no-such-file", { from: "can", text: "?" })).status).toBe(404);
  expect((await comment(b, "g_nope", clip.file.id, { from: "can", text: "?" })).status).toBe(404);
  // A person writes only as herself.
  const forged = await busFetch(b, `/api/conversations/${id}/files/${clip.file.id}/comments`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "can", text: "As can" }) }, "umit");
  expect(forged.status).toBe(403);
  const { files } = await getJson<SharedFilesResponse>(b, `/api/conversations/${id}/files`, "can");
  expect(files.every((f) => f.comments.length === 0)).toBe(true);
});

test("only its writer deletes a comment; the others and its notice stay (Ümit #27586)", async () => {
  const { b, id } = await group();
  const clip = await share(b, id, "worker", "clip.mp4", "video/mp4");
  const mine = await ok<FileCommentResponse>(comment(b, id, clip.file.id, { from: "umit", text: "Cut the intro" }));
  const theirs = await ok<FileCommentResponse>(comment(b, id, clip.file.id, { from: "can", text: "Agreed" }));
  const remove = (commentId: number, from: string, as = from, fileId = clip.file.id) =>
    busFetch(b, `/api/conversations/${id}/files/${fileId}/comments/${commentId}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from }) }, as);

  expect((await remove(theirs.comment.id, "umit")).status).toBe(403);
  expect((await remove(mine.comment.id, "umit", "umit", "other-file")).status).toBe(404);
  expect((await remove(mine.comment.id, "ana")).status).toBe(404);
  // A person deletes only as herself.
  expect((await remove(mine.comment.id, "umit", "can")).status).toBe(403);
  expect((await remove(mine.comment.id, "umit")).status).toBe(200);
  expect((await remove(mine.comment.id, "umit")).status).toBe(404);

  const { files } = await getJson<SharedFilesResponse>(b, `/api/conversations/${id}/files`, "can");
  expect(files.find((f) => f.file.id === clip.file.id)?.comments.map((c) => c.text)).toEqual(["Agreed"]);
  const { messages } = await getJson<{ messages: { text: string }[] }>(b, `/api/conversations/${id}/messages`, "can");
  expect(messages.some((m) => m.text.includes("Cut the intro"))).toBe(true);
});

test("only its writer edits a comment; its notice changes with it, marked edited (Ümit #27784)", async () => {
  const { b, id } = await group();
  const clip = await share(b, id, "worker", "clip.mp4", "video/mp4");
  const mine = await ok<FileCommentResponse>(comment(b, id, clip.file.id, { from: "umit", text: "Cut the intro", atMs: 2_000 }));
  const edit = (commentId: number, from: string, text: string, as = from) =>
    busFetch(b, `/api/conversations/${id}/files/${clip.file.id}/comments/${commentId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from, text }) }, as);
  expect((await edit(mine.comment.id, "can", "Not mine")).status).toBe(403);
  expect((await edit(mine.comment.id, "umit", "Hijacked", "can")).status).toBe(403);
  expect((await edit(mine.comment.id, "umit", "   ")).status).toBe(400);
  expect((await edit(mine.comment.id, "ana", "Outsider")).status).toBe(404);
  const saved = await ok<{ comment: { text: string; editedAt?: number; atMs?: number } }>(edit(mine.comment.id, "umit", "Cut the first 3 seconds"));
  expect(saved.comment).toMatchObject({ text: "Cut the first 3 seconds", atMs: 2_000 });
  expect(saved.comment.editedAt).toBeNumber();
  const { files } = await getJson<SharedFilesResponse>(b, `/api/conversations/${id}/files`, "can");
  expect(files.find((f) => f.file.id === clip.file.id)?.comments.map((c) => c.text)).toEqual(["Cut the first 3 seconds"]);
  const { messages } = await getJson<{ messages: { seq: number; text: string; editedAt?: number }[] }>(b, `/api/conversations/${id}/messages`, "can");
  const notice = messages.find((m) => m.seq === mine.notice.seq)!;
  expect(notice.text).toBe(`file> @umit on clip.mp4 #${clip.seq} (at 0:02): Cut the first 3 seconds @worker`);
  expect(notice.editedAt).toBeNumber();
});

test("a comment that names an agent wakes it, besides the one that shared the file (Ümit #27788)", async () => {
  const { b, id } = await group();
  const notes = await share(b, id, "umit", "notes.md", "text/markdown");
  const named = await ok<FileCommentResponse>(comment(b, id, notes.file.id, { from: "can", text: "@helper, check line 3" }));
  expect(named.notice.wake).toEqual(["helper"]);
  const toHelper = await deliveries(helper, [named.notice.seq]);
  expect(toHelper.find((f) => f.message.seq === named.notice.seq)?.wake).toBe(true);
  // Naming oneself wakes nobody.
  const self = await ok<FileCommentResponse>(comment(b, id, notes.file.id, { from: "helper", text: "@helper noted" }));
  expect(self.notice.wake).toEqual([]);
});
