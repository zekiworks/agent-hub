// Agents' own web pages in the website's right pane (docs/right-pane.md): `serve --ext gpudash=http://127.0.0.1:3420`
// makes /ext/gpudash/<key>/… forward to that page. A frame cannot send the sign-in header, so the key rides in the
// path: a key for this extension alone, valid only while its issuing session is (at most a day). Relative
// URLs on the page carry it along. GET and HEAD, with byte ranges (video); streams (server-sent events) pass through
// as they come. POST only where the page may write (gpudash's /api/book/…, or its own /api/… for a page configured
// with `posts`), with the viewer signed in X-Bus-Viewer / X-Bus-Signature.
import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { SYSTEM_AGENT_ID } from "@agent-bus/protocol";
import type { HumanAuth } from "./auth";
import type { BusContext } from "./context";
import { secretAt } from "./extension-runtime";
import { CORS_HEADERS, HttpError, json } from "./http";
import { recipientsFor } from "./messages";
import { noticeHeld, owe, spendWakes } from "./wake-budget";

/** Response headers passed back from the page's server; the rest (cookies, its own security headers) stay behind. */
const KEPT_HEADERS = ["content-type", "cache-control", "last-modified", "etag", "content-length", "content-range", "accept-ranges"];
/** Request headers passed on: content negotiation, caching, streams' resumption, and byte ranges (video seeking). */
const FORWARDED_HEADERS = ["accept", "last-event-id", "if-none-match", "if-modified-since", "range", "if-range"];
/** Largest body a page may POST (its changes are small: a booking, a comment). */
const MAX_POST_BYTES = 64 * 1024;
/** Longest notice text an extension may post. */
const MAX_NOTICE_CHARS = 4000;
/** An offline agent woken by a notice still gets it when back within a day, like the Hub's other notices. */
const NOTICE_HOLD_MS = 24 * 3600_000;

/** Which pages may POST, and the signed viewer headers their POSTs carry. */
export interface ViewerPosts {
  /** Whether the page `name` may POST to `rest` (its path after the key). */
  allows(name: string, rest: string): boolean;
  /** `X-Bus-Viewer` and `X-Bus-Signature` (over `<person>\n<body>`) for the page `name`. */
  sign(name: string, person: string, body: string): Record<string, string>;
}

/**
 * `/ext/<name>/<key>/<path>` → the page's answer, or undefined when the path is not one of these. `admins`: the pages
 * of the Hub's admins alone (`--ext …,admin`; Can #37896). `ready`: whether a page's service the Hub's command started
 * listens now; while it does not, nothing is sent to its address (fetchBox in boxes.ts).
 */
export async function forwardExtension(
  req: Request,
  url: URL,
  extensions: Record<string, string>,
  auth: HumanAuth,
  posts?: ViewerPosts,
  admins: readonly string[] = [],
  ready: (name: string) => boolean = () => true
): Promise<Response | undefined> {
  const match = /^\/ext\/([a-z0-9][a-z0-9_-]*)\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!match?.[1] || !match[2]) return undefined;
  const name = match[1];
  const target = extensions[name];
  if (!target) return new Response("Unknown extension", { status: 404 });
  // A frame carries only its own page key. Direct admin clients use a session with "-" instead of a key.
  // Never mix a supplied identity with the viewer whose key is in the path.
  const admin = admins.includes(name);
  const person = admin && match[2] === "-"
    ? auth.humanOf(req)
    : req.headers.has("Authorization") || req.headers.has("X-Agent-Token")
      ? undefined
      : auth.humanOfLink(match[2], "extension", name, admin);
  if (admin && (!person || !auth.hasRole(person, "admin"))) {
    return new Response("This link expired or needs admin access. Reopen this page in Agent Hub.", { status: 403 });
  }
  if (!person) return new Response("This link expired. Reopen this page in Agent Hub.", { status: 401 });
  // GET and HEAD for any page. POST only where the page takes changes from the person viewing it: it arrives with who
  // that is, signed, so the page needs no sign-in (gpudash's /api/book/…, docs/gpu-booking-extension.md; a page
  // configured with `posts`, its own /api/…).
  const writable = match[3] !== undefined && posts?.allows(name, match[3]) === true;
  if (req.method === "OPTIONS" && writable) return new Response(null, { status: 204, headers: CORS_HEADERS });
  let post: { body: string; headers: Record<string, string> } | undefined;
  if (req.method === "POST") {
    if (!writable || !posts) return new Response("This page takes no changes", { status: 405 });
    if (Number(req.headers.get("content-length") ?? 0) > MAX_POST_BYTES) return new Response("Too large", { status: 413 });
    const body = await req.text();
    if (body.length > MAX_POST_BYTES) return new Response("Too large", { status: 413 });
    post = { body, headers: posts.sign(name, person, body) };
  } else if (req.method !== "GET" && req.method !== "HEAD") return new Response("Only GET", { status: 405 });
  // Without the trailing slash the page's relative URLs would lose the key: send it to the slashed address.
  if (match[3] === undefined) return Response.redirect(`${url.pathname}/${url.search}`, 302);
  const headers = new Headers(post?.headers);
  if (post) headers.set("content-type", "application/json");
  for (const header of FORWARDED_HEADERS) {
    const value = req.headers.get(header);
    if (value) headers.set(header, value);
  }
  if (!ready(name)) return new Response(`${name} is being started; try again in a moment`, { status: 502 });
  let res: Response;
  try {
    res = await fetch(`${target.replace(/\/+$/, "")}${match[3]}${url.search}`, {
      method: req.method,
      headers,
      ...(post ? { body: post.body } : {}),
      signal: req.signal,
      redirect: "manual",
    });
  } catch (error) {
    return new Response(`${name} is not answering: ${error instanceof Error ? error.message : String(error)}`, { status: 502 });
  }
  const out = new Headers(CORS_HEADERS);
  for (const header of KEPT_HEADERS) {
    const value = res.headers.get(header);
    if (value) out.set(header, value);
  }
  // The frame runs without the website's origin (sandbox), so its requests are cross-origin: allowed above (CORS).
  out.set("X-Content-Type-Options", "nosniff");
  out.set("Referrer-Policy", "no-referrer");
  // Opening a frame URL in a new tab must not give its scripts the Hub's origin and session storage.
  out.set("Content-Security-Policy", "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox");
  if (admin) out.set("Cache-Control", "no-store");
  if (res.headers.get("content-type")?.startsWith("text/event-stream")) out.set("X-Accel-Buffering", "no");
  return new Response(res.body, { status: res.status, headers: out });
}

/**
 * Extensions that write, each with its own secret `<dataDir>/<name>-extension.secret` (mode 600, made on first start):
 * a page configured with `posts` POSTs to its own /api/… as the person viewing it; a service configured with
 * `notices=CONVERSATION` posts `<name>> …` notices from @system into that one conversation.
 */
export class SignedExtensions {
  private readonly secrets = new Map<string, string>();

  constructor(
    private readonly ctx: BusContext,
    dataDir: string,
    private readonly posts: readonly string[],
    private readonly notices: Readonly<Record<string, string>>
  ) {
    for (const name of new Set([...posts, ...Object.keys(notices)])) {
      this.secrets.set(name, secretAt(path.join(dataDir, `${name}-extension.secret`)));
    }
  }

  /** Whether `name`'s page may POST to `rest`: its own /api/…, when configured with `posts`. */
  allows(name: string, rest: string): boolean {
    return this.posts.includes(name) && rest.startsWith("/api/");
  }

  private sign(name: string, body: string): string {
    const secret = this.secrets.get(name);
    if (secret === undefined) throw new Error(`${name} has no extension secret`);
    return createHmac("sha256", secret).update(body).digest("base64url");
  }

  /** The viewer of `name`'s page, signed over `<person>\n<body>` (as gpudash's booking POSTs are). */
  viewer(name: string, person: string, body: string): Record<string, string> {
    return { "X-Bus-Viewer": person, "X-Bus-Signature": this.sign(name, `${person}\n${body}`) };
  }

  /**
   * `POST /api/extensions/<name>/notice` `{v: 1, text, wake?}`, signed with that extension's secret: a `<name>> text`
   * notice from @system in the conversation its `notices=` names, waking those in `wake` who are agents there.
   * Undefined for any other path.
   */
  async handleNotice(req: Request, url: URL): Promise<Response | undefined> {
    const match = /^\/api\/extensions\/([a-z0-9][a-z0-9_-]*)\/notice$/.exec(url.pathname);
    if (!match?.[1] || req.method !== "POST") return undefined;
    const name = match[1];
    const conversationId = this.notices[name];
    if (conversationId === undefined) throw new HttpError(404, `${name} posts no notices here (no notices= in its --ext)`);
    const body = await req.text();
    const given = Buffer.from(req.headers.get("x-bus-signature") ?? "");
    const expected = Buffer.from(this.sign(name, body));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpError(401, `Not signed with the ${name} extension secret`);
    }
    let value: { text?: unknown; wake?: unknown };
    try {
      value = JSON.parse(body) as { text?: unknown; wake?: unknown };
    } catch {
      throw new HttpError(400, "The body must be JSON: {v: 1, text, wake?}");
    }
    if (typeof value.text !== "string" || !value.text.trim()) throw new HttpError(400, "Give text");
    if (value.wake !== undefined && (!Array.isArray(value.wake) || !value.wake.every((id) => typeof id === "string"))) {
      throw new HttpError(400, "wake must be participant ids");
    }
    const { db, hub } = this.ctx;
    const conversation = db.getConversation(conversationId);
    if (!conversation) throw new HttpError(404, `The Hub has no conversation "${conversationId}" (${name}'s notices=)`);
    const wake = (value.wake as string[] | undefined)?.map((id) => id.replace(/^@/, "").toLowerCase()) ?? [];
    const recipients = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((p) => p.id);
    const text = value.text.trim().slice(0, MAX_NOTICE_CHARS);
    const now = Date.now();
    // Its wakes come out of the conversation's wake budget, as any @system notice's (i11; wake-budget.ts).
    const { message, spent } = db.db.transaction(() => {
      const spent = spendWakes(this.ctx, conversation, recipients.filter((id) => wake.includes(id)));
      const message = db.insertMessage({
        conversationId: conversation.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: text.startsWith(`${name}> `) ? text : `${name}> ${text}`,
        files: [],
        createdAt: now,
        recipients,
        wake: spent.wake,
        ...(spent.wouldWake ? { wouldWake: spent.wouldWake } : {}),
        systemSource: name,
        expiresAt: now + NOTICE_HOLD_MS,
      });
      return { message, spent: owe(this.ctx, conversation, spent, message, SYSTEM_AGENT_ID) };
    })();
    hub.publishMessage(message, db.getConversation(conversation.id) ?? conversation);
    noticeHeld(this.ctx, conversation, spent, message.seq);
    return json({ ok: true, seq: message.seq });
  }
}
