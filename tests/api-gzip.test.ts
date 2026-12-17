// Large /api/ answers go gzipped to a client that takes it (Can #29900: a room's messages; Ümit #32630: the start's
// state and a thread's messages too, when over a lossy line the app drew nothing for 20 s). Small answers, and clients
// that do not ask for gzip, get plain JSON.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { post, startHub, type TestHub } from "./support/hub";

let hub: TestHub;
let room: string;
let root: number;

beforeAll(async () => {
  hub = await startHub({ humans: ["carol"] });
  const first = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#gzip-room", text: "Start of the thread.", wake: [] });
  room = first.conversation.id;
  root = first.message.seq;
  const line = "A sentence long enough that forty replies make well over sixteen kilobytes of JSON together. ".repeat(6);
  for (let i = 0; i < 40; i++) await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: root, text: `${i}: ${line}`, wake: [] });
  // Rooms enough that the start's state passes 16 KB, as it does on a Hub in use (96 KB on Can's).
  for (let i = 0; i < 80; i++) await post(hub, "/api/messages", "carol", { from: "carol", to: `#room-number-${i}`, text: "Opening a room.", wake: [] });
});

afterAll(async () => {
  await hub.stop();
});

/** GET `route` as carol, the body as sent (Bun's fetch would unpack it otherwise). */
async function raw(route: string, gzip: boolean): Promise<{ res: Response; body: Uint8Array }> {
  const res = await fetch(`${hub.url}${route}`, {
    headers: { ...hub.as("carol"), ...(gzip ? { "Accept-Encoding": "gzip" } : {}) },
    decompress: false,
  } as RequestInit);
  return { res, body: new Uint8Array(await res.arrayBuffer()) };
}

for (const [what, route] of [
  ["the start's state", () => "/api/state"],
  ["a room's messages", () => `/api/conversations/${room}/messages?limit=100`],
  ["a thread's messages", () => `/api/conversations/${room}/threads/${root}/messages`],
] as const) {
  test(`${what}: gzipped when asked for, the same JSON unpacked`, async () => {
    const plain = await raw(route(), false);
    expect(plain.res.status).toBe(200);
    expect(plain.res.headers.get("content-encoding")).toBeNull();
    expect(plain.body.length).toBeGreaterThan(16 * 1024);

    const packed = await raw(route(), true);
    expect(packed.res.status).toBe(200);
    expect(packed.res.headers.get("content-encoding")).toBe("gzip");
    expect(packed.res.headers.get("vary")).toContain("Accept-Encoding");
    expect(packed.body.length).toBeLessThan(plain.body.length / 3);
    expect(JSON.parse(new TextDecoder().decode(gunzipSync(packed.body)))).toEqual(JSON.parse(new TextDecoder().decode(plain.body)));
  });
}

test("a small answer stays plain even when gzip is asked for", async () => {
  const { res, body } = await raw("/api/health", true);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBeNull();
  expect(JSON.parse(new TextDecoder().decode(body)).ok).toBe(true);
});
