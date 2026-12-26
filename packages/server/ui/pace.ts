// When the next step of a call's pictures is due (cameras.ts, backdrop.ts). In a page behind another window timers come
// late, up to a second or a minute; the frames of its microphone do not, so with each of them what is due is done
// (Ümit #41583, #43556: whoever shares a screen works in another window, and stays seen).

const waiting = new Set<Pace>();

/** One step after the other: `step` is run once for each `in()`, the last of which counts. */
export class Pace {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;

  constructor(private readonly step: () => void) {}

  in(ms: number): void {
    clearTimeout(this.timer);
    this.due = performance.now() + ms;
    this.timer = setTimeout(() => this.run(), ms);
    waiting.add(this);
  }

  stop(): void {
    clearTimeout(this.timer);
    waiting.delete(this);
  }

  /** The step, if its time has come. */
  check(now: number): void {
    if (now >= this.due) this.run();
  }

  private run(): void {
    this.stop();
    this.step();
  }
}

/** With every frame of my microphone (calls.ts). */
export function pictureDue(): void {
  if (waiting.size === 0) return;
  const now = performance.now();
  for (const pace of waiting) pace.check(now);
}
