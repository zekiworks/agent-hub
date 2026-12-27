// Pictures of the cameras and shared screens in a call, the same code on the Hub (calls.ts) and in the page (ui/cameras.ts): JPEGs, each
// whole by itself, so any may be left out, and every browser writes and reads them.

/**
 * The first byte of whatever a page sends here, which may show both at once (Ümit #43556): a picture of its camera, whole,
 * the larger ones each with a byte of their own; or a piece of its screen's. Anything else is taken for none.
 */
export const CAMERA_PICTURE = 0xc0;
export const SCREEN_PIECE = 0xc1;

/**
 * A camera's pictures, from the smallest: the longer side at most, how often one is taken, and the `most` bytes, for the
 * first many times the usual 10 kB. That one is for every line and every page; the others for whoever sees them that large
 * on a line that carries them (call-line.ts), each made only while someone does. Those are written with `quality` at most,
 * and as much of it as leaves them within `aim` bytes, so that a line knows what comes; a scene too full of detail for `most`
 * comes with fewer pixels (ui/picture-size.ts), as each has to be within WINDOW_BYTES, and of the second usually two.
 */
export const STEPS = [
  { side: 320, ms: 125, quality: 0.6, aim: Infinity, most: 60_000, kind: CAMERA_PICTURE },
  { side: 480, ms: 83, quality: 0.45, aim: 17_000, most: 20_000, kind: 0xc2 },
  { side: 640, ms: 66, quality: 0.5, aim: 32_000, most: 35_900, kind: 0xc3 },
] as const;

/** The step with this `side`; the smallest for anything else. */
export const stepOf = (side: unknown): number => Math.max(0, STEPS.findIndex((step) => step.side === side));

/** The same of a shared screen (Ümit #41583): large enough to read, so fewer, and only of what has changed. */
export const SCREEN_SIDE = 1600;
export const SCREEN_MS = 400;
export const SCREEN_QUALITY = 0.6;
export const MAX_SCREEN_BYTES = 400_000;
/**
 * It goes in pieces of this size, no more than so many on their way at once, up and down: whole, one held the sound of a
 * 1 Mbit/s line up by 0.8 s. Each begins with how many bytes come after it; down, the screen's number goes before that,
 * with this bit.
 */
export const PIECE_BYTES = 8000;
export const PIECES_AHEAD = 2;
export const PIECE_BIT = 0x80000000;

/**
 * A page names this when it signs in here: raised when what follows changes, so that a page still open from before is told.
 * Not for the larger steps: a page that says nothing of them gets, and is asked for, the first.
 */
export const PICTURES = 2;

/** The most pictureHeader takes. */
export const MAX_SHOWN_BYTES = 1 + 255 * 4;

/** What a page puts before a picture: whom (by entry) it had shown when it took it. No one else may see it. */
export function pictureHeader(shown: readonly number[]): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(1 + shown.length * 4);
  header[0] = shown.length;
  const view = new DataView(header.buffer);
  shown.forEach((entry, i) => view.setUint32(1 + i * 4, entry, true));
  return header;
}

/** A page's picture: whom it had shown, and where the JPEG begins; undefined for anything but a JPEG within these bounds after its header. */
export function readPicture(raw: Uint8Array, { side, most }: { side: number; most: number }): { shown: number[]; at: number } | undefined {
  const at = 1 + (raw[0] ?? 0) * 4;
  if (raw.byteLength > at + most || !smallJpeg(raw.subarray(at), side)) return undefined;
  const view = new DataView(raw.buffer, raw.byteOffset);
  return { shown: Array.from({ length: raw[0]! }, (_, i) => view.getUint32(1 + i * 4, true)), at };
}

/** Whether `file` is a JPEG whose longer side is `side` at most, as its own header says: a few bytes can also stand for a huge one. */
function smallJpeg(file: Uint8Array, side: number): boolean {
  if (file[0] !== 0xff || file[1] !== 0xd8) return false;
  for (let i = 2; i + 9 <= file.length && file[i] === 0xff; i += 2 + ((file[i + 2]! << 8) | file[i + 3]!)) {
    const kind = file[i + 1]!;
    // The segment with the size: C0 to CF, but for three that are something else.
    if (kind < 0xc0 || kind > 0xcf || kind === 0xc4 || kind === 0xc8 || kind === 0xcc) continue;
    const [height, width] = [(file[i + 5]! << 8) | file[i + 6]!, (file[i + 7]! << 8) | file[i + 8]!];
    return height > 0 && width > 0 && Math.max(height, width) <= side;
  }
  return false;
}
