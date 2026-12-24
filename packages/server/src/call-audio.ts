// Sound of voice calls (Can #40083), the same code on the Hub (calls.ts) and in the page's audio thread
// (ui/call-worklet.ts): a buffer that evens out late and early arrivals, and a change of sample rate.

/** Calls carry mono sound at this rate, as 16-bit samples: wide enough for a clear voice, 32 kB/s each way. */
export const CALL_RATE = 16_000;
/** Samples in one frame, 20 ms. */
export const CALL_FRAME = 320;

const ms = (n: number): number => (CALL_RATE * n) / 1000;
/** The wait before sound is played, at the start and at most: longer after each gap, shorter again while none comes. */
const WAIT_MIN = ms(40);
const WAIT_START = ms(60);
const WAIT_MAX = ms(300);
/** Sound that came late in one go is cut at once above the wait plus this; less, at the next look (LOOK). */
const BURST = ms(300);
const LOOK = ms(2000);
const JOIN = ms(5);

export class JitterBuffer {
  private readonly samples = new Float32Array(CALL_RATE * 2);
  private start = 0;
  private size = 0;
  private wait = WAIT_START;
  private playing = false;
  private looked = 0;
  private lowest = Number.POSITIVE_INFINITY;

  /** Samples waiting to be played. */
  get waiting(): number {
    return this.size;
  }

  clear(): void {
    this.size = 0;
    this.playing = false;
  }

  write(frame: Int16Array): void {
    const cap = this.samples.length;
    const from = frame.length > cap ? frame.length - cap : 0;
    const count = frame.length - from;
    if (this.size + count > cap) this.drop(this.size + count - cap);
    for (let i = 0; i < count; i++) this.samples[(this.start + this.size + i) % cap] = frame[from + i]! / 32768;
    this.size += count;
    if (this.playing && this.size > this.wait + BURST) this.skip(this.size - this.wait);
  }

  /** Fills `out` with the next samples, silence where there are none yet; false when it is all silence. */
  read(out: Float32Array): boolean {
    if (!this.playing) {
      if (this.size < this.wait) {
        out.fill(0);
        return false;
      }
      this.playing = true;
      this.looked = 0;
      this.lowest = Number.POSITIVE_INFINITY;
    }
    const count = Math.min(out.length, this.size);
    const cap = this.samples.length;
    for (let i = 0; i < count; i++) out[i] = this.samples[(this.start + i) % cap]!;
    this.drop(count);
    if (count < out.length) {
      // Run dry: fade out rather than click, and wait longer from now on.
      const fade = Math.min(count, JOIN);
      for (let i = 0; i < fade; i++) out[count - 1 - i]! *= i / fade;
      out.fill(0, count);
      this.playing = false;
      this.wait = Math.min(this.wait + ms(20), WAIT_MAX);
      return count > 0;
    }
    this.lowest = Math.min(this.lowest, this.size);
    this.looked += count;
    if (this.looked >= LOOK) {
      // Never emptier than this for a while: what is above the wait is only delay (two clocks also drift apart).
      if (this.lowest > this.wait) this.skip(this.lowest - this.wait);
      else if (this.lowest > ms(20)) this.wait = Math.max(this.wait - ms(5), WAIT_MIN);
      this.looked = 0;
      this.lowest = Number.POSITIVE_INFINITY;
    }
    return true;
  }

  private drop(count: number): void {
    this.start = (this.start + count) % this.samples.length;
    this.size -= count;
  }

  /** Leaves out `count` samples, blending over the cut. */
  private skip(count: number): void {
    const cap = this.samples.length;
    const blend = Math.min(JOIN, this.size - count);
    for (let i = 0; i < blend; i++) {
      const to = (this.start + count + i) % cap;
      const share = i / blend;
      this.samples[to] = this.samples[(this.start + i) % cap]! * (1 - share) + this.samples[to]! * share;
    }
    this.drop(count);
  }
}

/** Kernel positions kept per input sample. */
const PHASES = 128;

/** Changes the sample rate of a stream given piece by piece (windowed sinc, so nothing above the lower rate folds back). */
export class Resampler {
  private readonly half: number;
  private readonly step: number;
  private readonly kernel: Float32Array;
  private kept: Float32Array;
  /** Where the next output sample lies in `kept`, in input samples. */
  private at: number;

  constructor(from: number, to: number) {
    this.step = from / to;
    this.half = Math.ceil(16 * Math.max(1, this.step));
    const taps = this.half * 2;
    const cutoff = 0.92 * Math.min(1, 1 / this.step);
    this.kernel = new Float32Array(PHASES * taps);
    for (let p = 0; p < PHASES; p++) {
      let sum = 0;
      for (let k = 0; k < taps; k++) {
        const x = k - this.half + 1 - p / PHASES;
        const window = Math.abs(x) >= this.half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / this.half);
        const angle = Math.PI * cutoff * x;
        const v = window * (angle === 0 ? 1 : Math.sin(angle) / angle);
        this.kernel[p * taps + k] = v;
        sum += v;
      }
      for (let k = 0; k < taps; k++) this.kernel[p * taps + k]! /= sum;
    }
    this.kept = new Float32Array(this.half);
    this.at = this.half;
  }

  process(input: Float32Array): Float32Array {
    const all = new Float32Array(this.kept.length + input.length);
    all.set(this.kept);
    all.set(input, this.kept.length);
    const taps = this.half * 2;
    const out = new Float32Array(Math.max(0, Math.ceil((all.length - this.half - this.at) / this.step)));
    let n = 0;
    for (; this.at + this.half < all.length && n < out.length; this.at += this.step) {
      let whole = Math.floor(this.at);
      let phase = Math.round((this.at - whole) * PHASES);
      if (phase === PHASES) {
        whole++;
        phase = 0;
      }
      const first = whole - this.half + 1;
      let sum = 0;
      for (let k = 0; k < taps; k++) sum += (all[first + k] ?? 0) * this.kernel[phase * taps + k]!;
      out[n++] = sum;
    }
    const used = Math.max(0, Math.floor(this.at) - this.half);
    this.kept = all.slice(used);
    this.at -= used;
    return n === out.length ? out : out.subarray(0, n);
  }
}

/** Sound as the 16-bit samples a frame carries; what is too loud is held at the loudest. */
export function toSamples(sound: Float32Array): Int16Array<ArrayBuffer> {
  const out = new Int16Array(sound.length);
  for (let i = 0; i < sound.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(sound[i]! * 32768)));
  return out;
}
