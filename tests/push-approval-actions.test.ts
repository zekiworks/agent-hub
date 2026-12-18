// Each person's push of a task names whom it is for, and only the assignee of an open approval gets Approve… and Deny…
// (Ümit #33337, Codex #33413): buttons that open it with that choice ready, never deciding by themselves.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse, PushPayload } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { postJson, startBus, startTaskExtension, type TaskExtension } from "./helpers";

interface Device {
  ecdh: ECDH;
  auth: Buffer;
}

let dataDir = "";
let bus: BusServerHandle;
let taskExt: TaskExtension;
let service: ReturnType<typeof Bun.serve>;
/** What each person's device received, decrypted. */
let received: Map<string, PushPayload[]>;
const devices = new Map<string, Device>();

function decrypt(device: Device, body: Buffer): PushPayload {
  const salt = body.subarray(0, 16);
  const idLength = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  const shared = device.ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), device.ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, device.auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  return JSON.parse(plain.subarray(0, -1).toString()) as PushPayload;
}

beforeEach(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-push-actions-"));
  received = new Map();
  service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const person = new URL(req.url).pathname.split("/").at(-1)!;
      const list = received.get(person) ?? received.set(person, []).get(person)!;
      list.push(decrypt(devices.get(person)!, Buffer.from(await req.arrayBuffer())));
      return new Response(null, { status: 201 });
    },
  });
  taskExt = await startTaskExtension(dataDir);
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma", "dora"], pushAnyEndpoint: true, taskExtension: taskExt.url });
  for (const person of ["carol", "dora"]) {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const device = { ecdh, auth: randomBytes(16) };
    devices.set(person, device);
    const res = await postJson(bus, "/api/push/subscribe", {
      from: person,
      subscription: { endpoint: `http://127.0.0.1:${service.port}/push/${person}`, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: device.auth.toString("base64url") } },
    });
    expect(res.status).toBe(200);
  }
});

afterEach(async () => {
  await bus.stop();
  await taskExt.stop();
  service.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

async function send(body: Record<string, unknown>): Promise<PostMessageResponse> {
  const res = await postJson(bus, "/api/messages", body);
  if (!res.ok) throw new Error(`POST /api/messages ${res.status}: ${await res.text()}`);
  return (await res.json()) as PostMessageResponse;
}

test("only the assignee of an open approval gets Approve… and Deny…; each person's address names them", async () => {
  const room = await send({ from: "uma", to: "@@ops", text: "start" });
  for (const person of ["carol", "dora"]) await send({ from: person, to: "@@ops", text: "here" });
  const ask = await send({ from: "uma", conversationId: room.conversation.id, text: "@carol May I restart the queue? @dora fyi", task: { type: "approval" } });
  await Bun.sleep(300);
  const id = room.conversation.id;
  const seq = ask.message.seq;
  expect(received.get("carol")).toEqual([
    {
      title: "@uma · @@ops",
      body: "May I restart the queue? @dora fyi",
      url: `/?n=${seq}&task=1&for=carol#/c/${id}`,
      tag: `${id}-${seq}`,
      actions: [{ action: "approve", title: "✓ Approve…" }, { action: "deny", title: "✕ Deny…" }],
    },
  ]);
  // Dora is only named: the task's address, for her, and no buttons.
  expect(received.get("dora")).toEqual([{ title: "@uma · @@ops", body: "May I restart the queue? @dora fyi", url: `/?n=${seq}&task=1&for=dora#/c/${id}`, tag: `${id}-${seq}` }]);

  // A plain mention: no task in its address.
  received = new Map();
  const note = await send({ from: "uma", conversationId: id, text: "@carol the queue is back" });
  await Bun.sleep(300);
  expect(received.get("carol")?.map((p) => [p.url, p.actions])).toEqual([[`/?n=${note.message.seq}#/c/${id}`, undefined]]);
}, 20_000);

test("the notice of a person's own step is no notification for them; the asker still gets it", async () => {
  const room = await send({ from: "dora", to: "@@ops", text: "start" });
  await send({ from: "carol", to: "@@ops", text: "here" });
  const ask = await send({ from: "dora", conversationId: room.conversation.id, text: "@carol May I restart the queue?", task: { type: "approval" } });
  await Bun.sleep(300);
  received = new Map();
  const denied = await postJson(bus, "/api/ext/task/actions/reject", { from: "carol", message_id: ask.message.seq, reason: "not during the sale" });
  expect(denied.status).toBe(200);
  await Bun.sleep(300);
  // "✕ Denied by @carol" names Carol and answers Dora's message: Dora is told, Carol (who just pressed it) is not.
  expect(received.get("carol")).toBeUndefined();
  expect(received.get("dora")?.map((p) => p.body)).toEqual(["task> ✕ Denied by @carol. not during the sale"]);
}, 20_000);
