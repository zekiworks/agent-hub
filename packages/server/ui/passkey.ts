// Making and using a passkey in the browser, for the sign-in page (auth.ts), the question who is there (confirm.ts) and
// the first screen's offer (passkeyoffer.ts).
import { postJson } from "./api";

const toB64url = (buf: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const fromB64url = (text: string): ArrayBuffer => {
  const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
};

export interface CreationOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  authenticatorSelection: AuthenticatorSelectionCriteria;
  attestation: AttestationConveyancePreference;
  excludeCredentials: Array<{ type: "public-key"; id: string }>;
  timeout: number;
}

/** What GET /api/auth/state says about where passkeys work. */
export interface PasskeySite {
  rpId: string;
  publicPasskeyOrigins: string[];
}

/**
 * Whether this page is at an address the Hub's passkeys are for. They belong to the bus's name (its rp ID, "bariton"):
 * on another of its addresses (the tailnet's bariton.….ts.net) the browser refuses them with "The origin of the document
 * is not authorized for the provided RP ID" (Can #14870). A public address over https is a passkey site of its own
 * (Ümit #33323, i2): there the phone's passkey is that name's.
 */
export function passkeySiteHere(site: PasskeySite): boolean {
  return location.hostname === site.rpId || location.hostname.endsWith(`.${site.rpId}`) || site.publicPasskeyOrigins.includes(location.origin);
}

/** Whether this browser can make and use the Hub's passkeys on this page. */
export function passkeysHere(site: PasskeySite): boolean {
  return window.isSecureContext && window.PublicKeyCredential !== undefined && passkeySiteHere(site);
}

/** Makes a passkey on this device from the Hub's options; what the Hub checks (…/verify). */
export async function makeCredential(o: CreationOptions): Promise<Record<string, unknown>> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: fromB64url(o.challenge),
      user: { ...o.user, id: fromB64url(o.user.id) },
      excludeCredentials: o.excludeCredentials.map((c) => ({ type: c.type, id: fromB64url(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was made");
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id,
    type: credential.type,
    response: { clientDataJSON: toB64url(response.clientDataJSON), attestationObject: toB64url(response.attestationObject) },
  };
}

/** Asks this device for a passkey of `human` (any of this Hub without one); what the Hub checks. */
export async function askCredential(human: string | undefined): Promise<Record<string, unknown>> {
  const o = await postJson<{
    challenge: string;
    rpId: string;
    userVerification: UserVerificationRequirement;
    timeout: number;
    allowCredentials: Array<{ type: "public-key"; id: string; transports: AuthenticatorTransport[] }>;
  }>("/api/auth/login/options", { human });
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64url(o.challenge),
      rpId: o.rpId,
      userVerification: o.userVerification,
      timeout: o.timeout,
      allowCredentials: o.allowCredentials.map((c) => ({ ...c, id: fromB64url(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was chosen");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    type: credential.type,
    response: {
      clientDataJSON: toB64url(response.clientDataJSON),
      authenticatorData: toB64url(response.authenticatorData),
      signature: toB64url(response.signature),
      userHandle: response.userHandle ? toB64url(response.userHandle) : "",
    },
  };
}

/** One more passkey, on this device, for the person signed in here (Can #35625). */
export async function addPasskey(): Promise<void> {
  const options = await postJson<CreationOptions>("/api/auth/credentials/options", {});
  await postJson("/api/auth/credentials/verify", { credential: await makeCredential(options) });
}

/** What went wrong when this device made or showed a passkey, in the person's words. */
export function passkeyHint(err: Error): string {
  if (err.name === "NotAllowedError") return "Cancelled (or this device has no passkey for this Hub).";
  // This device already holds one of this person's passkeys (often synced from another device through iCloud Keychain
  // or Google Password Manager), so it refuses to make another.
  if (err.name === "InvalidStateError") return "This device already has a passkey for you on this Hub (perhaps synced from another device).";
  return err.message;
}
