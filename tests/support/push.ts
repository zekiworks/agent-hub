// A push service for tests: people's devices subscribed at it, and what each of them would show, decrypted (RFC 8291,
// aes128gcm). The Hub needs `pushAnyEndpoint`.
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from "node:crypto";
import type { PushPayload } from "@agent-bus/protocol";
import { post, type TestHub } from "./hub";

export interface PushService {
  /** What `person`'s device received, oldest first. */
  received(person: string): PushPayload[];
  /** Subscribes a device of `person`'s on `hub`. */
  subscribe(hub: TestHub, person: string): Promise<void>;
  stop(): void;
}

function decrypt(device: { ecdh: ECDH; auth: Buffer }, body: Buffer): PushPayload {
  const salt = body.subarray(0, 16);
  const idLength = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), device.ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", device.ecdh.computeSecret(asPublic), device.auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  return JSON.parse(plain.subarray(0, -1).toString()) as PushPayload;
}

export function startPushService(): PushService {
  const devices = new Map<string, { ecdh: ECDH; auth: Buffer; received: PushPayload[] }>();
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const device = devices.get(new URL(req.url).pathname.split("/").at(-1)!)!;
      device.received.push(decrypt(device, Buffer.from(await req.arrayBuffer())));
      return new Response(null, { status: 201 });
    },
  });
  return {
    received: (person) => devices.get(person)?.received ?? [],
    async subscribe(hub, person) {
      const ecdh = createECDH("prime256v1");
      ecdh.generateKeys();
      const auth = randomBytes(16);
      devices.set(person, { ecdh, auth, received: [] });
      await post(hub, "/api/push/subscribe", person, {
        from: person,
        subscription: { endpoint: `http://127.0.0.1:${service.port}/push/${person}`, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } },
      });
    },
    stop: () => void service.stop(true),
  };
}
