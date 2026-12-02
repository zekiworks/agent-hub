// A stand-in for offline agents (Ümit #20674, #20680): with a `box=standin` extension, a person's message that wakes
// an offline agent gets a short answer at once, posted by @system as a reply that wakes nobody; online agents, agents'
// own messages and an empty answer get nothing.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BoxStandinBody, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { agentSocketUrl, getJson, postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle | undefined;
let extension: Bun.Server<undefined>;
let asked: BoxStandinBody[] = [];
let answer = "The signup fix is the last thing webapp reported; the login page was not mentioned.";
const sockets = new Map<string, WebSocket>();

beforeEach(() => {
  asked = [];
  answer = "The signup fix is the last thing webapp reported; the login page was not mentioned.";
  extension = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname !== "/standin") return new Response("no", { status: 404 });
      asked.push((await req.json()) as BoxStandinBody);
      return Response.json({ text: answer, model: "LFM3-1.7B" });
    },
  });
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-standin-test-"));
  bus = startBus({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    humans: ["carol"],
    boxes: { standin: { url: `http://127.0.0.1:${extension.port}`, role: "standin" } },
  });
});

afterEach(async () => {
  for (const ws of sockets.values()) ws.close();
  sockets.clear();
  await bus?.stop();
  bus = undefined;
  extension.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

async function joinAgent(b: BusServerHandle, id: string): Promise<void> {
  const ws = new WebSocket(agentSocketUrl(b, { host: "studio", harness: "omp", path: `/tmp/x/${id}` }));
  sockets.set(id, ws);
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  await Bun.sleep(100);
}

async function send(b: BusServerHandle, body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(b, "/api/messages", body);
  if (!res.ok) throw new Error(`send ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

const messagesOf = async (b: BusServerHandle, id: string) =>
  (await getJson<{ messages: Message[] }>(b, `/api/conversations/${id}/messages?from=carol&limit=50`, "carol")).messages;

/** #launch with carol, webapp (then offline) and docs (online). */
async function room(b: BusServerHandle): Promise<string> {
  await joinAgent(b, "webapp");
  await joinAgent(b, "docs");
  const id = (await send(b, { from: "carol", to: "#launch", text: "Launch room." })).conversation.id;
  expect((await postJson(b, `/api/conversations/${id}/members`, { from: "carol", ids: ["webapp", "docs"] })).status).toBe(200);
  await send(b, { from: "webapp", conversationId: id, text: "The signup fix is pushed; 3 tests pass.", wake: [] });
  sockets.get("webapp")?.close();
  await Bun.sleep(200);
  return id;
}

test("a person's message to an offline agent gets a stand-in answer from @system that wakes nobody", async () => {
  const b = bus!;
  const id = await room(b);
  const sent = await send(b, { from: "carol", conversationId: id, text: "@webapp did you also fix the login page?" });
  const end = Date.now() + 3000;
  let reply: Message | undefined;
  while (!reply && Date.now() < end) {
    reply = (await messagesOf(b, id)).find((m) => m.from === "system");
    if (!reply) await Bun.sleep(30);
  }
  expect(asked).toHaveLength(1);
  expect(asked[0]!.offline.map((a) => a.id)).toEqual(["webapp"]);
  expect(asked[0]!.messages.map((m) => m.text)).toContain("The signup fix is pushed; 3 tests pass.");
  expect(reply?.text).toStartWith("stand-in> @webapp (last seen just now) is offline; your message waits for it. Meanwhile LFM3-1.7B answers");
  expect(reply?.text).toEndWith(answer);
  expect(reply?.quote?.seq).toBe(sent.message.seq);
  expect(reply?.wake).toEqual([]);
});

test("no stand-in for an online agent, an agent's own message, or an empty answer", async () => {
  const b = bus!;
  const id = await room(b);
  await send(b, { from: "carol", conversationId: id, text: "@docs are the instructions ready?" });
  await send(b, { from: "docs", conversationId: id, text: "@webapp please review.", wake: ["webapp"] });
  await Bun.sleep(300);
  expect(asked).toHaveLength(0);
  answer = "";
  await send(b, { from: "carol", conversationId: id, text: "@webapp anything new?" });
  await Bun.sleep(300);
  expect(asked).toHaveLength(1);
  expect((await messagesOf(b, id)).some((m) => m.from === "system")).toBe(false);
});

test("no stand-in for a message to @all, even when it wakes an offline agent (Can #21831)", async () => {
  const b = bus!;
  const id = await room(b);
  await send(b, { from: "carol", conversationId: id, text: "@all paid runs under $10 need no approval", wake: ["webapp", "docs"] });
  await Bun.sleep(300);
  expect(asked).toHaveLength(0);
  expect((await messagesOf(b, id)).some((m) => m.from === "system")).toBe(false);
});
