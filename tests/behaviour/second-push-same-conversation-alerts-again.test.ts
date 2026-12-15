// A second message in the same conversation reaches the device as a notification that alerts anew (a tag not already
// showing, which Safari would otherwise replace silently), and the first message stays readable.
import { afterEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub | undefined;
let service: Server<undefined> | undefined;

afterEach(async () => {
  await hub?.stop();
  service?.stop(true);
  if (hub) rmSync(hub.dataDir, { recursive: true, force: true });
  hub = undefined;
  service = undefined;
});

interface Shown {
  title: string;
  body: string;
  tag: string;
  close(): void;
}

/** The site's shipped service worker, run with a device that shows notifications as browsers do: one per tag. */
function deviceWorker() {
  const showing: Shown[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const log: { tag: string; alreadyShowing: boolean }[] = [];
  const registration = {
    async showNotification(title: string, options: { body?: string; tag?: string } = {}) {
      const tag = options.tag ?? "";
      const at = tag ? showing.findIndex((n) => n.tag === tag) : -1;
      log.push({ tag, alreadyShowing: at >= 0 });
      if (at >= 0) showing.splice(at, 1);
      const n: Shown = {
        title,
        body: options.body ?? "",
        tag,
        close: () => {
          const i = showing.indexOf(n);
          if (i >= 0) showing.splice(i, 1);
        },
      };
      showing.push(n);
    },
    async getNotifications(filter: { tag?: string } = {}) {
      return showing.filter((n) => !filter.tag || n.tag === filter.tag);
    },
  };
  const self = {
    registration,
    location: { origin: "https://hub.example" },
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => null },
    skipWaiting: () => {},
    addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
  };
  const source = readFileSync(path.join(import.meta.dir, "../../packages/server/ui/sw.js"), "utf8");
  vm.runInNewContext(source, { self, console, URL, Date, Math, JSON, Promise, setTimeout, clearTimeout });
  return {
    showing,
    log,
    async push(payload: string) {
      const waits: Promise<unknown>[] = [];
      handlers.get("push")!({
        data: { json: () => JSON.parse(payload), text: () => payload },
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      });
      await Promise.all(waits);
    },
  };
}

test("a reply after a mention in one conversation alerts anew and keeps the mention readable_case138", async () => {
  const pushes: Buffer[] = [];
  let arrived: () => void = () => {};
  service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      pushes.push(Buffer.from(await req.arrayBuffer()));
      arrived();
      return new Response(null, { status: 201 });
    },
  });
  const waitFor = (count: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    arrived = () => {
      if (pushes.length >= count) resolve();
    };
    arrived();
    return promise;
  };
  hub = startHub({ humans: ["carol", "uma"], pushAnyEndpoint: true });
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const post = async (human: string, route: string, body: Record<string, unknown>) => {
    const res = await fetch(`${hub!.url}${route}`, {
      method: "POST",
      headers: { ...hub!.as(human), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`POST ${route} ${res.status}: ${await res.text()}`);
    return (await res.json()) as { conversation: { id: string }; message: { seq: number } };
  };
  await post("carol", "/api/push/subscribe", {
    from: "carol",
    subscription: {
      endpoint: `http://127.0.0.1:${service.port}/push/carol-phone`,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    },
  });
  const project = await post("carol", "/api/messages", { from: "carol", to: "@@plans", text: "starting the plan" });
  await post("uma", "/api/messages", { from: "uma", to: "@@plans", text: "joining" });
  await post("uma", "/api/messages", { from: "uma", conversationId: project.conversation.id, text: "@carol can you look?" });
  await post("uma", "/api/messages", { from: "uma", replyToSeq: project.message.seq, text: "agreed" });
  await waitFor(2);

  // What carol's phone decrypts (RFC 8291, aes128gcm).
  const decrypt = (body: Buffer): string => {
    const salt = body.subarray(0, 16);
    const idLength = body.readUInt8(20);
    const asPublic = body.subarray(21, 21 + idLength);
    const sealed = body.subarray(21 + idLength);
    const shared = ecdh.computeSecret(asPublic);
    const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic]);
    const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
    const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
    return plain.subarray(0, -1).toString();
  };

  const device = deviceWorker();
  for (const body of pushes.slice(0, 2)) await device.push(decrypt(body));

  expect(device.log).toHaveLength(2);
  // The second notification must not replace one already showing: Safari would show it without any alert.
  expect(device.log[1]!.alreadyShowing).toBe(false);
  const visible = device.showing.map((n) => n.body).join("\n");
  expect(visible).toContain("can you look?");
  expect(visible).toContain("agreed");
}, 15_000);
