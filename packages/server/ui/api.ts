// HTTP calls and the browser-wide keys shared by the conversations page (app.ts) and the sign-in page (auth.ts).
import { isJsonObject, ownCallTimes } from "@agent-bus/protocol";
import { linkKey, type LinkSigner } from "../link-keys";

/** The human this browser writes as (set at sign-in). */
export const PROFILE_KEY = "agent-bus.profile";
/** The session (set by the sign-in page, /auth), sent with every request: the bus answers only signed-in people. */
export const SESSION_KEY = "agent-bus.session";
/**
 * Whether the conversations page offers notifications on this device (pushoffer.ts; Ümit #33323, i2): "ask" once the
 * sign-in page made this device's passkey or took a password on it, "home-screen" once an iPhone was told to add the
 * Home Screen app first, "done" once answered or skipped.
 */
export const PUSH_OFFER_KEY = "agent-bus.pushOffer";
/**
 * Whether the conversations page offers a passkey on this device (passkeyoffer.ts; Can #35625): "ask" once someone
 * signed in here with a password, "done" once answered or skipped, or once this device made or used a passkey.
 */
export const PASSKEY_OFFER_KEY = "agent-bus.passkeyOffer";
/** Address to come back to after signing in (compose.ts; a draft link opened while signed out keeps its draft). */
export const RETURN_KEY = "agent-bus.returnTo";
/**
 * What this browser tab keeps of the Workspace for the account signed in (pane.ts; Can #34667, Codex #34757): signing
 * out here forgets it, so whoever signs in next in this tab does not see the last one's searches, filters or file.
 */
export const WORKSPACE_STATE_KEY = "agent-bus.workspaceState";
/** This browser tab's Workspace layout (pane.ts): its tabs and the one shown, also forgotten on signing out here. */
export const WORKSPACE_LAYOUT_KEY = "agent-bus.workspaceLayout";

let signer: LinkSigner | undefined;
const pagePorts = new WeakMap<HTMLIFrameElement, MessagePort>();

/** Reply only on the port from the page that knows its original path, not a window that could have navigated. */
export function watchPageKey(frame: HTMLIFrameElement, path: string, port: MessagePort): void {
  if (new URL(frame.src).pathname !== path) return;
  pagePorts.get(frame)?.close();
  pagePorts.set(frame, port);
  renewPageKey(frame, port);
}

function renewPageKey(frame: HTMLIFrameElement, port: MessagePort): void {
  const [, , name, key] = new URL(frame.src).pathname.split("/");
  const current = name && signer?.adminKeys?.[name];
  // Never forward the next signed-in device's key to a frame left from a previous session.
  if (current && current.split(".")[1] === key?.split(".")[1]) port.postMessage(current);
}

export function setLinkSigner(next: LinkSigner | undefined): void {
  const previous = signer;
  signer = next;
  if (!previous || !next || typeof document === "undefined") return;
  if (next.adminKeys) {
    for (const frame of document.querySelectorAll<HTMLIFrameElement>("iframe.agent-page")) {
      const port = pagePorts.get(frame);
      if (port) renewPageKey(frame, port);
    }
  }
  if (next.secret === previous.secret) return;
  // Pictures not shown yet (lazy, further up or down) would ask with the key they were drawn with, by then perhaps run
  // out (Codex #37194): they take this one. Those already shown keep theirs, so nothing on screen loads again.
  for (const img of document.querySelectorAll<HTMLImageElement>('img[loading="lazy"]')) {
    const src = img.getAttribute("src") ?? "";
    if (img.naturalWidth === 0 && KEYED.test(src)) img.src = withCurrentKey(src);
  }
}

/** Match only addresses constructed here. Preserve suffixes such as &still when refreshing the key. */
const KEYED = /^\/api\/(?:files\/([^/?#]+)\?|link-preview\/(image|video)\?url=([^&#]*)&)k=([^&#]*)/;

/**
 * `url` (made by the functions below) with the key as it is now: an address drawn hours ago carries the key of then,
 * which lasts half a day at least (auth.ts). What loads only when used takes this (Codex #37194, #37242): players, the
 * viewer, links, Copy, Share, video stills. Any other address is left as it is.
 */
export function withCurrentKey(url: string): string {
  if (!signer) return url;
  const match = KEYED.exec(url);
  if (!match || match[4]!.startsWith(`${signer.prefix}.`)) return url;
  const refreshed = match[1] ? fileUrl(decodeURIComponent(match[1])) : previewUrl(match[2] as "image" | "video", decodeURIComponent(match[3]!));
  return refreshed + url.slice(match[0].length);
}

export function fileUrl(fileId: string): string {
  return `/api/files/${encodeURIComponent(fileId)}${signer ? `?k=${linkKey(signer, "file", fileId)}` : ""}`;
}

function previewUrl(kind: "image" | "video", url: string): string {
  return `/api/link-preview/${kind}?url=${encodeURIComponent(url)}${signer ? `&k=${linkKey(signer, kind, url)}` : ""}`;
}

export function linkPreviewImageUrl(image: string): string {
  return previewUrl("image", image);
}

export function linkPreviewVideoUrl(video: string): string {
  return previewUrl("video", video);
}

/** A frame's relative requests carry the key for that extension, never the signer. */
export function extensionUrl(name: string): string {
  const key = signer ? signer.adminKeys?.[name] ?? linkKey(signer, "extension", name) : "";
  return `/ext/${encodeURIComponent(name)}/${key}/`;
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
      body = JSON.parse(ownCallTimes(text));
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
