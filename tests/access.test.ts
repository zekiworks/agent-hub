// Every reader and writer is identified: a person by a passkey session, an agent by its machine account's approved
// agent token. Agent tokens the bus has not seen wait for a person's decision; file links carry a signed key.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { linkKey, type LinkSigner } from "../packages/server/link-keys";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isJsonObject, type AgentTokenInfo, type FileRef, type PostMessageResponse } from "@agent-bus/protocol";
import { AgentTokens, type BusServerHandle } from "@agent-bus/server";
import { agentSocketUrl, busFetch, identity, postJson, startBus, TEST_TOKEN } from "./helpers";

type Frame = { type: string } & Record<string, unknown>;

/** A raw WebSocket that queues frames and records how it closed. */
class Socket {
  readonly frames: Frame[] = [];
  private waiter: { type: string; resolve: (frame: Frame) => void } | null = null;
  private readonly closedWith = Promise.withResolvers<number>();
  readonly opened: Promise<void>;

  constructor(url: string, headers?: Record<string, string>) {
    const ws = new WebSocket(url, headers ? ({ headers } as never) : undefined);
    this.ws = ws;
    const opened = Promise.withResolvers<void>();
    this.opened = opened.promise;
    ws.addEventListener("open", () => opened.resolve(), { once: true });
    ws.addEventListener("error", () => opened.reject(new Error(`WebSocket ${url} failed`)), { once: true });
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      if (this.waiter?.type === frame.type) {
        const { resolve } = this.waiter;
        this.waiter = null;
        resolve(frame);
        return;
      }
      this.frames.push(frame);
    });
    ws.addEventListener("close", (event) => this.closedWith.resolve(event.code));
  }

  private readonly ws: WebSocket;

  /** Removes and returns the first frame of `type`, waiting for it if none is queued. */
  take(type: string): Promise<Frame> {
    const index = this.frames.findIndex((frame) => frame.type === type);
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0]!);
    const { promise, resolve } = Promise.withResolvers<Frame>();
    this.waiter = { type, resolve };
    return promise;
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  /** The close code, once the server (or `close`) closed the socket. */
  get closeCode(): Promise<number> {
    return this.closedWith.promise;
  }

  close(): void {
    this.ws.close();
  }
}

let dataDir = "";
let bus: BusServerHandle;
const sockets: Socket[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-access-test-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const wsUrl = (route: string): string => `${bus.url.replace(/^http/, "ws")}${route}`;

function connect(url: string, headers?: Record<string, string>): Socket {
  const socket = new Socket(url, headers);
  sockets.push(socket);
  return socket;
}

/** An agent socket for `/tmp/x/<folder>` sending `token`. */
const agent = (folder: string, token = TEST_TOKEN): Socket =>
  connect(agentSocketUrl(bus, { host: "h1", harness: "raw", path: `/tmp/x/${folder}`, token }));

const get = (route: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`${bus.url}${route}`, { headers });

async function errorOf(res: Response): Promise<string> {
  const body: unknown = await res.json();
  if (!isJsonObject(body) || typeof body.error !== "string") throw new Error(`No error in ${JSON.stringify(body)}`);
  return body.error;
}

/** A person's decision on the website: POST /api/agent-tokens/<ref>/(approve|deny) as carol. */
const decide = (ref: string, decision: "approve" | "deny"): Promise<Response> =>
  busFetch(bus, `/api/agent-tokens/${encodeURIComponent(ref)}/${decision}`, { method: "POST" }, "carol");

async function tokens(): Promise<AgentTokenInfo[]> {
  return ((await (await busFetch(bus, "/api/agent-tokens", {}, "carol")).json()) as { tokens: AgentTokenInfo[] }).tokens;
}

const tokenIdOf = (token: string): string => new Bun.CryptoHasher("sha256").update(token).digest("hex").slice(0, 12);

test("every read route needs a session or an approved agent token (401 otherwise); health and auth state stay open", async () => {
  await agent("alpha").take("joined");
  // In @all, which every reader may read (its file too): this test is about identification, not about who reads what.
  const upload = await busFetch(bus, "/api/files?from=carol&name=a.txt", { method: "POST", body: "abc" }, "carol");
  const { file } = (await upload.json()) as { file: FileRef };
  const { message } = (await (await postJson(bus, "/api/messages", { from: "carol", to: "@all", text: "hi", fileIds: [file.id] })).json()) as PostMessageResponse;
  // The reading routes name their reader (for=, from=): each identity reads as itself.
  const routes = (who: string) => [
    "/api/state",
    `/api/inbox?for=${who}`,
    `/api/history?from=${who}&to=@all`,
    `/api/search?from=${who}&q=hi`,
    `/api/conversations/${message.conversationId}/messages`,
    `/api/messages/${message.seq}`,
    `/api/files/${file.id}`,
    "/api/resources",
  ];
  for (const route of routes("carol")) {
    expect([route, (await get(route)).status]).toEqual([route, 401]);
    expect([route, (await get(route, { "X-Agent-Token": "never-seen" })).status]).toEqual([route, 401]);
    expect([route, (await get(route, { Authorization: "Bearer made-up" })).status]).toEqual([route, 401]);
    expect([route, (await get(route, identity(bus, "carol"))).status]).toEqual([route, 200]);
  }
  for (const route of routes("alpha")) expect([route, (await get(route, identity(bus))).status]).toEqual([route, 200]);
  // Nobody reads as someone else: a person as another person or an agent, an agent token as a person.
  for (const route of ["/api/inbox?for=alpha", "/api/history?from=uma&to=@all", "/api/search?from=uma&q=hi"]) {
    expect([route, (await get(route, identity(bus, "carol"))).status]).toEqual([route, 403]);
  }
  expect((await get("/api/search?from=carol&q=hi", identity(bus))).status).toBe(401);
  expect((await get("/api/health")).status).toBe(200);
  expect((await get("/api/auth/state")).status).toBe(200);
  // Writes too: an agent's write without any identity.
  const anonymous = await fetch(`${bus.url}/api/messages`, { method: "POST", body: JSON.stringify({ from: "alpha", to: "@carol", text: "x" }) });
  expect(anonymous.status).toBe(401);
});

test("an unknown agent token waits (pending frame, 401 naming its code) and joins once a person approves it by code", async () => {
  const viewer = connect(wsUrl("/ws/viewer"), identity(bus, "carol"));
  await viewer.take("participants");
  const waiting = agent("newcomer", "new-machine");
  const code = String((await waiting.take("pending")).code);
  expect(code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  await viewer.take("agent-tokens");

  const refused = await get("/api/state", { "X-Agent-Token": "new-machine" });
  expect(refused.status).toBe(401);
  expect(await errorOf(refused)).toContain(code);
  expect(await tokens()).toContainEqual(expect.objectContaining({ id: tokenIdOf("new-machine"), state: "pending", code, host: "h1", agents: ["/tmp/x/newcomer"] }));

  // A second socket of the same machine waits under the same code.
  const second = agent("other", "new-machine");
  expect((await second.take("pending")).code).toBe(code);

  const approved = await decide(code.toLowerCase().replace("-", ""), "approve");
  expect(approved.status).toBe(200);
  expect(((await approved.json()) as { token: AgentTokenInfo }).token).toMatchObject({ state: "approved", decidedBy: "carol" });
  expect((await waiting.take("joined")).id).toBe("newcomer");
  expect((await second.take("joined")).id).toBe("other");
  await viewer.take("agent-tokens");
  expect((await get("/api/state", { "X-Agent-Token": "new-machine" })).status).toBe(200);
});

test("agent-hub doctor on a machine the Hub has not allowed says what to do: allow it on the Hub's website, or approve its code on the Hub's computer", async () => {
  // 1.2.2 new-user pass: doctor printed "Sign in (passkey, /auth) or send an approved agent token (X-Agent-Token)",
  // and a waiting machine's code came with "(bus website, or `agent-hub approve <code>` on the bus's host)".
  const home = mkdtempSync(path.join(tmpdir(), "mb-access-doctor-"));
  const tokenFile = path.join(home, "agent-token");
  const bin = path.join(import.meta.dir, "..", "packages", "cli", "src", "bin.ts");
  const doctor = async (): Promise<string> => {
    const run = Bun.spawn([process.execPath, bin, "doctor", "--url", bus.url], {
      env: { HOME: home, PATH: "/usr/bin:/bin", AGENT_HUB_TOKEN_FILE: tokenFile },
      stdout: "pipe",
    });
    const out = await new Response(run.stdout).text();
    expect(await run.exited).toBe(1);
    return out;
  };
  try {
    // No agent has joined from here: the Hub has no request from this machine.
    const none = await doctor();
    expect(none).toContain(
      "this machine is not allowed on it yet. Start an agent here: the Hub then shows it a code. Allow this machine on " +
        "Agent Hub's website (your account page, Machines on the Hub), or run agent-hub approve CODE on the Hub's computer."
    );
    expect(none).not.toContain("X-Agent-Token");

    // An agent of this machine asked: doctor names its code and where to allow it.
    const code = String((await agent("newcomer", "doctor-machine").take("pending")).code);
    writeFileSync(tokenFile, "doctor-machine\n", { mode: 0o600 });
    const waiting = await doctor();
    expect(waiting).toContain(
      `this machine is not allowed on it yet. This machine's agent token waits to be allowed: code ${code} (allow it on ` +
        `Agent Hub's website, or run \`agent-hub approve ${code}\` on the Hub's computer).`
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

test("approveAgentToken (in-process) and a decision in the database (agent-bus approve) also admit waiting sockets", async () => {
  const inProcess = agent("one", "machine-one");
  await inProcess.take("pending");
  bus.approveAgentToken("machine-one");
  expect((await inProcess.take("joined")).id).toBe("one");

  // The CLI writes the decision into the bus's database; the bus applies it within a few seconds.
  const onHost = agent("two", "machine-two");
  const code = String((await onHost.take("pending")).code);
  const db = new Database(bus.dbPath);
  try {
    const store = new AgentTokens(db);
    store.decide(store.resolve(code)!, "approved", "someone on the host");
  } finally {
    db.close();
  }
  expect((await onHost.take("joined")).id).toBe("two");
});

test("no token: error frame and close 4401", async () => {
  const anonymous = connect(wsUrl(`/ws/agent?${new URLSearchParams({ host: "h1", harness: "raw", path: "/tmp/x/anon" })}`));
  expect(String((await anonymous.take("error")).error)).toContain("sends no agent token");
  expect(await anonymous.closeCode).toBe(4401);
});

test("a denied token is closed with 4403 and refused afterwards; revoking an approved one closes its agents", async () => {
  const waiting = agent("denied", "bad-machine");
  const code = String((await waiting.take("pending")).code);
  expect((await decide(code, "deny")).status).toBe(200);
  expect(String((await waiting.take("error")).error)).toContain("denied");
  expect(await waiting.closeCode).toBe(4403);
  expect(await agent("denied-again", "bad-machine").closeCode).toBe(4403);
  const denied = await get("/api/state", { "X-Agent-Token": "bad-machine" });
  expect(denied.status).toBe(401);
  expect(await errorOf(denied)).toContain("denied or revoked");

  bus.approveAgentToken("old-machine");
  const connected = agent("revoked", "old-machine");
  await connected.take("joined");
  expect((await get("/api/state", { "X-Agent-Token": "old-machine" })).status).toBe(200);
  expect((await decide(tokenIdOf("old-machine"), "deny")).status).toBe(200);
  expect(String((await connected.take("error")).error)).toContain("revoked");
  expect(await connected.closeCode).toBe(4403);
  expect((await get("/api/state", { "X-Agent-Token": "old-machine" })).status).toBe(401);
  expect((await decide("ZZZ-ZZZ", "approve")).status).toBe(404);
});

test("only a signed-in person sees and decides agent tokens (an agent token gets 403)", async () => {
  expect((await get("/api/agent-tokens", identity(bus))).status).toBe(403);
  expect((await busFetch(bus, `/api/agent-tokens/${tokenIdOf(TEST_TOKEN)}/deny`, { method: "POST" })).status).toBe(403);
  expect((await get("/api/agent-tokens")).status).toBe(401);
  expect((await get("/api/agent-tokens", identity(bus, "uma"))).status).toBe(200);
  // The test token is still allowed.
  expect((await get("/api/state", identity(bus))).status).toBe(200);
});

test("a viewer gets nothing before it signs in; a bad auth frame closes it (4401); a session or agent token frame signs it in", async () => {
  const silent = connect(wsUrl("/ws/viewer"));
  await silent.opened;
  const bySession = connect(wsUrl("/ws/viewer"));
  await bySession.opened;
  bySession.send({ type: "auth", session: bus.signIn("uma") });
  // The built-in @system is always listed, online first (30d8704).
  expect(await bySession.take("participants")).toMatchObject({ participants: [{ id: "system" }, { id: "carol" }, { id: "uma" }] });
  const byToken = connect(wsUrl("/ws/viewer"));
  await byToken.opened;
  byToken.send({ type: "auth", agentToken: TEST_TOKEN });
  await byToken.take("participants");

  await agent("alpha").take("joined");
  await bySession.take("participants");
  await postJson(bus, "/api/messages", { from: "carol", to: "@all", text: "live" });
  expect(await bySession.take("message")).toMatchObject({ message: { text: "live" } });
  expect(await byToken.take("message")).toMatchObject({ message: { text: "live" } });
  // Proving the absence of frames needs a moment: nothing would arrive to await. The signed-in viewers got the same
  // frames already, so anything sent to the silent one would be in flight on the same local server.
  await Bun.sleep(50);
  expect(silent.frames).toEqual([]);

  silent.send({ type: "auth", session: "made-up" });
  expect((await silent.take("error")).type).toBe("error");
  expect(await silent.closeCode).toBe(4401);
  const pendingToken = connect(wsUrl("/ws/viewer"));
  await pendingToken.opened;
  pendingToken.send({ type: "auth", agentToken: "never-approved" });
  expect(await pendingToken.closeCode).toBe(4401);
});

test("a file key opens its own attachment only, until the issuing device signs out", async () => {
  const upload = await busFetch(bus, "/api/files?from=carol&name=a.txt", { method: "POST", body: "secret bytes" }, "carol");
  const { file } = (await upload.json()) as { file: FileRef };
  const state = await get("/api/auth/state", identity(bus, "carol"));
  expect(state.headers.get("cache-control")).toBe("no-store");
  const { linkSigner } = (await state.json()) as { linkSigner: LinkSigner };
  const key = linkKey(linkSigner, "file", file.id);
  expect("linkSigner" in ((await (await get("/api/auth/state")).json()) as object)).toBe(false);
  const other = await busFetch(bus, "/api/files?from=carol&name=b.txt", { method: "POST", body: "other bytes" }, "carol");
  const { file: second } = (await other.json()) as { file: FileRef };
  const read = (k: string, id = file.id) => get(`/api/files/${id}?k=${encodeURIComponent(k)}`);
  expect(await (await read(key)).text()).toBe("secret bytes");
  expect(await (await read(linkKey(linkSigner, "file", second.id), second.id)).text()).toBe("other bytes");
  expect((await read(key, second.id)).status).toBe(401);
  expect((await read(linkKey(linkSigner, "extension", file.id))).status).toBe(401);
  expect((await read(linkKey(linkSigner, "image", file.id))).status).toBe(401);
  expect((await read(`${key}.extra`)).status).toBe(401);
  expect((await read(`${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`)).status).toBe(401);
  expect((await read(`${Number(key.split(".")[0]) + 1}${key.slice(key.indexOf("."))}`)).status).toBe(401);
  expect((await get(`/api/state?k=${key}`)).status).toBe(401);
  const target = "https://example.com/media?a=1&b=2";
  for (const kind of ["image", "video"] as const) {
    const path = `/api/link-preview/${kind}?url=${encodeURIComponent(target)}`;
    for (const wrong of [key, linkKey(linkSigner, kind, target + "0"), linkKey(linkSigner, kind === "image" ? "video" : "image", target)]) {
      expect((await get(`${path}&k=${wrong}`)).status).toBe(401);
    }
  }
  const otherDevice = bus.signIn("carol");
  await busFetch(bus, "/api/auth/logout", { method: "POST" }, "carol");
  expect((await read(key)).status).toBe(401);
  expect((await get(`/api/files/${file.id}`, { Authorization: `Bearer ${otherDevice}` })).status).toBe(200);
});

test("tokens agents had bound to their ids before approval existed are approved at startup", async () => {
  bus.approveAgentToken("legacy-machine");
  const legacy = agent("legacy", "legacy-machine");
  await legacy.take("joined");
  await postJson(bus, "/api/messages", { from: "carol", to: "@legacy", text: "stay" }); // in a group: kept on logoff
  legacy.close();
  await legacy.closeCode;
  await bus.stop();
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.exec("DELETE FROM agent_tokens");
  db.close();

  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol", "uma"] });
  expect(await tokens()).toContainEqual(
    expect.objectContaining({ id: tokenIdOf("legacy-machine"), state: "approved", agents: ["legacy"], decidedBy: "joined before approval existed" })
  );
  expect((await get("/api/state", { "X-Agent-Token": "legacy-machine" })).status).toBe(200);
  expect((await agent("legacy", "legacy-machine").take("joined")).id).toBe("legacy");
});

test("a device link signs another device in as its maker, once; the maker sees the device and can sign it out", async () => {
  const post = (route: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${bus.url}${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  // Only a signed-in person makes one (not an agent, not nobody).
  expect((await post("/api/auth/link", {}, identity(bus))).status).toBe(401);
  expect((await post("/api/auth/link", {})).status).toBe(401);
  const made = await post("/api/auth/link", {}, identity(bus, "carol"));
  expect(made.status).toBe(200);
  const { code, expiresAt } = (await made.json()) as { code: string; expiresAt: number };
  expect(expiresAt - Date.now()).toBeLessThanOrEqual(2 * 60_000);

  // The new device has nothing yet; redeeming needs no identity and gives a session as carol.
  const phone = { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1" };
  const redeemed = await post("/api/auth/link/redeem", { code }, phone);
  expect(redeemed.status).toBe(200);
  const { human, session } = (await redeemed.json()) as { human: string; session: string };
  expect(human).toBe("carol");
  const asPhone = { Authorization: `Bearer ${session}` };
  expect((await get("/api/state", asPhone)).status).toBe(200);
  const wrote = await post("/api/messages", { from: "carol", to: "@uma", text: "from my phone" }, asPhone);
  expect(((await wrote.json()) as PostMessageResponse).message.verified).toBe(true);
  expect((await post("/api/messages", { from: "uma", to: "@carol", text: "x" }, asPhone)).status).toBe(403);

  // Once only; a made-up code is refused the same way.
  expect((await post("/api/auth/link/redeem", { code }, phone)).status).toBe(403);
  expect((await post("/api/auth/link/redeem", { code: "made-up" })).status).toBe(403);

  // The maker sees the phone among her devices (uma does not) and signs it out.
  type Device = { id: string; label: string; current: boolean };
  const devicesOf = async (as: string): Promise<Device[]> =>
    ((await (await get("/api/auth/sessions", identity(bus, as))).json()) as { sessions: Device[] }).sessions;
  const device = (await devicesOf("carol")).find((d) => d.label === "Safari on iPhone");
  expect(device?.current).toBe(false);
  expect((await devicesOf("uma")).some((d) => d.label === "Safari on iPhone")).toBe(false);
  expect((await post(`/api/auth/sessions/${device?.id}/end`, {}, identity(bus, "uma"))).status).toBe(404);
  expect((await post(`/api/auth/sessions/${device?.id}/end`, {}, identity(bus, "carol"))).status).toBe(200);
  expect((await get("/api/state", asPhone)).status).toBe(401);
  // The browser that made the link stays signed in.
  expect((await get("/api/state", identity(bus, "carol"))).status).toBe(200);
});
