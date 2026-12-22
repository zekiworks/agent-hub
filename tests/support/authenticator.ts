// A software authenticator standing in for Face ID / Touch ID: makes passkeys and answers sign-ins as a browser does.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";

// ---- A minimal CBOR encoder (what authenticators emit) ----

type C = number | string | Uint8Array | Map<C, C>;
function head(major: number, n: number): number[] {
  if (n < 24) return [(major << 5) | n];
  if (n < 256) return [(major << 5) | 24, n];
  if (n < 65536) return [(major << 5) | 25, n >> 8, n & 255];
  return [(major << 5) | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function cbor(v: C): Uint8Array {
  if (typeof v === "number") return new Uint8Array(v >= 0 ? head(0, v) : head(1, -1 - v));
  if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    return new Uint8Array([...head(3, b.length), ...b]);
  }
  if (v instanceof Uint8Array) return new Uint8Array([...head(2, v.length), ...v]);
  const parts: number[] = [...head(5, v.size)];
  for (const [k, val] of v) parts.push(...cbor(k), ...cbor(val));
  return new Uint8Array(parts);
}

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
const unb64u = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64url"));
const sha = (b: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(b).digest());

export class SoftAuthenticator {
  readonly credentialId = new Uint8Array(crypto.getRandomValues(new Uint8Array(16)));
  private readonly privateKey: KeyObject;
  private readonly cose: Map<C, C>;
  counter = 0;
  userHandle = "";

  constructor(
    private readonly origin: string,
    private readonly alg: "ES256" | "EdDSA" | "RS256" = "ES256",
    private readonly synced = false
  ) {
    if (alg === "ES256") {
      const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = publicKey.export({ format: "jwk" });
      this.privateKey = privateKey;
      this.cose = new Map<C, C>([[1, 2], [3, -7], [-1, 1], [-2, unb64u(jwk.x ?? "")], [-3, unb64u(jwk.y ?? "")]]);
    } else if (alg === "EdDSA") {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      this.privateKey = privateKey;
      this.cose = new Map<C, C>([[1, 1], [3, -8], [-1, 6], [-2, unb64u(publicKey.export({ format: "jwk" }).x ?? "")]]);
    } else {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const jwk = publicKey.export({ format: "jwk" });
      this.privateKey = privateKey;
      this.cose = new Map<C, C>([[1, 3], [3, -257], [-1, unb64u(jwk.n ?? "")], [-2, unb64u(jwk.e ?? "")]]);
    }
  }

  private authData(rpId: string, attested: boolean): Uint8Array {
    if (!this.synced) this.counter++;
    const count = this.counter;
    const base = [...sha(new TextEncoder().encode(rpId)), attested ? 0x45 : 0x05, (count >>> 24) & 255, (count >> 16) & 255, (count >> 8) & 255, count & 255];
    if (!attested) return new Uint8Array(base);
    const id = this.credentialId;
    return new Uint8Array([...base, ...new Uint8Array(16), id.length >> 8, id.length & 255, ...id, ...cbor(this.cose)]);
  }

  private clientData(type: string, challenge: string, origin = this.origin): Uint8Array {
    return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  create(options: { challenge: string; rp: { id: string }; user: { id: string } }, overrides: { origin?: string; rpId?: string } = {}) {
    this.userHandle = options.user.id;
    const attestationObject = cbor(new Map<C, C>([["fmt", "none"], ["attStmt", new Map()], ["authData", this.authData(overrides.rpId ?? options.rp.id, true)]]));
    return {
      id: b64u(this.credentialId),
      type: "public-key",
      response: { clientDataJSON: b64u(this.clientData("webauthn.create", options.challenge, overrides.origin)), attestationObject: b64u(attestationObject) },
    };
  }

  get(options: { challenge: string; rpId: string }, overrides: { counter?: number } = {}) {
    if (overrides.counter !== undefined) this.counter = overrides.counter - 1;
    const authenticatorData = this.authData(options.rpId, false);
    const clientDataJSON = this.clientData("webauthn.get", options.challenge);
    const data = new Uint8Array([...authenticatorData, ...sha(clientDataJSON)]);
    const signature = sign(this.alg === "EdDSA" ? null : "sha256", data, this.privateKey);
    return {
      id: b64u(this.credentialId),
      type: "public-key",
      response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature), userHandle: this.userHandle },
    };
  }
}
