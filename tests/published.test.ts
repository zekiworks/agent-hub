// Published files (Can #24644): a file shared in a conversation is published there under a name (a name published
// already gets it as its next version); comments on a version, for video or audio at a moment of it, are told by
// @system as `published> …`, waking (an agent) or mentioning (a person) the publisher, never the commenter.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentServerFrame,
  FileCommentResponse,
  FileRef,
  PostMessageResponse,
  PublishedFilesResponse,
  PublishFileResponse,
} from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { agentSocketUrl, busFetch, getJson, postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle | undefined;
const sockets: WebSocket[] = [];
let worker: AgentServerFrame[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-published-test-"));
  worker = [];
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
  // Deliveries come over the socket after the POST answered: polled for, not waited a fixed time.
  for (let tries = 0; tries < 200 && !seqs.every((seq) => delivered().some((f) => f.message.seq === seq)); tries++) await Bun.sleep(10);
  return delivered();
}

async function ok<T>(res: Response | Promise<Response>): Promise<T> {
  const answer = await res;
  if (!answer.ok) throw new Error(`HTTP ${answer.status}: ${await answer.text()}`);
  return (await answer.json()) as T;
}

async function upload(b: BusServerHandle, from: string, name: string, type: string): Promise<FileRef> {
  const route = `/api/files?from=${from}&name=${encodeURIComponent(name)}`;
  return (await ok<{ file: FileRef }>(busFetch(b, route, { method: "POST", headers: { "Content-Type": type }, body: `${name} bytes` }, from))).file;
}

/** A file `from` uploads and shares in conversation `id`. */
async function share(b: BusServerHandle, id: string, from: string, name: string, type: string): Promise<FileRef> {
  const file = await upload(b, from, name, type);
  await ok<PostMessageResponse>(postJson(b, "/api/messages", { from, conversationId: id, text: `Here is ${name}`, fileIds: [file.id], wake: [] }));
  return file;
}

const publish = (b: BusServerHandle, id: string, from: string, fileId: string, name: string): Promise<Response> =>
  postJson(b, `/api/conversations/${id}/published`, { from, fileId, name });

const comment = (b: BusServerHandle, versionId: number, body: Record<string, unknown>): Promise<Response> =>
  postJson(b, `/api/published/${versionId}/comments`, body);

const unpublish = (b: BusServerHandle, id: string, versionId: number, from: string): Promise<Response> =>
  busFetch(b, `/api/conversations/${id}/published/${versionId}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from }) }, from);

/** A group DM of can, umit and the agent worker (whose frames `worker` collects); @outsider and ana are not in it. */
async function group(): Promise<{ b: BusServerHandle; id: string }> {
  const b = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "umit", "ana"] });
  bus = b;
  await joinAgent(b, "worker", worker);
  await joinAgent(b, "outsider");
  const id = (await ok<PostMessageResponse>(postJson(b, "/api/messages", { from: "can", to: "@{umit,worker}", text: "Demo files here." }))).conversation.id;
  return { b, id };
}

test("publishing names a shared file; the same name (any case) gets the next version", async () => {
  const { b, id } = await group();
  const clip = await share(b, id, "worker", "clip.mp4", "video/mp4");
  const clip2 = await share(b, id, "worker", "clip-2.mp4", "video/mp4");
  const notes = await share(b, id, "can", "notes.md", "text/markdown");

  const first = await ok<PublishFileResponse>(publish(b, id, "worker", clip.id, "  Intro demo "));
  expect(first.version).toMatchObject({ version: 1, publishedBy: "worker", file: { id: clip.id, name: "clip.mp4" }, comments: [] });
  expect(first.published.name).toBe("Intro demo");
  const second = await ok<PublishFileResponse>(publish(b, id, "can", clip2.id, "intro DEMO"));
  expect(second.version.version).toBe(2);
  expect(second.published.versions.map((v) => [v.version, v.file.id])).toEqual([
    [2, clip2.id],
    [1, clip.id],
  ]);
  expect((await ok<PublishFileResponse>(publish(b, id, "can", notes.id, "Notes"))).version.version).toBe(1);

  const { published } = await getJson<PublishedFilesResponse>(b, `/api/conversations/${id}/published`, "umit");
  expect(published.map((p) => [p.name, p.versions.length])).toEqual([
    ["Notes", 1],
    ["intro DEMO", 2],
  ]);

  // The same file again under that name, an empty or two-line name: refused.
  expect((await publish(b, id, "can", clip.id, "Intro Demo")).status).toBe(409);
  expect((await publish(b, id, "can", notes.id, "   ")).status).toBe(400);
  expect((await publish(b, id, "can", notes.id, "a\nb")).status).toBe(400);
});

test("only a file shared in the conversation, and only by those who may read it", async () => {
  const { b, id } = await group();
  const shared = await share(b, id, "worker", "clip.mp4", "video/mp4");
  // Uploaded but never shared; shared only in another conversation.
  const loose = await upload(b, "worker", "loose.md", "text/markdown");
  const elsewhere = (await ok<PostMessageResponse>(postJson(b, "/api/messages", { from: "can", to: "@umit", text: "Just us." }))).conversation.id;
  const other = await share(b, elsewhere, "can", "private.md", "text/markdown");
  for (const fileId of [loose.id, other.id]) {
    const res = await publish(b, id, "can", fileId, "Leak");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not shared in this conversation");
  }

  // Not a member: neither the agent nor the person sees, publishes or comments.
  expect((await publish(b, id, "outsider", shared.id, "Mine")).status).toBe(404);
  expect((await publish(b, id, "ana", shared.id, "Mine")).status).toBe(404);
  expect((await busFetch(b, `/api/conversations/${id}/published`, {}, "ana")).status).toBe(404);
  const { version } = await ok<PublishFileResponse>(publish(b, id, "worker", shared.id, "Intro"));
  expect((await comment(b, version.id, { from: "ana", text: "Nice" })).status).toBe(404);
  expect((await comment(b, version.id, { from: "outsider", text: "Nice" })).status).toBe(404);
  expect((await unpublish(b, id, version.id, "ana")).status).toBe(404);
  // A person writes only as herself.
  expect((await busFetch(b, `/api/conversations/${id}/published`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "can", fileId: shared.id, name: "X" }) }, "umit")).status).toBe(403);
});

test("a comment: at a moment only for video or audio; @system tells the publisher, never the commenter", async () => {
  const { b, id } = await group();
  const clip = await share(b, id, "worker", "clip.mp4", "video/mp4");
  const notes = await share(b, id, "umit", "notes.md", "text/markdown");
  const video = (await ok<PublishFileResponse>(publish(b, id, "worker", clip.id, "Intro"))).version;
  const doc = (await ok<PublishFileResponse>(publish(b, id, "umit", notes.id, "Notes"))).version;

  // A person on the agent's video, at 0:39: the agent is woken.
  const at = await ok<FileCommentResponse>(comment(b, video.id, { from: "can", text: "The cut here is abrupt.", atMs: 39_400 }));
  expect(at.comment).toMatchObject({ from: "can", text: "The cut here is abrupt.", atMs: 39_400 });
  expect(at.notice).toMatchObject({ from: "system", systemSource: "published", text: 'published> @can on "Intro" v1 (at 0:39): The cut here is abrupt. @worker', wake: ["worker"] });
  // Without a moment.
  const plain = await ok<FileCommentResponse>(comment(b, video.id, { from: "umit", text: "Looks good overall" }));
  expect(plain.comment.atMs).toBeUndefined();
  expect(plain.notice.text).toBe('published> @umit on "Intro" v1: Looks good overall @worker');
  // The agent on its own video: nobody is woken or named.
  const own = await ok<FileCommentResponse>(comment(b, video.id, { from: "worker", text: "Fixing it in v2" }));
  expect(own.notice.text).toBe('published> @worker on "Intro" v1: Fixing it in v2');
  expect(own.notice.wake).toEqual([]);
  // The agent on a person's notes: she is mentioned (her notification), no agent is woken.
  const onDoc = await ok<FileCommentResponse>(comment(b, doc.id, { from: "worker", text: "Typo in line 3" }));
  expect(onDoc.notice.text).toBe('published> @worker on "Notes" v1: Typo in line 3 @umit');
  expect(onDoc.notice.wake).toEqual([]);
  // A moment on a text file, a bad moment, an empty comment: refused.
  expect((await comment(b, doc.id, { from: "can", text: "x", atMs: 1000 })).status).toBe(400);
  expect((await comment(b, video.id, { from: "can", text: "x", atMs: -5 })).status).toBe(400);
  expect((await comment(b, video.id, { from: "can", text: "  " })).status).toBe(400);

  const delivered = await deliveries(worker, [at.notice.seq, own.notice.seq, onDoc.notice.seq]);
  expect(delivered.find((f) => f.message.seq === at.notice.seq)?.wake).toBe(true);
  expect(delivered.find((f) => f.message.seq === own.notice.seq)?.wake).toBe(false);
  expect(delivered.find((f) => f.message.seq === onDoc.notice.seq)?.wake).toBe(false);

  const { published } = await getJson<PublishedFilesResponse>(b, `/api/conversations/${id}/published`, "can");
  // Newest activity first: the notes' comment is the latest.
  expect(published.map((p) => p.name)).toEqual(["Notes", "Intro"]);
  expect(published[1]!.versions[0]!.comments.map((c) => [c.from, c.atMs])).toEqual([
    ["can", 39_400],
    ["umit", undefined],
    ["worker", undefined],
  ]);
});

test("a comment at 0:39 on v1 stays on v1 (its file, its moment) after v2 is published", async () => {
  const { b, id } = await group();
  const v1File = await share(b, id, "worker", "take-1.mp4", "video/mp4");
  const v2File = await share(b, id, "worker", "take-2.mp4", "video/mp4");
  const v1 = (await ok<PublishFileResponse>(publish(b, id, "worker", v1File.id, "Intro"))).version;
  await ok(comment(b, v1.id, { from: "can", text: "Too fast here", atMs: 39_000 }));
  const v2 = (await ok<PublishFileResponse>(publish(b, id, "worker", v2File.id, "Intro"))).version;
  await ok(comment(b, v2.id, { from: "can", text: "Better", atMs: 12_000 }));

  const [intro] = (await getJson<PublishedFilesResponse>(b, `/api/conversations/${id}/published`, "can")).published;
  const [latest, earlier] = intro!.versions;
  expect(latest).toMatchObject({ id: v2.id, version: 2, file: { id: v2File.id }, comments: [{ text: "Better", atMs: 12_000 }] });
  expect(earlier).toMatchObject({ id: v1.id, version: 1, file: { id: v1File.id }, comments: [{ text: "Too fast here", atMs: 39_000 }] });
});

test("unpublishing: its publisher or a person, not another agent; its comments go with it", async () => {
  const { b, id } = await group();
  await joinAgent(b, "helper");
  await ok(postJson(b, `/api/conversations/${id}/members`, { from: "can", ids: ["helper"] }));
  const one = await share(b, id, "worker", "one.mp4", "video/mp4");
  const two = await share(b, id, "worker", "two.mp4", "video/mp4");
  const v1 = (await ok<PublishFileResponse>(publish(b, id, "worker", one.id, "Intro"))).version;
  const v2 = (await ok<PublishFileResponse>(publish(b, id, "worker", two.id, "Intro"))).version;
  await ok(comment(b, v2.id, { from: "can", text: "Hmm" }));

  const refused = await unpublish(b, id, v2.id, "helper");
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("Only @worker");
  // A person may.
  const afterPerson = await ok<PublishedFilesResponse>(unpublish(b, id, v2.id, "umit"));
  expect(afterPerson.published[0]!.versions.map((v) => v.version)).toEqual([1]);
  expect((await comment(b, v2.id, { from: "can", text: "Gone?" })).status).toBe(404);
  // The publisher may: the name is gone with its last version.
  expect((await ok<PublishedFilesResponse>(unpublish(b, id, v1.id, "worker"))).published).toEqual([]);
  expect((await unpublish(b, id, v1.id, "worker")).status).toBe(404);
});

test("a published version's comment: only its writer deletes it, the version and other comments stay (Ümit #27586)", async () => {
  const { b, id } = await group();
  const clip = await share(b, id, "worker", "clip.mp4", "video/mp4");
  const v1 = (await ok<PublishFileResponse>(publish(b, id, "worker", clip.id, "Intro"))).version;
  const mine = await ok<FileCommentResponse>(comment(b, v1.id, { from: "umit", text: "Too long" }));
  await ok<FileCommentResponse>(comment(b, v1.id, { from: "can", text: "Fine by me" }));
  const remove = (versionId: number, commentId: number, from: string) =>
    busFetch(b, `/api/published/${versionId}/comments/${commentId}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from }) }, from);

  expect((await remove(v1.id, mine.comment.id, "can")).status).toBe(403);
  expect((await remove(v1.id + 1, mine.comment.id, "umit")).status).toBe(404);
  expect((await remove(v1.id, mine.comment.id, "umit")).status).toBe(200);
  const { published } = await getJson<PublishedFilesResponse>(b, `/api/conversations/${id}/published`, "can");
  expect(published[0]?.versions[0]?.comments.map((c) => c.text)).toEqual(["Fine by me"]);
});
