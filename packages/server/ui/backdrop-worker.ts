// Puts a blur or a wallpaper behind the person in my camera's pictures (backdrop.ts), off the page, whose sound must not
// wait for it.
import { blurred, compose, turned, whereIs, type Pixels } from "./dressing";
import { personFinder, type PersonFinder } from "./person";

/**
 * A picture of my camera; `wallpaper`: what stands behind me from now on (null: my room, blurred). `mirrored`: I see myself
 * as in a mirror.
 */
export interface DressJob {
  picture: Pixels;
  wallpaper?: Pixels | null;
  mirrored: boolean;
}
/**
 * The picture for the others, and mine where it is another one: the page turns it round, and a wallpaper has words.
 * `nobody`: only the backdrop is in it.
 */
export type Dressed = { others: Pixels; mine?: Pixels; nobody?: "dark" | "away" } | "failed";

declare const self: { onmessage: (event: MessageEvent<DressJob>) => void; postMessage(dressed: Dressed, moved?: ArrayBuffer[]): void };

let finder: Promise<PersonFinder> | undefined;
let wallpaper: Pixels | null = null;
let before: Float32Array | undefined;

self.onmessage = async ({ data: { picture, wallpaper: next, mirrored } }) => {
  try {
    if (next !== undefined) wallpaper = next;
    const { person, found, nobody } = whereIs(await (finder ??= load()), picture, before);
    before = found;
    const others = compose(picture, person, wallpaper ?? blurred(picture, person));
    if (!wallpaper || !mirrored) return self.postMessage({ others, nobody }, [others.data.buffer]);
    const mine = compose(picture, person, turned(wallpaper));
    self.postMessage({ others, mine, nobody }, [others.data.buffer, mine.data.buffer]);
  } catch (error) {
    console.error(error);
    self.postMessage("failed");
  }
};

async function load(): Promise<PersonFinder> {
  const res = await fetch("/person.bin");
  if (!res.ok) throw new Error(`person.bin: HTTP ${res.status}`);
  return personFinder(await res.arrayBuffer());
}
