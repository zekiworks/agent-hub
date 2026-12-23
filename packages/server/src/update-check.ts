// Whether a newer Agent Hub release is out (Can #39267), for the Hub's administrators on the website: looked up at
// GitHub once a day while that is on, and when one of them asks. Nothing is installed from here; the page names the
// command. The setting and the last answer are kept in update-check.json in the Hub's data.
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { UpdatesResponse } from "@agent-bus/protocol";
import hubPackage from "../../../package.json";
import { GITHUB, newestRelease, releaseHighlights, releasePage, type ReleaseSource } from "./release";

const DAY_MS = 86_400_000;
/** Whether a Hub nobody has set this for looks once a day. */
const DAILY_BY_DEFAULT = true;

interface Saved {
  daily?: boolean;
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

/** Whether `agent-hub update` can update this Hub: it runs from the checkout the installer set up on this computer. */
function installed(): boolean {
  const saved = path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "agent-hub", "checkout");
  try {
    return realpathSync(readFileSync(saved, "utf8").trim()) === realpathSync(path.resolve(import.meta.dir, "../../.."));
  } catch {
    return false;
  }
}

export class UpdateCheck {
  private saved: Saved = {};
  private readonly file: string;
  private readonly source: ReleaseSource;
  private readonly version: string;
  private readonly timer: ReturnType<typeof setInterval>;
  private looking: Promise<void> | undefined;

  constructor(dataDir: string, options: UpdateCheckOptions) {
    this.file = path.join(dataDir, "update-check.json");
    this.source = options.source ?? GITHUB;
    this.version = options.version ?? hubPackage.version;
    if (existsSync(this.file)) {
      try {
        this.saved = JSON.parse(readFileSync(this.file, "utf8")) as Saved;
      } catch (error) {
        console.error(`update check: ${this.file} cannot be read (${error instanceof Error ? error.message : String(error)}); starting afresh`);
      }
    }
    this.timer = setInterval(() => {
      if (this.daily && Date.now() - (this.saved.checkedAt ?? 0) >= DAY_MS) this.look().catch((error) => console.error("update check:", error));
    }, options.everyMs ?? 10 * 60_000);
  }

  private get daily(): boolean {
    return this.saved.daily ?? DAILY_BY_DEFAULT;
  }

  private save(change: Saved): void {
    this.saved = { ...this.saved, ...change };
    writeFileSync(`${this.file}.tmp`, `${JSON.stringify(this.saved, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Asks for the newest release now; one question at a time, whoever asks. */
  look(): Promise<void> {
    this.looking ??= (async () => {
      try {
        const tag = await newestRelease(this.source);
        const news = await releaseHighlights(this.source, tag).catch(() => []);
        this.save({ checkedAt: Date.now(), latest: tag.slice(1), news, error: undefined });
      } catch (error) {
        this.save({ checkedAt: Date.now(), error: error instanceof Error ? error.message : String(error) });
      }
    })().finally(() => (this.looking = undefined));
    return this.looking;
  }

  setDaily(on: boolean): void {
    this.save({ daily: on });
  }

  state(): UpdatesResponse {
    const { latest, news = [], checkedAt, error } = this.saved;
    const newer = latest !== undefined && Bun.semver.order(latest, this.version) > 0;
    return {
      version: this.version,
      daily: this.daily,
      ...(checkedAt !== undefined ? { checkedAt } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(newer ? { newer: { version: latest, news, page: releasePage(`v${latest}`), ...(installed() ? { command: "agent-hub update" } : {}) } } : {}),
    };
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
