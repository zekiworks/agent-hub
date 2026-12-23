// Sign Up (Can #39536): someone new asks to join on the sign-in page and is nobody on the Hub until an administrator lets
// them in, on the website or with `agent-hub sign-up` on the Hub's host. A software authenticator makes the passkeys.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SignUpResponse, SignUpState, SignUpTicket } from "@agent-bus/protocol";
import { addPerson, createInvite } from "@agent-bus/server";
import { setRole } from "../packages/server/src/auth";
import { decideSignUp } from "../packages/server/src/sign-up";
import { SoftAuthenticator } from "./support/authenticator";
import { startHub, type TestHub } from "./support/hub";
import { startPushService, type PushService } from "./support/push";

const DAY = 86_400_000;
let hub: TestHub;
let clock: { now: number };
let service: PushService | undefined;
const folders = new Set<string>();

afterEach(async () => {
  await hub.stop();
  service?.stop();
  service = undefined;
  for (const dir of folders) rmSync(dir, { recursive: true, force: true });
  folders.clear();
});

/** A Hub whose administrator is carol; dave is an ordinary person. Sign up is on unless `on` is false. */
function start(options: Record<string, unknown> = {}, on = true): void {
  if (!options.dataDir) clock = { now: Date.now() };
  hub = startHub({ humans: ["carol", "dave"], auth: { rpId: "localhost", now: () => clock.now }, ...options });
  folders.add(String(options.dataDir ?? hub.dataDir));
  inDb((db) => setRole(db, "carol", "admin", true));
  if (on && !options.dataDir) writeFileSync(settingFile(), JSON.stringify({ on: true }));
}
const dataDir = (): string => [...folders].at(-1)!;
const settingFile = (): string => path.join(dataDir(), "sign-up.json");
function inDb<T>(work: (db: Database) => T): T {
  const db = new Database(path.join(dataDir(), "message-bus.sqlite"), { strict: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}
async function restart(options: Record<string, unknown> = {}): Promise<void> {
  await hub.stop();
  start({ dataDir: dataDir(), ...options });
}

async function call<T = Record<string, unknown>>(route: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${hub.url}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", Origin: origin(), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}
const origin = (): string => `http://localhost:${new URL(hub.url).port}`;
/** Behind Tailscale Serve, which gives each device's own address. */
const from = (address: string): Record<string, string> => ({ "X-Forwarded-For": address });
let addresses = 0;

interface Asked {
  status: number;
  error?: string;
  secret: string;
  device: SoftAuthenticator;
}
/** Someone new asks to join as `name`, from a network address of their own unless given one. */
async function ask(name: string, address = `100.64.0.${++addresses}`): Promise<Asked> {
  const device = new SoftAuthenticator(origin());
  const options = await call("/api/auth/signup/options", { name }, from(address));
  if (options.status !== 200) return { status: options.status, error: String(options.body.error), secret: "", device };
  const done = await call<{ waiting?: SignUpTicket; error?: string }>("/api/auth/signup/verify", { credential: device.create(options.body as never) }, from(address));
  return { status: done.status, error: done.body.error, secret: done.body.waiting?.secret ?? "", device };
}
const stateOf = async (secret: string): Promise<SignUpState> => (await call<SignUpState>("/api/auth/signup/state", { secret })).body;
async function signIn(device: SoftAuthenticator): Promise<{ status: number; body: { human?: string; session?: string; error?: string; waiting?: SignUpTicket } }> {
  const options = await call("/api/auth/login/options", {});
  return call("/api/auth/login/verify", { credential: device.get(options.body as never) });
}

const asCarol = async (route = "", body?: unknown) => call<SignUpResponse & { error?: string }>(`/api/sign-up${route}`, body, hub.as("carol"));
const waiting = async (): Promise<string[]> => (await asCarol()).body.waiting.map((r) => r.name);
async function decide(name: string, action: "allow" | "refuse"): Promise<{ status: number; body: { error?: string } }> {
  const request = (await asCarol()).body.waiting.find((r) => r.name === name)!;
  return asCarol(`/${request.id}/${action}`, {});
}
const people = async (): Promise<string[]> => ((await call("/api/state", undefined, hub.as("carol"))).body.humans as string[]).sort();
const cli = (...args: string[]): { code: number; out: string } => {
  const run = Bun.spawnSync([process.execPath, "run", path.join(import.meta.dir, "../packages/cli/src/bin.ts"), "sign-up", ...args, "--data-dir", dataDir()], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
};

test("whoever asks to join is nobody until an administrator lets them in; then their page gets one session, and their passkey signs them in", async () => {
  start();
  const leo = await ask("Leo");
  expect(leo.status).toBe(200);
  expect(leo.secret).toMatch(/^[\w-]{43}$/);
  expect(await stateOf(leo.secret)).toEqual({ state: "waiting", name: "leo", administrators: true });
  expect(await stateOf(`${leo.secret}x`)).toEqual({ state: "gone" });

  // Nobody: in no list, with no way in, and the secret opens nothing but its own state.
  expect(await people()).toEqual(["carol", "dave"]);
  expect((await call("/api/auth/state")).body.enrolled).toEqual([]);
  for (const route of ["/api/state", "/api/sign-up", "/api/auth/credentials"]) {
    expect((await call(route, undefined, { Authorization: `Bearer ${leo.secret}` })).status).toBe(401);
  }
  expect((await call("/api/messages", { from: "carol", to: "@leo", text: "hi" }, hub.as("carol"))).status).toBe(400);
  inDb((db) => {
    for (const table of ["auth_signups", "auth_humans", "auth_credentials"]) expect(db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE human = 'leo'`).get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM participants WHERE id = 'leo'").get()).toEqual({ n: 0 });
    // Only its hash is kept.
    expect(JSON.stringify(db.query("SELECT * FROM auth_signup_requests").all())).not.toContain(leo.secret);
  });

  expect((await asCarol()).body.waiting).toEqual([{ id: expect.any(String), name: "leo", label: "browser on device", requestedAt: clock.now }]);
  expect((await decide("leo", "allow")).status).toBe(200);
  expect(await people()).toEqual(["carol", "dave", "leo"]);
  const first = await stateOf(leo.secret);
  if (first.state !== "allowed") throw new Error(`leo is ${first.state}`);
  expect(first.human).toBe("leo");
  expect(await stateOf(leo.secret)).toEqual({ state: "gone" });
  expect((await call("/api/messages", { from: "leo", to: "@carol", text: "hello" }, { Authorization: `Bearer ${first.session}` })).status).toBe(200);
  expect((await signIn(leo.device)).body).toMatchObject({ human: "leo", session: expect.any(String) });
  inDb((db) => expect(db.query("SELECT COUNT(*) AS n FROM auth_roles WHERE human = 'leo'").get()).toEqual({ n: 0 }));
});

test("only administrators see who waits and decide: not another person, an agent's machine, or someone signed out; their pages alone hear of it", async () => {
  start();
  hub.approveAgent("machine-token");
  inDb((db) => {
    db.query("INSERT INTO participants (id, kind, settings_json, created_at, last_seen_at) VALUES ('helper', 'agent', '{}', 0, 0)").run();
    // Even one that acts for the administrator.
    db.query("INSERT INTO auth_delegates (agent, human, created_at) VALUES ('helper', 'carol', 0)").run();
  });
  const frames: Record<string, string[]> = { carol: [], dave: [] };
  const sockets = Object.keys(frames).map((who) => {
    const ws = new WebSocket(`${hub.url.replace(/^http/, "ws")}/ws/viewer`, { headers: hub.as(who) } as never);
    ws.addEventListener("message", (event) => frames[who]!.push(String(event.data)));
    return ws;
  });
  await Promise.all(sockets.map((ws) => new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }))));
  await ask("leo");
  const [request] = (await asCarol()).body.waiting;
  for (const [headers, status] of [[hub.as("dave"), 403], [{ "X-Agent-Token": "machine-token" }, 403], [{}, 401]] as const) {
    expect((await call("/api/sign-up", undefined, headers)).status).toBe(status);
    expect((await call("/api/sign-up", { on: false }, headers)).status).toBe(status);
    for (const action of ["allow", "refuse"]) expect((await call(`/api/sign-up/${request!.id}/${action}`, {}, headers)).status).toBe(status);
  }
  expect((await asCarol()).body).toMatchObject({ on: true, waiting: [{ name: "leo" }] });
  await Bun.sleep(100);
  expect(frames.carol!.filter((f) => f.includes("sign-ups"))).toEqual(['{"type":"sign-ups"}']);
  expect(frames.dave!.filter((f) => /sign-ups|leo/.test(f))).toEqual([]);
  for (const ws of sockets) ws.close();
});

test("a refused request is over: its page and its passkey are told so, no later yes counts, and the name can be asked for again", async () => {
  start();
  const leo = await ask("leo");
  const { id } = (await asCarol()).body.waiting[0]!;
  expect((await decide("leo", "refuse")).status).toBe(200);
  expect(await stateOf(leo.secret)).toEqual({ state: "refused", name: "leo" });
  expect(await signIn(leo.device)).toMatchObject({ status: 403, body: { error: "An administrator did not let you in as @leo. You can ask again with Sign up" } });
  expect((await asCarol(`/${id}/allow`, {})).status).toBe(404);
  expect(cli("allow", "leo")).toMatchObject({ code: 1 });
  expect(await people()).toEqual(["carol", "dave"]);

  const again = await ask("leo");
  expect(again.status).toBe(200);
  // The old card's yes does not reach the new request.
  expect((await asCarol(`/${id}/allow`, {})).status).toBe(404);
  expect((await decide("leo", "allow")).status).toBe(200);
  expect((await signIn(leo.device)).status).toBe(403);
  expect((await signIn(again.device)).body.human).toBe("leo");
});

test("of two administrators at once one decides: a second yes or a late no changes nothing", async () => {
  start();
  await ask("leo");
  const { id } = (await asCarol()).body.waiting[0]!;
  const answers = await Promise.all([asCarol(`/${id}/allow`, {}), asCarol(`/${id}/allow`, {}), asCarol(`/${id}/refuse`, {})]);
  expect(answers.map((a) => a.status).sort()).toEqual([200, 404, 404]);
  inDb((db) => {
    expect(() => decideSignUp(db, { name: "leo" }, true)).toThrow("not waiting");
    expect(db.query("SELECT COUNT(*) AS n FROM auth_credentials WHERE human = 'leo'").get()).toEqual({ n: 1 });
  });
});

test("the page closed: the passkey opens the same request again, and the old page's secret no longer counts", async () => {
  start();
  const leo = await ask("leo");
  const back = await signIn(leo.device);
  expect(back).toMatchObject({ status: 200, body: { waiting: { name: "leo" } } });
  expect(back.body.session).toBeUndefined();
  expect(await stateOf(leo.secret)).toEqual({ state: "gone" });
  const secret = back.body.waiting!.secret;
  expect(await stateOf(secret)).toMatchObject({ state: "waiting" });
  // Let in, and signed in with the passkey first: the waiting page's secret is worth no second session.
  await decide("leo", "allow");
  expect((await signIn(leo.device)).body.human).toBe("leo");
  expect(await stateOf(secret)).toEqual({ state: "gone" });
  // A waiting passkey does not confirm who a signed-in person is.
  const eve = await ask("eve");
  const options = await call("/api/auth/login/options", {});
  expect((await call("/api/auth/confirm", { credential: eve.device.get(options.body as never) }, hub.as("dave"))).status).toBe(403);
});

test("a waiting name is kept from other sign-ups, in the same words as a taken one; adding that name drops the request", async () => {
  start();
  const leo = await ask("leo");
  const taken = async (name: string) => (await call("/api/auth/signup/options", { name })).body.error;
  expect(await taken("leo")).toBe("@leo is taken on this Hub; pick another name");
  expect(await taken("dave")).toBe("@dave is taken on this Hub; pick another name");
  inDb((db) => addPerson(db, "leo"));
  expect(await waiting()).toEqual([]);
  expect(await stateOf(leo.secret)).toEqual({ state: "gone" });
  expect((await signIn(leo.device)).status).toBe(403);
});

/** `agent-hub invite NAME` for `name`: a link that makes a passkey and signs them in, or why there is none. */
async function inviteWorks(name: string): Promise<{ human: string } | { error: string }> {
  let invite: string;
  try {
    invite = inDb((db) => createInvite(db, name, clock.now));
  } catch (error) {
    return { error: (error as Error).message };
  }
  const options = await call("/api/auth/register/options", { invite });
  const done = await call("/api/auth/register/verify", { invite, credential: new SoftAuthenticator(origin()).create(options.body as never) });
  expect(done).toMatchObject({ status: 200, body: { session: expect.any(String) } });
  return { human: String(done.body.human) };
}

test("an invite is for a person: one who only waits gets none and waits on; let in, or added first, the link works", async () => {
  start();
  const mia = await ask("mia");
  const none = { error: "@mia is not a person on this Hub; add them first: agent-hub add-person mia" };
  expect(await inviteWorks("mia")).toEqual(none);
  expect(await stateOf(mia.secret)).toMatchObject({ state: "waiting", name: "mia" });
  inDb((db) => expect(db.query("SELECT COUNT(*) AS n FROM auth_invites").get()).toEqual({ n: 0 }));
  expect((await decide("mia", "allow")).status).toBe(200);
  expect(await inviteWorks("mia")).toEqual({ human: "mia" });
  // The other order: added, which drops the request; the link works, and the request can no longer be let in.
  const leo = await ask("leo");
  const { id } = (await asCarol()).body.waiting[0]!;
  inDb((db) => addPerson(db, "leo", clock.now));
  expect(await inviteWorks("leo")).toEqual({ human: "leo" });
  expect((await asCarol(`/${id}/allow`, {})).status).toBe(404);
  expect(await stateOf(leo.secret)).toEqual({ state: "gone" });
});

test("the waiting page's session does not count as a fresh sign-in: a change of the account asks for the passkey first", async () => {
  start();
  const leo = await ask("leo");
  await decide("leo", "allow");
  const first = await stateOf(leo.secret);
  if (first.state !== "allowed") throw new Error(`leo is ${first.state}`);
  const as = { Authorization: `Bearer ${first.session}` };
  expect(await call("/api/auth/link", {}, as)).toMatchObject({ status: 403, body: { confirm: { password: false, passkey: true } } });
  const options = await call("/api/auth/login/options", {});
  expect((await call("/api/auth/confirm", { credential: leo.device.get(options.body as never) }, as)).status).toBe(200);
  expect((await call("/api/auth/link", {}, as)).status).toBe(200);
});

test("a name an agent took meanwhile is not given twice: letting in fails and changes nothing, and the request can still be refused", async () => {
  start();
  const leo = await ask("leo");
  inDb((db) => db.query("INSERT INTO participants (id, kind, settings_json, created_at, last_seen_at) VALUES ('leo', 'agent', '{}', 0, 0)").run());
  const failed = await decide("leo", "allow");
  expect(failed).toMatchObject({ status: 409, body: { error: expect.stringContaining("@leo is taken on this Hub by now") } });
  expect(await stateOf(leo.secret)).toMatchObject({ state: "waiting" });
  inDb((db) => expect(db.query("SELECT COUNT(*) AS n FROM auth_credentials").get()).toEqual({ n: 0 }));
  expect((await decide("leo", "refuse")).status).toBe(200);
});

test("a passkey asks once: used again for another name it is refused, waiting or in", async () => {
  start();
  const leo = await ask("leo");
  const reuse = async () => {
    const options = await call("/api/auth/signup/options", { name: "leo2" });
    return (await call("/api/auth/signup/verify", { credential: leo.device.create(options.body as never) })).status;
  };
  expect(await reuse()).toBe(409);
  await decide("leo", "allow");
  await stateOf(leo.secret);
  expect(await reuse()).toBe(409);
  expect(await waiting()).toEqual([]);
});

test("at most 20 wait, 5 requests come from one network address, refused ones too, and each is forgotten after 7 days", async () => {
  start();
  for (let i = 0; i < 5; i++) expect((await ask(`flood${i}`, "100.64.9.9")).status).toBe(200);
  for (let i = 0; i < 5; i++) await decide(`flood${i}`, "refuse");
  expect(await ask("flood5", "100.64.9.9")).toMatchObject({ status: 429, error: expect.stringContaining("from your network") });
  for (let i = 0; i < 20; i++) expect((await ask(`p${i}`)).status).toBe(200);
  expect(await ask("p20")).toMatchObject({ status: 429, error: expect.stringContaining("Too many people are waiting") });
  // What a browser elsewhere writes in the header only counts as its proxy's; the last address is the one that counts.
  expect((await ask("flood6", "1.2.3.4, 100.64.9.9")).status).toBe(429);

  const { id } = (await asCarol()).body.waiting[0]!;
  const late = await ask("p0");
  expect(late.status).toBe(409);
  clock.now += 7 * DAY;
  expect(await waiting()).toEqual([]);
  expect((await asCarol(`/${id}/allow`, {})).status).toBe(404);
  const again = await ask("p0", "100.64.9.9");
  expect(again.status).toBe(200);
  // Forgotten, not only hidden.
  inDb((db) => expect(db.query("SELECT COUNT(*) AS n FROM auth_signup_requests").get()).toEqual({ n: 1 }));
});

test("5 requests from one network address in 7 days count whatever came of them: joined and signed in, or added on the host", async () => {
  start();
  const NET = "100.64.9.9";
  for (let i = 0; i < 5; i++) {
    const asked = await ask(`joins${i}`, NET);
    expect(asked.status).toBe(200);
    if (i === 4) inDb((db) => addPerson(db, `joins${i}`, clock.now));
    else {
      await decide(`joins${i}`, "allow");
      // Its first sign-in forgets the request: from the page that waited, or with the passkey.
      if (i % 2) expect((await signIn(asked.device)).status).toBe(200);
      else expect(await stateOf(asked.secret)).toMatchObject({ state: "allowed" });
    }
  }
  inDb((db) => expect(db.query("SELECT COUNT(*) AS n FROM auth_signup_requests").get()).toEqual({ n: 0 }));
  expect((await ask("sixth", NET)).status).toBe(429);
  clock.now += 7 * DAY - 1;
  expect((await ask("sixth", NET)).status).toBe(429);
  clock.now += 1;
  expect((await ask("sixth", NET)).status).toBe(200);
  inDb((db) => expect(db.query("SELECT source FROM auth_signup_sources").all()).toEqual([{ source: NET }]));
});

test("one address counts as one however the proxy writes it, and requests whose proxy gives no address count together", async () => {
  start();
  const alike = async (name: string, addresses: string[]): Promise<number[]> => {
    const got: number[] = [];
    for (const [i, address] of addresses.entries()) got.push((await ask(`${name}${i}`, address)).status);
    return got;
  };
  expect(await alike("four", ["10.0.0.7", "::ffff:10.0.0.7", "::FFFF:a00:7", "9.9.9.9, 0:0:0:0:0:ffff:0a00:0007", "0::ffff:10.0.0.7", "10.0.0.7"])).toEqual([200, 200, 200, 200, 200, 429]);
  expect(await alike("six", ["fd7a::1", "FD7A::1", "fd7a:0:0:0:0:0:0:1", "fd7a::0001", "fd7a::1", "fd7a:0::1"])).toEqual([200, 200, 200, 200, 200, 429]);
  expect(await alike("none", ["unknown", "10.0.0.8:1234", "", "10.0.0.7, _hidden", "[fd7a::1]:80", "nonsense"])).toEqual([200, 200, 200, 200, 200, 429]);
});

test("the setting: off until someone turns it on, kept after a restart, and a file that cannot be read is off until it is set again", async () => {
  start({}, false);
  const offered = async (): Promise<unknown> => (await call("/api/auth/state")).body.signUp;
  expect(await offered()).toBe(false);
  expect((await ask("leo")).status).toBe(404);
  expect((await asCarol("", { on: "yes" })).status).toBe(400);
  expect((await asCarol("", { on: true })).body).toEqual({ on: true, waiting: [] });
  const leo = await ask("leo");
  await restart();
  expect(await offered()).toBe(true);
  // Turned off: no new requests, and who waits can still be let in.
  await asCarol("", { on: false });
  expect((await ask("mia")).status).toBe(404);
  expect((await decide("leo", "allow")).status).toBe(200);
  expect(await stateOf(leo.secret)).toMatchObject({ state: "allowed" });

  for (const bad of ["{ cut sho", "null", "[]", "{}", '{"on":"yes"}']) {
    writeFileSync(settingFile(), bad);
    expect(await offered()).toBe(false);
    expect((await asCarol()).body).toMatchObject({ on: false, error: expect.stringContaining("cannot be read") });
  }
  expect((await asCarol("", { on: true })).body).toEqual({ on: true, waiting: [] });
});

test("serve --sign-up keeps it on whatever the setting says, also for agent-hub sign-up; a start without it goes by the setting again", async () => {
  start({ signUp: true }, false);
  expect((await asCarol()).body).toEqual({ on: true, startOption: true, waiting: [] });
  expect((await asCarol("", { on: false })).status).toBe(409);
  expect(cli("off").out).toContain("started with --sign-up, which keeps it on");
  expect((await ask("leo")).status).toBe(200);
  await restart();
  expect((await asCarol()).body.on).toBe(false);
  expect(cli().out).toContain("Sign up is off");
});

test("agent-hub sign-up on the Hub's host: on, off, who waits, allow and refuse; the running Hub and the open pages follow within two seconds", async () => {
  start({}, false);
  expect(existsSync(settingFile())).toBe(false);
  expect(cli()).toMatchObject({ code: 0, out: expect.stringMatching(/Sign up is off[\s\S]*Nobody is waiting/) });
  expect(cli("on")).toMatchObject({ code: 0, out: expect.stringContaining("Sign up is on") });
  expect((await call("/api/auth/state")).body.signUp).toBe(true);
  const [leo, eve] = [await ask("leo"), await ask("eve")];
  expect(cli().out).toMatch(/waiting {2}leo {2}browser on device {2}\d{4}-\d\d-\d\d \d\d:\d\d\n/);

  const ws = new WebSocket(`${hub.url.replace(/^http/, "ws")}/ws/viewer`, { headers: hub.as("carol") } as never);
  const told: string[] = [];
  ws.addEventListener("message", (event) => told.push(String(event.data)));
  await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
  expect(cli("allow", "@Leo")).toMatchObject({ code: 0, out: expect.stringContaining("@leo (browser on device) is a person on this Hub now") });
  // At once for the page that waits: it opens as a person the Hub lists already.
  expect(await stateOf(leo.secret)).toMatchObject({ state: "allowed", human: "leo" });
  expect(await people()).toContain("leo");
  expect(cli("refuse", "eve")).toMatchObject({ code: 0 });
  expect(await stateOf(eve.secret)).toEqual({ state: "refused", name: "eve" });
  for (let i = 0; i < 30 && !told.includes('{"type":"sign-ups"}'); i++) await Bun.sleep(100);
  expect(told).toContain('{"type":"sign-ups"}');
  ws.close();

  expect(cli("allow", "nobody")).toMatchObject({ code: 1, out: expect.stringContaining("@nobody is not waiting to join") });
  expect(cli("allow").code).toBe(1);
  expect(cli("maybe").code).toBe(1);
  expect(cli("off").code).toBe(0);
  expect(JSON.parse(readFileSync(settingFile(), "utf8"))).toEqual({ on: false });
  expect((await call("/api/auth/state")).body.signUp).toBe(false);
});

test("the administrator's devices are notified of the first request at once and of a burst after it once, and nobody else's are", async () => {
  service = startPushService();
  start({ pushAnyEndpoint: true, signUpPushMs: 600 });
  for (const who of ["carol", "dave"]) await service.subscribe(hub, who);
  await ask("leo");
  for (let i = 0; i < 6; i++) await ask(`more${i}`);
  await Bun.sleep(200);
  expect(service.received("carol")).toEqual([
    { title: "leo wants to join your Agent Hub", body: "browser on device. Tap to let them in or refuse.", url: "/?sign-up", tag: expect.stringMatching(/^sign-up-/) },
  ]);
  await Bun.sleep(800);
  expect(service.received("carol").map((p) => p.title)).toEqual(["leo wants to join your Agent Hub", "7 people want to join your Agent Hub"]);
  await Bun.sleep(800);
  expect(service.received("carol")).toHaveLength(2);
  expect(service.received("dave")).toEqual([]);
});

test("a Hub without an administrator says so to who waits, so that the page can name the command", async () => {
  start();
  inDb((db) => setRole(db, "carol", "admin", false));
  expect(await stateOf((await ask("leo")).secret)).toEqual({ state: "waiting", name: "leo", administrators: false });
});
