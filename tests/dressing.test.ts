// What is taken for a person in a dark picture (packages/server/ui/dressing.ts; Ümit #43000, Codex #43021).
import { expect, test } from "bun:test";
import path from "node:path";
import { whereIs, type Pixels } from "../packages/server/ui/dressing";
import { personFinder } from "../packages/server/ui/person";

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
