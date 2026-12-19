// HTTP calls and the browser-wide keys shared by the conversations page (app.ts) and the sign-in page (auth.ts).
import { isJsonObject } from "@agent-bus/protocol";

/** The human this browser writes as (set at passkey sign-in). */
export const PROFILE_KEY = "agent-bus.profile";
/** The passkey session (set by the sign-in page, /auth), sent with every request: the bus answers only signed-in people. */
export const SESSION_KEY = "agent-bus.session";
/**
 * Whether the conversations page offers notifications on this device (pushoffer.ts; Ümit #33323, i2): "ask" once the
 * sign-in page made this device's passkey, "home-screen" once an iPhone was told to add the Home Screen app first,
 * "done" once answered or skipped.
 */
export const PUSH_OFFER_KEY = "agent-bus.pushOffer";

/** The key file links carry (GET /api/auth/state hands it out; an <img> cannot send the session header). */
let fileKey = "";

export function setFileKey(key: string): void {
  fileKey = key;
}

export function fileUrl(fileId: string): string {
  return `/api/files/${encodeURIComponent(fileId)}${fileKey ? `?k=${encodeURIComponent(fileKey)}` : ""}`;
}

/** A link preview's picture, loaded through the Hub (Can #33015) with the file key, as an <img> sends no header. */
export function linkPreviewImageUrl(image: string): string {
  return `/api/link-preview/image?url=${encodeURIComponent(image)}${fileKey ? `&k=${encodeURIComponent(fileKey)}` : ""}`;
}

/** A linked video, relayed by the Hub (Can #34459) for a still of it, with the file key, as a <video> sends no header. */
export function linkPreviewVideoUrl(video: string): string {
  return `/api/link-preview/video?url=${encodeURIComponent(video)}${fileKey ? `&k=${encodeURIComponent(fileKey)}` : ""}`;
}

/** Where an agent's page configured with `serve --ext NAME=URL` is served; the key rides in the path (frames send no header). */
export function extensionUrl(name: string): string {
  return `/ext/${encodeURIComponent(name)}/${encodeURIComponent(fileKey)}/`;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const session = localStorage.getItem(SESSION_KEY);
  const headers = new Headers(init?.headers);
  if (session) headers.set("Authorization", `Bearer ${session}`);
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!res.ok) {
    const error = isJsonObject(body) && typeof body.error === "string" ? body.error : `${res.status} ${res.statusText}`;
    throw new Error(error);
  }
  return body as T;
}

export function postJson<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
