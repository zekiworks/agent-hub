import { afterAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, StateResponse } from "@agent-bus/protocol";
import { linkKey, type LinkSigner } from "../packages/server/link-keys";
import { agentSocketUrl, busFetch, getJson, startBus } from "./helpers";

const VIDEO = new Uint8Array(1000).map((_, i) => i % 256);
const posted: Array<{ path: string; body: string; viewer: string | null; signature: string | null; type: string | null }> = [];

// The agent's page: echoes the path it was asked for, a stream that sends one event, a video served in byte ranges,
// and an /api/ that records what was POSTed to it.
const page = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/stream") {
      return new Response("event: snapshot\ndata: {}\n\n", { headers: { "Content-Type": "text/event-stream", "Set-Cookie": "x=1" } });
    }
    if (url.pathname === "/video.mp4") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (!range) return new Response(VIDEO, { headers: { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" } });
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : VIDEO.length - 1;
      return new Response(VIDEO.slice(start, end + 1), {
        status: 206,
        headers: { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${VIDEO.length}` },
      });
    }
    if (req.method === "POST") {
      posted.push({
        path: url.pathname,
        body: await req.text(),
        viewer: req.headers.get("x-bus-viewer"),
        signature: req.headers.get("x-bus-signature"),
        type: req.headers.get("content-type"),
      });
      return Response.json({ ok: true }, { status: 201 });
    }
    return new Response(`page ${url.pathname}${url.search}`, { headers: { "Content-Type": "text/plain", "Set-Cookie": "x=1" } });
  },
});
const dir = mkdtempSync(path.join(tmpdir(), "bus-ext-"));
const pageUrl = `http://127.0.0.1:${page.port}`;
const bus = startBus({
  host: "127.0.0.1",
  port: 0,
  dataDir: dir,
  humans: ["carol", "uma"],
  extensions: { dash: pageUrl, demos: pageUrl },
  launchers: { demos: "Demos" },
  extensionPosts: ["demos"],
  extensionNotices: { demos: "all" },
});
const secretFile = path.join(dir, "demos-extension.secret");
const secret = readFileSync(secretFile, "utf8").trim();
const sign = (body: string): string => createHmac("sha256", secret).update(body).digest("base64url");
const keyOf = async (human: string, page: string): Promise<string> =>
  linkKey((await getJson<{ linkSigner: LinkSigner }>(bus, "/api/auth/state", human)).linkSigner, "extension", page);
afterAll(() => {
  bus.stop();
  page.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("an agent's page: listed in the state, served under /ext/<name>/<key>/ to signed-in people only, GET only", async () => {
  expect(((await (await busFetch(bus, "/api/state", {}, "carol")).json()) as StateResponse).extensions).toEqual(["dash", "demos"]);
  const key = await keyOf("carol", "dash");
  const at = (rest: string, init?: RequestInit) => fetch(`${bus.url}/ext/dash/${encodeURIComponent(key)}${rest}`, { ...init, redirect: "manual" });

  const res = await at("/app.js?v=2");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("page /app.js?v=2"); // the key is stripped, the rest forwarded as is
  expect(res.headers.get("set-cookie")).toBeNull(); // the page cannot set cookies on the bus's site
  expect(res.headers.get("access-control-allow-origin")).toBe("*"); // the sandboxed frame is cross-origin
  expect(await (await at("/api/stream")).text()).toContain("event: snapshot");
  // Without the slash, relative URLs would lose the key: redirected.
  expect((await at("")).headers.get("location")).toEndWith(`/ext/dash/${encodeURIComponent(key)}/`);
  // A page not configured with `posts` takes no POST, not even to its /api/.
  expect((await at("/x", { method: "POST" })).status).toBe(405);
  expect((await at("/api/comments", { method: "POST", body: "{}" })).status).toBe(405);
  expect(posted).toEqual([]);
  // Without a valid key, or for a page not configured: refused.
  expect((await fetch(`${bus.url}/ext/dash/${encodeURIComponent(`${key}x`)}/`)).status).toBe(401);
  expect((await fetch(`${bus.url}/ext/other/${encodeURIComponent(key)}/`)).status).toBe(404);
  expect((await fetch(`${bus.url}/ext/demos/${key}/`)).status).toBe(401);
  expect((await fetch(`${bus.url}/ext/demos/${key}/api/comments`, { method: "POST", body: "{}" })).status).toBe(401);
  expect(posted).toEqual([]);
  // Signing out ends the key too.
  await busFetch(bus, "/api/auth/logout", { method: "POST" }, "carol");
  expect((await at("/")).status).toBe(401);
});

test("a video plays and seeks through the page's address: the byte range goes there and its 206 comes back", async () => {
  const key = await keyOf("uma", "demos");
  const res = await fetch(`${bus.url}/ext/demos/${encodeURIComponent(key)}/video.mp4`, { headers: { Range: "bytes=100-199" } });
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe("bytes 100-199/1000");
  expect(res.headers.get("accept-ranges")).toBe("bytes");
  expect(res.headers.get("content-type")).toBe("video/mp4");
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(VIDEO.slice(100, 200));
});

test("a page configured with posts POSTs to its own /api/ as the person viewing it, signed with its own secret", async () => {
  expect(statSync(secretFile).mode & 0o777).toBe(0o600);
  expect(secret.length).toBeGreaterThanOrEqual(32);
  const key = await keyOf("uma", "demos");
  const at = (rest: string, init?: RequestInit) => fetch(`${bus.url}/ext/demos/${encodeURIComponent(key)}${rest}`, init);
  const body = JSON.stringify({ text: "nice cut", viewer: "carol" });
  const res = await at("/api/comments", { method: "POST", body });
  expect(res.status).toBe(201);
  expect(posted.at(-1)).toEqual({ path: "/api/comments", body, viewer: "uma", signature: sign(`uma\n${body}`), type: "application/json" });
  // Only its /api/…, and only small bodies.
  expect((await at("/comments", { method: "POST", body })).status).toBe(405);
  expect((await at("/api/comments", { method: "POST", body: "x".repeat(70_000) })).status).toBe(413);
  // A JSON POST from the sandboxed frame is preflighted: answered with CORS.
  const preflight = await at("/api/comments", { method: "OPTIONS" });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-headers")).toContain("Content-Type");
});

test("an extension with notices= posts a signed demos> notice from @system into that conversation, waking only agents there", async () => {
  const ws = new WebSocket(agentSocketUrl(bus, { host: "studio", harness: "omp", path: "/tmp/x/webapp" }));
  // The agent is in #all once the Hub has registered it (its first frame).
  const welcomed = Promise.withResolvers<void>();
  ws.addEventListener("message", () => welcomed.resolve(), { once: true });
  await welcomed.promise;
  try {
    const notice = (body: string, signature?: string): Promise<Response> =>
      fetch(`${bus.url}/api/extensions/demos/notice`, { method: "POST", body, headers: signature ? { "X-Bus-Signature": signature } : {} });
    const body = JSON.stringify({ v: 1, text: "@uma on Overnight (GitHub, at 0:39): nice", wake: ["@webapp", "nobody"] });
    expect((await notice(body)).status).toBe(401);
    expect((await notice(body, sign(`${body} `))).status).toBe(401);
    // The page's secret signs only for that extension: dash has no notices= at all.
    expect((await fetch(`${bus.url}/api/extensions/dash/notice`, { method: "POST", body, headers: { "X-Bus-Signature": sign(body) } })).status).toBe(404);
    const res = await notice(body, sign(body));
    expect(res.status).toBe(200);
    const { seq } = (await res.json()) as { seq: number };
    const messages = (await getJson<{ messages: Message[] }>(bus, "/api/conversations/all/messages?limit=50", "uma")).messages;
    const sent = messages.find((m) => m.seq === seq);
    expect(sent?.from).toBe("system");
    expect(sent?.systemSource).toBe("demos");
    expect(sent?.text).toBe("demos> @uma on Overnight (GitHub, at 0:39): nice");
    expect(sent?.wake).toEqual(["webapp"]);
  } finally {
    ws.close();
  }
});
