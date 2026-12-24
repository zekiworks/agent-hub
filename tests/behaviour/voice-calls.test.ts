// Voice calls between the Hub's people (Can #40083), seen from their pages: who is asked, who hears whom, how calls are
// put together, and that nobody gets into a call its people did not agree to. Everyone's voice is a tone of their own.
import { afterEach, expect, test } from "bun:test";
import { createECDH } from "node:crypto";
import type { CallState } from "@agent-bus/protocol";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";
import { loudness } from "../support/tone";

const RATE = 16_000;
const TONES: Record<string, number> = { can: 500, umit: 900, zarife: 1300, cem: 1700 };
const PEOPLE = ["can", "umit", "zarife", "cem", "eda", "fatma", "gul", "hale", "ilk"];

let hub: TestHub;
const phones: Phone[] = [];
afterEach(async () => {
  for (const phone of phones.splice(0)) phone.away();
  await hub.stop();
});

type Answer = { status: number; ticket?: string; error?: string; merge?: string };

/** One open page of `person`. */
class Phone {
  state: CallState = { rings: [] };
  notices: string[] = [];
  /** Every "call" frame as it came. */
  frames = "";
  /** The page says at once that it has shown whoever comes in; off, only when `show()` is called. */
  prompt = true;
  heard: number[] = [];
  closed?: number;
  private readonly page: WebSocket;
  private channel?: WebSocket;
  private talking?: ReturnType<typeof setInterval>;
  constructor(
    readonly person: string,
    readonly device = `${person}-${phones.length}`,
  ) {
    phones.push(this);
    this.page = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
    this.page.onopen = () => this.page.send(JSON.stringify({ type: "auth", session: hub.session(person) }));
    this.page.onmessage = (event) => {
      const frame = JSON.parse(String(event.data));
      if (frame.type !== "call") return;
      this.frames += event.data;
      this.state = frame.state;
      if (frame.notice) this.notices.push(frame.notice);
      if (this.prompt) this.show();
    };
  }
  inFront(): void {
    this.page.send(JSON.stringify({ type: "visible", visible: true }));
  }
  async ask(action: string, body: Record<string, unknown>): Promise<Answer> {
    const res = await fetch(`${hub.url}/api/calls/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...hub.as(this.person) },
      body: JSON.stringify({ device: this.device, ...body }),
    });
    return { status: res.status, ...((await res.json()) as object) };
  }
  /** 📞: and, as the page does, its sound with the ticket it gets. */
  async call(to: string, merge?: unknown): Promise<Answer> {
    const answer = await this.ask("ring", { to, merge });
    if (answer.ticket) this.connect(answer.ticket);
    return answer;
  }
  async join(change: Record<string, unknown> = {}): Promise<Answer> {
    const ring = this.state.rings[0]!;
    const answer = await this.ask("answer", { ring: ring.id, accept: true, others: ring.others, ...change });
    if (answer.ticket) this.connect(answer.ticket);
    return answer;
  }
  hangUp(): Promise<Answer> {
    return this.ask("leave", { call: this.state.call!.id, turn: this.state.call!.turn });
  }
  connect(ticket: string, session = hub.session(this.person)): void {
    clearInterval(this.talking);
    this.closed = undefined;
    const ws = new WebSocket(`${hub.url.replace("http", "ws")}/ws/call`);
    ws.binaryType = "arraybuffer";
    this.channel = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "auth", session, ticket }));
      if (this.prompt) this.show();
      let at = 0;
      const speak = () => {
        const frame = Int16Array.from({ length: 320 }, () => 6000 * Math.sin((2 * Math.PI * (TONES[this.person] ?? 300) * at++) / RATE));
        if (ws.readyState === WebSocket.OPEN) ws.send(frame);
      };
      this.talking = setInterval(speak, 20);
    };
    ws.onmessage = (event) => {
      for (const v of new Int16Array(event.data as ArrayBuffer)) this.heard.push(v / 32768);
    };
    ws.onclose = (event) => {
      if (this.channel === ws) this.closed = event.code;
      clearInterval(this.talking);
    };
  }
  send(frame: unknown): void {
    if (this.channel?.readyState === WebSocket.OPEN) this.channel.send(JSON.stringify(frame));
  }
  show(): void {
    this.send({ type: "shown", entries: (this.state.call?.people ?? []).map((p) => p.entry) });
  }
  drop(): void {
    clearInterval(this.talking);
    this.channel?.close();
  }
  away(): void {
    this.drop();
    this.page.close();
  }
  /** Whose voices came in the last half second, waited for afresh. */
  async hears(): Promise<string[]> {
    this.heard = [];
    await until(() => this.heard.length > RATE, "sound");
    const last = this.heard.slice(-RATE / 2);
    return Object.keys(TONES).filter((id) => loudness(last, TONES[id]!, RATE) > 0.05);
  }
  get people(): string[] {
    return (this.state.call?.people ?? []).map((p) => p.id).sort();
  }
}

async function until(ok: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** Opens a page for each of `ids`, on a Hub of their own. */
function open(ids: string[], options: Record<string, unknown> = {}): Phone[] {
  hub = startHub({ humans: PEOPLE, ...options });
  return ids.map((id) => new Phone(id));
}
/** The missed calls in Can's DM with `person`, as `person` reads it. */
async function missed(person: string): Promise<string[]> {
  const get = async (route: string): Promise<any> => (await fetch(`${hub.url}${route}`, { headers: hub.as(person) })).json();
  const dm = (await get("/api/state")).conversations.find((c: { kind: string; members: string[] }) => c.kind === "dm" && c.members.includes("can"));
  return dm ? (await get(`/api/conversations/${dm.id}/messages`)).messages.map((m: { text: string }) => m.text) : [];
}
/** `a` calls `b`, who joins. */
async function talk(a: Phone, b: Phone): Promise<void> {
  expect((await a.call(b.person)).status).toBe(200);
  await until(() => b.state.rings.length === 1, `${b.person}'s prompt`);
  expect((await b.join()).status).toBe(200);
  await until(() => a.people.includes(b.person) && b.people.includes(a.person), "the call");
}

test("a call rings, starts when it is accepted, carries each voice to the other only, and ends for both", async () => {
  const [can, umit] = open(["can", "umit"]) as [Phone, Phone];
  await can.call("umit");
  await until(() => umit.state.rings.length === 1, "the prompt");
  expect(umit.state.rings[0]).toMatchObject({ from: "can" });
  expect(can.state.call?.ringing).toEqual(["umit"]);
  // What Can says before she joins is for nobody.
  await Bun.sleep(300);
  expect(can.heard.length + umit.heard.length).toBe(0);

  await umit.join();
  expect(await umit.hears()).toEqual(["can"]);
  expect(await can.hears()).toEqual(["umit"]);
  expect(umit.state.rings).toEqual([]);

  await can.hangUp();
  await until(() => umit.closed !== undefined && umit.state.call === undefined, "the end");
  expect(umit.notices.at(-1)).toBe("@can left. The call ended.");
}, 20_000);

test("a third person joins and hears both; when one leaves, the others go on", async () => {
  const [can, umit, zarife] = open(["can", "umit", "zarife"]) as [Phone, Phone, Phone];
  await talk(can, umit);
  await can.call("zarife");
  await until(() => zarife.state.rings.length === 1, "her prompt");
  // That others are there, not who.
  expect(zarife.state.rings[0]!.others).toBe(true);
  expect(zarife.frames).not.toContain("umit");
  await zarife.join();
  expect(await zarife.hears()).toEqual(["can", "umit"]);
  expect(await umit.hears()).toEqual(["can", "zarife"]);
  await can.hangUp();
  expect(await umit.hears()).toEqual(["zarife"]);
  expect(umit.people).toEqual(["umit", "zarife"]);
}, 20_000);

test("someone declining or not answering ends a call nobody else is in", async () => {
  const [can, umit] = open(["can", "umit"], { calls: { ringMs: 400 } }) as [Phone, Phone];
  await can.call("umit");
  await until(() => umit.state.rings.length === 1, "the prompt");
  await umit.ask("answer", { ring: umit.state.rings[0]!.id, accept: false });
  await until(() => can.closed !== undefined, "the end");
  expect(can.notices).toEqual(["@umit can't talk now."]);
  await can.call("umit");
  await until(() => can.notices.length === 2, "the end of ringing");
  expect(can.notices[1]).toBe("@umit did not answer.");
  expect([can.state.call, umit.state.rings.length]).toEqual([undefined, 0]);
  // One line in their DM, for the call nobody answered: "Not now" is an answer.
  expect(await missed("umit")).toEqual(["call> 📞 @umit missed a call from @can"]);
}, 20_000);

test("two calls are put together only when both sides agree, and neither is told who is in the other before", async () => {
  const [can, umit, zarife, cem, eda] = open(["can", "umit", "zarife", "cem", "eda"]) as [Phone, Phone, Phone, Phone, Phone];
  await talk(can, umit);
  await talk(zarife, cem);
  // Can is told that she is in a call, not with whom, and nothing rings until he agrees.
  const offered = await can.call("zarife");
  expect(offered.status).toBe(409);
  expect(JSON.stringify(offered)).not.toContain("cem");
  expect(zarife.state.rings).toEqual([]);
  expect((await can.call("zarife", "a guess")).status).toBe(409);

  expect((await can.call("zarife", offered.merge)).status).toBe(200);
  await until(() => zarife.state.rings.length === 1, "her prompt");
  expect(zarife.state.rings[0]).toMatchObject({ from: "can", merging: true, others: true });
  expect(zarife.frames).not.toContain("umit");
  // Eda comes into Can's call: neither Can nor Zarife agreed to a call with her.
  const before = zarife.state.rings[0]!;
  await umit.call("eda");
  await until(() => eda.state.rings.length === 1, "Eda's prompt");
  await eda.join();
  await until(() => zarife.state.rings.length === 0, "the withdrawal");
  expect(can.notices.at(-1)).toContain("press 📞 again");
  expect((await zarife.ask("answer", { ring: before.id, accept: true, others: true })).status).toBe(410);
  await eda.hangUp();
  await until(() => can.people.length === 2, "Eda gone");

  // The old offer was for the calls as they were.
  const again = await can.call("zarife", offered.merge);
  expect(again.status).toBe(409);
  await can.call("zarife", again.merge);
  await until(() => zarife.state.rings.length === 1, "her prompt again");
  expect((await zarife.join()).ticket).toBeUndefined();
  for (const phone of [can, umit, zarife, cem]) {
    expect(await phone.hears()).toEqual(["can", "umit", "zarife", "cem"].filter((id) => id !== phone.person));
  }
  expect(cem.notices.at(-1)).toBe("@can, @umit joined.");
}, 20_000);

test("putting calls together keeps the running time and takes back every invitation to the smaller calls", async () => {
  const [can, umit, zarife, cem, eda] = open(["can", "umit", "zarife", "cem", "eda"]) as [Phone, Phone, Phone, Phone, Phone];
  await talk(zarife, cem);
  const began = zarife.state.call!.since!;
  await talk(can, umit);
  await umit.call("eda");
  await until(() => eda.state.rings.length === 1, "Eda's prompt");
  const invited = eda.state.rings[0]!;
  await can.call("zarife", (await can.call("zarife")).merge);
  await until(() => zarife.state.rings.length === 1, "her prompt");
  expect((await zarife.join()).status).toBe(200);
  await until(() => can.people.length === 4, "the call");
  expect(can.state.call!.since).toBe(began);
  // Eda was asked to join two people, not four.
  await until(() => eda.state.rings.length === 0, "the withdrawal");
  expect((await eda.ask("answer", { ring: invited.id, accept: true, others: true })).status).toBe(410);
  expect(can.state.call!.ringing).toEqual([]);
  expect(umit.notices.at(-1)).toContain("press 📞 again");
}, 20_000);

test("asking to join a call that ends before the answer leads nowhere", async () => {
  const [can, umit, zarife] = open(["can", "umit", "zarife"]) as [Phone, Phone, Phone];
  await can.call("umit");
  await until(() => umit.state.rings.length === 1, "Umit's prompt");
  await zarife.call("can", (await zarife.call("can")).merge);
  await until(() => can.state.rings.length === 1, "Can's prompt");
  const ring = can.state.rings[0]!;
  await umit.ask("answer", { ring: umit.state.rings[0]!.id, accept: false });
  await until(() => can.state.rings.length === 0, "the withdrawal");
  expect((await can.ask("answer", { ring: ring.id, accept: true, others: ring.others })).status).toBe(410);
  expect([can.state.call, zarife.state.call]).toEqual([undefined, undefined]);
}, 20_000);

test("being told that two people are in a call does not tell that it is the same one", async () => {
  const [can, zarife, cem] = open(["can", "zarife", "cem"]) as [Phone, Phone, Phone];
  await talk(zarife, cem);
  const [first, second] = [await can.call("zarife"), await can.call("cem")];
  expect(first.merge).not.toBe(second.merge);
  // Nor is one an agreement to ask the other.
  expect((await can.call("cem", first.merge)).status).toBe(409);
}, 20_000);

test("a channel that never signs in is closed", async () => {
  open([], { calls: { signInMs: 200 } });
  const ws = new WebSocket(`${hub.url.replace("http", "ws")}/ws/call`);
  const code = await new Promise<number>((resolve) => (ws.onclose = (event) => resolve(event.code)));
  expect(code).toBe(4401);
}, 20_000);

test("whoever comes in hears a person only once that person's page has shown them, and nothing said before", async () => {
  const [can, umit, zarife] = open(["can", "umit", "zarife"]) as [Phone, Phone, Phone];
  await talk(can, umit);
  expect(await umit.hears()).toEqual(["can"]);
  can.prompt = umit.prompt = false;
  await can.call("zarife");
  await until(() => zarife.state.rings.length === 1, "her prompt");
  await zarife.join();
  // The two go on hearing each other; she hears neither, and they hear her, as her page has shown them.
  expect(await umit.hears()).toEqual(["can", "zarife"]);
  expect(await zarife.hears()).toEqual([]);
  can.show();
  expect(await zarife.hears()).toEqual(["can"]);
  umit.show();
  expect(await zarife.hears()).toEqual(["can", "umit"]);
  // Out and in again is a new coming in.
  umit.prompt = true;
  await zarife.hangUp();
  await until(() => can.people.length === 2, "Zarife gone");
  await umit.call("zarife");
  await until(() => zarife.state.rings.length === 1, "her prompt again");
  await zarife.join();
  expect(await zarife.hears()).toEqual(["umit"]);
}, 20_000);

test("an invitation from someone alone does not admit to a call others came into meanwhile", async () => {
  const [can, umit, zarife] = open(["can", "umit", "zarife"]) as [Phone, Phone, Phone];
  await can.call("zarife");
  await until(() => zarife.state.rings.length === 1, "her prompt");
  await talk(can, umit);
  expect((await zarife.join({ others: undefined })).status).toBe(409);
  expect(can.people).toEqual(["can", "umit"]);
  // The prompt follows, and what it says now is what she joins.
  await until(() => zarife.state.rings[0]?.others === true, "the new prompt");
  expect((await zarife.join()).status).toBe(200);
}, 20_000);

test("two devices answering at once leave one with the call; moving it silences the other", async () => {
  const [can, desk] = open(["can", "umit"]) as [Phone, Phone];
  const mobile = new Phone("umit");
  await can.call("umit");
  await until(() => desk.state.rings.length === 1 && mobile.state.rings.length === 1, "both prompts");
  const answers = await Promise.all([desk.join(), mobile.join()]);
  expect(answers.map((a) => a.status).sort()).toEqual([200, 410]);
  expect(answers.filter((a) => a.ticket).length).toBe(1);
  const [has, not] = answers[0]!.ticket ? [desk, mobile] : [mobile, desk];
  expect(await has!.hears()).toEqual(["can"]);

  const old = { call: has!.state.call!.id, turn: has!.state.call!.turn };
  const moved = await not!.ask("take", { call: old.call });
  not!.connect(moved.ticket!);
  await until(() => has!.closed === 4001, "the old channel's end");
  expect(await not!.hears()).toEqual(["can"]);
  // The page that lost it can neither come back with its ticket nor hang up.
  has!.connect(answers.find((a) => a.ticket)!.ticket!);
  await until(() => has!.closed === 4401, "the refusal");
  expect((await has!.ask("leave", old)).status).toBe(409);
  expect(can.people).toEqual(["can", "umit"]);
}, 20_000);

test("a call takes eight people, those it rings included, and refuses a ninth without calling them", async () => {
  const [can, last] = open(["can", "ilk"]) as [Phone, Phone];
  for (const id of PEOPLE.slice(1, 8)) expect((await can.call(id)).status).toBe(200);
  const refused = await can.call("ilk");
  expect(refused.status).toBe(409);
  expect(refused.error).toContain("at most 8 people");
  await Bun.sleep(100);
  expect(last.state.rings).toEqual([]);
}, 20_000);

test("someone who called another person meanwhile is not pulled into the first call", async () => {
  const [can, umit, zarife] = open(["can", "umit", "zarife"]) as [Phone, Phone, Phone];
  await can.call("umit");
  await until(() => umit.state.rings.length === 1, "her prompt");
  const ring = umit.state.rings[0]!;
  await umit.call("zarife");
  await until(() => can.closed !== undefined, "the end of Can's call");
  expect(can.notices.at(-1)).toBe("@umit is in another call now.");
  expect((await umit.ask("answer", { ring: ring.id, accept: true })).status).toBe(410);
  await until(() => zarife.state.rings.length === 1, "Zarife's prompt");
}, 20_000);

test("a muted voice is not heard, a page that comes back is in the call still, and one that does not is out", async () => {
  const [can, umit] = open(["can", "umit"], { calls: { lostMs: 700 } }) as [Phone, Phone];
  const ticket = (await can.call("umit")).ticket!;
  await until(() => umit.state.rings.length === 1, "her prompt");
  await umit.join();
  expect(await umit.hears()).toEqual(["can"]);
  can.send({ type: "muted", muted: true });
  await until(() => umit.state.call?.people.some((p) => p.id === "can" && p.muted) === true, "his mark");
  await Bun.sleep(200);
  expect(await umit.hears()).toEqual([]);
  can.send({ type: "muted", muted: false });
  expect(await umit.hears()).toEqual(["can"]);
  can.drop();
  await Bun.sleep(300);
  can.connect(ticket);
  expect(await umit.hears()).toEqual(["can"]);
  can.drop();
  await until(() => umit.closed !== undefined, "the end");
  expect(umit.notices.at(-1)).toBe("@can's connection was lost. The call ended.");
}, 20_000);

test("only the person a ticket is for gets in, agents cannot call, and signing out ends the call", async () => {
  const [can, umit, cem] = open(["can", "umit", "cem"]) as [Phone, Phone, Phone];
  const agent = await connectAgent(hub, "helper");
  const ticket = (await can.call("umit")).ticket!;
  cem.connect(ticket);
  await until(() => cem.closed === 4401, "Cem's refusal");
  await until(() => umit.state.rings.length === 1, "her prompt");
  expect((await cem.ask("answer", { ring: umit.state.rings[0]!.id, accept: true })).status).toBe(410);
  expect((await can.call(agent.id)).status).toBe(404);
  const res = await fetch(`${hub.url}/api/calls/ring`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: "can", device: "x" }) });
  expect(res.status).toBe(401);
  agent.connection.close();

  await umit.join();
  expect(await umit.hears()).toEqual(["can"]);
  expect(await missed("umit")).toEqual([]);
  await fetch(`${hub.url}/api/auth/logout`, { method: "POST", headers: hub.as("can") });
  await until(() => umit.closed !== undefined, "the end");
  expect(umit.state.call).toBeUndefined();
}, 20_000);

test("a person's devices get a notification while it rings, also with a page in front; one who keeps the caller quiet does not", async () => {
  const pushes: string[] = [];
  const service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      pushes.push(`${new URL(req.url).pathname} ${req.headers.get("ttl")}`);
      return new Response(null, { status: 201 });
    },
  });
  const [can, umit] = open(["can", "umit"], { pushAnyEndpoint: true }) as [Phone, Phone];
  try {
    for (const id of ["umit", "zarife"]) {
      const keys = createECDH("prime256v1");
      const subscription = { endpoint: `http://127.0.0.1:${service.port}/${id}`, keys: { p256dh: keys.generateKeys().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") } };
      await post(hub, "/api/push/subscribe", id, { subscription });
    }
    await post(hub, "/api/settings", "zarife", { from: "zarife", key: "notifyFrom", value: { sender: "can", level: "quiet" } });
    umit.inFront();
    await Bun.sleep(100);
    await can.call("umit");
    await can.call("zarife");
    await until(() => pushes.length > 0, "the notification");
    await Bun.sleep(200);
    // Gone from the push service once it no longer rings.
    expect(pushes).toEqual(["/umit 30"]);
  } finally {
    service.stop(true);
  }
}, 20_000);
