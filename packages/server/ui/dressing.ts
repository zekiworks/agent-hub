// A blur or a wallpaper behind the person of a picture (backdrop-worker.ts). Plain arrays only: an iPhone's canvas has no
// blur.
import type { PersonFinder } from "./person";

export interface Pixels {
  width: number;
  height: number;
  /** Red, green, blue and opacity of each pixel, by row. */
  data: Uint8ClampedArray<ArrayBuffer>;
}

/**
 * In the dark the network finds nobody, so it gets the picture this bright on average (0 to 1), made at most so many times
 * brighter: a portrait with a twentieth of its light and a camera's noise kept 98% of its person, not none. Brighter still,
 * the noise hid them (Ümit #43000).
 */
const LIGHT = 110 / 255;
const MOST_LIGHT = 8;
/**
 * Made brighter, a patch of light in an empty room could be taken for a person: such a picture is looked at twice, the
 * second time mirrored and less bright, and only what is found both times counts (Codex #43021). In 260 drawn empty dark
 * rooms some of the room showed in 37 with one look, in 8 with two and SURE, in 19 with the picture as it is; portraits
 * kept their person.
 */
const LESS_LIGHT = 60 / 255;
/** Of a person this part of the picture at least is this certain; else what was found is none. */
const SURE = 0.9;
const SURE_PART = 0.01;
/** Nearer than this to none or to all, there is nothing to be unsure of. */
const CERTAIN = 0.02;
/** On average darker than this, a picture in which nobody is found is a dark one. */
const DARK = 40 / 255;

/**
 * For each pixel of `picture` how much of it is the `person`, 0 to 1. `found`: how surely each of the network's pixels is,
 * for the next picture's `before`. `nobody`: there is no person, for want of light or of one.
 */
export async function whereIs(finder: PersonFinder, picture: Pixels, before?: Float32Array): Promise<{ person: Float32Array; found: Float32Array; nobody?: "dark" | "away" }> {
  // Stretched to the network's shape: with bars beside an upright picture it found the person less well (0.83 of the
  // area right, not 0.96).
  const small = new Float32Array(finder.width * finder.height * 3);
  resample(picture.data, picture.width, picture.height, 4, small, finder.width, finder.height, 3, 1 / 255);
  const light = small.reduce((all, value) => all + value, 0) / small.length;
  const lit = (wanted: number): Float32Array => {
    const times = Math.min(MOST_LIGHT, Math.max(1, wanted / Math.max(light, 0.001)));
    return times === 1 ? small : small.map((value) => Math.min(1, value * times));
  };
  // The finder gives the same array each time.
  let sure: Float32Array = (await finder.find(lit(LIGHT))).slice();
  if (light < LESS_LIGHT) {
    const again = mirror(await finder.find(mirror(lit(LESS_LIGHT), finder.width, 3)), finder.width, 1);
    sure = sure.map((p, i) => Math.min(p, again[i]!));
  }
  const somebody = sure.reduce((count, p) => count + (p >= SURE ? 1 : 0), 0) >= sure.length * SURE_PART;
  // Half of what was there before, where little changed: an edge that is unsure would flicker. Another finder's says nothing,
  // nor does it where this one is certain: a trace of whoever left would show the room behind them (Codex #46880).
  if (before?.length !== sure.length) before = undefined;
  const found = sure.map((p, i) => (before && p > CERTAIN && p < 1 - CERTAIN && Math.abs(before[i]! - p) < 0.4 ? (before[i]! + p) / 2 : p));
  const out = new Float32Array(picture.width * picture.height);
  resample(found, finder.width, finder.height, 1, out, picture.width, picture.height, 1, 1);
  let seen = 0;
  for (let i = 0; i < out.length; i++) {
    // What the plain finder is less than a third sure of is room, more than three quarters is person; smooth between.
    const t = finder.fine ? out[i]! : Math.min(1, Math.max(0, (out[i]! - 0.33) / 0.42));
    seen += out[i] = finder.fine ? t : t * t * (3 - 2 * t);
  }
  if (somebody && seen >= out.length * 0.005) return { person: out, found };
  // Nothing of the picture is shown then, and nothing of it remembered.
  return { person: out.fill(0), found: found.fill(0), nobody: light < DARK ? "dark" : "away" };
}

/** `from`, rows of `width` pixels of so many `channels`, left for right. */
function mirror(from: Float32Array, width: number, channels: number): Float32Array {
  const to = new Float32Array(from.length);
  for (let i = 0; i < from.length; i += channels) {
    const x = (i / channels) % width;
    for (let c = 0; c < channels; c++) to[i + (width - 1 - 2 * x) * channels + c] = from[i + c]!;
  }
  return to;
}

/** The first `channels` of each pixel of `from` at another size, straight lines between the middles of the pixels; larger ones averaged. */
function resample(from: ArrayLike<number>, fw: number, fh: number, step: number, to: Float32Array, tw: number, th: number, channels: number, times: number): void {
  // Where each column or row of the new size takes from: up to a few places and how much of each.
  const places = (size: number, wanted: number): { at: number; part: number }[][] =>
    Array.from({ length: wanted }, (_, i) => {
      const by = size / wanted;
      const reach = Math.max(1, by);
      const middle = (i + 0.5) * by - 0.5;
      const parts: { at: number; part: number }[] = [];
      for (let at = Math.ceil(middle - reach); at <= middle + reach; at++) {
        const part = 1 - Math.abs(at - middle) / reach;
        if (part > 0) parts.push({ at: Math.min(size - 1, Math.max(0, at)), part });
      }
      const sum = parts.reduce((all, { part }) => all + part, 0);
      return parts.map(({ at, part }) => ({ at, part: part / sum }));
    });
  const columns = places(fw, tw);
  const rows = places(fh, th);
  const wide = new Float32Array(tw * fh * channels);
  for (let y = 0, o = 0; y < fh; y++)
    for (const parts of columns)
      for (let c = 0; c < channels; c++, o++) {
        let sum = 0;
        for (const { at, part } of parts) sum += from[(y * fw + at) * step + c]! * part;
        wide[o] = sum;
      }
  for (let y = 0; y < th; y++)
    for (const { at, part } of rows[y]!)
      for (let i = 0, p = at * tw * channels, o = y * tw * channels; i < tw * channels; i++) to[o + i]! += wide[p + i]! * part * times;
}

/** The person of `picture` over `behind`. */
export function compose(picture: Pixels, person: Float32Array, behind: Pixels): Pixels {
  const data = new Uint8ClampedArray(picture.data.length);
  for (let i = 0, p = 0; i < person.length; i++, p += 4) {
    const a = person[i]!;
    for (let c = 0; c < 3; c++) data[p + c] = picture.data[p + c]! * a + behind.data[p + c]! * (1 - a);
    data[p + 3] = 255;
  }
  return { width: picture.width, height: picture.height, data };
}

/**
 * `picture` with the room's light taken out where only part of a pixel is the person, as at hair: a bright wall stood round it
 * as a rim before a dark wallpaper (Can #46849). There the person's colour is taken from near by, and what the pixel then
 * lacks is added (Forte, "Approximate Fast Foreground Colour Estimation", ICIP 2021).
 */
export function cleaned(picture: Pixels, person: Float32Array): Pixels {
  const { width, height } = picture;
  // Averages of every other pixel do: a quarter of the work, which a slow computer has no time for.
  const radius = Math.max(1, Math.round(Math.max(width, height) / 160));
  const own = smeared(picture, (i) => person[i]!, radius, 1, 2);
  const room = smeared(picture, (i) => 1 - person[i]!, radius, 1, 2);
  const data = picture.data.slice();
  for (let y = 0, i = 0, p = 0; y < height; y++)
    for (let x = 0; x < width; x++, i++, p += 4) {
      const a = person[i]!;
      if (a < 0.01 || a > 0.99) continue;
      const q = ((y >> 1) * ((width + 1) >> 1) + (x >> 1)) * 4;
      for (let c = 0; c < 3; c++) {
        const near = own[q + c]! / own[q + 3]!;
        data[p + c] = near + a * (data[p + c]! - a * near - (1 - a) * (room[q + c]! / room[q + 3]!));
      }
    }
  return { width, height, data };
}

/** The room blurred past recognition, without the person: their colours would shine round them. */
export function blurred(picture: Pixels, person: Float32Array): Pixels {
  const { width, height, data } = picture;
  // Three plain averages, one after the other, are nearly a Gaussian one.
  const layers = smeared(picture, (i) => 1 - person[i]!, Math.round(Math.max(width, height) / 24), 3);
  const out = new Uint8ClampedArray(data.length);
  for (let p = 0; p < out.length; p += 4) {
    for (let c = 0; c < 3; c++) out[p + c] = layers[p + c]! / layers[p + 3]!;
    out[p + 3] = 255;
  }
  return { width, height, data: out };
}

/**
 * `picture`'s colours, each pixel counting as `much` as given, averaged so many `times`; and, fourth, how much counted there.
 * Of every so many pixels in a row and rows only one, where `every` says so.
 */
function smeared(picture: Pixels, much: (i: number) => number, radius: number, times: number, every = 1): Float32Array {
  const [width, height] = [Math.ceil(picture.width / every), Math.ceil(picture.height / every)];
  const layers = new Float32Array(width * height * 4);
  for (let y = 0, p = 0; y < height; y++)
    for (let x = 0; x < width; x++, p += 4) {
      const i = (y * picture.width + x) * every;
      // Never quite none, so that there is a colour everywhere.
      const part = much(i) + 0.001;
      for (let c = 0; c < 3; c++) layers[p + c] = picture.data[i * 4 + c]! * part;
      layers[p + 3] = part;
    }
  const other = new Float32Array(layers.length);
  for (let i = 0; i < times; i++) {
    average(layers, other, width, height, 4, width * 4, radius);
    average(other, layers, height, width, width * 4, 4, radius);
  }
  return layers;
}

/** Each value the average of those up to `radius` before and after it along a line of `length`, `step` apart; the ends go on. */
function average(from: Float32Array, to: Float32Array, length: number, lines: number, step: number, line: number, radius: number): void {
  const n = radius * 2 + 1;
  for (let l = 0; l < lines; l++)
    for (let c = 0; c < 4; c++) {
      const start = l * line + c;
      const value = (i: number): number => from[start + Math.min(length - 1, Math.max(0, i)) * step]!;
      let sum = 0;
      for (let i = -radius; i <= radius; i++) sum += value(i);
      for (let i = 0; i < length; i++) {
        to[start + i * step] = sum / n;
        sum += value(i + radius + 1) - value(i - radius);
      }
    }
}

export function turned({ width, height, data }: Pixels): Pixels {
  const from = new Uint32Array(data.buffer);
  const to = new Uint32Array(from.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) to[y * width + x] = from[y * width + width - 1 - x]!;
  return { width, height, data: new Uint8ClampedArray(to.buffer) };
}
