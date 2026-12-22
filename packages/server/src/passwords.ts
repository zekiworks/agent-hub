// People's passwords (Can #35625), beside passkeys: what one may be, how it is hashed (argon2id, by Bun), and the limits
// on trying one. Who signs in with one is in auth.ts, from where one may be sent in auth-routes.ts.
import { AuthError } from "./auth";

const MIN_PASSWORD = 12;
/** Longer than any password manager makes; it only bounds the work. */
export const MAX_PASSWORD = 1024;

/** Why `password` cannot be a password here, or undefined when it can. */
export function passwordProblem(password: string): string | undefined {
  if ([...password].length < MIN_PASSWORD) return `The password needs at least ${MIN_PASSWORD} characters`;
  if (password.length > MAX_PASSWORD) return `The password can have at most ${MAX_PASSWORD} characters`;
  // A password field takes one line, so nobody could type it.
  if (/[\r\n\0]/.test(password)) return "The password must be one line of text";
  return undefined;
}

// Written out, not left to Bun's defaults: NO_PASSWORD must cost what a real hash costs.
const ARGON = { algorithm: "argon2id", memoryCost: 65536, timeCost: 2 } as const;

/** The same letters typed on another device may come as other code points (é as one or as two): one form of them. */
const typed = (password: string): string => password.normalize("NFKC");

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(typed(password), ARGON);
}

/**
 * The hash of a random password nobody has, made with ARGON: a name without a password is checked against it, so the
 * answer for an unknown name takes the same work as for a wrong password.
 */
const NO_PASSWORD = "$argon2id$v=19$m=65536,t=2,p=1$xvHRceq8kG+TPEqx6tDoM9f8L0eA3eiR6xn5tURaycw$9TKwpdGWZrtvTY3KF3lEG7ijf2NnJ3/WsH/TR4JHrHc";

/** Whether `password` is the one of `hash`; without a hash the same work, and false. */
export async function verifyPassword(password: string, hash: string | undefined): Promise<boolean> {
  const matches = await Bun.password.verify(typed(password), hash ?? NO_PASSWORD);
  return matches && hash !== undefined;
}

const WINDOW_MS = 10 * 60_000;
/** Wrong passwords in WINDOW_MS: from one address, and for one name from addresses that never signed in as it. */
const PER_ADDRESS = 10;
const PER_PERSON = 30;
/** Each argon2 run takes 64 MB: so many at once, and so many waiting for their turn. */
const AT_ONCE = 2;
const WAITING = 50;

/** The key of requests from the Hub's own computer (auth-routes.ts, passwordSource). */
export const THIS_COMPUTER = "this computer";

/**
 * The limits on passwords, in memory. The one per name stops guesses spread over many addresses. It does not hold on
 * the Hub's own computer, nor at an address that signed in as that person before: a stranger trying someone's name
 * does not lock them out there.
 */
export class PasswordLimits {
  private readonly wrong = new Map<string, number[]>();
  private readonly signedInFrom = new Map<string, Set<string>>();
  private readonly busy = new Set<string>();
  private readonly queue: Array<() => void> = [];
  private running = 0;

  constructor(private readonly now: () => number) {}

  /** Refuses (429) when `source` or the name `human` had too many wrong passwords. The same for names nobody has. */
  check(human: string, source: string): void {
    const now = this.now();
    for (const [key, times] of this.wrong) if (now - times.at(-1)! >= WINDOW_MS) this.wrong.delete(key);
    const wait = (key: string, max: number): number => {
      const times = (this.wrong.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
      return times.length < max ? 0 : Math.ceil((times.at(-max)! + WINDOW_MS - now) / 60_000);
    };
    const again = (minutes: number): string => `Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or sign in with a passkey`;
    const here = wait(`address ${source}`, PER_ADDRESS);
    if (here > 0) throw new AuthError(429, `Too many wrong passwords from this address. ${again(here)}`);
    if (source === THIS_COMPUTER || this.signedInFrom.get(human)?.has(source)) return;
    const name = wait(`name ${human}`, PER_PERSON);
    if (name > 0) throw new AuthError(429, `Too many wrong passwords for this name. ${again(name)}, or on the Hub's own computer`);
  }

  /** What came of a try. A right password takes no wrong one back: they only run out. */
  note(human: string, source: string, right: boolean): void {
    if (right) {
      this.signedInFrom.set(human, (this.signedInFrom.get(human) ?? new Set()).add(source));
      return;
    }
    for (const key of [`address ${source}`, `name ${human}`]) this.wrong.set(key, [...(this.wrong.get(key) ?? []), this.now()]);
  }

  /** Runs `work`, one argon2 run for `source`: one at a time per address, AT_ONCE in all; the others wait. */
  async run<T>(source: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(source)) throw new AuthError(429, "Another password from this address is being checked. Try again in a moment");
    if (this.queue.length >= WAITING) throw new AuthError(503, "The Hub is checking too many passwords. Try again in a moment");
    this.busy.add(source);
    try {
      // A slot is handed on to the next one waiting, never freed between.
      if (this.running >= AT_ONCE) {
        const { promise, resolve } = Promise.withResolvers<void>();
        this.queue.push(resolve);
        await promise;
      } else this.running++;
      try {
        return await work();
      } finally {
        const next = this.queue.shift();
        if (next) next();
        else this.running--;
      }
    } finally {
      this.busy.delete(source);
    }
  }
}
