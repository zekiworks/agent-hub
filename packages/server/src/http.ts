// HTTP helpers shared by the route modules: JSON responses with CORS headers, errors that carry their status, and
// request bodies and query parameters.
import { isJsonObject } from "@agent-bus/protocol";
import { AuthError } from "./auth";
import { ScheduleError } from "./resources";

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** More of the answer, beside `error` (a 409 on a checklist carries the list as it is now). */
    readonly extra?: Record<string, unknown>,
    /** Headers of the answer (a 429's Retry-After). */
    readonly headers: Record<string, string> = {}
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: CORS_HEADERS });
}

/** JSON no cache keeps: what a relayed request asks, and its decision (Codex #33751). */
export function jsonNoStore(body: unknown): Response {
  return Response.json(body, { headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } });
}

/** Bodies at least this long are gzipped for a client that takes it. */
const GZIP_FROM_BYTES = 16 * 1024;

/**
 * An /api/ answer as sent: JSON of at least GZIP_FROM_BYTES gzipped for a client that takes it. A room's page of
 * messages is hundreds of KB and about a seventh of that gzipped, which a phone away from home feels (Can #29900);
 * the start's state and a thread's messages are as large (Ümit #32630: over a lossy line the app drew nothing for 20 s).
 */
export async function gzipLarge(req: Request, res: Response): Promise<Response> {
  if (res.headers.has("content-encoding") || !(res.headers.get("content-type") ?? "").includes("json")) return res;
  if (!/\bgzip\b/.test(req.headers.get("accept-encoding") ?? "")) return res;
  const body = new Uint8Array(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  headers.set("Vary", "Accept-Encoding");
  if (body.length < GZIP_FROM_BYTES) return new Response(body, { status: res.status, headers });
  headers.set("Content-Encoding", "gzip");
  headers.delete("content-length");
  return new Response(Bun.gzipSync(body), { status: res.status, headers });
}

/** An /api/ request's failure as its response: `{error}` with the status of a known error, else 500 (logged). */
export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return Response.json({ error: error.message, ...error.extra }, { status: error.status, headers: { ...CORS_HEADERS, ...error.headers } });
  if (error instanceof AuthError) return json({ error: error.message, ...error.extra }, error.status);
  if (error instanceof ScheduleError) return json({ error: error.message }, error.status);
  console.error(error);
  return json({ error: error instanceof Error ? error.message : String(error) }, 500);
}

export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
  if (!isJsonObject(body)) throw new HttpError(400, "Body must be a JSON object");
  return body;
}

export function nonEmptyParam(url: URL, key: string): string | null {
  const value = url.searchParams.get(key)?.trim();
  return value ? value : null;
}
