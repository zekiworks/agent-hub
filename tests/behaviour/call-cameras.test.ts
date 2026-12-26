// Cameras and shared screens in a voice call, seen from the Hub's people's pages: who gets whose pictures and from when, that
// everyone's may be on, both of one person too, that what is off leaves nothing behind, and that a page that is behind gets fewer pictures and all the sound.
import { afterEach, expect, test } from "bun:test";
import type { CallState, PictureSource } from "@agent-bus/protocol";
import { CAMERA_PICTURE, MAX_PICTURE_BYTES, PIECE_BIT, PIECE_BYTES, SCREEN_PIECE, pictureHeader } from "../../packages/server/src/call-video";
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
        if (frame.type === "more") this.more++;
        else if (frame.of === "screen") this.askedScreen++;
        else this.asked++;
        return;
      }
      const data = new DataView(event.data as ArrayBuffer);
      const id = data.getUint32(0, true);
      if (id < PIECE_BIT) this.seen.push({ camera: id, mark: data.getUint8(4 + 30) });
      else {
        // A piece of a screen's picture: its mark is in the first, and it is seen with the last.
        this.pieces.push(new Uint8Array(event.data as ArrayBuffer, 8));
        if (data.getUint32(4, true) === 0) this.seen.push({ camera: id - PIECE_BIT, mark: this.pieces[0]![30]!, bytes: this.pieces.splice(0).reduce((n, p) => n + p.length, 0) });
      }
      if (this.draws) this.say({ type: "got" });
    };
    ws.onclose = (event) => {
      if (this.video === ws) this.closed = event.code;
    };
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    ws.send(JSON.stringify({ type: "auth", session, ticket, ...(this.old ? {} : { pictures: 2 }) }));
    return ws;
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
  can.picture(6, jpeg(6, { bytes: MAX_PICTURE_BYTES + 1 }));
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
  const big = (mark: number) => jpeg(mark, { bytes: MAX_PICTURE_BYTES });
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
    jpeg(2, { bytes: MAX_PICTURE_BYTES + 1 }),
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
