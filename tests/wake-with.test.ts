// Agents that wake together (Ümit #19762): in a room, a person sets which agents wake whenever a person's message
// wakes a given agent (reviewers beside the agent responsible). Agents' own messages never add them, so no circles.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConversationResponse, PostMessageResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
const closers: Array<() => void> = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-wakewith-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"] });
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function agent(name: string): Promise<string> {
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({
    url: bus.url,
    host: "h1",
    harness: "omp",
    path: `/tmp/wakewith/${name}`,
    onJoined: (id) => joined.resolve(id),
    onDeliver: async () => {},
  });
  conn.connect();
  closers.push(() => conn.close());
  return joined.promise;
}

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

test("reviewers set to wake with an agent wake on people's messages to it, not on agents' messages", async () => {
  const lead = await agent("lead");
  const reviewer = await agent("reviewer");
  const other = await agent("other");
  const start = await send({ from: "carol", to: `@{${lead},${reviewer},${other}}`, text: "morning" });
  const conversation = start.conversation.id;
  // Once an agent has answered, a person's message wakes only whom it names (in a fresh room it wakes every agent).
  await send({ from: lead, replyToSeq: start.message.seq, text: "here", wake: [] });
  const wakeWith = (from: string, agentId: string, ids: string[]) =>
    postJson(bus, `/api/conversations/${conversation}/wakewith`, { from, agent: agentId, with: ids });

  // An agent cannot set it; an id that is no agent of the room is refused.
  expect((await wakeWith(lead, lead, [reviewer])).status).toBe(403);
  expect((await wakeWith("carol", lead, ["nobody"])).status).toBe(400);
  const set = await wakeWith("carol", lead, [reviewer]);
  expect(set.status).toBe(200);
  expect(((await set.json()) as ConversationResponse).conversation.wakeWith).toEqual({ [lead]: [reviewer] });

  // carol's message to the lead wakes the reviewer with it, and not the third agent.
  const ask = await send({ from: "carol", conversationId: conversation, text: `@${lead} please fix the login page` });
  expect([...(ask.message.wake ?? [])].sort()).toEqual([lead, reviewer].sort());

  // The lead's own answer wakes only whom it names: the reviewer is not added (no circles).
  const answer = await send({ from: lead, replyToSeq: ask.message.seq, text: "done", wake: [] });
  expect(answer.message.wake ?? []).not.toContain(reviewer);

  // Cleared: back to the lead alone.
  expect((await wakeWith("carol", lead, [])).status).toBe(200);
  const again = await send({ from: "carol", conversationId: conversation, text: `@${lead} one more thing` });
  expect(again.message.wake).toEqual([lead]);
});
