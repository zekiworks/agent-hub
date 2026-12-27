// What a person's line carries, one way, seen from the pictures of a call that go over it anyway (calls.ts): no large
// picture is sent to try, which would hold the sound up. Up slowly, down at once.
import { STEPS } from "./call-video";

/** The longest one picture may take a line, whose sound waits meanwhile; and how much of its time all of them together. */
const HOLD_MS = 40;
const SHARE = 0.5;
/** A step once reached is kept up to this many times that: on the edge it went up and down without end. */
const SLACK = 1.5;
/** A step up is taken after this long, and after a step down only after this; twice that where the last one up held no longer than HELD_MS. */
const UP_MS = 2000;
const AGAIN_MS = 10_000;
const AGAIN_MOST_MS = 320_000;
const HELD_MS = 30_000;
/** One picture this late is enough for a step down; else three of five, as a busy page too holds one up. */
const LATE_MS = 250;
/** A frame smaller than this says nothing of a line's pace. */
const TELLING_BYTES = 2000;
/** The quickest small frame of this long, or of the time before it, stands for an empty line. */
const EMPTY_MS = 15_000;

/** Pictures that come one every `ms`. */
export interface Load {
  bytes: number;
  ms: number;
}

/** One of STEPS, from the first up slowly and down at once; ever more slowly where it does not hold, as going up and down is worse to look at than staying low. */
export class Climb {
  step = 0;
  private upAt = performance.now() + UP_MS;
  private wentUp = -Infinity;
  private again = AGAIN_MS;

  /** `most`: the largest that would do now. Whether it changed. */
  to(most: number): boolean {
    const now = performance.now();
    if (most === this.step || (most > this.step && now < this.upAt)) return false;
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

export class Line {
  private readonly climb = new Climb();
  /** The least time from sent to come of a small frame, now and before. The two are read from two clocks, so only what is more counts. */
  private least: [number, number] = [Infinity, Infinity];
  private leastUntil = 0;
  private last = -Infinity;
  private recent: number[] = [];
  /** How long it takes for a byte (ms). */
  private slow?: number;

  /** Of STEPS, the largest it may have now. */
  get step(): number {
    return this.climb.step;
  }

  /** A small frame went over it while no picture did. */
  small(sent: number, came: number): void {
    if (came >= this.leastUntil) {
      this.least = [Infinity, this.least[0]];
      this.leastUntil = came + EMPTY_MS;
    }
    this.least[0] = Math.min(this.least[0], came - sent);
  }

  /** A picture, or a piece of one, did; `came` once all of it was there. */
  picture(sent: number, came: number, bytes: number): void {
    const empty = Math.min(...this.least);
    if (empty === Infinity || came < this.last) return;
    // Behind another one it had to wait for that first.
    const took = Math.max(0, came - Math.max(sent + empty, this.last));
    this.last = came;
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

  /** Whether the step changed: to the largest of which all that would then go over it, `loads`, is carried. */
  judge(loads: (step: number) => Load[]): boolean {
    const fits = (step: number): boolean => {
      const all = loads(step);
      const slack = step <= this.step ? SLACK : 1;
      return all.every(({ bytes }) => this.holds(bytes, slack)) && all.reduce((sum, { bytes, ms }) => sum + bytes / ms, 0) * this.slow! <= SHARE * slack;
    };
    let most = STEPS.length - 1;
    while (most > 0 && !fits(most)) most--;
    return this.climb.to(most);
  }
}
