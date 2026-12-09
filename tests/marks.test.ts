// Emoji on a paragraph and highlighted words (Ümit #27997, #28007): anyone who reads a message puts them, everyone who
// reads it sees them, and nobody is woken.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessageMarkResponse, MessagesResponse, PostMessageResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { getJson, postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-marks-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma", "dan"] });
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

/** #lab (carol, uma; private, so dan cannot read it) with carol's two-paragraph message. */
async function lab(): Promise<{ id: string; seq: number }> {
  const made = await send({ from: "carol", to: "#lab", text: "lab opens" });
  await postJson(bus, `/api/conversations/${made.conversation.id}/members`, { from: "carol", ids: ["uma"] });
  await postJson(bus, `/api/conversations/${made.conversation.id}/project`, { from: "carol", visibility: "private" });
  const message = await send({ from: "carol", conversationId: made.conversation.id, text: "First paragraph here.\n\nSecond one, with   the plan." });
  return { id: made.conversation.id, seq: message.message.seq };
}

const listed = async (id: string, who: string, seq: number) =>
  (await getJson<MessagesResponse>(bus, `/api/conversations/${id}/messages`, who)).messages.find((m) => m.seq === seq)!;

test("an emoji on a paragraph: everyone who reads it sees who put it; taking it back removes only one's own", async () => {
  const { id, seq } = await lab();
  expect((await postJson(bus, "/api/reactions", { from: "uma", seq, part: 1, emoji: "🪷", on: true })).status).toBe(200);
  const res = await postJson(bus, "/api/reactions", { from: "carol", seq, part: 1, emoji: "🪷", on: true });
  expect(((await res.json()) as MessageMarkResponse).message.reactions).toEqual([{ part: 1, emoji: "🪷", from: ["uma", "carol"] }]);
  await postJson(bus, "/api/reactions", { from: "carol", seq, part: 0, emoji: "👍", on: true });
  await postJson(bus, "/api/reactions", { from: "uma", seq, part: 1, emoji: "🪷", on: false });
  expect((await listed(id, "uma", seq)).reactions).toEqual([
    { part: 0, emoji: "👍", from: ["carol"] },
    { part: 1, emoji: "🪷", from: ["carol"] },
  ]);
});

test("only readers mark a message, and only with the offered emoji", async () => {
  const { seq } = await lab();
  expect((await postJson(bus, "/api/reactions", { from: "dan", seq, part: 0, emoji: "👍", on: true })).status).toBe(404);
  expect((await postJson(bus, "/api/highlights", { from: "dan", seq, text: "First", on: true })).status).toBe(404);
  expect((await postJson(bus, "/api/reactions", { from: "uma", seq, part: 0, emoji: "🦄", on: true })).status).toBe(400);
  expect((await postJson(bus, "/api/reactions", { from: "uma", seq, part: -1, emoji: "👍", on: true })).status).toBe(400);
  expect((await postJson(bus, "/api/highlights", { from: "uma", seq, text: "   ", on: true })).status).toBe(400);
});

test("highlighted words are kept with spaces run together, shown to every reader, and anyone takes them off", async () => {
  const { id, seq } = await lab();
  const res = await postJson(bus, "/api/highlights", { from: "uma", seq, text: " with\n the   plan ", on: true });
  expect(((await res.json()) as MessageMarkResponse).message.highlights).toEqual([{ text: "with the plan", from: "uma" }]);
  expect((await listed(id, "carol", seq)).highlights).toEqual([{ text: "with the plan", from: "uma" }]);
  await postJson(bus, "/api/highlights", { from: "carol", seq, text: "with the plan", on: false });
  expect((await listed(id, "carol", seq)).highlights).toBeUndefined();
});

test("the same words twice: the place marked is kept, and taking one off leaves the other (Ümit #28144)", async () => {
  const { id, seq } = await lab();
  await postJson(bus, "/api/highlights", { from: "uma", seq, text: "paragraph", on: true });
  await postJson(bus, "/api/highlights", { from: "uma", seq, text: "paragraph", nth: 1, on: true });
  expect((await listed(id, "carol", seq)).highlights).toEqual([
    { text: "paragraph", from: "uma" },
    { text: "paragraph", nth: 1, from: "uma" },
  ]);
  expect((await postJson(bus, "/api/highlights", { from: "uma", seq, text: "paragraph", nth: -1, on: true })).status).toBe(400);
  await postJson(bus, "/api/highlights", { from: "carol", seq, text: "paragraph", on: false });
  expect((await listed(id, "carol", seq)).highlights).toEqual([{ text: "paragraph", nth: 1, from: "uma" }]);
});

test("marking wakes nobody: no new message, no delivery", async () => {
  const { id, seq } = await lab();
  const before = (await getJson<MessagesResponse>(bus, `/api/conversations/${id}/messages`, "carol")).messages.length;
  await postJson(bus, "/api/reactions", { from: "uma", seq, part: 0, emoji: "🎉", on: true });
  await postJson(bus, "/api/highlights", { from: "uma", seq, text: "First paragraph", on: true });
  expect((await getJson<MessagesResponse>(bus, `/api/conversations/${id}/messages`, "carol")).messages.length).toBe(before);
});
