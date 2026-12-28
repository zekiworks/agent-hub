// Who of the people is here (Ümit #47189): from when a page of theirs last was in front, on any device, which the morning
// summary keeps (summary.ts), and who is in a call. People's pages are told when somebody's state changes, not at every
// sign of life.
import type { PersonPresence, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusContext } from "./context";

/** `onlineMs`, `awayMs`: how long after their last time they still count as here, then as away. `checkMs`: how often that is looked at. */
export interface PresenceTimes {
  onlineMs?: number;
  awayMs?: number;
  checkMs?: number;
}

export class Presence {
  private readonly onlineMs: number;
  private readonly awayMs: number;
  private readonly timer: ReturnType<typeof setInterval>;
  /** When each was last found in a call. */
  private readonly called = new Map<string, number>();
  private told = "";

  constructor(
    private readonly ctx: BusContext,
    private readonly inCall: (person: string) => boolean,
    { onlineMs = 5 * 60_000, awayMs = 60 * 60_000, checkMs = 10_000 }: PresenceTimes = {}
  ) {
    this.onlineMs = onlineMs;
    this.awayMs = awayMs;
    this.timer = setInterval(() => this.check(), checkMs);
    this.timer.unref();
  }

  private of(person: string, now: number): PersonPresence {
    if (this.inCall(person)) this.called.set(person, now);
    const at = Math.max(this.ctx.summary?.lastPresent(person) ?? 0, this.called.get(person) ?? 0);
    if (at === 0) return { state: "offline" };
    if (now - at < this.onlineMs) return { state: "online" };
    return { state: now - at < this.awayMs ? "away" : "offline", since: at };
  }

  private people(now = Date.now()): Record<string, PersonPresence> {
    return Object.fromEntries(this.ctx.hub.people().flatMap((person) => (this.shows(person) ? [[person, this.of(person, now)]] : [])));
  }

  private shows(person: string): boolean {
    return this.ctx.db.getParticipant(person)?.settings.showPresence !== false;
  }

  /** What `person`'s pages are told. */
  frame(person: string, people = this.people()): string {
    return JSON.stringify({ type: "presence", people, shown: this.shows(person) } satisfies ViewerServerFrame);
  }

  /** Tells people's pages if anything is different since they were last told; whose switch changed is in or out of it. */
  check(): void {
    const people = this.people();
    const now = JSON.stringify(people);
    if (now === this.told) return;
    this.told = now;
    this.ctx.hub.tellPeople((person) => this.frame(person, people));
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
