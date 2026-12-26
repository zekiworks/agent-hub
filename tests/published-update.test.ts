// A published file replaced in place (Can #44376: a page of results updates by itself): PUT /api/published/:id/file puts
// another file in the newest version's place without a message, for its publisher alone; the replaced one is deleted
// after a grace, unless anything refers to it.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  FileCommentResponse,
  FileRef,
  MessagesResponse,
  PostMessageResponse,
  PublishedFilesResponse,
  PublishFileResponse,
  ReplacePublishedFileResponse,
  StateResponse,
  ViewerServerFrame,
} from "@agent-bus/protocol";
import type { BusServerHandle, BusServerOptions } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { BusDatabase } from "../packages/server/src/db";
import { busFetch, getJson, postJson, startBus, viewerSocket } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
const closers: Array<() => void> = [];

/** A Hub where nothing waits: a version may be replaced at any time, and a replaced file goes at once. */
const AT_ONCE = { replaceEveryMs: 0, graceMs: 0, cleanMs: 20 };
/** …and where a replaced file stays longer than any test. */
const KEPT = { replaceEveryMs: 0, graceMs: 600_000, cleanMs: 20 };

function start(published: NonNullable<BusServerOptions["published"]>): void {
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "umit", "ana"], published });
}

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-published-update-"));
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function agent(name: string): Promise<BusTool> {
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: bus.url, host: "h1", harness: "omp", name, onJoined: (id) => joined.resolve(id), onDeliver: async () => {} });
  connection.connect();
  closers.push(() => connection.close());
  expect(await joined.promise).toBe(name);
  return new BusTool(connection);
}

async function ok<T>(answer: Promise<Response>): Promise<T> {
  const res = await answer;
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** Status and sentence of a request that is refused. */
async function refused(answer: Promise<Response>): Promise<[number, string]> {
  const res = await answer;
  return [res.status, ((await res.json()) as { error?: string }).error ?? "(not refused)"];
}

async function upload(from: string, body: string, name = "results.html", type = "text/html"): Promise<FileRef> {
  const route = `/api/files?from=${from}&name=${encodeURIComponent(name)}`;
  return (await ok<{ file: FileRef }>(busFetch(bus, route, { method: "POST", headers: { "Content-Type": type }, body }, from))).file;
}

const send = (body: Record<string, unknown>): Promise<PostMessageResponse> => ok(postJson(bus, "/api/messages", { wake: [], ...body }));

const replace = (versionId: number, from: string, fileId: unknown): Promise<Response> =>
  busFetch(bus, `/api/published/${versionId}/file`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from, fileId }) }, from);

const list = async (room: string, as = "can"): Promise<PublishedFilesResponse["published"]> =>
  (await getJson<PublishedFilesResponse>(bus, `/api/conversations/${room}/published`, as)).published;

/** What `as` gets for file `id`: its text, or the status it is refused with. */
async function read(id: string, as: string): Promise<string | number> {
  const res = await busFetch(bus, `/api/files/${id}`, {}, as);
  return res.ok ? res.text() : res.status;
}

/** `from` shares a page saying `body` in `room` and publishes it. */
async function publish(room: string, from: string, body: string, name = "BugBench"): Promise<PublishFileResponse & { seq: number }> {
  const file = await upload(from, body);
  const { message } = await send({ from, conversationId: room, text: "Results", fileIds: [file.id] });
  return { ...(await ok<PublishFileResponse>(postJson(bus, `/api/conversations/${room}/published`, { from, fileId: file.id, name }))), seq: message.seq };
}

/** A private room of can, umit and the agent worker; ana and @helper are not in it. */
async function room(name = "bench"): Promise<string> {
  const { conversation } = await send({ from: "can", to: "@{umit,worker}", text: `The ${name} room` });
  await ok(postJson(bus, `/api/conversations/${conversation.id}/room`, { from: "can", name }));
  return conversation.id;
}

const blob = (id: string): boolean => existsSync(path.join(dataDir, "files", id));
/** What the database still knows of file `id`. */
function rows(id: string): number {
  const db = new Database(path.join(dataDir, "message-bus.sqlite"), { readonly: true });
  const { n } = db.query("SELECT (SELECT COUNT(*) FROM files WHERE id = ?1) + (SELECT COUNT(*) FROM file_refs WHERE file_id = ?1) + (SELECT COUNT(*) FROM replaced_files WHERE file_id = ?1) AS n").get(id) as { n: number };
  db.close();
  return n;
}

/** Waits until file `id` is deleted. */
async function gone(id: string): Promise<void> {
  for (let tries = 0; tries < 250 && (blob(id) || rows(id) > 0); tries++) await Bun.sleep(20);
  expect([blob(id), rows(id)]).toEqual([false, 0]);
}

/** Waits until the Hub has looked at the replaced files: one replaced after those looked at before is gone. */
async function looked(from = "can"): Promise<void> {
  const elsewhere = (await send({ from, to: "@ana", text: "Another place" })).conversation.id;
  const { version } = await publish(elsewhere, from, `probe ${Math.random()}`, "Probe");
  const first = await upload(from, `first ${Math.random()}`);
  await ok(replace(version.id, from, first.id));
  await ok(replace(version.id, from, (await upload(from, `second ${Math.random()}`)).id));
  await gone(first.id);
}

test("the newest version gets another file in place: no message, no new version, its comments stay, and open pages are told", async () => {
  start(KEPT);
  await agent("worker");
  const bench = await room();
  const { version, seq } = await publish(bench, "worker", "<p>one</p>");
  const other = (await publish(bench, "can", "<p>other</p>", "Other")).version;
  const { comment } = await ok<FileCommentResponse>(postJson(bus, `/api/published/${version.id}/comments`, { from: "can", text: "Nice" }));
  await ok(postJson(bus, `/api/published/${other.id}/comments`, { from: "can", text: "Newer activity" }));
  const order = (await list(bench)).map((p) => [p.name, p.lastActivityAt]);
  const posted = async () => (await getJson<MessagesResponse>(bus, `/api/conversations/${bench}/messages`, "can")).messages.map((m) => [m.seq, m.text, m.files]);
  const messages = await posted();

  const frames: ViewerServerFrame[] = [];
  const page = viewerSocket(bus, "umit");
  closers.push(() => page.close());
  page.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as ViewerServerFrame));
  await new Promise((open) => page.addEventListener("open", open, { once: true }));

  const second = await upload("worker", "<p>two</p>", "results-13-40.html");
  const at = Date.now();
  const answer = await ok<ReplacePublishedFileResponse>(replace(version.id, "worker", second.id));
  expect(answer.changed).toBe(true);
  expect(answer.version).toMatchObject({ id: version.id, version: 1, file: second, seq, publishedBy: "worker", publishedAt: version.publishedAt, comments: [{ id: comment.id }] });
  expect(answer.version.updatedAt).toBeGreaterThanOrEqual(at);
  // The list says the same, in the order it had: an update is no new activity.
  const now = await list(bench, "umit");
  expect(now.find((p) => p.name === "BugBench")!.versions).toEqual([answer.version]);
  expect(now.map((p) => [p.name, p.lastActivityAt])).toEqual(order);
  // The message keeps the file it was posted with, and none was added.
  expect(await posted()).toEqual(messages);
  expect(await read(version.file.id, "umit")).toBe("<p>one</p>");
  for (let tries = 0; tries < 200 && !frames.some((f) => f.type === "published"); tries++) await Bun.sleep(10);
  expect(frames.filter((f) => ["published", "message", "changed", "conversations"].includes(f.type))).toEqual([{ type: "published", conversationId: bench }]);
  // A new version starts without the date.
  expect((await publish(bench, "worker", "<p>three</p>")).version.updatedAt).toBeUndefined();
});

test("only its publisher, while they may write there; another reads that it is not theirs, a stranger nothing", async () => {
  start(KEPT);
  await agent("worker");
  await agent("helper");
  const bench = await room();
  const { version } = await publish(bench, "worker", "one");
  const mine = async (from: string) => (await upload(from, `by ${from}`)).id;
  expect(await refused(replace(version.id, "can", await mine("can")))).toEqual([403, 'Only @worker, who published "BugBench" v1, replaces its file']);
  await ok(postJson(bus, `/api/conversations/${bench}/members`, { from: "can", ids: ["helper"] }));
  expect((await refused(replace(version.id, "helper", await mine("helper"))))[0]).toBe(403);
  // Not a member: as unknown as a version there is none of.
  expect(await refused(replace(version.id, "ana", await mine("ana")))).toEqual([404, `No published file ${version.id}`]);
  expect((await refused(replace(version.id + 99, "worker", await mine("worker"))))[0]).toBe(404);
  // Nobody asks in another's name.
  expect((await busFetch(bus, `/api/published/${version.id}/file`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "umit", fileId: "x" }) }, "can")).status).toBe(403);
  // Taken out of the private room, its publisher may not either.
  await ok(postJson(bus, `/api/conversations/${bench}/remove`, { from: "can", id: "worker" }));
  expect(await refused(replace(version.id, "worker", await mine("worker")))).toEqual([403, '@worker can no longer write in the conversation "BugBench" v1 is published in, so its file stays as it is']);
  expect((await list(bench))[0]!.versions[0]!.file.id).toBe(version.file.id);
});

test("only the newest version of its name, and only a file of the same kind the publisher uploaded", async () => {
  start(KEPT);
  await agent("worker");
  const bench = await room();
  const first = (await publish(bench, "worker", "one")).version;
  const second = (await publish(bench, "worker", "two", "bugbench")).version;
  const next = await upload("worker", "three");
  expect(await refused(replace(first.id, "worker", next.id))).toEqual([409, '"BugBench" v1 is not the newest version any more (v2 is): only the newest one\'s file is replaced']);

  const theirs = await upload("can", "by can");
  for (const id of [theirs.id, "f_none", "", 7]) expect((await refused(replace(second.id, "worker", id)))[0]).toBe(400);
  expect((await refused(replace(second.id, "worker", theirs.id)))[1]).toBe(`File "${theirs.id}" is not one @worker uploaded: upload the new file first`);
  const other = async (name: string, type: string) => refused(replace(second.id, "worker", (await upload("worker", name, name, type)).id));
  expect(await other("results.csv", "text/csv")).toEqual([400, "results.csv is not the same kind of file as results.html: publish it as a new version instead"]);
  expect((await other("results.html", "image/png"))[0]).toBe(400);
  // A script that uploads without saying what it is.
  expect((await other("RESULTS.HTML", "application/octet-stream"))[0]).toBe(200);
  // A table that some computers call an Excel file.
  const csv = await upload("can", "a,b", "t.csv", "text/csv");
  await send({ from: "can", conversationId: bench, text: "Table", fileIds: [csv.id] });
  const table = await ok<PublishFileResponse>(postJson(bus, `/api/conversations/${bench}/published`, { from: "can", fileId: csv.id, name: "Table" }));
  await ok(replace(table.version.id, "can", (await upload("can", "a,b,c", "t.csv", "application/vnd.ms-excel")).id));
});

test("at most once every 20 s, saying when again; the same bytes change nothing and tell nobody, whenever they come", async () => {
  start({});
  await agent("worker");
  const bench = await room();
  const { version } = await publish(bench, "worker", "one");
  // The first one may come right after publishing.
  const { version: updated } = await ok<ReplacePublishedFileResponse>(replace(version.id, "worker", (await upload("worker", "two")).id));
  const third = await upload("worker", "three");
  const res = await replace(version.id, "worker", third.id);
  expect(res.status).toBe(429);
  const seconds = Number(res.headers.get("retry-after"));
  expect(seconds).toBeGreaterThan(15);
  expect(seconds).toBeLessThanOrEqual(20);
  expect(((await res.json()) as { error: string }).error).toBe(`"BugBench" v1 was updated a moment ago: try again in ${seconds} s`);

  const frames: ViewerServerFrame[] = [];
  const page = viewerSocket(bus, "umit");
  closers.push(() => page.close());
  page.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data)) as ViewerServerFrame));
  await new Promise((open) => page.addEventListener("open", open, { once: true }));
  const same = await ok<ReplacePublishedFileResponse>(replace(version.id, "worker", (await upload("worker", "two", "again.html")).id));
  expect(same).toMatchObject({ changed: false, version: updated });
  expect((await list(bench))[0]!.versions).toEqual([updated]);
  // A message sent after it is there; nothing was said before.
  await send({ from: "can", conversationId: bench, text: "Later" });
  for (let tries = 0; tries < 200 && !frames.some((f) => f.type === "message"); tries++) await Bun.sleep(10);
  expect(frames.some((f) => f.type === "published")).toBe(false);
});

test("whoever reads the conversation reads the new file, nobody else", async () => {
  start(KEPT);
  await agent("worker");
  const bench = await room();
  const { version } = await publish(bench, "worker", "one");
  const second = await upload("worker", "two");
  // Uploaded and not used yet, it is its uploader's.
  expect(await read(second.id, "can")).toBe(404);
  await ok(replace(version.id, "worker", second.id));
  expect([await read(second.id, "can"), await read(second.id, "umit"), await read(second.id, "ana")]).toEqual(["two", "two", 404]);
});

test("in an archived conversation as a message there: refused to an agent after a person archived it, else it comes back", async () => {
  start(KEPT);
  await agent("worker");
  const bench = await room();
  const { version } = await publish(bench, "worker", "one");
  const byCan = (await publish(bench, "can", "his", "His")).version;
  const archived = async (): Promise<boolean> => (await getJson<StateResponse>(bus, "/api/state", "can")).conversations.find((c) => c.id === bench)!.archived === true;
  await ok(postJson(bus, `/api/conversations/${bench}/archive`, { from: "can", archived: true }));
  expect(await refused(replace(version.id, "worker", (await upload("worker", "two")).id))).toEqual([409, 'Project "bench" is archived; a person can bring it back by writing in it']);
  expect(await archived()).toBe(true);
  // The same bytes write nothing.
  await ok(replace(byCan.id, "can", (await upload("can", "his")).id));
  expect(await archived()).toBe(true);
  await ok(replace(byCan.id, "can", (await upload("can", "his, later")).id));
  expect(await archived()).toBe(false);

  // Archived for being quiet: an agent's brings it back, and then it is not quiet while its page is kept up to date.
  const db = new BusDatabase(path.join(dataDir, "message-bus.sqlite"), ["can", "umit", "ana"]);
  try {
    db.db.query("UPDATE published_files SET updated_at = NULL").run();
    expect(db.archiveIdle(Date.now() + 1000)).toContain(bench);
    await ok(replace(version.id, "worker", (await upload("worker", "three")).id));
    expect(await archived()).toBe(false);
    db.db.query("UPDATE conversations SET last_message_at = 1 WHERE id = ?1").run(bench);
    expect(db.archiveIdle(Date.now() - 60_000)).not.toContain(bench);
    expect(db.archiveIdle(Date.now() + 1000)).toContain(bench);
  } finally {
    db.close();
  }
});

test("a replaced file stays for its grace, then it is deleted from the disk and the database", async () => {
  start({ replaceEveryMs: 0, graceMs: 700, cleanMs: 20 });
  await agent("worker");
  const bench = await room();
  const { version } = await publish(bench, "worker", "one");
  const second = await upload("worker", "two");
  await ok(replace(version.id, "worker", second.id));
  const third = await upload("worker", "three");
  await ok(replace(version.id, "worker", third.id));
  // An upload that was the same bytes goes too.
  const same = await upload("worker", "three");
  await ok(replace(version.id, "worker", same.id));
  // A page that is still loading it gets it.
  expect(await read(second.id, "can")).toBe("two");
  await gone(second.id);
  await gone(same.id);
  expect([await read(second.id, "can"), await read(second.id, "worker"), await read(third.id, "can"), await read(version.file.id, "can")]).toEqual([404, 404, "three", "one"]);
});

test("nothing that anything refers to is deleted: the posted file, one sent on, one forwarded, one published in two rooms", async () => {
  start(AT_ONCE);
  await agent("worker");
  const [bench, other] = [await room(), await room("other")];
  const { version, seq } = await publish(bench, "worker", "one");

  // The same file put in two versions, in two rooms.
  const elsewhere = (await publish(other, "worker", "elsewhere")).version;
  const both = await upload("worker", "both");
  await ok(replace(version.id, "worker", both.id));
  await ok(replace(elsewhere.id, "worker", both.id));
  // One a reader sent on to someone, by itself.
  const sent = await upload("worker", "sent");
  await ok(replace(version.id, "worker", sent.id));
  const { message } = await send({ from: "umit", to: "@ana", text: "Look", fileIds: [sent.id] });
  // …which is forwarded, and then deleted: only the forwarded copy has it.
  await ok(postJson(bus, `/api/messages/${message.seq}/forward`, { from: "ana", to: "can", note: "" }));
  await ok(busFetch(bus, `/api/messages/${message.seq}/delete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "umit" }) }, "umit"));
  await ok(replace(version.id, "worker", (await upload("worker", "last")).id));
  await looked();
  expect([await read(version.file.id, "umit"), await read(elsewhere.file.id, "umit"), await read(both.id, "umit"), await read(sent.id, "can")]).toEqual(["one", "elsewhere", "both", "sent"]);
  expect((await list(other))[0]!.versions[0]!.file.id).toBe(both.id);

  // Out of the other room too, nothing refers to it. The file posted stays with its message, also unpublished.
  await ok(replace(elsewhere.id, "worker", (await upload("worker", "other, later")).id));
  await gone(both.id);
  const { file: last } = (await list(bench))[0]!.versions[0]!;
  await ok(busFetch(bus, `/api/conversations/${bench}/published/${version.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "worker" }) }, "worker"));
  await gone(last.id);
  await looked();
  const posted = (await getJson<MessagesResponse>(bus, `/api/conversations/${bench}/messages`, "umit")).messages.find((m) => m.seq === seq)!;
  expect([posted.files[0]!.id, await read(version.file.id, "umit")]).toEqual([version.file.id, "one"]);
});

test("a file still in a message stays, though file_refs does not say where, as for some old and moved ones", async () => {
  start(AT_ONCE);
  await agent("worker");
  const { version } = await publish(await room(), "worker", "one");
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.exec("PRAGMA busy_timeout = 2000");
  db.query("DELETE FROM file_refs WHERE file_id = ?1").run(version.file.id);
  db.close();
  await ok(replace(version.id, "worker", (await upload("worker", "two")).id));
  await looked();
  expect(blob(version.file.id)).toBe(true);
});

test("the file of a version deleted with its room goes, and a Hub stopped within the grace deletes it at its next start", async () => {
  start(KEPT);
  await agent("worker");
  const bench = await room();
  const { version } = await publish(bench, "worker", "one");
  const second = await upload("worker", "two");
  await ok(replace(version.id, "worker", second.id));
  const third = await upload("worker", "three");
  await ok(replace(version.id, "worker", third.id));
  const plain = await upload("can", "never published");
  await send({ from: "can", conversationId: bench, text: "A file", fileIds: [plain.id] });
  await ok(postJson(bus, `/api/conversations/${bench}/delete`, { from: "can", name: "bench" }));
  for (const close of closers.splice(0)) close();
  await bus.stop();
  expect([blob(second.id), blob(third.id)]).toEqual([true, true]);
  // Looked for at the start, not only a minute later.
  start({ replaceEveryMs: 0, graceMs: 0, cleanMs: 600_000 });
  expect([blob(second.id), rows(second.id), blob(third.id), rows(third.id)]).toEqual([false, 0, false, 0]);
  // So does the first one, replaced, as its message is gone too. Any other file stays, as it always did.
  expect([blob(version.file.id), blob(plain.id)]).toEqual([false, true]);
});

test("a database from before has its published files as they were, and they can be replaced", async () => {
  start(KEPT);
  await agent("worker");
  const bench = await room();
  const { version } = await publish(bench, "worker", "one");
  await ok(postJson(bus, `/api/published/${version.id}/comments`, { from: "can", text: "Before" }));
  const before = await list(bench);
  for (const close of closers.splice(0)) close();
  await bus.stop();
  const raw = new Database(path.join(dataDir, "message-bus.sqlite"));
  raw.exec("DROP TABLE replaced_files; ALTER TABLE published_files DROP COLUMN updated_at;");
  raw.close();

  start(KEPT);
  await agent("worker");
  expect(await list(bench)).toEqual(before);
  await ok(replace(version.id, "worker", (await upload("worker", "two")).id));
  expect((await list(bench))[0]!.versions[0]).toMatchObject({ id: version.id, version: 1, comments: [{ text: "Before" }], updatedAt: expect.any(Number) as unknown });
});

test("an agent's tool: op=publish with update puts the file in place, and says plainly what it needs or why not", async () => {
  start(KEPT);
  const tool = await agent("worker");
  const bench = await room();
  const { version, seq } = await publish(bench, "worker", "one");
  await publish(bench, "can", "his", "His page");
  const folder = mkdtempSync(path.join(tmpdir(), "mb-published-tool-"));
  writeFileSync(path.join(folder, "results.html"), "two");
  const count = async (): Promise<number> => (await getJson<MessagesResponse>(bus, `/api/conversations/${bench}/messages`, "can")).messages.length;
  const messages = await count();

  expect(await tool.run({ op: "publish", update: true, name: "bugbench", to: "#bench", files: ["results.html"] }, folder)).toBe('"BugBench" v1 in #bench has results.html now; nothing was posted. (you are @worker)');
  const now = (await list(bench)).find((p) => p.name === "BugBench")!.versions;
  expect([now.length, now[0]!.id, await read(now[0]!.file.id, "can"), await count()]).toEqual([1, version.id, "two", messages]);
  // By a message of the conversation as well.
  expect(await tool.run({ op: "publish", update: true, name: "BugBench", message_id: seq, files: ["results.html"] }, folder)).toBe('"BugBench" v1 in #bench has that very file already; nothing changed. (you are @worker)');

  await expect(tool.run({ op: "publish", update: true, name: "BugBench", to: "#bench" }, folder)).rejects.toThrow("publish with `update` needs `name` (what you published it as), one file in `files`");
  await expect(tool.run({ op: "publish", update: true, name: "Nope", to: "#bench", files: ["results.html"] }, folder)).rejects.toThrow('Nothing is published as "Nope" in #bench; published there: "His page", "BugBench".');
  await expect(tool.run({ op: "publish", update: true, name: "His page", to: "#bench", files: ["results.html"] }, folder)).rejects.toThrow("Only @can, who published");
});
