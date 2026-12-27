// What a person's line carries, one way, seen from the pictures of a call that go over it anyway (calls.ts): no large
// picture is sent to try, which would hold the sound up. Up slowly, down at once.
import { STEPS } from "./call-video";

/** The longest one picture may take a line, whose sound waits meanwhile; and how much of its time all of them together. */
export const HOLD_MS = 40;
const SHARE = 0.5;
/** A step once reached is kept up to this many times that: on the edge it went up and down without end. */
const SLACK = 1.5;
/**
 * No more than this of the larger pictures may be on its way at once, and none of them has more: a line may fall to 1 Mbit/s
 * at any time, and then the sound waits behind all of it, 0.3 s for so much. Two usual ones of the second step fit. So the
 * longer the way, the less goes over it in a second, however quick it is.
 */
export const WINDOW_BYTES = 36_000;
/** Until the page has drawn one and says so, beside the way there and back. */
const DRAWN_MS = 10;
/** A step that has pictures less often than the smallest is no better, but for so much; and again so much for one it has. */
const RARER = 1.1;
/** A step up is taken after this long, and after a step down only after this; twice that where the last one up held no longer than HELD_MS. */
const UP_MS = 2000;
const AGAIN_MS = 10_000;
const AGAIN_MOST_MS = 320_000;
const HELD_MS = 30_000;
/** One picture this late is enough for a step down; else three of five, as a busy page too holds one up. */
const LATE_MS = 250;
/** A frame smaller than this says nothing of a line's pace. */
const TELLING_BYTES = 2000;
/** Browsers tell the time in steps of up to a millisecond or more: nothing is taken for quicker. */
const LEAST_MS = 1;
/** The quickest frame of this long, or of the time before it, stands for an empty line. */
const EMPTY_MS = 15_000;
/** Two clocks may drift apart by this much meanwhile. */
const DRIFT_MS = 20;
/** So many times in a row that cannot be: the page's clock was set, or stood still while its computer slept. Nothing known by it holds. */
const STRANGE = 5;

/** Pictures that come one every `ms`. */
export interface Load {
  bytes: number;
  ms: number;
}

/** One of STEPS, from the first up slowly and down at once; ever more slowly where it does not hold, as going up and down is worse to look at than staying low. */
export class Climb {
  private upAt = performance.now() + UP_MS;
  private wentUp = -Infinity;
  private again = AGAIN_MS;

  constructor(public step = 0) {}

  /** Whether it may go up by now. */
  get free(): boolean {
    return performance.now() >= this.upAt;
  }

  /** `most`: the largest that would do now. Whether it changed. */
  to(most: number): boolean {
    const now = performance.now();
    if (most === this.step || (most > this.step && !this.free)) return false;
    if (most > this.step) {
      this.step++;
      this.wentUp = now;
      this.upAt = now + UP_MS;
    } else {
      this.step = most;
      this.again = now - this.wentUp < HELD_MS ? Math.min(this.again * 2, AGAIN_MOST_MS) : AGAIN_MS;
      this.upAt = now + this.again;
    }
    return true;
  }
}

/** The least of what came in the last EMPTY_MS or twice that, by the Hub's clock. */
class Least {
  private now = Infinity;
  private before = Infinity;
  private until = 0;

  add(value: number, now: number): void {
    if (now >= this.until) {
      this.before = now < this.until + EMPTY_MS ? this.now : Infinity;
      this.now = Infinity;
      this.until = now + EMPTY_MS;
    }
    this.now = Math.min(this.now, value);
  }

  get value(): number {
    return Math.min(this.now, this.before);
  }
}

/**
 * A page's clock beside the Hub's (all in ms). How far ahead it is lies between two bounds: nothing comes before it was
 * sent, either way. A time the page says beyond them cannot be, and moves nothing here.
 */
export class PageClock {
  /** The least from sent to come, down and up, each read from both clocks. */
  private down = new Least();
  private up = new Least();
  private strange = 0;

  get lost(): boolean {
    return this.strange >= STRANGE;
  }

  /** The page says now that it was `at` by its clock: when it sent this, or when what the Hub `sent` was there. Whether that can be. */
  tells(at: unknown, now: number, sent?: number): at is number {
    if (typeof at !== "number" || !Number.isFinite(at)) return false;
    if (at - now > this.down.value + DRIFT_MS || (sent !== undefined && sent - at > this.up.value + DRIFT_MS)) {
      this.strange++;
      return false;
    }
    this.strange = 0;
    this.up.add(now - at, now);
    if (sent !== undefined) this.down.add(at - sent, now);
    return true;
  }

  /** There and back on an empty line. */
  get trip(): number {
    return this.down.value + this.up.value;
  }

  /** By the Hub's clock, when what was there `at` had come on an empty line in no time at all. */
  came(at: number): number {
    return at - this.down.value;
  }

  /** The same for when what the page sent `at` would have come. */
  sent(at: number): number {
    return at + this.up.value;
  }
}

export class Line {
  private readonly climb = new Climb();
  private last = -Infinity;
  private recent: number[] = [];
  /** How long it takes for a byte (ms). */
  private slow?: number;

  /** `quicker`: taken for so many times as quick as it is seen to be (tests: on a busy machine none is quick). */
  constructor(private readonly quicker = 1) {}

  /** Of STEPS, the largest it may have now. */
  get step(): number {
    return this.climb.step;
  }

  /** A picture, or a piece of one, went over it, by the Hub's clock (PageClock); `came` once all of it was there. In the order they were sent. */
  picture(sent: number, came: number, bytes: number): void {
    // Behind another one it had to wait for that first.
    const took = Math.max(LEAST_MS, (came - Math.max(sent, this.last)) / this.quicker);
    this.last = Math.max(this.last, came);
    if (bytes < TELLING_BYTES) return;
    const now = took / bytes;
    this.recent = [...this.recent.slice(-4), now];
    if (took > LATE_MS) this.slow = Math.max(this.slow ?? 0, now);
    if (this.recent.length < 5) return;
    const usual = this.recent.toSorted((a, b) => a - b)[2]!;
    // What is slower holds at once, what is quicker little by little.
    this.slow = this.slow === undefined || usual > this.slow ? usual : this.slow + (usual - this.slow) * 0.1;
  }

  /** So many bytes at once hold the sound up no longer than they may. */
  holds(bytes: number, slack = 1): boolean {
    return this.slow !== undefined && bytes * this.slow <= HOLD_MS * slack;
  }

  /** How long it takes until one of each of `all` has gone over it, where a way there and back takes `trip`, with so many of them at once. */
  private round(all: Load[], trip: number, atOnce: number): number {
    const largest = Math.max(...all.map(({ bytes }) => bytes));
    return (all.length / atOnce) * (trip + DRAWN_MS + atOnce * largest * this.slow!);
  }

  /**
   * Whether the step changed: to the largest of which all that would then go over it, `loads`, is carried, and one picture of
   * it held no longer than it may, also while nobody sees it that large (`largest`). `trip`: there and back. `aside`: each load
   * has its own turn, as those of one page's camera; else they wait for each other, within WINDOW_BYTES.
   */
  judge(trip: number, loads: (step: number) => Load[], largest: (step: number) => number, aside = false): boolean {
    const fits = (step: number): boolean => {
      const all = loads(step);
      const kept = step <= this.step;
      const slack = kept ? SLACK : 1;
      if (![largest(step), ...all.map(({ bytes }) => bytes)].every((bytes) => this.holds(bytes, slack))) return false;
      if (all.reduce((sum, { bytes, ms }) => sum + bytes / ms, 0) * this.slow! > SHARE * slack) return false;
      const least = loads(0);
      const atOnce = aside ? all.length : Math.max(1, Math.floor(WINDOW_BYTES / Math.max(1, ...all.map(({ bytes }) => bytes))));
      return this.round(all, trip, atOnce) <= Math.max(STEPS[0].ms, this.round(least, trip, aside ? least.length : 2)) * RARER * (kept ? RARER : 1);
    };
    let most = STEPS.length - 1;
    while (most > 0 && !fits(most)) most--;
    return this.climb.to(most);
  }
}
