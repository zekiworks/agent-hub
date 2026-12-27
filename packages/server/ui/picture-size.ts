// How a picture of my camera is written so that it is within the bytes of its step (STEPS of call-video.ts), whatever the
// camera sees: a bookshelf behind somebody takes twice what a wall does. First with less quality, then with fewer pixels,
// which the step's pictures may have; the pictures go on as often, and nobody has to be asked (review of #115).
import { Climb } from "../src/call-line";
import type { STEPS } from "../src/call-video";

/** Longer sides, of which a picture 4:3 or 16:9 has the same shape in each. The least holds any scene. */
const SIDES = [160, 240, 320, 480, 640];
const LEAST_QUALITY = 0.3;
/** What is left of a picture's bytes at least with the least quality. */
const LEFT = 0.8;
/** How often more pixels are tried while there are fewer, once Climb lets them. */
const TRY_MS = 2000;

export class PictureSize {
  private quality: number;
  private readonly size: Climb;
  private triedAt = 0;
  private trying = false;

  constructor(private readonly step: (typeof STEPS)[number]) {
    this.quality = step.quality;
    this.size = new Climb(SIDES.indexOf(step.side));
  }

  /** How the next one is to be written. */
  next(): { side: number; quality: number } {
    const now = performance.now();
    // Not in a hidden page, where each takes a second.
    this.trying = SIDES[this.size.step]! < this.step.side && this.size.free && now - this.triedAt >= TRY_MS && document.visibilityState === "visible";
    if (!this.trying) return { side: SIDES[this.size.step]!, quality: this.quality };
    this.triedAt = now;
    return { side: SIDES[this.size.step + 1]!, quality: LEAST_QUALITY };
  }

  /** It has so many bytes: whether it can go, else the next is to be made in its place. */
  fits(bytes: number): boolean {
    const { aim, most, quality } = this.step;
    if (this.trying) {
      // With room to spare, or it would soon be smaller again.
      if (bytes > aim * 0.9) return false;
      this.size.to(this.size.step + 1);
      this.quality = LEAST_QUALITY;
      return true;
    }
    if (bytes > most) {
      if (this.quality > LEAST_QUALITY && bytes * LEFT <= most) this.quality = LEAST_QUALITY;
      else {
        const side = SIDES[this.size.step]!;
        const smaller = SIDES.findLastIndex((other) => other < side && bytes * (other / side) ** 2 <= most);
        this.size.to(Math.max(0, smaller));
        this.quality = quality;
      }
      return false;
    }
    if (bytes > aim) this.quality = Math.max(LEAST_QUALITY, this.quality * 0.93);
    else if (bytes < aim * 0.9) this.quality = Math.min(quality, this.quality * 1.02);
    return true;
  }
}
