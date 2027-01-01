// What the website may start on this computer, for whom: one tool in one folder at chosen levels, each allowed here by
// `agent-hub acp allow` (Can #50246). This computer decides: a start names one of these, and anything else is refused,
// whatever the Hub says. While there are any, it keeps a question open at the Hub, with the key of their person. That a
// start comes only once is the Hub's promise (hosted-computers.ts hands each out once): a Hub that breaks it could as
// well make up new ones, and what holds then is the list and MAX_AGENTS.
import { existsSync } from "node:fs";
import path from "node:path";
import { slugifyId } from "../../protocol/src/address";
import type { HostedStart } from "../../protocol/src/types";
import type { HostedAgent, HostStore, Offer } from "./store";
import { TOOLS } from "./tools";

/** Agents here beyond which the website starts none: whoever got into an account can't fill the computer. */
const MAX_AGENTS = 20;
const RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;

export class WebsiteStarts {
  private readonly polls = new Map<string, AbortController>();
  private readonly asking = new Set<string>();
  private closed = false;

  constructor(
    private readonly store: HostStore,
    private readonly token: () => string,
    /** Starts an agent and waits until it is on the Hub: its name there. */
    private readonly run: (agent: Pick<HostedAgent, "name" | "person" | "tool" | "command" | "folder" | "path" | "level">) => Promise<string>,
    private readonly log: (line: string) => void
  ) {}

  /** Asks the Hub for each person who has something allowed here; anew when that changed. */
  refresh(): void {
    for (const poll of this.polls.values()) poll.abort();
    for (const { person } of this.store.offers()) if (!this.asking.has(person)) void this.keepAsking(person);
  }

  close(): void {
    this.closed = true;
    for (const poll of this.polls.values()) poll.abort();
  }

  /** Until nothing is allowed for `person` any more, and the Hub knows. */
  private async keepAsking(person: string): Promise<void> {
    this.asking.add(person);
    let failures = 0;
    for (let told = false; !this.closed; ) {
      // Without a key the Hub would only refuse: asked again once the person has allowed this computer anew (refresh).
      if (this.store.setting(`key.${person}`) === undefined) break;
      const offers = this.store.offers().filter((offer) => offer.person === person);
      if (offers.length === 0 && told) break;
      const poll = new AbortController();
      this.polls.set(person, poll);
      try {
        const { starts } = await this.post<{ starts: HostedStart[] }>(person, "computer", { offers: offers.map((offer) => this.shown(offer)) }, poll.signal);
        failures = 0;
        told = offers.length === 0;
        for (const start of starts) void this.start(person, start);
      } catch (error) {
        if (poll.signal.aborted) continue;
        if (failures++ === 0) this.log(`the website can't start agents for @${person} just now: ${(error as Error).message}`);
        // The Hub forgets what it does not hear of again.
        if (offers.length === 0) break;
        const changed = new Promise((resolve) => poll.signal.addEventListener("abort", resolve));
        await Promise.race([Bun.sleep(Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS)), changed]);
      }
    }
    this.polls.delete(person);
    this.asking.delete(person);
  }

  private shown({ id, tool, folder, levels }: Offer): object {
    const kind = TOOLS[tool];
    return { id, tool: kind?.name ?? tool, folder, levels, ...(levels.length === 0 && kind?.unasked ? { unasked: kind.unasked } : {}) };
  }

  private async start(person: string, { id, offer: wanted, level, name }: HostedStart): Promise<void> {
    let result: { agent: string } | { error: string };
    try {
      const offer = this.store.offers().find((o) => o.id === wanted && o.person === person);
      if (!offer) throw new Error("This computer does not allow that");
      if (offer.levels.length > 0 ? !offer.levels.some((l) => l.id === level) : level !== undefined) throw new Error("This computer does not allow that level");
      if (!existsSync(offer.folder)) throw new Error(`${offer.folder} is not there any more`);
      if (this.store.agents().length >= MAX_AGENTS) throw new Error(`${MAX_AGENTS} agents run on this computer already. Remove one there first: agent-hub acp remove @agent`);
      const named = slugifyId(name?.replace(/^@/, "") || `${path.basename(offer.folder)}-${offer.tool}`);
      if (!named) throw new Error("Give it a name of letters and digits");
      this.log(`@${person} starts ${offer.tool} in ${offer.folder} from the website${level ? `, level ${level}` : ""}`);
      const agent = await this.run({ name: named, person, tool: offer.tool, command: offer.command, folder: offer.folder, path: offer.path, level: level ?? null });
      result = { agent };
    } catch (error) {
      result = { error: (error as Error).message };
    }
    await this.post(person, "computer/started", { start: id, ...result }, AbortSignal.timeout(10_000)).catch((error: Error) => this.log(`the Hub was not told of a start: ${error.message}`));
  }

  private async post<T>(person: string, route: string, body: object, signal: AbortSignal): Promise<T> {
    const res = await fetch(`${this.store.setting("url")}/api/hosted/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Token": this.token() },
      body: JSON.stringify({ key: this.store.setting(`key.${person}`), ...body }),
      signal,
    });
    const answer = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(answer.error ?? `HTTP ${res.status}`);
    return answer;
  }
}
