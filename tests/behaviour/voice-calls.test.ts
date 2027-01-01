// Voice calls between the Hub's people (Can #40083), seen from their pages: who is asked, who hears whom, how calls are
// put together, and that nobody gets into a call its people did not agree to. Everyone's voice is a tone of their own.
import { afterEach, expect, spyOn, test } from "bun:test";
import { createECDH } from "node:crypto";
import { agentVoice, type CallState } from "@agent-bus/protocol";
import type { BusConnection } from "../../packages/client/src/connection";
import { pitchOf } from "../../packages/server/src/speech";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";
import { loudness, toneWav } from "../support/tone";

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
  /** Who was said to be talking, by entry, each time that changed. */
  talks: number[][] = [];
  closed?: number;
  private readonly page: WebSocket;
  private channel?: WebSocket;
  private talking?: ReturnType<typeof setInterval>;
  private silentUntil = 0;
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
  /** 📞 in a room. */
  async callRoom(room: string, call?: string, pick: { ring?: string[]; listen?: (string | undefined)[]; listening?: string[] } = {}): Promise<Answer> {
    const answer = await this.ask("room", { room, call, listening: this.state.rooms?.find((r) => r.id === room)?.listening, ...pick });
    if (answer.ticket) this.connect(answer.ticket);
    return answer;
  }
  /** 📞: and, as the page does, its sound with the ticket it gets. */
  async call(to: string, merge?: unknown): Promise<Answer> {
    const answer = await this.ask("ring", { to, merge });
    if (answer.ticket) this.connect(answer.ticket);
    return answer;
  }
  async join(change: Record<string, unknown> = {}): Promise<Answer> {
    const ring = this.state.rings[0]!;
    const answer = await this.ask("answer", { ring: ring.id, accept: true, others: ring.others, listening: ring.listening, ...change });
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
        if (ws.readyState === WebSocket.OPEN && Date.now() >= this.silentUntil) ws.send(frame);
      };
      this.talking = setInterval(speak, 20);
    };
    ws.onmessage = (event) => {
      if (typeof event.data === "string") return void this.talks.push(JSON.parse(event.data).entries);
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
  sound(frame: Int16Array<ArrayBuffer>): void {
    this.channel?.send(frame);
  }
  show(): void {
    this.send({ type: "shown", entries: (this.state.call?.people ?? []).map((p) => p.entry) });
  }
  /** Nothing comes from this page for `ms`, as on a bad connection. */
  pause(ms: number): void {
    this.silentUntil = Date.now() + ms;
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

test("everyone in a call is told who is talking, when it changes, of those they hear; nobody outside it is", async () => {
  const [can, umit, zarife] = open(["can", "umit", "zarife"]) as [Phone, Phone, Phone];
  const outside: string[] = [];
  const page = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
  page.onopen = () => page.send(JSON.stringify({ type: "auth", session: hub.session("cem") }));
  page.onmessage = (event) => outside.push(String(event.data));
  // A channel of his own, without a ticket of this call.
  const channel = new WebSocket(`${hub.url.replace("http", "ws")}/ws/call`);
  channel.onopen = () => channel.send(JSON.stringify({ type: "auth", session: hub.session("cem"), ticket: "a guess" }));
  channel.onmessage = (event) => outside.push(String(event.data));
  await talk(can, umit);
  const entry = (who: Phone) => can.state.call!.people.find((p) => p.id === who.person)!.entry;
  const says = (who: Phone) => [...(who.talks.at(-1) ?? [])].sort((a, b) => a - b);
  const both = [entry(can), entry(umit)];
  for (const who of [can, umit]) await until(() => String(says(who)) === String(both), `both talking, as ${who.person} is told`);
  umit.send({ type: "muted", muted: true });
  await until(() => String(says(can)) === String([entry(can)]), "her silence");
  can.pause(60_000);
  for (const who of [can, umit]) await until(() => who.talks.length > 0 && says(who).length === 0, "his");
  // Told only when it changes.
  const told = can.talks.length;
  await Bun.sleep(700);
  expect([can.talks.length, told < 8]).toEqual([told, true]);

  // Someone new, whom his page has not shown yet, does not learn that he talks, as she does not hear him.
  can.prompt = false;
  await umit.call("zarife");
  await until(() => zarife.state.rings.length === 1, "her prompt");
  await zarife.join();
  await until(() => can.people.includes("zarife"), "her coming in");
  can.pause(0);
  await until(() => says(umit).includes(entry(can)), "his voice");
  await Bun.sleep(400);
  expect(zarife.talks.flat()).not.toContain(entry(can));
  can.show();
  await until(() => says(zarife).includes(entry(can)), "his voice at hers");
  expect(outside.filter((frame) => frame.includes('"talking"'))).toEqual([]);
  page.close();
}, 20_000);

test("someone who comes in just after a person stopped is not told that they talk: they hear only silence (Codex #44067)", async () => {
  const [can, umit, zarife] = open(["can", "umit", "zarife"]) as [Phone, Phone, Phone];
  await talk(can, umit);
  const entry = can.state.call!.people.find((p) => p.id === "can")!.entry;
  can.prompt = false;
  await umit.call("zarife");
  await until(() => zarife.state.rings.length === 1, "her prompt");
  await zarife.join();
  await until(() => can.people.includes("zarife"), "her coming in");
  await until(() => umit.talks.at(-1)?.includes(entry) === true, "his voice");
  // His last sound, a little silence, then his page shows her: while Umit is still told that he talks.
  can.pause(60_000);
  const silence = setInterval(() => can.sound(new Int16Array(320)), 20);
  await Bun.sleep(100);
  can.show();
  await Bun.sleep(900);
  clearInterval(silence);
  expect(zarife.talks.flat()).not.toContain(entry);
  // What he says from then on she is told.
  can.pause(0);
  await until(() => zarife.talks.at(-1)?.includes(entry) === true, "his voice at hers");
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

test("the Hub's log says once whose sound broke off in a call, and nothing of a call without trouble or of being muted", async () => {
  const [can, umit] = open(["can", "umit"], { calls: { lostMs: 300 } }) as [Phone, Phone];
  const log = spyOn(console, "log").mockImplementation(() => {});
  // Another test file may have left its spy there, with the lines of the tests since.
  const before = log.mock.calls.length;
  const said = (): string[] => log.mock.calls.slice(before).map(([line]) => String(line)).filter((line) => line.startsWith("[call]"));
  try {
    await talk(can, umit);
    await umit.hears();
    can.send({ type: "muted", muted: true });
    await Bun.sleep(500);
    can.send({ type: "muted", muted: false });
    await umit.hears();
    await can.hangUp();
    await until(() => umit.closed !== undefined, "the end");
    expect(said()).toEqual([]);

    await talk(can, umit);
    await can.hears();
    umit.pause(700);
    await Bun.sleep(1000);
    umit.drop();
    await until(() => can.closed !== undefined, "the end");
    expect(said().length).toBe(1);
    expect(said()[0]).toMatch(/^\[call\] @umit, \d+\.\d s in the call: their sound stopped coming 1×, 0\.[6-9] s at the longest; the connection broke 1×$/);
  } finally {
    log.mockRestore();
  }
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

// ---- A room's call (Can #40096) ----

/** A speech-to-text service that knows each person by their tone, and says what `words` has for them. */
const words: Record<string, string> = {};
let stt: { url: string; asked: number; languages: (string | null)[]; before: (string | null)[]; answer: () => Promise<void> | undefined; down: boolean };
let service: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => service?.stop(true));

/** Opens pages for `ids`, all in one room with the agent alpha; the room's id. */
async function openRoom(ids: string[], others: string[] = [], options: Record<string, unknown> = {}): Promise<{ phones: Phone[]; room: string; alpha: string; close: () => void }> {
  stt = { url: "", asked: 0, languages: [], before: [], answer: () => undefined, down: false };
  service = Bun.serve({
    port: 0,
    async fetch(req) {
      stt.asked++;
      stt.languages.push(new URL(req.url).searchParams.get("language"));
      stt.before.push(new URL(req.url).searchParams.get("before"));
      const sound = new Int16Array((await req.arrayBuffer()).slice(44));
      const said = Array.from(sound, (v) => v / 32768);
      const who = Object.keys(TONES).filter((id) => loudness(said, TONES[id]!, RATE) > 0.05);
      await stt.answer();
      return stt.down ? new Response("down", { status: 500 }) : Response.json({ text: who.map((id) => words[id] ?? "").join(" + "), language: "en", duration: 1 });
    },
  });
  const phones = open(ids, { sttUrl: `http://127.0.0.1:${service.port}`, ...options });
  const alpha = await connectAgent(hub, "alpha");
  const { message } = await post(hub, "/api/messages", ids[0]!, { from: ids[0], to: "#team", text: "our room" });
  await post(hub, `/api/conversations/${message.conversationId}/members`, ids[0]!, { from: ids[0], ids: [...ids.slice(1), ...others, alpha.id] });
  return { phones, room: message.conversationId, alpha: alpha.id, close: () => alpha.connection.close() };
}
/** What @system wrote about the call, in order. */
async function written(room: string): Promise<{ seq: number; from: string; text: string; wake?: string[]; quote?: { seq: number } }[]> {
  const res = await fetch(`${hub.url}/api/conversations/${room}/messages`, { headers: hub.as("can") });
  return ((await res.json()) as any).messages.filter((m: { text: string }) => m.text.startsWith("call>"));
}
async function writes(room: string, count: number): Promise<Awaited<ReturnType<typeof written>>> {
  let lines = await written(room);
  for (const end = Date.now() + 6000; lines.length < count; lines = await written(room)) {
    if (Date.now() > end) throw new Error(`only ${JSON.stringify(lines.map((l) => l.text))}`);
    await Bun.sleep(30);
  }
  return lines;
}
/** `phone`'s person speaks for a moment, saying `text`, then stops. */
async function says(phone: Phone, text: string): Promise<void> {
  words[phone.person] = text;
  phone.send({ type: "muted", muted: false });
  await Bun.sleep(600);
  phone.send({ type: "muted", muted: true });
}
const muteAll = (all: Phone[]): void => all.forEach((p) => p.send({ type: "muted", muted: true }));

test("a room's call rings its people only, and writes what each says into one thread there, waking an agent only when it is addressed", async () => {
  const { phones, room, alpha, close } = await openRoom(["can", "umit"]);
  const [can, umit] = phones as [Phone, Phone];
  const zarife = new Phone("zarife");
  expect((await zarife.callRoom(room)).status).toBe(404);
  expect((await can.callRoom(room)).status).toBe(200);
  await until(() => umit.state.rings.length === 1, "her prompt");
  expect(umit.state.rings[0]).toMatchObject({ from: "can", room: { id: room, written: true } });
  expect(zarife.state.rings).toEqual([]);
  // Nothing is written while it only rings.
  expect(await written(room)).toEqual([]);
  words.can = words.umit = "hello";
  await umit.join();
  expect(await umit.hears()).toEqual(["can"]);
  muteAll(phones);
  const before = (await writes(room, 3)).length;

  await says(can, "Alpha is slow today.");
  await writes(room, before + 1);
  await says(umit, "Mention alpha, please check the log.");
  const lines = await writes(room, before + 2);
  const [opening, ...rest] = lines;
  expect(lines.every((l) => l.from === "system")).toBe(true);
  expect(rest.every((l) => l.quote?.seq === opening!.seq)).toBe(true);
  expect(lines.at(-2)).toMatchObject({ text: "call> 🎙 can: Alpha is slow today.", wake: [] });
  expect(lines.at(-1)).toMatchObject({ text: `call> 🎙 umit: @${alpha}, please check the log.`, wake: [alpha] });
  expect(lines.slice(0, -1).every((l) => l.wake?.length === 0)).toBe(true);

  // A line can be taken out by the room's people, not by an agent or someone else.
  const remove = (as: string) => fetch(`${hub.url}/api/messages/${lines.at(-2)!.seq}/delete`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as(as) }, body: JSON.stringify({ from: as }) });
  expect((await remove("zarife")).ok).toBe(false);
  expect((await remove("umit")).status).toBe(200);
  expect((await written(room)).some((l) => l.text.includes("slow today"))).toBe(false);

  await can.hangUp();
  expect((await writes(room, before + 2)).at(-1)!.text).toContain("The call ended");
  close();
}, 30_000);

test("someone of the room joins its running call without being asked; it is not put together with a private call", async () => {
  const { phones, room, close } = await openRoom(["can", "umit", "zarife"]);
  const [can, umit, zarife] = phones as [Phone, Phone, Phone];
  const [cem, eda] = [new Phone("cem"), new Phone("eda")];
  await talk(cem, eda);
  await can.callRoom(room);
  await until(() => umit.state.rings.length === 1 && zarife.state.rings.length === 1, "their prompts");
  await umit.join();
  await zarife.ask("answer", { ring: zarife.state.rings[0]!.id, accept: false });
  await until(() => zarife.state.rooms?.length === 1, "the running call");
  expect(zarife.state.rooms).toEqual([{ id: room, call: can.state.call!.id, since: can.state.call!.since!, people: ["can", "umit"] }]);
  expect(cem.state.rooms).toBeUndefined();
  // Neither way between the two: what is private would be written down.
  expect((await cem.call("can")).status).toBe(409);
  expect((await can.call("cem")).status).toBe(409);
  expect((await zarife.callRoom(room)).status).toBe(200);
  await until(() => can.people.length === 3, "her in it");
  expect(await zarife.hears()).toEqual(["can", "umit"]);
  close();
}, 30_000);

test("a room's call goes on without speech-to-text, which is said once", async () => {
  const { phones, room, close } = await openRoom(["can", "umit"]);
  const [can, umit] = phones as [Phone, Phone];
  stt.down = true;
  await can.callRoom(room);
  await until(() => umit.state.rings.length === 1, "her prompt");
  await umit.join();
  await until(() => umit.heard.length > 0, "sound");
  muteAll(phones);
  for (let i = 0; i < 2; i++) await says(can, "lost");
  await until(() => stt.asked >= 2, "the tries");
  await Bun.sleep(200);
  expect((await written(room)).filter((l) => l.text.includes("does not answer")).length).toBe(1);
  can.send({ type: "muted", muted: false });
  expect(await umit.hears()).toEqual(["can"]);
  close();
}, 30_000);

test("what someone said is not written once they are out of the room, and they are out of its call", async () => {
  const { phones, room, close } = await openRoom(["can", "umit", "zarife"]);
  const [can, umit, zarife] = phones as [Phone, Phone, Phone];
  words.can = words.umit = words.zarife = "";
  await can.callRoom(room);
  await until(() => umit.state.rings.length === 1 && zarife.state.rings.length === 1, "their prompts");
  // Both press Join on the prompt they were first shown.
  const answers = await Promise.all([umit, zarife].map((p) => p.join({ others: undefined })));
  expect(answers.map((a) => a.status)).toEqual([200, 200]);
  await until(() => can.people.length === 3, "all three");
  muteAll(phones);
  await Bun.sleep(300);
  let go = (): void => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  stt.answer = () => held;
  const asked = stt.asked;
  await says(umit, "my last words");
  await until(() => stt.asked > asked, "her words on their way");
  await post(hub, `/api/conversations/${room}/leave`, "umit", { from: "umit" });
  await until(() => !can.people.includes("umit"), "her leaving", 9000);
  go();
  await says(can, "still here");
  expect((await writes(room, 2)).map((l) => l.text).join("\n")).toContain("still here");
  expect((await written(room)).some((l) => l.text.includes("my last words"))).toBe(false);
  close();
}, 30_000);

test("someone who misses a room's call finds it in their direct messages with the caller, with where it is written down; Not now leaves nothing", async () => {
  const { phones, room, close } = await openRoom(["umit", "zarife"], ["can", "cem"], { calls: { ringMs: 700 } });
  const [umit, zarife] = phones as [Phone, Phone];
  const cem = new Phone("cem");
  await umit.callRoom(room);
  await until(() => zarife.state.rings.length === 1 && cem.state.rings.length === 1, "the prompts");
  await zarife.join();
  await cem.ask("answer", { ring: cem.state.rings[0]!.id, accept: false });
  await until(() => umit.state.call?.ringing.length === 0, "the end of ringing");
  const opening = (await writes(room, 1))[0]!.seq;
  expect(await missed("umit")).toEqual([`call> 📞 @can missed a call from @umit in #team. What is said there is written under #${opening}`]);
  const { conversations } = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("cem") })).json()) as { conversations: { kind: string }[] };
  expect(conversations.filter((c) => c.kind === "dm")).toEqual([]);

  // Nobody came: there is nothing to read.
  await umit.hangUp();
  await until(() => umit.state.call === undefined && zarife.state.call === undefined, "the end");
  await umit.callRoom(room);
  await until(() => umit.state.call?.ringing.length === 3, "ringing");
  await umit.hangUp();
  await until(() => umit.state.call === undefined, "the end");
  expect((await missed("umit")).at(-1)).toBe("call> 📞 @can missed a call from @umit in #team");
  close();
}, 30_000);

test("what someone says in a call is not taken for the language they dictate in", async () => {
  const { phones, room, close } = await openRoom(["can", "umit"]);
  const [can, umit] = phones as [Phone, Phone];
  await post(hub, "/api/settings", "umit", { from: "umit", key: "voiceLanguage", value: "en" });
  await can.callRoom(room);
  await until(() => umit.state.rings.length === 1, "her prompt");
  await umit.join();
  await until(() => umit.heard.length > 0, "sound");
  muteAll(phones);
  await says(umit, "Şimdi duyabiliyor musun?");
  await writes(room, 2);
  expect(stt.languages.length).toBeGreaterThan(0);
  expect(stt.languages.every((language) => language === null)).toBe(true);
  close();
}, 30_000);

/** Pages for `ids` in a room with the agents alpha and beta, each noting what reaches it and whether it starts a turn. */
async function listeners(ids: string[], options: Record<string, unknown> = {}): Promise<{ phones: Phone[]; room: string; got: Record<string, { text: string; wake: boolean }[]>; id: Record<string, string>; agents: Record<string, BusConnection>; close: () => void }> {
  const { phones, room, close } = await openRoom(ids, [], { calls: { pauseMs: 300, turnMs: 1500, momentMs: 60_000 }, ...options });
  const got: Record<string, { text: string; wake: boolean }[]> = {};
  const id: Record<string, string> = {};
  const agents: Record<string, BusConnection> = {};
  const closers = [close];
  for (const name of ["beta", "gamma"]) {
    got[name] = [];
    const agent = await connectAgent(hub, name, undefined, (d) => void got[name]!.push({ text: d.message.text, wake: d.wake }));
    id[name] = agent.id;
    agents[name] = agent.connection;
    closers.push(() => agent.connection.close());
  }
  await post(hub, `/api/conversations/${room}/members`, ids[0]!, { from: ids[0], ids: Object.values(id) });
  return { phones, room, got, id, agents, close: () => closers.forEach((done) => done()) };
}

test("the caller picks whom a room's call rings; the others are not rung and may still join", async () => {
  const { phones, room, close } = await listeners(["can", "umit", "zarife"]);
  const [can, umit, zarife] = phones as [Phone, Phone, Phone];
  expect((await can.callRoom(room, undefined, { ring: ["cem"] })).status).toBe(409);
  expect((await can.callRoom(room, undefined, { ring: [] })).status).toBe(409);
  expect((await can.callRoom(room, undefined, { ring: ["umit"] })).status).toBe(200);
  await until(() => umit.state.rings.length === 1, "her prompt");
  await Bun.sleep(100);
  expect(zarife.state.rings).toEqual([]);
  await umit.join();
  await until(() => zarife.state.rooms?.length === 1, "the running call");
  expect((await zarife.callRoom(room)).status).toBe(200);
  await until(() => can.people.length === 3, "her in it");
  close();
}, 30_000);

test("a listening agent gets one turn when everyone has paused, with all that was said; the others read it at their next turn; unticked, it gets none", async () => {
  const { phones, room, got, id, close } = await listeners(["can", "umit"], { calls: { pauseMs: 300, turnMs: 1500, momentMs: 60_000, joinMs: 1000 } });
  const [can, umit] = phones as [Phone, Phone];
  await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
  await until(() => umit.state.rings.length === 1, "her prompt");
  expect(umit.state.rings[0]!.listening).toEqual([id.beta!]);
  await umit.join();
  await until(() => umit.state.call?.listening?.length === 1, "who listens");
  words.can = words.umit = "";
  await Bun.sleep(100);
  muteAll(phones);
  await Bun.sleep(1700); // past the turn the opening sounds could have had
  got.beta!.length = got.gamma!.length = 0;

  await says(can, "The build is red.");
  await says(umit, "Since when?");
  await until(() => got.beta!.some((d) => d.wake), "its turn");
  await Bun.sleep(400);
  const spoken = (agent: string) => got[agent]!.filter((d) => d.text.includes("🎙"));
  // What came before quietly, and the newest line once, as its turn (Can #46628).
  expect(spoken("beta")).toEqual([
    { text: "call> 🎙 can: The build is red.", wake: false },
    { text: "call> 🎙 umit: Since when?", wake: true },
  ]);
  expect(spoken("gamma").map((d) => d.wake)).toEqual([false, false]);

  // Named, it still gets the one turn, and not sooner than its last allows.
  const before = Date.now();
  await says(can, `Mention ${id.beta}, look please.`);
  await until(() => spoken("beta").filter((d) => d.wake).length === 2, "its second turn");
  expect(Date.now() - before).toBeGreaterThan(300);
  await Bun.sleep(400);
  expect(spoken("beta").filter((d) => d.wake).length).toBe(2);

  // Anyone in the call changes who listens; someone outside it does not.
  const zarife = new Phone("zarife");
  const call = can.state.call!.id;
  expect((await zarife.ask("listen", { call, agents: [] })).status).toBe(409);
  expect((await umit.ask("listen", { call, agents: [] })).status).toBe(200);
  await until(() => can.state.call?.listening === undefined, "nobody listening");
  await says(can, "Just us now.");
  await until(() => spoken("beta").some((d) => d.text.includes("Just us")), "the line");
  await Bun.sleep(1800);
  expect(spoken("beta").filter((d) => d.wake).length).toBe(2);
  close();
}, 40_000);

test("what one person goes on saying is one line, which the agents get once and whole; someone else, an answer or a deletion ends it (Can #46628)", async () => {
  const { phones, room, got, id, agents, close } = await listeners(["can", "umit"], { calls: { joinMs: 1500, pauseMs: 60_000 } });
  const [can, umit] = phones as [Phone, Phone];
  const heard = () => got.beta!.map((d) => d.text).filter((t) => t.includes("🎙"));
  const spoken = async () => (await written(room)).filter((l) => l.text.includes("🎙"));
  const line = async (text: string) => {
    for (const end = Date.now() + 6000; (await spoken()).at(-1)?.text !== text; await Bun.sleep(30)) if (Date.now() > end) throw new Error(JSON.stringify((await spoken()).map((l) => l.text)));
  };
  words.can = words.umit = "";
  try {
    await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.gamma] });
    await until(() => umit.state.rings.length === 1, "her prompt");
    await umit.join();
    muteAll(phones);
    const opening = (await writes(room, 1))[0]!;
    // Said once, at the top, and nothing there for agents only.
    expect(opening.text).toBe("call> 📞 can started a call in this room. What is said is written down here by speech-to-text, so words can be wrong.");
    await says(can, "The build is red.");
    await line("call> 🎙 can: The build is red.");
    await says(can, "Since this morning.");
    await line("call> 🎙 can: The build is red. Since this morning.");
    expect((await spoken()).length).toBe(1);
    expect(heard()).toEqual([]);
    await says(umit, "Who broke it?");
    await line("call> 🎙 umit: Who broke it?");
    expect(heard()).toEqual(["call> 🎙 can: The build is red. Since this morning."]);
    // An answer in the thread stands between.
    await agents.beta!.write({ replyToSeq: opening.seq }, "It was me.", { wake: [] });
    await says(umit, "Thank you.");
    await line("call> 🎙 umit: Thank you.");
    const { seq } = (await spoken()).at(-1)!;
    await post(hub, `/api/messages/${seq}/delete`, "umit", { from: "umit" });
    await says(umit, "Can you fix it?");
    await line("call> 🎙 umit: Can you fix it?");
    // Nobody goes on: the agents get it all the same, and nothing of the deleted line.
    await until(() => heard().at(-1) === "call> 🎙 umit: Can you fix it?", "the last line", 4000);
    expect(heard()).toEqual(["call> 🎙 can: The build is red. Since this morning.", "call> 🎙 umit: Who broke it?", "call> 🎙 umit: Can you fix it?"]);
    await says(umit, "Today, please.");
    await line("call> 🎙 umit: Today, please.");
  } finally {
    close();
  }
}, 40_000);

test("an agent back in the middle of a line gets it only when it is whole, also after the Hub's restart; two listening get it once each, with their turn (Codex #46655)", async () => {
  const { phones, room, got, id, agents, close } = await listeners(["can", "umit"], { calls: { joinMs: 60_000, pauseMs: 60_000, askedMs: 600 } });
  const [can, umit] = phones as [Phone, Phone];
  const lines = async () => (await written(room)).filter((l) => l.text.includes("🎙"));
  const said = async (text: string) => {
    for (const end = Date.now() + 6000; (await lines()).at(-1)?.text !== text; await Bun.sleep(30)) if (Date.now() > end) throw new Error(JSON.stringify((await lines()).map((l) => l.text)));
  };
  const spoken = (all: { text: string; wake: boolean }[]) => all.filter((d) => d.text.includes("🎙"));
  words.can = words.umit = "";
  let back: { text: string; wake: boolean }[] = [];
  const again = () => connectAgent(hub, "gamma", undefined, (d) => void back.push({ text: d.message.text, wake: d.wake }));
  let gamma: BusConnection | undefined;
  try {
    await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
    await until(() => umit.state.rings.length === 1, "her prompt");
    await umit.join();
    muteAll(phones);
    await writes(room, 2);
    const call = can.state.call!.id;
    await post(hub, "/api/calls/listen", "can", { call, agents: [id.beta, id.gamma] });
    await says(can, "Beta and gamma, is the build green?");
    await until(() => spoken(got.beta!).length > 0 && spoken(got.gamma!).length > 0, "both turns");
    await Bun.sleep(300);
    for (const name of ["beta", "gamma"]) expect(spoken(got[name]!)).toEqual([{ text: expect.stringContaining("is the build green"), wake: true }]);

    // Nobody listens; one goes away and comes back while a line grows.
    await post(hub, "/api/calls/listen", "can", { call, agents: [] });
    await says(can, "Please publish");
    await said("call> 🎙 can: Please publish");
    agents.gamma!.close();
    await Bun.sleep(200);
    gamma = (await again()).connection;
    await Bun.sleep(300);
    expect(spoken(back)).toEqual([]);
    await says(can, "nothing until Friday.");
    await said("call> 🎙 can: Please publish nothing until Friday.");
    const { dataDir } = hub;
    await hub.stop();
    gamma.close();
    back = [];
    hub = startHub({ humans: PEOPLE, dataDir });
    gamma = (await again()).connection;
    await until(() => spoken(back).length > 0, "the whole line");
    expect(spoken(back)).toEqual([{ text: "call> 🎙 can: Please publish nothing until Friday.", wake: false }]);
  } finally {
    gamma?.close();
    close();
  }
}, 40_000);

test("asked by name a listening agent has its turn though someone else talks on, and unasked it waits for the pause (Ümit #43497)", async () => {
  const { phones, room, got, id, close } = await listeners(["can", "umit"], { calls: { pauseMs: 300, turnMs: 60_000, askedMs: 700 } });
  const [can, umit] = phones as [Phone, Phone];
  try {
    await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
    await until(() => umit.state.rings.length === 1, "her prompt");
    await umit.join();
    await until(() => can.heard.length > 0 && umit.heard.length > 0, "the call");
    muteAll(phones);
    await Bun.sleep(300);
    // She talks without a pause from here on.
    umit.send({ type: "muted", muted: false });
    await says(can, "The code is ready, I think.");
    await Bun.sleep(2500);
    expect(got.beta!.filter((d) => d.wake)).toEqual([]);
    await says(can, "Kodeks, no: Beta, is the build green?");
    await until(() => got.beta!.some((d) => d.wake), "its turn", 4000);
    expect(got.beta!.filter((d) => d.wake).at(-1)!.text).toContain("is the build green");
  } finally {
    close();
  }
}, 40_000);

test("each listening agent keeps its own question: another's, someone else's words and an untick do not take or leave one (Codex #43683)", async () => {
  const { phones, room, got, id, close } = await listeners(["can", "umit"], { calls: { pauseMs: 60_000, turnMs: 300, askedMs: 1500 } });
  const [can, umit] = phones as [Phone, Phone];
  const woken = (name: "beta" | "gamma"): string[] => got[name]!.filter((d) => d.wake).map((d) => d.text);
  try {
    await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta, id.gamma] });
    await until(() => umit.state.rings.length === 1, "her prompt");
    await umit.join();
    await until(() => can.heard.length > 0 && umit.heard.length > 0, "the call");
    muteAll(phones);
    await Bun.sleep(1200);
    // Two asked one after the other, then someone else says something.
    await says(can, "Beta, is the build green?");
    await Bun.sleep(300);
    await says(can, "Gamma, which project failed?");
    await says(umit, "I am hungry.");
    await until(() => woken("beta").length === 1 && woken("gamma").length === 1, "both turns", 5000);
    expect([woken("beta")[0], woken("gamma")[0]]).toEqual([expect.stringContaining("is the build green"), expect.stringContaining("which project failed")]);

    // Two asked, and the question to the second goes on: the first keeps its own.
    await Bun.sleep(400);
    await says(can, "Beta, who broke it?");
    await Bun.sleep(300);
    await says(can, "Gamma, which check failed?");
    await Bun.sleep(300);
    await says(can, "Please give me its name.");
    await until(() => woken("beta").length === 2 && woken("gamma").length === 2, "both turns", 6000);
    expect([woken("beta")[1], woken("gamma")[1]]).toEqual([expect.stringContaining("who broke it"), expect.stringContaining("give me its name")]);

    // Its name once more, and again and again: the question stays, and is not put off for ever.
    await Bun.sleep(400);
    await says(can, "Beta, is it fixed?");
    for (let n = 0; n < 8 && woken("beta").length === 2; n++) {
      await Bun.sleep(500);
      await says(can, "Beta?");
    }
    expect(woken("beta").length).toBe(3);
    expect(woken("beta")[2]).toContain("is it fixed");
    await Bun.sleep(400);

    // Unticked and ticked again before its turn: what it was asked before is over.
    await says(can, "Beta, are you still there?");
    for (const end = Date.now() + 1200; !(await written(room)).at(-1)!.text.includes("still there"); await Bun.sleep(20)) if (Date.now() > end) throw new Error("its line is not there");
    const call = can.state.call!.id;
    await post(hub, "/api/calls/listen", "can", { call, agents: [id.gamma] });
    await post(hub, "/api/calls/listen", "can", { call, agents: [id.beta, id.gamma] });
    await says(umit, "It rains again.");
    await Bun.sleep(2500);
    expect(woken("beta").slice(3)).toEqual([]);
  } finally {
    close();
  }
}, 40_000);

test("speech-to-text is told what each person spoke last in the call, and nobody's own setting", async () => {
  const { phones, room, close } = await listeners(["can", "umit"], { calls: { pauseMs: 300, turnMs: 500 } });
  const [can, umit] = phones as [Phone, Phone];
  try {
    await can.callRoom(room, undefined, { ring: ["umit"], listen: [] });
    await until(() => umit.state.rings.length === 1, "her prompt");
    await umit.join();
    await until(() => can.heard.length > 0 && umit.heard.length > 0, "the call");
    muteAll(phones);
    await Bun.sleep(1500);
    stt.before.length = 0;
    await says(can, "One.");
    await until(() => stt.before.length === 1, "his first words");
    await Bun.sleep(300);
    await says(can, "Two.");
    await until(() => stt.before.length === 2, "his next words");
    await says(umit, "Three.");
    await until(() => stt.before.length === 3, "her first words");
    expect(stt.before[1]).toBe("en");
  } finally {
    close();
  }
}, 40_000);

test("an agent asked something says that it needs a moment, once and only while it does, and the call shows that it thinks (Ümit #42916)", async () => {
  const asked: string[] = [];
  /** Made before anyone needs them, and only once. */
  const moments: string[] = [];
  const tts = Bun.serve({
    port: 0,
    async fetch(req) {
      const { input } = (await req.json()) as { input: string };
      (/moment|bakıyorum/i.test(input) ? moments : asked).push(input);
      return new Response(toneWav(1, TONES.zarife!));
    },
  });
  const { phones, room, got, id, agents, close } = await listeners(["can", "umit"], { ttsUrl: `http://127.0.0.1:${tts.port}`, calls: { pauseMs: 300, turnMs: 500, momentMs: 1200 } });
  const [can, umit] = phones as [Phone, Phone];
  try {
    await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
    await until(() => umit.state.rings.length === 1, "her prompt");
    await umit.join();
    await until(() => can.heard.length > 0 && umit.heard.length > 0, "the call");
    muteAll(phones);
    const opening = (await writes(room, 1))[0]!.seq;
    // People talking to each other: it has its turn, and nothing is asked of it.
    await says(can, "We could go for lunch at one.");
    await until(() => got.beta!.some((d) => d.wake), "its turn");
    await Bun.sleep(1800);
    expect([asked, can.state.call?.thinking, can.state.call?.speaking]).toEqual([[], undefined, undefined]);
    expect(moments.length).toBe(4);

    await says(can, "Beta, is the build green?");
    await until(() => can.state.call?.thinking?.[0] === id.beta, "that it thinks");
    expect(umit.state.call?.thinking).toEqual([id.beta!]);
    await until(() => can.state.call?.speaking === id.beta, "its moment");
    await until(() => can.state.call?.speaking === undefined, "its end");
    await Bun.sleep(1800);
    expect(can.state.call?.speaking).toBeUndefined();
    await agents.beta!.write({ replyToSeq: opening }, "It is green.", { wake: [] });
    await until(() => can.state.call?.thinking === undefined, "its answer");
    await until(() => asked.length === 1, "its answer aloud");

    // One that answers at once asks for none.
    await says(can, "Beta, and the tests?");
    await until(() => can.state.call?.thinking !== undefined, "that it thinks again");
    await agents.beta!.write({ replyToSeq: opening }, "All of them pass.", { wake: [] });
    await Bun.sleep(1800);
    expect(asked).toEqual(["It is green.", "All of them pass."]);
    expect(moments.length).toBe(4);
  } finally {
    close();
    tts.stop(true);
  }
}, 40_000);

test("a listening agent's answer in the call's thread is read aloud to everyone once nobody speaks, stops when someone starts, and can be turned off", async () => {
  // The voice: 3 s of a tone of its own.
  const asked: string[] = [];
  const voices: string[] = [];
  const tts = Bun.serve({
    port: 0,
    async fetch(req) {
      const { input, voice } = (await req.json()) as { input: string; voice: string };
      if (/moment|bakıyorum/i.test(input)) return new Response(toneWav(0.1));
      asked.push(input);
      voices.push(voice);
      // 3 s of Zarife's tone once played at the agent's pitch.
      const pitch = pitchOf(agentVoice(id.beta!));
      return new Response(toneWav(3 * pitch, TONES.zarife! / pitch));
    },
  });
  const { phones, room, got, id, agents, close } = await listeners(["can", "umit"], { ttsUrl: `http://127.0.0.1:${tts.port}` });
  const [can, umit] = phones as [Phone, Phone];
  try {
    await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
    await until(() => umit.state.rings.length === 1, "her prompt");
    await umit.join();
    await until(() => umit.state.call?.aloud === true, "the call");
    const opening = (await writes(room, 1))[0]!.seq;
    // While both speak it waits.
    await umit.hears();
    await agents.beta!.write({ replyToSeq: opening }, "**Done**: it is live.", { wake: [] });
    await until(() => asked.length === 1, "its voice");
    // The only agent there says no name (Ümit #42854).
    expect(asked[0]).toBe("Done : it is live.");
    // In its own voice (Ümit #42770).
    expect(voices[0]).toBe(agentVoice(id.beta!).split("-")[0]!);
    expect(await umit.hears()).toEqual(["can"]);
    muteAll(phones);
    // Zarife's tone is the agent's voice here: both hear it, and see whose it is.
    await until(() => can.state.call?.speaking === id.beta, "its turn to speak");
    expect(await can.hears()).toEqual(["zarife"]);
    expect(await umit.hears()).toEqual(["zarife"]);

    // Its own words out of a loudspeaker are written, said to be perhaps that, and give no turn; a person's are theirs.
    got.beta!.length = 0;
    await says(can, "Done, it is live.");
    const lines = await writes(room, (await written(room)).length + 1);
    expect(lines.at(-1)!.text).toBe(`call> 🎙 can: Done, it is live. (may be the echo of ${id.beta}'s answer)`);
    // It gave way to them; as not even its first sentence was heard, it begins once more when all is quiet (call #47721).
    await until(() => can.state.call?.speaking === undefined, "its giving way");
    await until(() => can.state.call?.speaking === id.beta, "it once more");
    await until(() => can.state.call?.speaking === undefined, "its end");
    expect(asked.length).toBe(1);
    expect(got.beta!.filter((d) => d.wake)).toEqual([]);

    // Can's loudspeaker is known now, and stops nothing any more; anyone else who starts to speak does.
    await agents.beta!.write({ replyToSeq: opening }, "Something longer.", { wake: [] });
    await until(() => can.state.call?.speaking === id.beta, "the second answer");
    can.send({ type: "muted", muted: false });
    await Bun.sleep(1200);
    expect(can.state.call?.speaking).toBe(id.beta);
    umit.send({ type: "muted", muted: false });
    await until(() => can.state.call?.speaking === undefined, "it giving way");
    expect(await can.hears()).toEqual(["umit"]);
    muteAll(phones);

    // An agent that does not listen is not read, nor an answer elsewhere in the room, nor any once that is turned off.
    await agents.gamma!.write({ replyToSeq: opening }, "I was not asked.", { wake: [] });
    await agents.beta!.write({ to: "#team" }, "Not in the call.", { wake: [] });
    expect((await umit.ask("listen", { call: can.state.call!.id, agents: [id.beta], aloud: false })).status).toBe(200);
    await agents.beta!.write({ replyToSeq: opening }, "Only written.", { wake: [] });
    await Bun.sleep(300);
    expect(asked.length).toBe(2);
    expect(can.state.call).toMatchObject({ listening: [id.beta] });
    expect(can.state.call!.aloud).toBeUndefined();
  } finally {
    close();
    tts.stop(true);
  }
}, 40_000);

test("nobody joins a call without having been shown who listens to it, and a call chosen for a quiet room does not become joining one", async () => {
  const { phones, room, id, close } = await listeners(["can", "umit", "zarife"]);
  const [can, umit, zarife] = phones as [Phone, Phone, Phone];
  await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
  await until(() => umit.state.rings[0]?.listening?.length === 1, "her prompt");
  const shown = umit.state.rings[0]!.listening;
  expect((await can.ask("listen", { call: can.state.call!.id, agents: [id.gamma] })).status).toBe(200);
  // Her answer to the prompt as it was; then as it is now.
  expect(await umit.join({ listening: shown })).toMatchObject({ status: 409, error: expect.stringContaining(`@${id.gamma} listens`) });
  await until(() => umit.state.rings[0]?.listening?.[0] === id.gamma, "the prompt as it is now");
  expect((await umit.join()).status).toBe(200);
  // The same from the room's button, and from a page that does not know of listening agents.
  await until(() => zarife.state.rooms?.length === 1, "the running call");
  expect((await zarife.callRoom(room, undefined, { ring: ["can"], listen: [] })).status).toBe(409);
  expect((await zarife.callRoom(room, undefined, { listening: undefined })).status).toBe(409);
  expect((await zarife.callRoom(room)).status).toBe(200);
  close();
}, 30_000);

test("a listening agent is not woken for what was said while it was muted, out of the room, away or not yet ticked, nor sooner for being ticked again", async () => {
  const { phones, room, got, id, agents, close } = await listeners(["can", "umit"], { calls: { pauseMs: 300, turnMs: 3000 } });
  const [can] = phones as [Phone];
  const turns = (agent: string): string[] => got[agent]!.filter((d) => d.wake).map((d) => d.text);
  const listen = (names: string[]) => can.ask("listen", { call: can.state.call!.id, agents: names.map((n) => id[n]) });
  await can.callRoom(room, undefined, { ring: [], listen: [id.beta] });
  await until(() => can.state.call?.since !== undefined, "the call");
  can.send({ type: "muted", muted: true });
  await Bun.sleep(1500);
  got.beta!.length = 0;

  // Ticked while the words were still being written: said before it listened.
  let written = Promise.withResolvers<void>();
  stt.answer = () => written.promise;
  await says(can, "Before gamma.");
  await listen(["beta", "gamma"]);
  written.resolve();
  await until(() => turns("beta").length === 1, "beta's turn");
  await Bun.sleep(700);
  expect(turns("gamma")).toEqual([]);

  // Unticked and ticked again: its next turn is still 3 s after its last.
  const last = Date.now();
  await listen(["gamma"]);
  await listen(["beta", "gamma"]);
  await says(can, "Right after.");
  await until(() => turns("gamma").length === 1, "gamma's turn");
  expect(turns("beta").length).toBe(1);
  await until(() => turns("beta").length === 2, "beta's second turn");
  expect(Date.now() - last).toBeGreaterThan(2000);

  // Taken out of the room between the words and the pause.
  written = Promise.withResolvers<void>();
  await says(can, "Then gamma leaves.");
  await post(hub, `/api/conversations/${room}/remove`, "can", { from: "can", id: id.gamma });
  written.resolve();
  await until(() => turns("beta").length === 3, "beta's third turn");
  await Bun.sleep(400);
  expect(turns("gamma").length).toBe(1);

  // Away while it was said, then back.
  agents.beta!.close();
  await Bun.sleep(400);
  await says(can, "Beta is away.");
  await Bun.sleep(500);
  const back = await connectAgent(hub, "beta", undefined, (d) => void got.beta!.push({ text: d.message.text, wake: d.wake }));
  expect(back.id).toBe(id.beta!);
  await Bun.sleep(3500);
  expect(turns("beta").length).toBe(3);
  await says(can, "Welcome back.");
  await until(() => turns("beta").length === 4, "its turn again");
  // What it missed comes before it, apart from what it is asked.
  expect(got.beta!.slice(-2)).toEqual([
    { text: "call> 🎙 can: Beta is away.", wake: false },
    { text: "call> 🎙 can: Welcome back.", wake: true },
  ]);
  back.connection.close();
  close();
}, 60_000);

test("one person and a listening agent are a call, which another person can join, and which ends when one of them leaves (Can #49950)", async () => {
  const { phones, room, got, id, close } = await listeners(["can", "umit"]);
  const [can, umit] = phones as [Phone, Phone];
  expect((await can.callRoom(room, undefined, { ring: [], listen: ["alpha", id.beta, id.gamma, "nobody"] })).status).toBe(409);
  expect((await can.callRoom(room, undefined, { ring: [], listen: [id.beta] })).status).toBe(200);
  await until(() => can.state.call?.since !== undefined, "the call");
  expect(umit.state.rings).toEqual([]);
  // Its name alone, also misheard, is no question yet (Ümit #42912).
  for (const name of ["Beta.", "Hey, Beta?"]) await says(can, name);
  await Bun.sleep(1500);
  expect(got.beta!.filter((d) => d.wake)).toEqual([]);
  await says(can, "Beta, what is left to do?");
  await until(() => got.beta!.some((d) => d.wake && d.text.includes("what is left")), "its turn");
  // Alone with agents he is heard in the voice language of his settings (Ümit #42251); among people, as it sounds.
  expect(stt.languages.at(-1)).toBeNull();
  await post(hub, "/api/settings", "can", { from: "can", key: "voiceLanguage", value: "en" });
  let asked = stt.languages.length;
  await says(can, "Beta, and after that?");
  await until(() => stt.languages.length > asked, "his words");
  expect(stt.languages.slice(asked)).toEqual(["en"]);
  expect((await umit.callRoom(room)).status).toBe(200);
  expect(await umit.hears()).toEqual([]);
  can.send({ type: "muted", muted: false });
  expect(await umit.hears()).toEqual(["can"]);
  can.send({ type: "muted", muted: true });
  umit.send({ type: "muted", muted: true });
  await Bun.sleep(300);
  asked = stt.languages.length;
  await says(can, "Selam!");
  await until(() => stt.languages.length > asked, "his words to her");
  expect(stt.languages.slice(asked)).toEqual([null]);
  await post(hub, "/api/settings", "can", { from: "can", key: "voiceLanguage", value: "auto" });
  await can.hangUp();
  await until(() => umit.state.call === undefined, "the end for her too, though it listens");
  expect(umit.notices.at(-1)).toBe("@can left. The call ended.");
  await until(() => can.state.rooms === undefined, "no call in the room");
  close();
}, 40_000);

test("alone with a listening agent, someone who does not answer or never connects does not end the call; one left who still rings someone keeps it until that is over (Can #49950)", async () => {
  const { phones, room, id, close } = await listeners(["can", "umit", "zarife"]);
  const [can, umit, zarife] = phones as [Phone, Phone, Phone];
  await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
  await until(() => umit.state.rings.length === 1, "her prompt");
  await umit.ask("answer", { ring: umit.state.rings[0]!.id, accept: false });
  await until(() => umit.state.rings.length === 0, "her answer");
  await Bun.sleep(200);
  expect(can.people).toEqual(["can"]);
  // Joined, but her page never got its sound: she was not there.
  await umit.ask("room", { room, listening: [id.beta] });
  await until(() => can.people.length === 2 && umit.state.call !== undefined, "her name");
  await umit.hangUp();
  await until(() => can.people.length === 1, "him alone again");
  expect(can.closed).toBeUndefined();

  await umit.callRoom(room);
  // In it with her sound: who leaves before that was not there.
  await until(() => can.people.length === 2 && umit.heard.length > 0, "both");
  await can.call("zarife");
  await until(() => zarife.state.rings.length === 1, "the third's prompt");
  await umit.hangUp();
  await until(() => can.people.length === 1, "him ringing");
  await zarife.ask("answer", { ring: zarife.state.rings[0]!.id, accept: false });
  await until(() => can.state.call === undefined, "the end");
  close();
}, 40_000);

test("when the one left rings someone who never answers, the call ends and its room offers no Join any more (#50066)", async () => {
  const { phones, room, id, close } = await listeners(["can", "umit", "zarife"], { calls: { ringMs: 1500 } });
  const [can, umit, zarife] = phones as [Phone, Phone, Phone];
  await can.callRoom(room, undefined, { ring: ["umit"], listen: [id.beta] });
  await until(() => umit.state.rings.length === 1, "her prompt");
  await umit.join();
  await until(() => can.people.length === 2 && umit.closed === undefined && umit.people.length === 2, "both");
  expect(await umit.hears()).toBeDefined();
  await can.call("zarife");
  await until(() => zarife.state.rings.length === 1, "the third's prompt");
  await umit.hangUp();
  await until(() => umit.state.rooms?.length === 1, "Join for her");
  await until(() => can.state.call === undefined, "the end");
  await until(() => umit.state.rooms === undefined && zarife.state.rooms === undefined, "no Join in the room");
  close();
}, 40_000);

test("a room of nine people cannot be called, nor one without another person", async () => {
  const { phones, room, close } = await openRoom(["can"], PEOPLE.slice(1));
  expect(await phones[0]!.callRoom(room)).toMatchObject({ status: 409, error: expect.stringContaining("9 people") });
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#alone", text: "only me" });
  expect((await phones[0]!.callRoom(message.conversationId)).status).toBe(409);
  close();
}, 20_000);

test("Join on a room's call that is over rings nobody; the last person rung can join a full room by its button", async () => {
  const { phones, room, close } = await openRoom(PEOPLE.slice(0, 8));
  const [can, umit, zarife] = phones as [Phone, Phone, Phone];
  await can.callRoom(room);
  await until(() => umit.state.rings.length === 1, "her prompt");
  await umit.join();
  await until(() => zarife.state.rooms?.length === 1, "the running call");
  const over = zarife.state.rooms![0]!.call;
  expect((await zarife.callRoom(room, over)).status).toBe(200);
  await until(() => can.people.length === 3, "her in it");
  await can.hangUp();
  await umit.hangUp();
  await until(() => zarife.state.rooms === undefined, "the end");
  expect((await zarife.callRoom(room, over)).status).toBe(410);
  expect(can.state.rings).toEqual([]);
  close();
}, 30_000);

test("agents addressed in a call are woken within the room's wake budget; the missed-call line of a DM cannot be deleted", async () => {
  const { phones, room, alpha, close } = await openRoom(["can", "umit"], [], { wakeBudget: 1, calls: { ringMs: 700 } });
  const [can, umit] = phones as [Phone, Phone];
  await can.call("umit");
  await until(() => can.state.call !== undefined, "his call");
  await until(() => can.state.call === undefined, "nobody answering");
  const state = await (await fetch(`${hub.url}/api/state`, { headers: hub.as("umit") })).json();
  const dm = (state as any).conversations.find((c: { kind: string }) => c.kind === "dm");
  const [line] = ((await (await fetch(`${hub.url}/api/conversations/${dm.id}/messages`, { headers: hub.as("umit") })).json()) as any).messages;
  expect(line.text).toContain("missed a call");
  const gone = await fetch(`${hub.url}/api/messages/${line.seq}/delete`, { method: "POST", headers: { "Content-Type": "application/json", ...hub.as("can") }, body: JSON.stringify({ from: "can" }) });
  expect(gone.status).toBe(403);

  words.can = words.umit = "";
  await can.callRoom(room);
  await until(() => umit.state.rings.length === 1, "her prompt");
  await umit.join();
  await until(() => umit.heard.length > 0, "sound");
  muteAll(phones);
  await writes(room, 1);
  await says(can, "Alpha, look at the log.");
  await writes(room, 2);
  await says(can, "Alpha, look again.");
  await writes(room, 3);
  await says(can, "We mentioned Alpha earlier.");
  const lines = await writes(room, 4);
  expect(lines.slice(1).map((l: any) => [l.wake, l.wouldWake])).toEqual([[[alpha], undefined], [[], [alpha]], [[], undefined]]);
  expect(lines.at(-1)!.text).toBe("call> 🎙 can: We mentioned Alpha earlier.");
  close();
}, 30_000);
