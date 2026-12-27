// Cameras and shared screens in a voice call, seen from the Hub's people's pages: who gets whose pictures and from when, that
// everyone's may be on, both of one person too, that what is off leaves nothing behind, and that a page that is behind gets fewer pictures and all the sound.
import { afterEach, expect, test } from "bun:test";
import type { CallState, PictureSource } from "@agent-bus/protocol";
import { CAMERA_PICTURE, STEPS, PIECE_BIT, PIECE_BYTES, SCREEN_PIECE, pictureHeader } from "../../packages/server/src/call-video";
import { post, startHub, type TestHub } from "../support/hub";

const PEOPLE = ["can", "umit", "zarife", "cem", "eda", "fatma"];
let hub: TestHub;
const pages: Page[] = [];
afterEach(async () => {
  for (const page of pages.splice(0)) page.away();
  await hub.stop();
});

/** What the Hub takes for a picture, told apart by `mark`. */
function jpeg(mark: number, { width = 320, height = 240, bytes = 500 } = {}): Uint8Array<ArrayBuffer> {
  const file = new Uint8Array(bytes);
  const size = [0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255];
  file.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, ...size]);
  file[30] = mark;
  return file;
}

/** The same of a screen. */
const large = (mark: number, bytes = 30_000): Uint8Array<ArrayBuffer> => jpeg(mark, { width: 1600, height: 900, bytes });

/** A camera's picture of this `side`, with the bytes one usually has. */
const usual = (side: number): Uint8Array<ArrayBuffer> => jpeg(1, { width: side, height: (side * 3) / 4, bytes: { 320: 9000, 480: 16_000, 640: 26_000 }[side]! });

/** One open page of `person`, which carries their sound and may show and see cameras. */
class Page {
  state: CallState = { rings: [] };
  ticket = "";
  /** The page says at once that it has shown whoever comes in; off, only when `show()` is called. */
  prompt = true;
  /** It says at once that it has drawn a picture. */
  draws = true;
  /** Pictures that came: of which camera or screen, and their mark. */
  seen: { camera: number; mark: number; bytes?: number }[] = [];
  pieces: Uint8Array[] = [];
  /** Pieces of my screen the Hub has asked for. */
  more = 0;
  /** How often the Hub asked for a picture of my camera, and of my screen. */
  asked = 0;
  askedScreen = 0;
  sounds = 0;
  soundClosed?: number;
  closed?: number;
  sound?: WebSocket;
  video?: WebSocket;
  /** As a page that knows of larger pictures does, it says how large it draws the cameras, what it can make and when things come. */
  larger = false;
  /** How long its line takes for a byte down (ms), as the times it says let see. */
  slow = 0;
  /** The longer side of each camera's picture that came, and how many bytes did. */
  sides: number[] = [];
  bytes = 0;
  /** The sides the Hub asked my camera for, and whether it asked for the clock. */
  askedSides: number[] = [];
  clocks = 0;
  /** My camera makes a picture as soon as one is asked for, at the pace of its step. */
  films = false;
  /** What its clock shows, for one that is wrong; whether it answers the question for it; and when it says that a picture is drawn. */
  clock = (at: number): number => at;
  answersClock = true;
  sayGot = (got: { type: "got"; n?: number; at?: number }): void => this.say(got);
  private came = 0;
  private cameAt = 0;
  /** It is from before an update, and names no version of pictures. */
  old = false;
  notices: string[] = [];
  private readonly page: WebSocket;
  private talking?: ReturnType<typeof setInterval>;
  constructor(readonly person: string) {
    pages.push(this);
    this.page = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
    this.page.onopen = () => this.page.send(JSON.stringify({ type: "auth", session: hub.session(person) }));
    this.page.onmessage = (event) => {
      const frame = JSON.parse(String(event.data));
      if (frame.type !== "call") return;
      this.state = frame.state;
      if (frame.notice) this.notices.push(frame.notice);
      if (this.prompt) this.show();
    };
  }
  private open(route: string): WebSocket {
    const ws = new WebSocket(`${hub.url.replace("http", "ws")}${route}`);
    ws.binaryType = "arraybuffer";
    return ws;
  }
  async ask(action: string, body: Record<string, unknown>): Promise<{ status: number; ticket?: string; merge?: string }> {
    const res = await fetch(`${hub.url}/api/calls/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...hub.as(this.person) },
      body: JSON.stringify({ device: `${this.person}-${pages.indexOf(this)}`, ...body }),
    });
    const answer = { status: res.status, ...((await res.json()) as { ticket?: string; merge?: string }) };
    if (answer.ticket) await this.hear(answer.ticket);
    return answer;
  }
  join(): Promise<{ status: number }> {
    const ring = this.state.rings[0]!;
    return this.ask("answer", { ring: ring.id, accept: true, others: ring.others });
  }
  hangUp(): Promise<unknown> {
    return this.ask("leave", { call: this.state.call!.id, turn: this.state.call!.turn });
  }
  /** The sound's channel: a voice goes up all the time. */
  hear(ticket: string): Promise<void> {
    this.ticket = ticket;
    const ws = (this.sound = this.open("/ws/call"));
    ws.onmessage = () => this.sounds++;
    ws.onclose = (event) => (this.soundClosed = event.code);
    return new Promise((resolve) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "auth", session: hub.session(this.person), ticket }));
        if (this.prompt) this.show();
        clearInterval(this.talking);
        this.talking = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(new Int16Array(320).fill(3000)), 20);
        resolve();
      };
    });
  }
  /** The pictures' channel. */
  async look(ticket = this.ticket, session = hub.session(this.person)): Promise<WebSocket> {
    const ws = (this.video = this.open("/ws/call-video"));
    this.closed = undefined;
    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        const frame = JSON.parse(event.data);
        if (frame.type === "clock") {
          this.clocks++;
          if (this.larger && this.answersClock) this.say({ type: "clock", n: frame.n, at: this.clock(performance.now()) });
        } else if (frame.type === "more") this.more++;
        else if (frame.of === "screen") this.askedScreen++;
        else {
          this.asked++;
          this.askedSides.push(frame.side);
          const step = STEPS.find(({ side }) => side === frame.side)!;
          if (this.films) setTimeout(() => this.larger ? this.stepPicture(step.side) : this.picture(1, usual(step.side)), step.ms);
        }
        return;
      }
      const data = new DataView(event.data as ArrayBuffer);
      const id = data.getUint32(0, true);
      this.came++;
      this.cameAt = Math.max(this.cameAt, performance.now()) + data.byteLength * this.slow;
      if (id < PIECE_BIT) {
        this.seen.push({ camera: id, mark: data.getUint8(4 + 30) });
        this.sides.push(Math.max(data.getUint16(4 + 13), data.getUint16(4 + 15)));
        this.bytes += data.byteLength;
      } else {
        // A piece of a screen's picture: its mark is in the first, and it is seen with the last.
        this.pieces.push(new Uint8Array(event.data as ArrayBuffer, 8));
        if (data.getUint32(4, true) === 0) this.seen.push({ camera: id - PIECE_BIT, mark: this.pieces[0]![30]!, bytes: this.pieces.splice(0).reduce((n, p) => n + p.length, 0) });
      }
      if (!this.draws) return;
      const got = this.larger ? ({ type: "got", n: this.came, at: this.clock(this.cameAt) } as const) : ({ type: "got" } as const);
      // Not before it came.
      if (this.slow) setTimeout(() => this.sayGot(got), this.cameAt - performance.now());
      else this.sayGot(got);
    };
    ws.onclose = (event) => {
      if (this.video === ws) this.closed = event.code;
    };
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    ws.send(JSON.stringify({ type: "auth", session, ticket, ...(this.old ? {} : { pictures: 2 }) }));
    this.came = this.cameAt = 0;
    return ws;
  }
  /** It draws every camera of the others `side` wide. */
  wants(side: number): void {
    const cameras = (this.state.call?.people ?? []).filter((p) => p.id !== this.person && p.camera !== undefined);
    this.say({ type: "wants", sides: Object.fromEntries(cameras.map((p) => [p.camera, side])) });
  }
  /** A picture of my camera of the step with this `side`. */
  stepPicture(side: number, file = usual(side), shown = this.entries): void {
    if (this.video?.readyState !== WebSocket.OPEN) return;
    const { kind } = STEPS.find((step) => step.side === side)!;
    this.say({ type: "sending", at: this.clock(performance.now()) });
    this.video.send(new Blob([Uint8Array.of(kind), pictureHeader(shown), file]));
  }
  say(frame: unknown): void {
    if (this.video?.readyState === WebSocket.OPEN) this.video.send(JSON.stringify(frame));
  }
  /** The camera on, once everyone's page knows it. */
  async film(): Promise<void> {
    await this.look();
    this.turn("camera", true);
    await until(() => this.camera(this.person) !== undefined, `${this.person}'s camera`);
  }
  /** The screen shared, once everyone's page knows it. */
  async share(): Promise<void> {
    this.turn("screen", true);
    await until(() => this.screen(this.person) !== undefined, `${this.person}'s screen`);
  }
  turn(of: PictureSource, on: boolean): void {
    this.say({ type: "showing", of, on });
  }
  /** Everyone's entry as this page knows it. */
  get entries(): number[] {
    return (this.state.call?.people ?? []).map((p) => p.entry);
  }
  /** A picture of my camera, taken when `shown` had been shown here. */
  picture(mark: number, file = jpeg(mark), shown = this.entries, ws = this.video!): void {
    ws.send(new Blob([Uint8Array.of(CAMERA_PICTURE), pictureHeader(shown), file]));
  }
  /** The same of my screen, in pieces. */
  screenPicture(mark: number, file = large(mark), shown = this.entries): void {
    const header = pictureHeader(shown);
    const all = new Uint8Array(header.length + file.length);
    all.set(header);
    all.set(file, header.length);
    for (let at = 0; at < all.length; at += PIECE_BYTES) {
      const piece = all.subarray(at, at + PIECE_BYTES);
      this.piece(all.length - at - piece.length, piece);
    }
  }
  piece(left: number, data: Uint8Array<ArrayBuffer>): void {
    this.video!.send(new Blob([Uint8Array.of(SCREEN_PIECE), Uint32Array.of(left), data]));
  }
  show(): void {
    if (this.sound?.readyState === WebSocket.OPEN) this.sound.send(JSON.stringify({ type: "shown", entries: this.entries }));
  }
  camera(person: string): number | undefined {
    return this.state.call?.people.find((p) => p.id === person)?.camera;
  }
  screen(person: string): number | undefined {
    return this.state.call?.people.find((p) => p.id === person)?.screen;
  }
  get marks(): number[] {
    return this.seen.map((s) => s.mark);
  }
  away(): void {
    clearInterval(this.talking);
    for (const ws of [this.sound, this.video, this.page]) ws?.close();
  }
}

async function until(ok: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** Pictures of one page at the pace its camera has. */
const pace = (): Promise<void> => Bun.sleep(100);

/** Pages for `ids`, in one call the first began. */
async function inCall(...ids: string[]): Promise<Page[]> {
  const [first, ...others] = ids.map((id) => new Page(id)) as [Page, ...Page[]];
  for (const other of others) await ring(first, other);
  return [first, ...others];
}
async function ring(from: Page, to: Page): Promise<void> {
  expect((await from.ask("ring", { to: to.person })).status).toBe(200);
  await until(() => to.state.rings.length === 1, `${to.person}'s prompt`);
  expect((await to.join()).status).toBe(200);
  await until(() => pages.every((p) => p.state.call?.id !== from.state.call?.id || p.state.call?.people.some((q) => q.id === to.person)), "the call");
}

test("a camera that is on is seen by the others who look, asked for only while somebody does, and gone at once when it is off", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = (await inCall("can", "umit", "zarife")) as [Page, Page, Page];
  const cem = new Page("cem");
  expect(can.state.call!.people.every((p) => p.camera === undefined)).toBe(true);
  await can.film();
  await Bun.sleep(150);
  // Nobody looks: nothing is asked of his camera.
  expect(can.asked).toBe(0);
  await until(() => umit.camera("can") !== undefined, "the mark at hers");
  await umit.look();
  await until(() => can.asked === 1, "the first picture's turn");
  can.picture(1);
  await until(() => umit.seen.length === 1, "his picture");
  expect(umit.seen).toEqual([{ camera: umit.camera("can")!, mark: 1 }]);
  await until(() => can.asked === 2, "the next one's turn");
  expect([can.seen.length, zarife.seen.length, cem.state.call]).toEqual([0, 0, undefined]);

  can.turn("camera", false);
  await until(() => umit.camera("can") === undefined, "the camera off at hers", 500);
  await pace();
  can.picture(2);
  await Bun.sleep(150);
  expect(umit.marks).toEqual([1]);
  // On again is another camera: nothing of the last one is taken for it.
  const before = umit.seen[0]!.camera;
  can.turn("camera", true);
  await until(() => umit.camera("can") !== undefined, "the camera on again");
  expect(umit.camera("can")).not.toBe(before);
}, 20_000);

test("whoever comes to look later gets a shared screen's last picture, unless it was not for them", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = (await inCall("can", "umit", "zarife")) as [Page, Page, Page];
  await umit.look();
  await can.look();
  await can.share();
  can.screenPicture(2, large(2, 300_000));
  await until(() => umit.marks.length > 0, "the screen");
  expect(umit.seen).toEqual([{ camera: umit.screen("can")!, mark: 2, bytes: 300_000 }]);

  // He sends nothing more, as nothing changes on it.
  await zarife.look();
  await until(() => zarife.marks.length > 0, "the screen at hers");
  expect(zarife.marks).toEqual([2]);
  await Bun.sleep(300);
  // One taken before her name was shown at his.
  can.screenPicture(3, large(3, 300_000), can.state.call!.people.filter((p) => p.id !== "zarife").map((p) => p.entry));
  await until(() => umit.marks.length === 2, "the next one");
  await zarife.look();
  await Bun.sleep(200);
  expect(zarife.marks).toEqual([2]);

  can.turn("screen", false);
  await until(() => umit.screen("can") === undefined, "the screen's end");
  await umit.look();
  await Bun.sleep(200);
  expect(umit.marks).toEqual([2, 3]);
}, 20_000);

test("a camera and a screen of one person go on beside each other: each viewer gets both, only what was taken for them, and one off takes only itself away (Ümit #43556)", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = (await inCall("can", "umit", "zarife")) as [Page, Page, Page];
  await umit.look();
  await zarife.look();
  await can.film();
  const camera = can.camera("can")!;
  await until(() => can.asked === 1, "his camera's turn");
  await can.share();
  const screen = can.screen("can")!;
  await until(() => can.askedScreen === 1, "his screen's turn");
  expect([can.camera("can"), screen === camera]).toEqual([camera, false]);
  // On already: the same one goes on.
  can.turn("camera", true);
  can.picture(1);
  can.screenPicture(2);
  for (const who of [umit, zarife]) {
    await until(() => who.seen.length === 2, `both at ${who.person}'s`);
    expect([...who.seen].sort((a, b) => a.mark - b.mark)).toEqual([{ camera, mark: 1 }, { camera: screen, mark: 2, bytes: 30_000 }]);
  }
  await until(() => can.asked === 2 && can.askedScreen === 2, "the next turn of both");
  expect(can.camera("can")).toBe(camera);

  // Taken before Zarife was shown at his: of neither.
  const early = can.state.call!.people.filter((p) => p.id !== "zarife").map((p) => p.entry);
  await Bun.sleep(300);
  can.picture(3, jpeg(3), early);
  can.screenPicture(4, large(4), early);
  await until(() => umit.marks.includes(3) && umit.marks.includes(4), "both at Umit's");
  await Bun.sleep(150);
  expect(zarife.seen.length).toBe(2);

  // Each has its own limit: a camera's picture as large as a screen's goes to nobody, and its place is not the screen's.
  await Bun.sleep(300);
  can.picture(5, large(5));
  can.picture(6, jpeg(6, { bytes: STEPS[0].most + 1 }));
  can.screenPicture(7, large(7, 100_000));
  await until(() => umit.marks.includes(7), "a large one of the screen");
  // Neither the camera's nor the screen's, as an older page would send it: nothing, and all goes on.
  can.video!.send(new Blob([pictureHeader(can.entries), jpeg(8)]));
  can.say({ type: "camera", on: true, screen: true });
  await pace();
  expect(umit.marks.filter((mark) => [5, 6, 8].includes(mark))).toEqual([]);

  // Off in the middle of a picture of the screen, of which more is to come: the camera goes on.
  can.piece(20_000, new Uint8Array(PIECE_BYTES));
  can.turn("screen", false);
  await until(() => umit.screen("can") === undefined && zarife.screen("can") === undefined, "the screen's end");
  expect(umit.camera("can")).toBe(camera);
  can.piece(12_000, new Uint8Array(PIECE_BYTES));
  await pace();
  can.picture(9);
  await until(() => umit.marks.includes(9) && zarife.marks.includes(9), "his camera after it");

  // And the other way round.
  await can.share();
  expect(can.screen("can")).not.toBe(screen);
  can.turn("camera", false);
  await until(() => umit.camera("can") === undefined, "the camera's end");
  can.picture(10);
  can.screenPicture(11);
  await until(() => umit.marks.includes(11) && zarife.marks.includes(11), "his screen after it");
  expect(umit.marks).not.toContain(10);

  // The connection for pictures gone, both are.
  await can.film();
  await can.share();
  await until(() => umit.camera("can") !== undefined && umit.screen("can") !== undefined, "both again");
  can.video!.close();
  await until(() => umit.camera("can") === undefined && umit.screen("can") === undefined, "the end of both", 500);
}, 20_000);

test("a page that is behind gets the camera of whoever shares in turn with the pieces of their screen", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  umit.draws = false;
  await umit.look();
  await can.film();
  await can.share();
  can.screenPicture(1, large(1, 60_000));
  await until(() => umit.pieces.length === 2, "the first pieces");
  const came: string[] = [];
  for (let n = 0; n < 6; n++) {
    can.picture(2);
    await pace();
    const pieces = umit.pieces.length;
    umit.say({ type: "got" });
    await Bun.sleep(40);
    came.push(umit.pieces.length > pieces ? "piece" : "camera");
  }
  expect(came).toEqual(["camera", "piece", "camera", "piece", "camera", "piece"]);
}, 20_000);

test("a screen's picture goes in small pieces, two on their way at most, in turn with the cameras' pictures", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = (await inCall("can", "umit", "zarife")) as [Page, Page, Page];
  umit.draws = false;
  await umit.look();
  await zarife.film();
  await can.look();
  await can.share();
  await until(() => umit.screen("can") !== undefined && umit.camera("zarife") !== undefined, "both");
  const got = async (): Promise<void> => {
    umit.say({ type: "got" });
    await Bun.sleep(60);
  };
  can.screenPicture(1);
  await until(() => umit.pieces.length === 2, "the first pieces");
  await Bun.sleep(150);
  // Four pieces, of which two are on their way; each but the last was asked for.
  expect([umit.pieces.length, umit.pieces.every((p) => p.length <= PIECE_BYTES), can.more]).toEqual([2, true, 3]);
  zarife.picture(2);
  await Bun.sleep(100);
  expect(umit.marks).toEqual([]);
  await got();
  expect([umit.marks, umit.pieces.length]).toEqual([[2], 2]);
  await got();
  expect([umit.marks, umit.pieces.length]).toEqual([[2], 3]);
  await got();
  expect(umit.seen).toEqual([{ camera: umit.camera("zarife")!, mark: 2 }, { camera: umit.screen("can")!, mark: 1, bytes: 30_000 }]);
  // Off in the middle of one: no more of it comes, and the next is a whole one.
  can.screenPicture(3);
  await got();
  await got();
  can.turn("screen", false);
  await until(() => umit.screen("can") === undefined, "its end");
  const pieces = umit.pieces.length;
  expect(pieces).toBeGreaterThan(0);
  for (let i = 0; i < 4; i++) await got();
  expect([umit.pieces.length, umit.marks]).toEqual([pieces, [2, 1]]);
}, 20_000);

test("pieces that do not add up end the page's pictures, not its sound; it can share again", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  await umit.look();
  const share = async (): Promise<void> => {
    await can.look();
    await can.share();
  };
  const send = (left: number, bytes: number): void => can.piece(left, new Uint8Array(bytes));
  const wrong: [string, () => void][] = [
    ["a small piece that is not the last", () => send(10, 100)],
    ["one larger than a piece", () => send(0, PIECE_BYTES + 1)],
    ["nothing in it", () => send(0, 0)],
    ["a picture too large", () => send(500_000, PIECE_BYTES)],
    ["another count than the first said", () => (send(20_000, PIECE_BYTES), send(20_000, PIECE_BYTES))],
  ];
  for (const [what, act] of wrong) {
    await share();
    act();
    await until(() => can.closed === 4401, what);
    await until(() => umit.screen("can") === undefined, `${what}: gone at hers`);
  }
  expect(umit.seen).toEqual([]);
  const heard = umit.sounds;
  await until(() => umit.sounds > heard + 5, "his voice");
  expect(can.soundClosed).toBeUndefined();
  await share();
  can.screenPicture(1, large(1, 20_000));
  await until(() => umit.marks.length === 1, "his screen again");
}, 20_000);

test("a screen's next picture is asked for once the last one is all out", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  umit.draws = false;
  await umit.look();
  await can.look();
  await can.share();
  await until(() => can.askedScreen === 1, "the first one's turn");
  can.screenPicture(1, large(1, 20_000));
  await until(() => umit.pieces.length === 2, "the first pieces");
  await Bun.sleep(150);
  expect(can.askedScreen).toBe(1);
  umit.say({ type: "got" });
  await until(() => can.askedScreen === 2, "the next one's turn");
  expect(umit.marks).toEqual([1]);
}, 20_000);

test("only the page that has a person's sound opens a channel for pictures, under the same sign-in", async () => {
  hub = startHub({ humans: PEOPLE, calls: { signInMs: 200 } });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  const cem = new Page("cem");
  const refused = async (page: Page, ticket: string, session?: string): Promise<void> => {
    await page.look(ticket, session);
    await until(() => page.closed === 4401, "the refusal");
  };
  await refused(cem, can.ticket);
  await refused(can, "a guess");
  await refused(can, umit.ticket);
  await refused(can, can.ticket, "not a session");
  // One that says nothing, or sends a picture first.
  const silent = new WebSocket(`${hub.url.replace("http", "ws")}/ws/call-video`);
  expect(await new Promise<number>((resolve) => (silent.onclose = (event) => resolve(event.code)))).toBe(4401);
  const eager = new WebSocket(`${hub.url.replace("http", "ws")}/ws/call-video`);
  eager.onopen = () => eager.send(jpeg(1));
  expect(await new Promise<number>((resolve) => (eager.onclose = (event) => resolve(event.code)))).toBe(4401);

  // Moved to another page: off, and the old page's ticket is worth nothing.
  await can.film();
  await umit.look();
  await until(() => umit.camera("can") !== undefined, "his camera");
  const desk = new Page("can");
  await until(() => desk.state.call !== undefined, "the call there");
  expect((await desk.ask("take", { call: desk.state.call!.id })).status).toBe(200);
  await until(() => can.closed === 4001 && can.soundClosed === 4001, "the old page's end");
  await until(() => umit.camera("can") === undefined, "the camera off");
  expect(desk.camera("can")).toBeUndefined();
  await refused(can, can.ticket);
  await desk.film();
  await until(() => umit.camera("can") !== undefined, "his camera on the new page");
}, 20_000);

test("nobody sees a person before that person's page has shown them, nor a picture taken before that", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  await can.film();
  await umit.look();
  await until(() => can.asked === 1, "the first picture's turn");
  const before = can.entries;
  can.prompt = false;
  const zarife = new Page("zarife");
  await ring(umit, zarife);
  await zarife.look();
  await until(() => can.entries.length === 3, "her name");
  const now = can.entries;
  await Bun.sleep(100);
  // Her name is on his page, but not yet said to be shown: also a picture that claims so is not for her.
  can.picture(1, jpeg(1), now);
  await until(() => umit.seen.length === 1, "the picture at Umit's");
  can.show();
  // Taken before it was shown, on its way until after.
  await until(() => can.asked >= 2, "the next one's turn");
  await pace();
  can.picture(2, jpeg(2), before);
  await until(() => umit.seen.length === 2, "the second picture at Umit's");
  await pace();
  can.picture(3, jpeg(3), now);
  await until(() => zarife.seen.length > 0, "a picture at Zarife's");
  await Bun.sleep(100);
  expect(zarife.marks).toEqual([3]);
  expect(umit.marks).toEqual([1, 2, 3]);
}, 20_000);

test("two calls put together: no one sees the other call's cameras before they are shown there, and all stay on", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, eda] = (await inCall("can", "umit", "eda")) as [Page, Page, Page];
  const [zarife, cem, fatma] = (await inCall("zarife", "cem", "fatma")) as [Page, Page, Page];
  for (const page of [can, umit, eda, zarife, cem, fatma]) await page.film();
  can.prompt = false;
  const offer = await can.ask("ring", { to: "zarife" });
  expect((await can.ask("ring", { to: "zarife", merge: offer.merge })).status).toBe(200);
  await until(() => zarife.state.rings.length === 1, "her prompt");
  expect((await zarife.join()).status).toBe(200);
  await until(() => can.entries.length === 6, "the one call");
  const on = (page: Page): string[] => PEOPLE.filter((id) => page.camera(id) !== undefined);
  for (const page of [can, umit, eda, zarife, cem, fatma]) await until(() => on(page).join() === PEOPLE.join(), "six cameras");
  can.picture(1);
  umit.picture(2);
  await until(() => zarife.marks.includes(2) && umit.marks.includes(1), "the first pictures");
  await Bun.sleep(150);
  expect(zarife.marks).toEqual([2]);
  can.show();
  await pace();
  can.picture(3);
  await until(() => zarife.marks.includes(3), "his picture once he was shown her");
}, 20_000);

test("everyone in a full call of eight has a camera on, and sees the seven others", async () => {
  const eight = [...PEOPLE, "gul", "hale"];
  hub = startHub({ humans: eight });
  const all = await inCall(...eight);
  for (const page of all) await page.film();
  for (const page of all) await until(() => eight.every((id) => page.camera(id) !== undefined), `eight cameras at ${page.person}'s`);
  for (const [i, page] of all.entries()) page.picture(i + 1);
  for (const [i, page] of all.entries()) {
    await until(() => page.marks.length === 7, `seven pictures at ${page.person}'s`);
    expect([...page.marks].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8].filter((mark) => mark !== i + 1));
  }
}, 20_000);

test("a page that is behind sees all seven other cameras in turn, not only the quickest", async () => {
  const eight = [...PEOPLE, "gul", "hale"];
  hub = startHub({ humans: eight });
  const all = await inCall(...eight);
  for (const page of all) await page.film();
  const [slow, ...others] = all as [Page, ...Page[]];
  for (const page of others) await until(() => eight.every((id) => page.camera(id) !== undefined), "eight cameras");
  slow.draws = false;
  // One sends ten times as often as the rest; the slow page says every 50 ms that it has drawn one.
  const quick = setInterval(() => others[0]!.picture(1), 90);
  const rest = setInterval(() => others.slice(1).forEach((page, i) => page.picture(i + 2)), 900);
  const drawn = setInterval(() => slow.say({ type: "got" }), 50);
  try {
    await until(() => new Set(slow.marks).size === 7, "a picture of each of the seven");
  } finally {
    for (const timer of [quick, rest, drawn]) clearInterval(timer);
  }
}, 20_000);

test("a page that is behind gets only the newest picture of each camera, and all of the sound", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = (await inCall("can", "umit", "zarife")) as [Page, Page, Page];
  await can.film();
  await umit.film();
  zarife.draws = false;
  await zarife.look();
  await until(() => zarife.camera("umit") !== undefined, "both cameras");
  const big = (mark: number) => jpeg(mark, { bytes: STEPS[0].most });
  const [sounds, from] = [zarife.sounds, performance.now()];
  for (const n of [1, 2, 3, 4, 5]) {
    can.picture(n, big(n));
    umit.picture(10 + n, big(10 + n));
    await pace();
  }
  // Two on their way at most, whatever is sent.
  expect(zarife.seen.length).toBe(2);
  await until(() => umit.marks.length === 5 && can.marks.length === 5, "all of them at the others'");
  for (let i = 0; i < 6; i++) {
    zarife.say({ type: "got" });
    await Bun.sleep(20);
  }
  expect(zarife.marks.slice(2).sort((a, b) => a - b)).toEqual([5, 15]);
  await Bun.sleep(1000);
  // 50 frames of sound a second, none left out.
  const due = (performance.now() - from) / 20;
  expect(Math.abs(zarife.sounds - sounds - due)).toBeLessThan(8);
}, 20_000);

test("what is not a small picture, and what comes faster than a camera takes them, goes to nobody", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  await can.film();
  await umit.look();
  await until(() => can.asked === 1, "the first picture's turn");
  const png = jpeg(1);
  png.set([0x89, 0x50, 0x4e, 0x47]);
  for (const file of [
    png,
    new Uint8Array(0),
    jpeg(2, { bytes: STEPS[0].most + 1 }),
    // A few bytes that say they are a huge picture.
    jpeg(3, { width: 60_000, height: 60_000 }),
    jpeg(4, { width: 321 }),
    jpeg(5, { height: 0 }),
    jpeg(6).slice(0, 12),
  ]) {
    can.picture(0, file);
    await pace();
  }
  // A header that names more people than there are bytes.
  can.video!.send(new Uint8Array([200, 1, 2]));
  can.video!.send("{");
  await pace();
  expect(umit.seen).toEqual([]);
  // The channel goes on.
  can.picture(7);
  await until(() => umit.marks.includes(7), "the good one");
  await Bun.sleep(300);
  umit.seen = [];
  for (let n = 0; n < 60; n++) {
    can.picture(8);
    await Bun.sleep(10);
  }
  await Bun.sleep(100);
  // 0.6 s at 12.5 a second, and the few that may come together.
  expect(umit.seen.length).toBeGreaterThan(4);
  expect(umit.seen.length).toBeLessThan(14);
}, 20_000);

test("whoever leaves or loses the connection is not seen any more, and nothing late of theirs is taken", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = (await inCall("can", "umit", "zarife")) as [Page, Page, Page];
  // The connection for pictures is made again before the Hub saw the old one break, which goes on sending: nothing of
  // that is taken for the new one, and its end does not end the new one.
  await can.film();
  await umit.look();
  const old = can.video!;
  const first = can.camera("can")!;
  const late = setInterval(() => old.readyState === WebSocket.OPEN && can.picture(1, jpeg(1), can.entries, old), 1);
  await can.look();
  can.turn("camera", true);
  await until(() => (umit.camera("can") ?? first) !== first, "his camera again");
  await Bun.sleep(150);
  clearInterval(late);
  expect(umit.seen.filter((s) => s.camera !== first)).toEqual([]);
  can.picture(3);
  await until(() => umit.seen.some((s) => s.camera === umit.camera("can") && s.mark === 3), "his picture");
  expect(old.readyState).toBe(WebSocket.CLOSED);
  umit.seen = [];

  // One waits for a page that is behind when his camera goes off: it is not sent after all.
  umit.draws = false;
  for (const n of [4, 5, 6]) {
    await pace();
    can.picture(n);
  }
  await until(() => umit.marks.length === 2, "two on their way");
  await Bun.sleep(50);
  can.video!.close();
  await until(() => umit.camera("can") === undefined, "the picture gone", 500);
  for (let i = 0; i < 3; i++) umit.say({ type: "got" });
  await Bun.sleep(150);
  expect(umit.marks).toEqual([4, 5]);

  // The sound's connection breaks: he is not seen either, while he is still in the call.
  await can.film();
  await until(() => umit.camera("can") !== undefined, "his camera again");
  can.sound!.close();
  await until(() => umit.camera("can") === undefined && can.closed !== undefined, "the picture gone", 500);
  expect(umit.entries.length).toBe(3);
  // Nor is a channel for pictures opened again before his sound is back.
  await can.look();
  await until(() => can.closed === 4401, "the refusal");
  await can.hear(can.ticket);
  await can.film();

  await zarife.film();
  await until(() => umit.camera("zarife") !== undefined, "her camera");
  await zarife.hangUp();
  await until(() => umit.entries.length === 2 && zarife.closed === 4000, "her leaving", 500);
}, 20_000);

test("someone taken out of the room, or signed out, stops sending and getting pictures", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = ["can", "umit", "zarife"].map((id) => new Page(id)) as [Page, Page, Page];
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#team", text: "our room" });
  const room = message.conversationId as string;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: ["umit", "zarife"] });
  expect((await can.ask("room", { room })).status).toBe(200);
  await until(() => umit.state.rings.length === 1 && zarife.state.rings.length === 1, "the prompts");
  await umit.join();
  await zarife.join();
  await until(() => can.entries.length === 3 && umit.entries.length === 3, "all three");
  for (const page of [can, umit, zarife]) await page.film();
  await until(() => can.camera("zarife") !== undefined, "the cameras");
  can.picture(1);
  umit.picture(2);
  zarife.picture(3);
  await until(() => zarife.marks.length === 2 && can.marks.length === 2, "the pictures");

  await post(hub, `/api/conversations/${room}/leave`, "umit", { from: "umit" });
  await until(() => umit.closed === 4000 && can.camera("umit") === undefined, "her end", 4000);
  umit.seen = [];
  can.picture(4);
  await until(() => zarife.marks.includes(4), "his picture at the others'");
  expect(umit.seen).toEqual([]);

  await fetch(`${hub.url}/api/auth/logout`, { method: "POST", headers: hub.as("zarife") });
  await until(() => zarife.closed === 4000 && can.camera("zarife") === undefined, "her end", 4000);
}, 20_000);

test("a page still open from before an update is told to reload, and the others go on (Codex #43883)", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = ["can", "umit"].map((id) => new Page(id)) as [Page, Page];
  await can.ask("ring", { to: "umit" });
  await until(() => umit.state.rings.length === 1, "the prompt");
  await umit.join();
  await until(() => can.entries.length === 2, "both");
  umit.old = true;
  await umit.look();
  umit.say({ type: "camera", on: true });
  await until(() => umit.notices.some((n) => n.includes("reload it")), "the word to reload");
  await can.film();
  await Bun.sleep(200);
  expect([can.notices.filter((n) => n.includes("reload")), can.closed, umit.closed]).toEqual([[], undefined, undefined]);
}, 20_000);

/** `page` knows of larger pictures, sees cameras `side` wide, and films as large as it is asked to. */
async function sharp(page: Page, side: number, slow = 0): Promise<void> {
  Object.assign(page, { larger: true, films: true, slow });
  await page.film();
  page.say({ type: "gives", side: 640 });
  page.wants(side);
}
const lately = async (page: Page, ms = 800): Promise<number[]> => {
  page.sides = [];
  await Bun.sleep(ms);
  return [...new Set(page.sides)].sort((a, b) => a - b);
};

test("each viewer gets a camera as large as they see it and their line carries: one on a slow line, or with an older page, has the small ones and nobody else has less for it", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife, cem] = (await inCall("can", "umit", "zarife", "cem")) as [Page, Page, Page, Page];
  await sharp(can, 320);
  await umit.look();
  await zarife.look();
  await cem.look();
  await until(() => [umit, zarife, cem].every((p) => p.camera("can") !== undefined), "his camera");
  // Umit has a good line, Zarife one of 1 Mbit/s; Cem's page is from before.
  Object.assign(umit, { larger: true });
  Object.assign(zarife, { larger: true, slow: 0.008 });
  umit.wants(640);
  zarife.wants(640);
  await until(() => umit.sides.includes(640), "the large ones at Umit's", 10_000);
  // First what the small ones say of the line, then a step at a time.
  expect([umit.sides[0], [...new Set(umit.sides)]]).toEqual([320, [320, 480, 640]]);
  expect(await lately(umit)).toEqual([640]);
  zarife.seen = [];
  expect([await lately(zarife), await lately(cem)]).toEqual([[320], [320]]);
  expect(zarife.seen.length).toBeGreaterThan(4);
  expect(cem.clocks).toBe(0);

  // Seen small, and large again: at once, as the line was good all the time.
  umit.wants(320);
  await Bun.sleep(150);
  expect(await lately(umit)).toEqual([320]);
  expect(can.askedSides.slice(-5)).toEqual([320, 320, 320, 320, 320]);
  umit.wants(640);
  await Bun.sleep(150);
  expect(await lately(umit)).toEqual([640]);

  // Beside a shared screen all are small, and large again after it.
  await can.share();
  await Bun.sleep(150);
  expect(await lately(umit)).toEqual([320]);
  can.turn("screen", false);
  await until(() => umit.screen("can") === undefined, "the screen's end");
  await Bun.sleep(300);
  expect(await lately(umit)).toEqual([640]);

  // His line gets slow: the first that is late says so, and from then on they are small. Few are on their way by then.
  umit.slow = 0.008;
  umit.sides = [];
  await until(() => umit.sides.includes(320), "the small ones", 1500);
  expect(umit.sides.filter((side) => side > 320).length).toBeLessThan(6);
  expect(await lately(umit, 3000)).toEqual([320]);
}, 40_000);

test("a page that sends slowly, or says it can make only small pictures, is asked for no larger ones", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  await sharp(umit, 640);
  await can.film();
  Object.assign(can, { larger: true });
  can.say({ type: "gives", side: 640 });
  umit.wants(640);
  // As on a line of 1 Mbit/s: a small frame is there at once, the picture right after it 80 ms later.
  const slowly = setInterval(() => {
    can.say({ type: "sending", at: performance.now() });
    setTimeout(() => can.picture(1, usual(320)), 80);
  }, 150);
  try {
    await Bun.sleep(5000);
    expect([...new Set(can.askedSides)]).toEqual([320]);
  } finally {
    clearInterval(slowly);
  }
  // Umit's page can make them, until a backdrop takes too long.
  can.wants(640);
  await until(() => umit.askedSides.includes(640), "the large ones", 10_000);
  umit.say({ type: "gives", side: 320 });
  await Bun.sleep(150);
  umit.askedSides = [];
  expect(await lately(can)).toEqual([320]);
  expect([...new Set(umit.askedSides)]).toEqual([320]);
}, 40_000);

test("a larger picture goes to nobody unless it was asked for and is within its step's bounds", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  await can.film();
  Object.assign(can, { larger: true });
  can.say({ type: "gives", side: 640 });
  Object.assign(umit, { larger: true });
  await umit.look();
  await until(() => umit.camera("can") !== undefined, "his camera");
  umit.wants(640);
  can.stepPicture(640);
  can.stepPicture(480);
  await Bun.sleep(150);
  expect(umit.sides).toEqual([]);
  const film = setInterval(() => can.stepPicture(320), 125);
  await until(() => can.askedSides.includes(480), "480", 10_000);
  umit.sides = [];
  // Asked for 480: not one that is larger than it says, in pixels or bytes; then a right one.
  can.stepPicture(480, usual(640));
  can.stepPicture(480, jpeg(1, { width: 480, height: 360, bytes: STEPS[1].most + 1 }));
  await Bun.sleep(100);
  clearInterval(film);
  expect(umit.sides).not.toContain(640);
  expect(umit.sides).not.toContain(480);
  await until(() => can.askedSides.filter((side) => side === 480).length > 2, "the next one's turn");
  can.stepPicture(480);
  await until(() => umit.sides.includes(480), "a right one");
}, 30_000);

test("the more cameras are on, the smaller they are at most, and the less one page can send the others", async () => {
  const seven = [...PEOPLE, "gul"];
  hub = startHub({ humans: seven });
  const all = await inCall(...seven);
  const [can, ...others] = all as [Page, ...Page[]];
  for (const page of all) await sharp(page, 640);
  for (const page of all) await until(() => seven.every((id) => page.camera(id) !== undefined), "seven cameras");
  for (const page of all) page.wants(640);
  await Bun.sleep(5000);
  for (const page of all) expect(await lately(page, 300)).toEqual([320]);
  // Five of them: the next step, not the last.
  await others[4]!.hangUp();
  await others[5]!.hangUp();
  await until(() => others[0]!.sides.includes(480), "the next step", 10_000);
  await Bun.sleep(3000);
  expect(await lately(others[0]!)).toEqual([480]);

  // One sends as much as a small picture may have, as often as it may: only part of it is passed on, and the others' go on.
  can.films = false;
  await Bun.sleep(300);
  const id = others[0]!.camera("can")!;
  others[0]!.seen = [];
  const from = performance.now();
  const flood = setInterval(() => can.picture(9, jpeg(9, { bytes: STEPS[0].most })), 40);
  await Bun.sleep(4000);
  clearInterval(flood);
  const [mine, rest] = [others[0]!.seen.filter((s) => s.camera === id).length, others[0]!.seen.filter((s) => s.camera !== id).length];
  // 0.8 MB a second with five cameras, and half a second of it at once.
  expect(mine * STEPS[0].most).toBeLessThan((performance.now() - from + 600) * 800);
  expect(rest).toBeGreaterThan(3 * 4 * 6);
}, 60_000);

/** Can films for `viewers`, who want him large, on good lines but for what `how` says. */
async function filmed(viewers: string[], how: (page: Page) => void = () => {}): Promise<[Page, ...Page[]]> {
  hub = startHub({ humans: PEOPLE });
  const [can, ...others] = (await inCall("can", ...viewers)) as [Page, ...Page[]];
  await sharp(can, 320);
  for (const page of others) {
    await page.look();
    await until(() => page.camera("can") !== undefined, "his camera");
    page.larger = true;
    how(page);
    page.wants(640);
  }
  return [can, ...others];
}

test("a page that stops drawing, or whose clock is wrong, gets only so many pictures, however good its line was (review of #115)", async () => {
  const [, umit, zarife] = await filmed(["umit", "zarife"], (page) => {
    // All at once by her clock, which stands still.
    if (page.person === "zarife") page.clock = () => 1e12;
  });
  await until(() => umit!.sides.includes(640), "the large ones", 10_000);
  await Bun.sleep(500);
  for (const page of [umit!, zarife!]) Object.assign(page, { draws: false, bytes: 0, seen: [] });
  await Bun.sleep(3000);
  for (const page of [umit!, zarife!]) {
    expect([page.person, page.seen.length <= 8, page.bytes <= 40_000]).toEqual([page.person, true, true]);
  }
}, 30_000);

test("a page is not taken for quick by pictures nobody asked for, nor by times that cannot be", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, cem, umit] = (await inCall("can", "cem", "umit")) as [Page, Page, Page];
  await umit.look();
  umit.larger = true;
  let turn = 1;
  for (const page of [can, cem]) {
    await page.film();
    page.larger = true;
    page.say({ type: "gives", side: 640 });
  }
  await until(() => umit.camera("cem") !== undefined && umit.camera("can") !== undefined, "both cameras");
  umit.wants(640);
  // What each is asked for takes 80 ms, as on 1 Mbit/s. Between those Can sends others at once; Cem's times jump.
  const slowly = setInterval(() => {
    can.say({ type: "sending", at: performance.now() });
    cem.say({ type: "sending", at: (turn = -turn) * 1e12 });
    setTimeout(() => {
      can.picture(1, usual(320));
      cem.picture(1, usual(320));
      for (let i = 0; i < 4; i++) can.stepPicture(640);
    }, 80);
  }, 150);
  await Bun.sleep(5000);
  clearInterval(slowly);
  expect([[...new Set(can.askedSides)], [...new Set(cem.askedSides)]]).toEqual([[320], [320]]);
}, 30_000);

test("a camera turned off and on again may not send more for it", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit] = (await inCall("can", "umit")) as [Page, Page];
  await umit.look();
  await can.film();
  const from = performance.now();
  const flood = setInterval(() => {
    can.turn("camera", false);
    can.turn("camera", true);
    for (let i = 0; i < 4; i++) can.picture(9, jpeg(9, { bytes: STEPS[0].most }));
  }, 100);
  await Bun.sleep(3000);
  clearInterval(flood);
  expect(umit.bytes).toBeLessThan((performance.now() - from + 600) * 1000);
}, 20_000);

test("no larger picture has more than may be on its way at once, whatever its page writes", async () => {
  const [can, umit] = (await filmed(["umit"], (page) => (page.slow = 0.0008))) as [Page, Page];
  await until(() => umit.sides.includes(640), "the large ones", 10_000);
  can.films = false;
  await Bun.sleep(300);
  umit.bytes = 0;
  const write = async (bytes: number): Promise<void> => {
    const huge = setInterval(() => can.stepPicture(640, jpeg(1, { width: 640, height: 480, bytes })), 66);
    await Bun.sleep(1000);
    clearInterval(huge);
  };
  await write(36_001);
  await write(150_000);
  expect(umit.bytes).toBe(0);
  await write(26_000);
  expect(umit.bytes).toBeGreaterThan(5 * 26_000);
}, 30_000);

test("someone who changes all the time how large they see a camera does not have its page asked all the more", async () => {
  const [can, umit] = (await filmed(["umit"])) as [Page, Page];
  await until(() => umit.sides.includes(640), "the large ones", 10_000);
  can.asked = 0;
  for (let i = 0; i < 400; i++) {
    umit.wants(i % 2 ? 640 : 320);
    if (i % 20 === 0) await Bun.sleep(20);
  }
  await Bun.sleep(200);
  // 0.6 s of 15 a second and of 8, and those asked ahead.
  expect(can.asked).toBeLessThan(40);
}, 30_000);

test("pictures said to be drawn in another order than they came do not count for a slow line", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, cem, umit] = (await inCall("can", "cem", "umit")) as [Page, Page, Page];
  await sharp(can, 320);
  await sharp(cem, 320);
  await umit.look();
  await until(() => umit.camera("can") !== undefined && umit.camera("cem") !== undefined, "both cameras");
  // 10 Mbit/s. A small picture behind a large one is drawn first.
  Object.assign(umit, { larger: true, slow: 0.0008 });
  const held: Parameters<Page["sayGot"]>[0][] = [];
  umit.sayGot = (got) => {
    held.push(got);
    const say = (): void => held.splice(0).reverse().forEach((one) => umit.say(one));
    if (held.length > 1) say();
    else setTimeout(say, 30);
  };
  umit.say({ type: "wants", sides: { [umit.camera("can")!]: 640, [umit.camera("cem")!]: 320 } });
  await until(() => umit.sides.includes(640), "the large ones", 10_000);
  await Bun.sleep(1000);
  expect(await lately(umit, 3000)).toEqual([320, 640]);
}, 30_000);

test("a page is asked for its clock also while pictures are always on their way, and again when it did not answer", async () => {
  const [can, umit, zarife] = (await filmed(["umit", "zarife"], (page) => {
    if (page.person === "zarife") page.answersClock = false;
    // More comes for her than her line takes: 0.5 Mbit/s.
    if (page.person === "umit") page.slow = 0.016;
  })) as [Page, Page, Page];
  await Bun.sleep(1500);
  zarife.answersClock = true;
  umit.clocks = 0;
  await Bun.sleep(4000);
  expect(umit.clocks).toBeGreaterThan(2);
  await until(() => zarife.sides.includes(640), "the large ones", 12_000);
  expect(can.askedSides).toContain(640);
}, 40_000);

test("when a shared screen ends, or cameras go off, the larger pictures are asked for at once", async () => {
  const [can, umit] = (await filmed(["umit"])) as [Page, Page];
  await until(() => umit.sides.includes(640), "the large ones", 10_000);
  await can.share();
  await Bun.sleep(300);
  // A page says only of whom it has not said so yet that it has shown them.
  can.prompt = umit.prompt = false;
  can.films = false;
  await Bun.sleep(300);
  can.askedSides = [];
  can.turn("screen", false);
  await until(() => can.askedSides.includes(640), "the question", 500);
}, 30_000);

test("a phone makes one size at a time: the larger one where everyone's line carries it, else the small one for all", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, umit, zarife] = (await inCall("can", "umit", "zarife")) as [Page, Page, Page];
  await sharp(can, 320);
  can.say({ type: "gives", side: 480, one: true });
  for (const page of [umit, zarife]) {
    await page.look();
    await until(() => page.camera("can") !== undefined, "his camera");
    page.larger = true;
  }
  // Umit sees him large and Zarife small, both on good lines.
  umit.wants(640);
  zarife.wants(320);
  await until(() => umit.sides.includes(480), "the larger ones", 10_000);
  await Bun.sleep(300);
  can.askedSides = [];
  expect([await lately(umit), await lately(zarife)]).toEqual([[480], [480]]);
  expect([...new Set(can.askedSides)]).toEqual([480]);
  // Her line gets slow: small ones for both, and only those.
  zarife.slow = 0.008;
  await until(() => can.askedSides.at(-1) === 320, "the small ones", 3000);
  await Bun.sleep(300);
  can.askedSides = [];
  expect([await lately(umit), await lately(zarife)]).toEqual([[320], [320]]);
  expect([...new Set(can.askedSides)]).toEqual([320]);
}, 40_000);

test("what is on its way to a quick line holds the sound up for 0.3 s at most, should it fall to 1 Mbit/s", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, cem, umit] = (await inCall("can", "cem", "umit")) as [Page, Page, Page];
  await sharp(can, 320);
  await sharp(cem, 320);
  await umit.look();
  await until(() => umit.camera("can") !== undefined && umit.camera("cem") !== undefined, "both cameras");
  umit.larger = true;
  umit.wants(640);
  await until(() => umit.sides.filter((side) => side === 640).length > 20, "the large ones of both", 10_000);
  // From now on nothing is drawn: what still comes had been sent already, or goes out before the Hub can know.
  for (let i = 0; i < 5; i++) {
    Object.assign(umit, { draws: false, bytes: 0 });
    await Bun.sleep(400);
    expect(umit.bytes).toBeLessThanOrEqual(36_000);
    umit.draws = true;
    umit.say({ type: "got" });
    umit.say({ type: "got" });
    await Bun.sleep(300);
  }
}, 30_000);

test("a picture that comes when the last viewer has just left does not count for a slow line", async () => {
  const [can, umit] = (await filmed(["umit"])) as [Page, Page];
  await until(() => umit.sides.includes(640), "the large ones", 10_000);
  can.films = false;
  await Bun.sleep(300);
  umit.video!.close();
  await Bun.sleep(150);
  can.stepPicture(640);
  await Bun.sleep(150);
  can.films = true;
  umit.sides = [];
  await umit.look();
  umit.wants(640);
  can.stepPicture(320);
  // Her new line goes up a step every 2 s; his would be tried again only after 10.
  await until(() => umit.sides.includes(640), "the large ones again", 8000);
}, 40_000);

test("a camera that is on and has sent nothing yet does not count for a slow line", async () => {
  hub = startHub({ humans: PEOPLE });
  const [can, cem, umit] = (await inCall("can", "cem", "umit")) as [Page, Page, Page];
  await sharp(can, 320);
  await umit.look();
  await until(() => umit.camera("can") !== undefined, "his camera");
  umit.larger = true;
  umit.wants(640);
  await until(() => umit.sides.includes(640), "the large ones", 10_000);
  can.turn("camera", false);
  await until(() => umit.camera("can") === undefined, "its end");
  await cem.film();
  await until(() => umit.camera("cem") !== undefined, "the other camera");
  umit.wants(640);
  await Bun.sleep(100);
  umit.sides = [];
  Object.assign(cem, { larger: true, films: true });
  cem.say({ type: "gives", side: 640 });
  cem.stepPicture(320);
  await until(() => umit.sides.includes(640), "the large ones of the other", 8000);
}, 40_000);
