// What is taken for a person in a dark picture (packages/server/ui/dressing.ts; Ümit #43000, Codex #43021).
import { expect, test } from "bun:test";
import path from "node:path";
import { whereIs, type Pixels } from "../packages/server/ui/dressing";
import { fineFinder } from "../packages/server/ui/fine";
import { personFinder, type PersonFinder } from "../packages/server/ui/person";

const finder = personFinder(await Bun.file(path.join(import.meta.dir, "../packages/server/ui/person.bin")).arrayBuffer());

/** An empty dark room with a brighter patch, and a camera's noise. */
function room(x: number, y: number, width: number, height: number, light: number): Pixels {
  let seed = 2808016945;
  const data = new Uint8ClampedArray(320 * 240 * 4);
  for (let i = 0; i < data.length; i += 4) {
    const [px, py] = [(i / 4) % 320, Math.floor(i / 4 / 320)];
    const inside = px >= x && px < x + width && py >= y && py < y + height;
    for (let c = 0; c < 3; c++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      data[i + c] = 5 + (inside ? light : 0) + 12 * (seed / 2 ** 32 - 0.5);
    }
    data[i + 3] = 255;
  }
  return { width: 320, height: 240, data };
}

test("a patch of light in an empty dark room is no person, nor in the pictures after it", async () => {
  // The first two the network, asked once, took for one: half sure of it, and quite sure.
  for (const [name, picture] of [["half sure", room(0, 0, 78, 135, 65)], ["quite sure", room(0, 60, 78, 60, 20)], ["dark", room(0, 0, 0, 0, 0)]] as const) {
    const first = await whereIs(finder, picture);
    const second = await whereIs(finder, picture, first.found);
    expect([name, Math.max(...first.person), Math.max(...second.person), second.nobody]).toEqual([name, 0, 0, "dark"]);
  }
});

const WIDE = { width: 512, height: 320 };
const grey = (width: number, height: number): Pixels => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(128) });
/** The finer finder, which says each time what is next in `says`, by row and column. */
const fineOne = (...says: ((x: number, y: number) => number)[]): PersonFinder => ({
  ...WIDE,
  fine: true,
  find: async () => {
    const say = says.shift()!;
    return Float32Array.from({ length: WIDE.width * WIDE.height }, (_, i) => say(i % WIDE.width, Math.floor(i / WIDE.width)));
  },
});
const person = (x: number): number => (x > 200 && x < 300 ? 1 : x > 180 && x < 320 ? 0.35 : 0);

test("nothing of the room shows where a person was a picture ago: once they are gone, and once they have moved (Codex #46880)", async () => {
  // Gone, with a trace of doubt in the empty room.
  const gone = fineOne(person, () => 0.1, () => 0.1);
  const first = await whereIs(gone, grey(640, 480));
  expect(first.nobody).toBeUndefined();
  const second = await whereIs(gone, grey(640, 480), first.found);
  expect([second.nobody, Math.max(...second.person), Math.max(...second.found)]).toEqual(["away", 0, 0]);
  expect(Math.max(...(await whereIs(gone, grey(640, 480), second.found)).person)).toBe(0);

  const moved = fineOne(person, (x) => person(x - 200));
  const there = await whereIs(moved, grey(640, 480));
  const here = await whereIs(moved, grey(640, 480), there.found);
  expect(here.nobody).toBeUndefined();
  // The left half, where they were.
  expect(Math.max(...here.person.filter((_, i) => i % 640 < 400))).toBe(0);
});

/** A worker of a test's own; `last` is the newest. */
class StandIn {
  static last: StandIn;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string; preventDefault(): void }) => void) | null = null;
  constructor() {
    StandIn.last = this;
  }
  postMessage(): void {}
  terminate(): void {}
}
const withWorker = async (worker: unknown, run: () => Promise<void> | void): Promise<void> => {
  const { Worker } = globalThis;
  Object.assign(globalThis, { Worker: worker });
  try {
    await run();
  } finally {
    Object.assign(globalThis, { Worker });
  }
};

test("a finer finder that was closed says nothing any more; one that fails is gone, and fails the picture it had (antigravity-benchmark #46879)", () =>
  withWorker(StandIn, async () => {
    let gone = 0;
    const closed = fineFinder(true, () => undefined, () => gone++);
    const late = StandIn.last.onerror!;
    closed.close();
    expect(StandIn.last.onerror).toBeNull();
    expect([typeof late, gone]).toEqual(["function", 0]);
    let finder: PersonFinder | undefined;
    fineFinder(false, (ready) => (finder = ready), () => gone++);
    StandIn.last.onmessage!({ data: WIDE });
    const asked = finder!.find(new Float32Array(3));
    StandIn.last.onerror!({ message: "lost", preventDefault: () => undefined });
    await expect(asked).rejects.toThrow("closed");
    expect(gone).toBe(1);
  }));

test("where a worker may start none, the plain cut-out does it all (antigravity-benchmark #46879)", async () => {
  const kept = { postMessage: globalThis.postMessage, onmessage: globalThis.onmessage, fetch: globalThis.fetch, OffscreenCanvas: (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas };
  const said: unknown[] = [];
  Object.assign(globalThis, { postMessage: (what: unknown) => said.push(what), fetch: async () => new Response(Bun.file(path.join(import.meta.dir, "../packages/server/ui/person.bin"))), OffscreenCanvas: class {} });
  try {
    await withWorker(
      class {
        constructor() {
          throw new Error("no workers here");
        }
      },
      async () => {
        await import("../packages/server/ui/backdrop-worker");
        for (let i = 0; i < 17; i++) await (globalThis.onmessage as unknown as (event: { data: unknown }) => Promise<void>)({ data: { picture: grey(320, 240), mirrored: false } });
      }
    );
    // Not one failed, and once it was tried the page is told not to try again.
    expect(said.map((one) => (one as { others?: Pixels }).others?.width)).toEqual(Array(17).fill(320));
    expect([said[0], said.at(-1)]).toMatchObject([{ nobody: "away", plain: false }, { nobody: "away", plain: true }]);
  } finally {
    Object.assign(globalThis, kept);
  }
});
