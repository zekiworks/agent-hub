// Whether a newer Agent Hub release is out (Can #39267), for the Hub's administrators on the website: looked up at
// GitHub once a day while that is on, and when one of them asks. Nothing is installed from here; the page names the
// command. The setting and the last answer are kept in update-check.json in the Hub's data.
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { UpdatesResponse } from "@agent-bus/protocol";
import hubPackage from "../../../package.json";
import { GITHUB, isReleaseTag, newestRelease, releaseHighlights, releasePage, type ReleaseSource } from "./release";

const DAY_MS = 86_400_000;
/** Whether a Hub nobody has set this for looks once a day. */
const DAILY_BY_DEFAULT = true;
const FILE = "update-check.json";

interface Saved {
  /** null: nobody has set it. Always in the file, so that one without it is known to be damaged, not taken for that. */
  daily: boolean | null;
  /** When the last look ended, answered or not: a Hub without internet access tries once a day too. */
  checkedAt?: number;
  /** The newest release then, without its "v", and what it brought. */
  latest?: string;
  news?: string[];
  error?: string;
}

export interface UpdateCheckOptions {
  source?: ReleaseSource;
  /** The version this Hub runs; tests set another. */
  version?: string;
  /** How long after the start the first daily look may come, and how often it is seen whether one is due. */
  everyMs?: number;
}

/**
 * Whether `agent-hub update` updates this Hub: the one the installer set up on this computer, from this checkout and on
 * this data. (Another one started by hand from the same checkout is not.)
 */
function installed(dataDir: string): boolean {
  const state = path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "agent-hub");
  const saved = (name: string): string => readFileSync(path.join(state, name), "utf8").trim();
  try {
    const checkout = realpathSync(saved("checkout"));
    return checkout === realpathSync(path.resolve(import.meta.dir, "../../..")) && realpathSync(path.resolve(checkout, saved("data-dir"))) === realpathSync(dataDir);
  } catch {
    return false;
  }
}

/** What `file` holds; nothing yet where there is none. Throws when it cannot be read or is not what save() writes. */
function read(file: string): Saved {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { daily: null };
    throw error;
  }
  const saved = JSON.parse(text) as Saved | null;
  const is = (value: unknown, type: string): boolean => value === undefined || typeof value === type;
  if (
    saved === null || typeof saved !== "object" || (saved.daily !== null && typeof saved.daily !== "boolean") || !is(saved.checkedAt, "number") || !is(saved.error, "string") ||
    !(saved.latest === undefined || (typeof saved.latest === "string" && isReleaseTag(`v${saved.latest}`))) ||
    !(saved.news === undefined || (Array.isArray(saved.news) && saved.news.every((item) => typeof item === "string")))
  ) throw new Error("not what this Hub writes there");
  return saved;
}

/** Whether a Hub with this data looks once a day, for the installer's last lines: not when what it saved is damaged (UpdateCheck). */
export function looksDaily(dataDir: string): boolean {
  try {
    return dailyOf(read(path.join(dataDir, FILE)));
  } catch {
    return false;
  }
}
const dailyOf = (saved: Saved): boolean => saved.daily ?? DAILY_BY_DEFAULT;

export class UpdateCheck {
  private saved: Saved;
  private readonly file: string;
  private readonly source: ReleaseSource;
  private readonly version: string;
  private readonly timer: ReturnType<typeof setInterval>;
  private looking: Promise<void> | undefined;
  /** When this process last asked, also when that could not be saved. */
  private askedAt = 0;
  private stopped = false;

  constructor(private readonly dataDir: string, options: UpdateCheckOptions) {
    this.file = path.join(dataDir, FILE);
    this.source = options.source ?? GITHUB;
    this.version = options.version ?? hubPackage.version;
    try {
      this.saved = read(this.file);
    } catch (error) {
      // It may have said "off": then the Hub asks nobody by itself until an administrator says so again.
      const why = `${this.file} cannot be read (${error instanceof Error ? error.message : String(error)}), so the daily look is off until you turn it on again`;
      console.error(`update check: ${why}`);
      this.saved = { daily: false, error: why };
    }
    this.timer = setInterval(() => {
      if (this.daily && Date.now() - Math.max(this.saved.checkedAt ?? 0, this.askedAt) >= DAY_MS) this.look().catch((error) => console.error("update check:", error));
    }, options.everyMs ?? 10 * 60_000);
  }

  private get daily(): boolean {
    return dailyOf(this.saved);
  }

  private save(change: Partial<Saved>): void {
    // An answer that comes after the stop is dropped: the Hub's next run may have written its own by now.
    if (this.stopped) return;
    const next = { ...this.saved, ...change };
    writeFileSync(`${this.file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.saved = next;
  }

  /** Asks for the newest release now; one question at a time, whoever asks. */
  look(): Promise<void> {
    this.askedAt = Date.now();
    this.looking ??= (async () => {
      let found: Partial<Saved>;
      try {
        const tag = await newestRelease(this.source);
        found = { latest: tag.slice(1), news: await releaseHighlights(this.source, tag).catch(() => []), error: undefined };
      } catch (error) {
        found = { error: `The last look did not work: ${error instanceof Error ? error.message : String(error)}` };
      }
      this.save({ ...found, checkedAt: Date.now() });
    })().finally(() => (this.looking = undefined));
    return this.looking;
  }

  setDaily(on: boolean): void {
    this.save({ daily: on, ...(this.saved.checkedAt === undefined ? { error: undefined } : {}) });
  }

  state(): UpdatesResponse {
    const { latest, news = [], checkedAt, error } = this.saved;
    const newer = latest !== undefined && Bun.semver.order(latest, this.version) > 0;
    return {
      version: this.version,
      daily: this.daily,
      ...(checkedAt !== undefined ? { checkedAt } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(newer ? { newer: { version: latest, news, page: releasePage(`v${latest}`), ...(installed(this.dataDir) ? { command: "agent-hub update" } : {}) } } : {}),
    };
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }
}
