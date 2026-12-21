// GPU booking run by gpudash (docs/gpu-booking-extension.md; Can #19329): the Hub checks who asks, forwards signed,
// passes gpudash's answers and refusals back unchanged, posts gpudash's notices, and lets the gpudash page book as
// the person viewing it.
import { afterAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessagesResponse, StateResponse } from "@agent-bus/protocol";
import { linkKey, type LinkSigner } from "../packages/server/link-keys";
import { busFetch, getJson, postJson, startBus } from "./helpers";

const dir = mkdtempSync(path.join(tmpdir(), "bus-gpudash-"));
const seen: Array<{ path: string; body: string; signature: string | null; viewer: string | null }> = [];
let secret = "";
const sign = (body: string): string => createHmac("sha256", secret).update(body).digest("base64url");

// A stand-in gpudash: records what it is sent, refuses a booking of "busy-gpu", answers the rest.
const gpudash = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.text() : "";
    seen.push({ path: url.pathname, body, signature: req.headers.get("x-bus-signature"), viewer: req.headers.get("x-bus-viewer") });
    if (url.pathname === "/api/schedule") return Response.json({ now: 1, resources: [], reservations: [], observed: {}, warnings: [], rules: {}, subscriptions: [] });
    if (url.pathname === "/api/schedule/reserve") {
      const value = JSON.parse(body) as { request: { resource: string } };
      if (value.request.resource === "busy-gpu") return new Response("busy-gpu is held by @beta until 12:00", { status: 409 });
      return Response.json({ reservation: { id: "r_1", resourceId: value.request.resource }, resource: { id: value.request.resource } });
    }
    if (url.pathname.startsWith("/api/book/")) return Response.json({ ok: true });
    return new Response("no", { status: 404 });
  },
});
const bus = startBus({
  host: "127.0.0.1",
  port: 0,
  dataDir: dir,
  humans: ["carol"],
  gpudash: `http://127.0.0.1:${gpudash.port}`,
  gpudashSchedule: true,
  extensions: { gpudash: `http://127.0.0.1:${gpudash.port}` },
});
secret = readFileSync(path.join(dir, "gpudash-extension.secret"), "utf8").trim();
afterAll(() => {
  bus.stop();
  gpudash.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("a booking goes to gpudash signed, with who asked; its answer and its refusal come back unchanged", async () => {
  const ok = await postJson(bus, "/api/reservations", { from: "carol", resource: "gpu-1", hours: 2, purpose: "training" });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { reservation: { id: string } }).reservation.id).toBe("r_1");
  const sent = seen.find((s) => s.path === "/api/schedule/reserve");
  expect(sent?.signature).toBe(sign(sent?.body ?? ""));
  expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({ v: 1, caller: { id: "carol", kind: "person", verified: true }, request: { resource: "gpu-1", hours: 2 } });

  const refused = await postJson(bus, "/api/reservations", { from: "carol", resource: "busy-gpu", hours: 1, purpose: "x" });
  expect(refused.status).toBe(409);
  expect(JSON.stringify(await refused.json())).toContain("held by @beta");

  expect((await busFetch(bus, "/api/resources", {}, "carol")).status).toBe(200);
  expect(seen.some((s) => s.path === "/api/schedule")).toBe(true);
});

test("gpudash's notice reaches the holder from the system agent; an unsigned one is refused", async () => {
  const body = JSON.stringify({ v: 1, holder: "carol", text: "your hold on gpu-1 ended" });
  const unsigned = await fetch(`${bus.url}/api/extensions/gpudash/notice`, { method: "POST", body });
  expect(unsigned.status).toBe(401);
  const res = await fetch(`${bus.url}/api/extensions/gpudash/notice`, { method: "POST", body, headers: { "X-Bus-Signature": sign(body) } });
  expect(res.status).toBe(200);
  const state = (await (await busFetch(bus, "/api/state", {}, "carol")).json()) as StateResponse;
  const dm = state.conversations.find((c) => c.kind === "dm" && c.members.includes("system") && c.members.includes("carol"));
  expect(dm).toBeDefined();
  const messages = (await (await busFetch(bus, `/api/conversations/${dm?.id}/messages`, {}, "carol")).json()) as MessagesResponse;
  expect(messages.messages.at(-1)?.text).toBe("resources> your hold on gpu-1 ended");
});

test("the gpudash page books as the person viewing it; other POSTs through a page stay refused", async () => {
  const { linkSigner } = await getJson<{ linkSigner: LinkSigner }>(bus, "/api/auth/state", "carol");
  const key = linkKey(linkSigner, "extension", "gpudash");
  const at = (rest: string, body: string) => fetch(`${bus.url}/ext/gpudash/${encodeURIComponent(key)}${rest}`, { method: "POST", body });
  const body = JSON.stringify({ resource: "gpu-1", hours: 1 });
  expect((await at("/api/book/reserve", body)).status).toBe(200);
  const sent = seen.find((s) => s.path === "/api/book/reserve");
  expect(sent?.viewer).toBe("carol");
  expect(sent?.signature).toBe(sign(`carol\n${body}`));
  expect((await at("/api/other", body)).status).toBe(405);
});
