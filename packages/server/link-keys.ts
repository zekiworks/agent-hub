// The signed-in page draws links synchronously, including on HTTP where Web Crypto is unavailable. Only the
// resulting key goes in a URL. The short-lived signer stays in memory, never in a link or an extension frame.
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export interface LinkSigner {
  prefix: string;
  secret: string;
  /** Server-issued page keys, not a credential for minting admin keys. */
  adminKeys?: Record<string, string>;
}

export type LinkKind = "file" | "image" | "video" | "extension";

export function linkKey(signer: LinkSigner, kind: LinkKind, target: string): string {
  const signature = hmac(sha256, utf8ToBytes(signer.secret), utf8ToBytes(`${kind}:${target}`));
  return `${signer.prefix}.${bytesToHex(signature)}`;
}
