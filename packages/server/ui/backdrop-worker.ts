// Puts a blur or a wallpaper behind the person in my camera's pictures (backdrop.ts), off the page, whose sound must not
// wait for it.
import { blurred, cleaned, compose, turned, whereIs, type Pixels } from "./dressing";
import { fineFinder } from "./fine";
import { personFinder, type PersonFinder } from "./person";

/**
 * A picture of my camera; `wallpaper`: what stands behind me from now on (null: my room, blurred). `mirrored`: I see myself
 * as in a mirror.
 */
export interface DressJob {
  picture: Pixels;
  wallpaper?: Pixels | null;
  mirrored: boolean;
  /** The finer cut-out is not for this page (Dressed.plain). */
  plain?: boolean;
}
/**
 * The picture for the others, and mine where it is another one: the page turns it round, and a wallpaper has words.
 * `nobody`: only the backdrop is in it. `plain`: the finer cut-out was tried and does not work here.
 */
export type Dressed = { others: Pixels; mine?: Pixels; nobody?: "dark" | "away"; plain?: boolean } | "failed";

declare const self: { onmessage: (event: MessageEvent<DressJob>) => void; postMessage(dressed: Dressed, moved?: ArrayBuffer[]): void };

let plain: Promise<PersonFinder> | undefined;
/** The finer one for pictures of this shape, `finder` once it is ready; until then, and where there is none, the plain one. */
let fine: { finder?: PersonFinder; close(): void } | undefined;
/** It gets ready only after so many pictures: until the first are there, everything else waits for the processor. */
const FINE_AFTER = 15;
let made = 0;
let noFine = typeof Worker !== "function" || typeof OffscreenCanvas !== "function";
let wallpaper: Pixels | null = null;
/** Whether the last picture was, as a phone's is. */
let upright: boolean | undefined;
let before: Float32Array | undefined;

self.onmessage = async ({ data: { picture, wallpaper: next, mirrored, plain: onlyPlain } }) => {
  try {
    if (next !== undefined) wallpaper = next;
    noFine ||= !!onlyPlain;
    const { person, found, nobody } = await find(picture);
    before = found;
    const clean = cleaned(picture, person);
    const others = compose(clean, person, wallpaper ?? blurred(picture, person));
    if (!wallpaper || !mirrored) return self.postMessage({ others, nobody, plain: noFine }, [others.data.buffer]);
    const mine = compose(clean, person, turned(wallpaper));
    self.postMessage({ others, mine, nobody, plain: noFine }, [others.data.buffer, mine.data.buffer]);
  } catch (error) {
    console.error(error);
    self.postMessage("failed");
  }
};

async function find(picture: Pixels): ReturnType<typeof whereIs> {
  // Turned round, what was there before says nothing.
  const turnedRound = upright !== undefined && upright !== picture.height > picture.width;
  upright = picture.height > picture.width;
  if (turnedRound) before = undefined;
  if (!noFine && (!fine || turnedRound) && ++made > FINE_AFTER) {
    fine?.close();
    try {
      const next: NonNullable<typeof fine> = fineFinder(upright, (finder) => (next.finder = finder), () => (noFine = true));
      fine = next;
    } catch (error) {
      // A browser that lets a worker start none.
      console.info("Backgrounds go on with the plain cut-out:", error);
      noFine = true;
    }
  }
  if (!noFine && fine?.finder) {
    try {
      return await whereIs(fine.finder, picture, before);
    } catch {
      // It is gone, and the plain one takes this picture too.
    }
  }
  return whereIs(await (plain ??= load()), picture, before);
}

async function load(): Promise<PersonFinder> {
  const res = await fetch("/person.bin");
  if (!res.ok) throw new Error(`person.bin: HTTP ${res.status}`);
  return personFinder(await res.arrayBuffer());
}
