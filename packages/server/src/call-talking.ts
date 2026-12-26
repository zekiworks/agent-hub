// Who is talking in a call, for the green edge on their picture (Ümit #43672): told from how loud each person's own
// microphone is against their room.
import { CALL_FRAME, CALL_RATE } from "./call-audio";

const frames = (ms: number): number => Math.round((ms * CALL_RATE) / 1000 / CALL_FRAME);
/** Never taken for a voice below this (of 1), however quiet the room. */
const FAINTEST = 0.003;
/** A voice is this much louder than the room: its quietest moment of the last 2 to 4 s, as even fast speech has pauses. */
const LOUDER = 3;
const ROOM = frames(2000);
/** Less of it is a click; and between two words the edge stays. */
const VOICED = frames(80);
const STAYS_MS = 400;

export class Talking {
  private room = 0;
  private roomNow = 0;
  private heard = 0;
  private voiced = 0;
  private until = 0;

  hear(sound: Int16Array): void {
    let sum = 0;
    for (const v of sound) sum += v * v;
    const level = Math.sqrt(sum / Math.max(1, sound.length)) / 32768;
    this.roomNow = Math.min(this.roomNow, level);
    if (level > Math.max(FAINTEST, Math.min(this.room, this.roomNow) * LOUDER)) this.voiced = Math.min(VOICED, this.voiced + 1);
    else this.voiced = Math.max(0, this.voiced - 1);
    if (this.voiced === VOICED) this.until = performance.now() + STAYS_MS;
    if (++this.heard % ROOM > 0) return;
    this.room = this.roomNow;
    this.roomNow = 1;
  }

  /** To someone who hears them since `from` (performance.now()): what was said before is not told either (Codex #44067). */
  now(from = 0): boolean {
    return performance.now() < this.until && this.until - STAYS_MS > from;
  }

  /** Muted, or gone. */
  end(): void {
    this.voiced = this.until = 0;
  }
}
