// History (Can #34322): GET /api/sent lists a person's own newest messages, wherever they wrote them, newest first;
// deleted ones and ones in a private room they have left are not listed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse, ReadResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { busFetch, getJson, postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-sent-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
});

afterEach(async () => {
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

test("my last messages from every room and DM, newest first, with their conversations; others' not listed", async () => {
  const lab = await send({ from: "carol", to: "#lab", text: "lab 1" });
  await send({ from: "uma", conversationId: lab.conversation.id, text: "uma in lab" });
  const dm = await send({ from: "carol", to: "@uma", text: "dm 1" });
  const reply = await send({ from: "carol", replyToSeq: lab.message.seq, text: "lab reply" });
  await send({ from: "uma", to: "@carol", text: "uma in dm" });

  const sent = await getJson<ReadResponse>(bus, "/api/sent?from=carol", "carol");
  expect(sent.messages.map((m) => m.text)).toEqual(["lab reply", "dm 1", "lab 1"]);
  expect(sent.messages.map((m) => m.seq)).toEqual([reply.message.seq, dm.message.seq, lab.message.seq]);
  expect(sent.conversations.map((c) => c.id).sort()).toEqual([lab.conversation.id, dm.conversation.id].sort());
});

test("the newest 20 by default, `limit` up to 100", async () => {
  const room = (await send({ from: "carol", to: "#many", text: "0" })).conversation.id;
  for (let i = 1; i < 130; i++) await send({ from: "carol", conversationId: room, text: String(i) });
  const shown = await getJson<ReadResponse>(bus, "/api/sent?from=carol", "carol");
  expect(shown.messages.map((m) => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => String(129 - i)));
  expect((await getJson<ReadResponse>(bus, "/api/sent?from=carol&limit=3", "carol")).messages.map((m) => m.text)).toEqual(["129", "128", "127"]);
  expect((await getJson<ReadResponse>(bus, "/api/sent?from=carol&limit=500", "carol")).messages).toHaveLength(100);
});

test("a deleted message and one in a private room I left are not listed", async () => {
  const kept = await send({ from: "uma", to: "#open", text: "kept" });
  const gone = await send({ from: "uma", conversationId: kept.conversation.id, text: "deleted" });
  expect((await postJson(bus, `/api/messages/${gone.message.seq}/delete`, { from: "uma" })).status).toBe(200);
  const secret = await send({ from: "carol", to: "#secret", text: "secret opens" });
  await send({ from: "uma", conversationId: secret.conversation.id, text: "in secret" });
  expect((await postJson(bus, `/api/conversations/${secret.conversation.id}/project`, { from: "carol", visibility: "private" })).status).toBe(200);
  expect((await getJson<ReadResponse>(bus, "/api/sent?from=uma", "uma")).messages.map((m) => m.text)).toEqual(["in secret", "kept"]);

  expect((await postJson(bus, `/api/conversations/${secret.conversation.id}/leave`, { from: "uma" })).status).toBe(200);
  const sent = await getJson<ReadResponse>(bus, "/api/sent?from=uma", "uma");
  expect(sent.messages.map((m) => m.text)).toEqual(["kept"]);
  expect(sent.conversations.map((c) => c.id)).toEqual([kept.conversation.id]);
});

test("over two pages of messages in a private room I left don't hide my older ones", async () => {
  await send({ from: "uma", to: "#open", text: "older" });
  const secret = await send({ from: "carol", to: "#secret", text: "secret opens" });
  for (let i = 0; i < 105; i++) await send({ from: "uma", conversationId: secret.conversation.id, text: `in secret ${i}` });
  expect((await postJson(bus, `/api/conversations/${secret.conversation.id}/project`, { from: "carol", visibility: "private" })).status).toBe(200);
  expect((await postJson(bus, `/api/conversations/${secret.conversation.id}/leave`, { from: "uma" })).status).toBe(200);
  await send({ from: "uma", to: "#open", text: "newer" });
  expect((await getJson<ReadResponse>(bus, "/api/sent?from=uma", "uma")).messages.map((m) => m.text)).toEqual(["newer", "older"]);
  expect((await getJson<ReadResponse>(bus, "/api/sent?from=uma&limit=1", "uma")).messages.map((m) => m.text)).toEqual(["newer"]);
});

test("a bad limit is refused", async () => {
  for (const limit of ["0", "-1", "abc", "1.5"]) expect((await busFetch(bus, `/api/sent?from=carol&limit=${limit}`, {}, "carol")).status).toBe(400);
});

test("one person can't read another's list", async () => {
  await send({ from: "carol", to: "#lab", text: "mine" });
  expect((await busFetch(bus, "/api/sent?from=carol", {}, "uma")).status).toBe(403);
});
