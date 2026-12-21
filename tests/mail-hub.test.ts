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
import { BusConnection, type Delivery } from "../packages/client/src/connection";
import { setRole } from "../packages/server/src/auth";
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

test("@mail's mail from outside goes only into the Hub's own private room of its whole address, made with the Hub's admins and the agent; never a room found by its name, a person's DM or a thread (Codex #37956)", async () => {
  const { bus, dataDir } = hub();
  await agent(bus, "mail", { bridge: true });
  const codex = await agent(bus, "codex");
  const outside = { from: "mail", to: "@codex", mailbox: "info@zekiworks.ai", deliveredTo: "hildeagenthub@gmail.com", rule: "r1", text: "external mail from notifications@github.com" };
  // A Hub with no admin has nobody to read it: refused, and no room is made.
  const unread = await postJson(bus, "/api/messages", outside);
  expect(unread.status).toBe(409);
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  setRole(db, "carol", "admin", true);
  db.close();
  // An open room someone made with the name the mail's room would have is not taken for it.
  const lookalike = await send(bus, { from: "can", to: "#mail-info-zekiworks-ai", text: "our open room" });

  const posted = await send(bus, outside);
  expect(posted.conversation.id).not.toBe(lookalike.conversation.id);
  expect(posted.conversation).toMatchObject({ kind: "project", room: true, name: "mail-info-zekiworks-ai-2", visibility: "private" });
  expect(posted.conversation.members.toSorted()).toEqual(["carol", "codex"]);
  expect(posted.message).toMatchObject({ from: "system", systemSource: "mail", wake: ["codex"] });
  await until("@codex got it", () => codex.received.length === 1);
  // Quiet: delivered, waking nobody (past its wakes an hour, or bulk).
  const quiet = await send(bus, { ...outside, quiet: true, text: "a newsletter" });
  expect(quiet.conversation.id).toBe(posted.conversation.id);
  expect(quiet.message.wake).toEqual([]);
  // info@ at another domain is another room.
  const other = await send(bus, { ...outside, mailbox: "info@example.org" });
  expect(other.conversation).toMatchObject({ name: "mail-info-example-org", visibility: "private" });
  expect(other.conversation.id).not.toBe(posted.conversation.id);
  // Never into a DM with a person, under a note, for a room by name, for something not an address, without the address
  // it was delivered to or its rule (Codex #37972), or for two agents.
  for (const wrong of [
    { ...outside, to: "@{can,codex}" },
    { ...outside, replyToSeq: posted.message.seq },
    { ...outside, mailbox: undefined, room: "mail-info-zekiworks-ai" },
    { ...outside, mailbox: "mail-info-zekiworks-ai" },
    { ...outside, deliveredTo: undefined },
    { ...outside, deliveredTo: "hildeagenthub" },
    { ...outside, rule: undefined },
    { ...outside, rule: "Not a key" },
    { ...outside, mailbox: undefined, quiet: true },
  ]) {
    expect((await postJson(bus, "/api/messages", wrong)).status).toBe(400);
  }
  // Can, no admin, is not in it and does not read it.
  expect((await busFetch(bus, `/api/conversations/${posted.conversation.id}/messages`, {}, "can")).status).toBe(404);
  expect((await getJson<MessagesResponse>(bus, `/api/conversations/${lookalike.conversation.id}/messages`, "can")).messages.map((m) => m.text)).toEqual(["our open room"]);
});

/** The notes @system left `admin` in their DM with it. */
async function notesTo(bus: BusServerHandle, admin: string): Promise<string[]> {
  const { conversations } = await getJson<StateResponse>(bus, "/api/state", admin);
  const dm = conversations.find((c) => c.kind === "dm" && c.members.includes("system") && c.members.includes(admin));
  return dm ? (await getJson<MessagesResponse>(bus, `/api/conversations/${dm.id}/messages`, admin)).messages.map((m) => m.text) : [];
}

test("@mail posts in its room only while it is private with exactly the Hub's admins and its agent; else nothing is posted and the admin alone is told, once (Codex #37956)", async () => {
  const { bus, dataDir } = hub();
  await agent(bus, "mail", { bridge: true });
  await agent(bus, "codex");
  await agent(bus, "beta");
  const grant = (person: string) => {
    const db = new Database(path.join(dataDir, "message-bus.sqlite"));
    setRole(db, person, "admin", true);
    db.close();
  };
  grant("carol");
  const outside = { from: "mail", to: "@codex", mailbox: "info@zekiworks.ai", deliveredTo: "hildeagenthub@gmail.com", rule: "r1", text: "external mail" };
  const room = (await send(bus, outside)).conversation.id;
  const refused = async (problem: string) => {
    const res = await postJson(bus, "/api/messages", outside);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining(problem) });
  };
  const change = async (action: string, body: Record<string, unknown>) => expect((await postJson(bus, `/api/conversations/${room}/${action}`, body)).status).toBe(200);

  // Made open: refused, again and again, and Carol is told once.
  await change("project", { from: "carol", visibility: "open" });
  await refused("#mail-info-zekiworks-ai is open now, not private");
  await refused("#mail-info-zekiworks-ai is open now, not private");
  expect(await notesTo(bus, "carol")).toEqual([
    "mail> mail from outside to info@zekiworks.ai delivered to hildeagenthub@gmail.com is not posted: #mail-info-zekiworks-ai is open now, not private. It waits until #mail-info-zekiworks-ai is private again, with exactly the Hub's admins and its agent in it.",
  ]);
  await change("project", { from: "carol", visibility: "discoverable" });
  await refused("is discoverable now, not private");
  await change("project", { from: "carol", visibility: "private" });
  expect((await send(bus, outside)).conversation.id).toBe(room);

  // Someone who is no admin added; then an admin granted who is not in it; then an agent no mail goes to.
  await change("members", { from: "carol", ids: ["can"] });
  await refused("@can, who is not one of the Hub's admins, is in #mail-info-zekiworks-ai");
  grant("can");
  expect((await send(bus, outside)).conversation.id).toBe(room);
  await change("leave", { from: "can" });
  await refused("the Hub's admin @can is not in #mail-info-zekiworks-ai");
  await change("members", { from: "carol", ids: ["can", "beta"] });
  await refused("@beta was added to #mail-info-zekiworks-ai, and no mail goes to it");
  await change("remove", { from: "carol", id: "beta" });
  expect((await send(bus, outside)).conversation.id).toBe(room);
  // Each problem told Carol, the first admin, once; nobody else, and nothing reached the room meanwhile.
  expect((await notesTo(bus, "carol")).map((t) => t.replace(/^mail> mail from outside to info@zekiworks\.ai delivered to hildeagenthub@gmail\.com is not posted: (.*?)\. It waits.*$/, "$1"))).toEqual([
    "#mail-info-zekiworks-ai is open now, not private",
    "#mail-info-zekiworks-ai is discoverable now, not private",
    "@can, who is not one of the Hub's admins, is in #mail-info-zekiworks-ai",
    "the Hub's admin @can is not in #mail-info-zekiworks-ai",
    "@beta was added to #mail-info-zekiworks-ai, and no mail goes to it",
  ]);
  expect(await notesTo(bus, "can")).toEqual([]);
  expect((await getJson<MessagesResponse>(bus, `/api/conversations/${room}/messages`, "carol")).messages.filter((m) => m.systemSource === "mail")).toHaveLength(4);
});

test("@mail's rooms are one per route: info@'s mail delivered to two plus addresses is in two rooms, and a route whose agent changed takes the one before out (Codex #37965, #37966)", async () => {
  const { bus, dataDir } = hub();
  await agent(bus, "mail", { bridge: true });
  await agent(bus, "codex");
  await agent(bus, "beta");
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  setRole(db, "carol", "admin", true);
  db.close();
  const outside = (to: string, tag: string) => ({ from: "mail", to, mailbox: "info@zekiworks.ai", deliveredTo: `hildeagenthub+${tag}@gmail.com`, rule: tag, text: `external mail for ${to}` });

  const codexRoute = await send(bus, outside("@codex", "codex"));
  const betaRoute = await send(bus, outside("@beta", "beta"));
  expect(codexRoute.conversation).toMatchObject({ name: "mail-info-zekiworks-ai-codex", visibility: "private" });
  expect(betaRoute.conversation).toMatchObject({ name: "mail-info-zekiworks-ai-beta", visibility: "private" });
  expect(codexRoute.conversation.members.toSorted()).toEqual(["carol", "codex"]);
  expect(betaRoute.conversation.members.toSorted()).toEqual(["beta", "carol"]);
  // The +codex route's rule names @beta now: @codex leaves that room, and its mail with it.
  const moved = await send(bus, outside("@beta", "codex"));
  expect(moved.conversation.id).toBe(codexRoute.conversation.id);
  expect(moved.conversation.members.toSorted()).toEqual(["beta", "carol"]);
  expect((await getJson<MessagesResponse>(bus, `/api/conversations/${moved.conversation.id}/messages`, "carol")).messages.map((m) => m.text)).toEqual([
    "mail> external mail for @codex",
    "mail> external mail for @beta",
  ]);
});
