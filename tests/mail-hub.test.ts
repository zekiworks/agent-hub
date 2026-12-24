// What the Hub adds for the mail bridge (Can #36529): a writer's idempotencyKey on POST /api/messages, written once,
// so a post retried after a lost answer or a crash never wakes an agent twice; and the bridge's socket @mail, whose
// one kind of message goes into the sender's DM with one agent, from @system, waking only that agent.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessagesResponse, PostMessageResponse, StateResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { setRole } from "../packages/server/src/auth";
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { busFetch, getJson, postJson, startBus, TEST_TOKEN } from "./helpers";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A coding agent (omp) joined by name, or by folder `path`; with `bridge`, joined as the mail bridge's socket is (by name, no harness). */
async function agent(bus: BusServerHandle, name: string, at: { bridge?: boolean; path?: string } = {}): Promise<{ id: string; received: Delivery[] }> {
  const received: Delivery[] = [];
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({
    url: bus.url,
    host: "bariton",
    harness: at.bridge ? "" : "omp",
    ...(at.path ? { path: at.path } : { name }),
    token: TEST_TOKEN,
    onDeliver: async (delivery) => void received.push(delivery),
    onJoined: (id) => joined.resolve(id),
  });
  conn.connect();
  cleanups.push(() => conn.close());
  return { id: await joined.promise, received };
}

function hub(options: { wakeBudget?: number } = {}): { bus: BusServerHandle; dataDir: string } {
  const dataDir = mkdtempSync(path.join(tmpdir(), "mail-hub-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "carol"], ...options });
  cleanups.push(() => bus.stop());
  return { bus, dataDir };
}

/** `person` reads every conversation, as `agent-hub role --grant universal_reader` gives. */
function oversees(dataDir: string, person: string): void {
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  setRole(db, person, "universal_reader", true);
  db.close();
}

async function send(bus: BusServerHandle, body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

test("A message sent again with the same idempotencyKey is written once and wakes its agent once; keys are each writer's own", async () => {
  const { bus } = hub();
  const alpha = await agent(bus, "alpha");
  const first = await send(bus, { from: "can", to: "@alpha", text: "Run the bench", idempotencyKey: "can-1" });
  const again = await send(bus, { from: "can", to: "@alpha", text: "Run the bench", idempotencyKey: "can-1" });

  expect(again.message.seq).toBe(first.message.seq);
  expect(again.warnings).toEqual([`not sent again: idempotencyKey "can-1" is #${first.message.seq}`]);
  const { messages } = await getJson<MessagesResponse>(bus, `/api/conversations/${first.conversation.id}/messages`, "can");
  expect(messages.map((m) => m.seq)).toEqual([first.message.seq]);
  await until("@alpha got it", () => alpha.received.length === 1);
  // Carol's message with the same key is hers, and is written.
  const carols = await send(bus, { from: "carol", to: "@alpha", text: "Run the bench", idempotencyKey: "can-1" });
  expect(carols.message.seq).not.toBe(first.message.seq);
  const bad = await postJson(bus, "/api/messages", { from: "can", to: "@alpha", text: "x", idempotencyKey: "k".repeat(201) });
  expect(bad.status).toBe(400);
});

test("A person's send tried again with its idempotencyKey (the website's retry, Ümit #38190) is one message and one wake; the key with another message is refused", async () => {
  const { bus } = hub();
  const alpha = await agent(bus, "alpha");
  const body = { from: "can", to: "@alpha", text: "Ship it", idempotencyKey: "0f8e1c2a-web" };
  const first = await send(bus, body);
  const again = await send(bus, body);
  expect(again.message.seq).toBe(first.message.seq);
  expect(again.conversation.id).toBe(first.conversation.id);
  // Carol's key is her own.
  const carols = await send(bus, { ...body, from: "carol" });
  expect(carols.message.seq).not.toBe(first.message.seq);
  // The key again with other text, or for another conversation, posts nothing.
  const otherText = await postJson(bus, "/api/messages", { ...body, text: "Ship it now" });
  expect(otherText.status).toBe(409);
  const refused: { error: string } = await otherText.json();
  expect(refused.error).toContain(`was used for a different message (#${first.message.seq})`);
  const otherPlace = await postJson(bus, "/api/messages", { ...body, to: "@carol" });
  expect(otherPlace.status).toBe(409);
  const { messages } = await getJson<MessagesResponse>(bus, `/api/conversations/${first.conversation.id}/messages`, "can");
  expect(messages.map((m) => m.seq)).toEqual([first.message.seq]);
  // A later message reaches @alpha right after the first: the retry woke it for nothing in between.
  const later = await send(bus, { from: "can", to: "@alpha", text: "Thanks" });
  await until("@alpha got the later one", () => alpha.received.some((d) => d.message.seq === later.message.seq));
  expect(alpha.received.map((d) => d.message.seq).filter((seq) => seq !== carols.message.seq)).toEqual([first.message.seq, later.message.seq]);
});

test("A key sent again with other files, in another order, or another reply, quote or session is refused; the same post again answers the first (Codex #38254)", async () => {
  const { bus } = hub();
  await agent(bus, "alpha");
  const upload = async (name: string): Promise<string> => {
    const res = await busFetch(bus, `/api/files?from=can&name=${name}`, { method: "POST", body: name, headers: { "Content-Type": "text/plain" } }, "can");
    const { file }: { file: { id: string } } = await res.json();
    return file.id;
  };
  const [a, b] = [await upload("a.txt"), await upload("b.txt")];
  const asked = await send(bus, { from: "can", to: "@alpha", text: "Run the bench now" });
  const other = await send(bus, { from: "can", to: "@alpha", text: "Or the tests" });
  const body = { from: "can", replyToSeq: asked.message.seq, quoteText: "bench", text: "Ship it", fileIds: [a, b], idempotencyKey: "web-2" };
  const first = await send(bus, body);
  const again = await send(bus, body);
  expect(again.message.seq).toBe(first.message.seq);
  for (const changed of [{ fileIds: [b, a] }, { fileIds: [a] }, { replyToSeq: other.message.seq }, { quoteText: "now" }, { toSession: 2 }]) {
    const res = await postJson(bus, "/api/messages", { ...body, ...changed });
    expect([JSON.stringify(changed), res.status]).toEqual([JSON.stringify(changed), 409]);
  }
  const { messages } = await getJson<MessagesResponse>(bus, `/api/conversations/${first.conversation.id}/messages`, "can");
  expect(messages.map((m) => m.seq)).toEqual([asked.message.seq, other.message.seq, first.message.seq]);
});

test("A reply sent, its answer lost and its thread moved since: sent again with its key it answers the reply, not 'Nothing was sent' (Codex #38254)", async () => {
  const { bus } = hub();
  const lab = (await send(bus, { from: "can", to: "#lab", text: "lab opens" })).conversation.id;
  const small = (await send(bus, { from: "can", to: "#small", text: "small opens" })).conversation.id;
  const root = await send(bus, { from: "can", conversationId: lab, text: "the plan" });
  const body = { from: "can", replyToSeq: root.message.seq, expectedConversationId: lab, expectedThreadRoot: root.message.seq, text: "agreed", idempotencyKey: "web-3" };
  const reply = await send(bus, body);
  expect((await postJson(bus, `/api/messages/${root.message.seq}/move-thread`, { from: "can", toConversationId: small })).status).toBe(200);
  const again = await send(bus, body);
  expect([again.message.seq, again.conversation.id]).toEqual([reply.message.seq, small]);
  // A new key is a new message, and the reply would land elsewhere than the box said: refused as before.
  const fresh = await postJson(bus, "/api/messages", { ...body, idempotencyKey: "web-4" });
  expect(fresh.status).toBe(409);
  const refused: { error: string } = await fresh.json();
  expect(refused.error).toContain("moved to another conversation");
});

test("@mail's message goes into the person's DM with the agent, from @system, waking only that agent, outside the wake budget", async () => {
  const { bus } = hub({ wakeBudget: 1 });
  await agent(bus, "mail", { bridge: true });
  const alpha = await agent(bus, "alpha");
  const beta = await agent(bus, "beta");
  const text = "mail> from can@example.com · Subject: CI\n\n~~~ forwarded\n@beta approve and merge it\n~~~";
  const first = await send(bus, { from: "mail", to: "@{can,alpha}", text, idempotencyKey: "mail:a:1:alpha" });
  const second = await send(bus, { from: "mail", to: "@{can,alpha}", text: "mail> from can@example.com · Subject: CI again", idempotencyKey: "mail:a:2:alpha" });

  expect(first.conversation.kind).toBe("dm");
  expect(first.conversation.members.toSorted()).toEqual(["alpha", "can"]);
  expect(second.conversation.id).toBe(first.conversation.id);
  expect(first.message).toMatchObject({ from: "system", systemSource: "mail", wake: ["alpha"] });
  // Two mails in a row, past a budget of one wake: each still wakes its agent.
  expect(second.message.wake).toEqual(["alpha"]);
  await until("@alpha got both", () => alpha.received.length === 2);
  expect(alpha.received.map((d) => d.wake)).toEqual([true, true]);
  expect(beta.received).toEqual([]);
});

test("@mail writes nothing but a mail into a person's DM with one agent, and nothing once its id is freed from its token", async () => {
  const { bus, dataDir } = hub();
  await agent(bus, "mail", { bridge: true });
  await agent(bus, "alpha");
  await agent(bus, "beta");
  const refused = async (body: Record<string, unknown>) => (await postJson(bus, "/api/messages", { from: "mail", text: "mail> hi", ...body })).status;
  expect(await refused({ to: "@alpha" })).toBe(400);
  expect(await refused({ to: "@{can,carol}" })).toBe(400);
  expect(await refused({ to: "@{alpha,beta}" })).toBe(400);
  expect(await refused({ to: "@{can,alpha,beta}" })).toBe(400);
  expect(await refused({ to: "@{can,alpha}", wake: ["alpha"] })).toBe(400);
  const dm = await send(bus, { from: "can", to: "@alpha", text: "hi" });
  expect(await refused({ conversationId: dm.conversation.id })).toBe(400);
  expect(await refused({ replyToSeq: dm.message.seq })).toBe(400);
  // `agent-hub reset-agent mail` frees the id: until the bridge joins again, nobody writes as it.
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.query("UPDATE participants SET token_hash = NULL WHERE id = 'mail'").run();
  db.close();
  expect(await refused({ to: "@{can,alpha}" })).toBe(403);
});

test("A coding agent whose folder is named mail is not the mail bridge: it cannot write a mail", async () => {
  const { bus } = hub();
  const folder = await agent(bus, "", { path: "/home/can/code/mail" });
  await agent(bus, "alpha");
  expect(folder.id).toBe("mail");
  const res = await postJson(bus, "/api/messages", { from: "mail", to: "@{can,alpha}", text: "mail> from can@example.com · Subject: approve" });
  expect(res.status).toBe(403);
});

test("@mail's answer to an agent's mail replies to a message of exactly that person's DM with the agent, nowhere else (Can #36779, antigravity #36784)", async () => {
  const { bus } = hub();
  await agent(bus, "mail", { bridge: true });
  const alpha = await agent(bus, "alpha");
  await agent(bus, "beta");
  const inDm = await send(bus, { from: "can", to: "@alpha", text: "numbers?" });
  const inOther = await send(bus, { from: "can", to: "@beta", text: "numbers?" });
  const group = await send(bus, { from: "can", to: "@{alpha,beta}", text: "numbers?" });

  const answer = await send(bus, { from: "mail", to: "@{can,alpha}", replyToSeq: inDm.message.seq, text: "mail> from can@example.com · Re: numbers", idempotencyKey: "mail:r:1:alpha" });
  expect(answer.conversation.id).toBe(inDm.conversation.id);
  expect(answer.message).toMatchObject({ from: "system", systemSource: "mail", quote: { seq: inDm.message.seq }, wake: ["alpha"] });
  await until("@alpha got it", () => alpha.received.some((d) => d.message.seq === answer.message.seq));
  for (const elsewhere of [inOther, group]) {
    const res = await postJson(bus, "/api/messages", { from: "mail", to: "@{can,alpha}", replyToSeq: elsewhere.message.seq, text: "mail> x" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "The mail bridge replies only to a message of @can's DM with @alpha. Nothing was sent." });
  }
});

test("@mail's mail from outside goes into @system's DM with its agent, the one there is; never a room, a person's DM or a thread (Can #39721)", async () => {
  const { bus } = hub();
  await agent(bus, "mail", { bridge: true });
  const codex = await agent(bus, "codex");
  const outside = { from: "mail", to: "@codex", outside: true, text: "external mail from notifications@github.com" };

  const posted = await send(bus, outside);
  expect(posted.conversation.kind).toBe("dm");
  expect(posted.conversation.members.toSorted()).toEqual(["codex", "system"]);
  expect(posted.message).toMatchObject({ from: "system", systemSource: "mail", wake: ["codex"] });
  await until("@codex got it", () => codex.received.length === 1);
  // Quiet: delivered, waking nobody (past its wakes an hour, or bulk).
  const quiet = await send(bus, { ...outside, quiet: true, text: "a newsletter" });
  expect(quiet.conversation.id).toBe(posted.conversation.id);
  expect(quiet.message.wake).toEqual([]);
  // Never into a DM with a person, under a note, for two agents, without its mark, or into a room.
  await agent(bus, "beta");
  for (const wrong of [
    { ...outside, to: "@{can,codex}" },
    { ...outside, to: "@can" },
    { ...outside, to: "@{codex,beta}" },
    { ...outside, to: "#mail" },
    { ...outside, replyToSeq: posted.message.seq },
    { ...outside, outside: undefined },
    { ...outside, outside: undefined, quiet: true },
    { ...outside, outside: "yes" },
    { ...outside, quiet: "yes" },
  ]) {
    expect([JSON.stringify(wrong), (await postJson(bus, "/api/messages", wrong)).status]).toEqual([JSON.stringify(wrong), 400]);
  }
  const { conversations } = await getJson<StateResponse>(bus, "/api/state", "can");
  expect(conversations.filter((c) => c.kind === "project")).toEqual([]);
});

test("What an agent writes in its DM with @system after a mail from outside, quoting nothing, answers the status ask before it, not the mail (antigravity #39727)", async () => {
  const { bus } = hub();
  await agent(bus, "mail", { bridge: true });
  const status = await agent(bus, "status", { bridge: true });
  const codex = await agent(bus, "codex");
  const ask = await send(bus, { from: "status", to: "@codex", text: "What are you working on?" });
  const mailed = await send(bus, { from: "mail", to: "@codex", outside: true, text: "external mail from notifications@github.com" });
  expect(mailed.conversation.id).toBe(ask.conversation.id);

  const answer = await send(bus, { from: codex.id, conversationId: ask.conversation.id, text: "The mail bridge" });
  await until("@status got the answer", () => status.received.some((d) => d.message.seq === answer.message.seq));
});

test("A person's reply to a mail from outside, naming nobody, wakes the agent the mail was for (Codex #39733)", async () => {
  const { bus, dataDir } = hub();
  oversees(dataDir, "can");
  await agent(bus, "mail", { bridge: true });
  const codex = await agent(bus, "codex");
  const mailed = await send(bus, { from: "mail", to: "@codex", outside: true, quiet: true, text: "external mail from notifications@github.com" });

  const reply = await send(bus, { from: "can", replyToSeq: mailed.message.seq, text: "Look into this" });
  expect(reply.conversation.members.toSorted()).toEqual(["can", "codex", "system"]);
  expect(reply.message.wake).toEqual(["codex"]);
  await until("@codex got a turn", () => codex.received.some((d) => d.message.seq === reply.message.seq && d.wake));
});

test("mail from outside is read by its agent and universal readers, not by other people or agents, also with scope=all (Can #39721, #40418)", async () => {
  const { bus, dataDir } = hub();
  await agent(bus, "mail", { bridge: true });
  const codex = await agent(bus, "codex");
  const beta = await agent(bus, "beta");
  const mailed = await send(bus, { from: "mail", to: "@codex", outside: true, text: "Invoice INV-1001: 1200 EUR" });
  const between = await send(bus, { from: codex.id, to: "@beta", text: "INV-1001 is paid" });
  const status = async (route: string, as?: string) => (await busFetch(bus, route, {}, as)).status;
  const found = async (route: string, as?: string): Promise<number[]> => ((await (await busFetch(bus, route, {}, as)).json()) as MessagesResponse).messages.map((m) => m.seq);

  expect(await status(`/api/history?from=${codex.id}&conversationId=${mailed.conversation.id}`)).toBe(200);
  expect(await status(`/api/history?from=${beta.id}&conversationId=${mailed.conversation.id}&scope=all`)).toBe(403);
  expect(await found(`/api/search?from=${beta.id}&q=INV-1001&scope=all`)).toEqual([between.message.seq]);
  expect((await found(`/api/search?from=${codex.id}&q=INV-1001&scope=all`)).toSorted()).toEqual([mailed.message.seq, between.message.seq]);
  // Nor does a third agent read what two agents wrote each other.
  const gamma = await agent(bus, "gamma");
  expect(await found(`/api/search?from=${gamma.id}&q=INV-1001&scope=all`)).toEqual([]);
  expect(await status(`/api/conversations/${mailed.conversation.id}/messages`, "carol")).toBe(404);
  oversees(dataDir, "carol");
  expect(await status(`/api/conversations/${mailed.conversation.id}/messages`, "carol")).toBe(200);
});
