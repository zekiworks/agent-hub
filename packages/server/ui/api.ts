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
/**
 * What this browser tab keeps of the Workspace for the account signed in (pane.ts; Can #34667, Codex #34757): signing
 * out here forgets it, so whoever signs in next in this tab does not see the last one's searches, filters or file.
 */
export const WORKSPACE_STATE_KEY = "agent-bus.workspaceState";
/** This browser tab's Workspace layout (pane.ts): its tabs and the one shown, also forgotten on signing out here. */
export const WORKSPACE_LAYOUT_KEY = "agent-bus.workspaceLayout";

/** The key file links carry (GET /api/auth/state hands it out; an <img> cannot send the session header). */
let fileKey = "";

export function setFileKey(key: string): void {
  if (key === fileKey) return;
  const had = fileKey !== "";
  fileKey = key;
  if (!had || typeof document === "undefined") return;
  // Pictures not shown yet (lazy, further up or down) would ask with the key they were drawn with, by then perhaps run
  // out (Codex #37194): they take this one. Those already shown keep theirs, so nothing on screen loads again.
  for (const img of document.querySelectorAll<HTMLImageElement>('img[loading="lazy"]')) {
    const src = img.getAttribute("src") ?? "";
    if (img.naturalWidth === 0 && KEYED.test(src)) img.src = withCurrentKey(src);
  }
}

/** The Hub's own addresses that carry the file key: files, and link previews' pictures and videos. */
const KEYED = /^\/api\/(files\/|link-preview\/)[^#]*[?&]k=/;

/**
 * `url` (made by the functions below) with the key as it is now: an address drawn hours ago carries the key of then,
 * which lasts half a day at least (auth.ts). What loads only when used takes this (Codex #37194, #37242): players, the
 * viewer, links, Copy, Share, video stills. Any other address is left as it is.
 */
export function withCurrentKey(url: string): string {
  return fileKey && KEYED.test(url) ? url.replace(/([?&]k=)[^&#]*/, `$1${encodeURIComponent(fileKey)}`) : url;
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

/** A request the Hub answered with an error: what it said, the HTTP status, and the rest of its answer (HttpError's extra). */
export class ApiError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(message: string, status: number, body: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * Whether `error` says for good that what was asked for is gone or not allowed (404, 403, 410). Anything else (no
 * connection, the Hub restarting with a 502 or 503) may pass: what was kept for it is kept (Codex #34757).
 */
export function isGone(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 403 || error.status === 404 || error.status === 410);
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
    throw new ApiError(error, res.status, isJsonObject(body) ? body : {});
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
