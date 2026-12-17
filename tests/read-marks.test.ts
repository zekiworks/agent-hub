// POST /api/read (Can #32710): a person's read marks, kept on the Hub so their browsers agree on what is unread.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PostMessageResponse, StateResponse } from "@agent-bus/protocol";
import { post, startHub, type TestHub } from "./support/hub";

let hub: TestHub;
let web: string;
let secret: string;
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "ben", "zoe"] });
  web = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "#web", text: "start", wake: [] })).conversation.id;
  // Ben and Zoe's DM: not Maya's to read.
  secret = (await post<PostMessageResponse>(hub, "/api/messages", "ben", { from: "ben", to: "@zoe", text: "between us", wake: [] })).conversation.id;
});
afterAll(() => hub.stop());

const state = async (human: string) => (await (await fetch(`${hub.url}/api/state`, { headers: hub.as(human) })).json()) as StateResponse;
const read = (human: string, marks: unknown[]) =>
  fetch(`${hub.url}/api/read`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as(human) }, body: JSON.stringify({ from: human, marks }) });

test("read marks move forward only, per person, threads apart, and only in conversations the person can read", async () => {
  expect(await (await read("maya", [{ conversationId: web, mark: 2000 }, { conversationId: web, thread: 7, mark: 12 }])).json()).toEqual({ moved: 2 });
  // Lower or equal marks change nothing; a conversation Maya cannot read is left out, not refused.
  expect(
    await (await read("maya", [{ conversationId: web, mark: 1000 }, { conversationId: web, thread: 7, mark: 12 }, { conversationId: secret, mark: 5000 }, { conversationId: "nope", mark: 1 }])).json()
  ).toEqual({ moved: 0 });
  expect((await state("maya")).readMarks).toEqual({ conversations: { [web]: 2000 }, threads: { [web]: { "7": 12 } } });
  // Ben's are his own.
  expect((await state("ben")).readMarks).toEqual({ conversations: {}, threads: {} });
  expect((await read("maya", [{ conversationId: web, mark: -1 }])).status).toBe(400);
  expect((await read("maya", [{ conversationId: web, thread: 0, mark: 3 }])).status).toBe(400);
  // Only the signed-in person writes their own marks.
  const asOther = await fetch(`${hub.url}/api/read`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...hub.as("ben") },
    body: JSON.stringify({ from: "maya", marks: [{ conversationId: web, mark: 9000 }] }),
  });
  expect(asOther.status).toBe(403);
  expect((await state("maya")).readMarks?.conversations[web]).toBe(2000);
});
