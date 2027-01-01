// "+ Agent" on the website (Can #50246, #50755): starts an agent on a computer whose owner allowed it there, at the
// computer (`agent-hub acp allow`), for one tool in one folder at chosen levels. The computer keeps what is allowed and
// checks each start itself (packages/acp-host/src/website.ts); what it says here is only for showing. It asks the Hub
// for starts with its key, one request open at a time, so a start reaches it at most once and never late: one it did not
// fetch in time is void. Only the person the key is of starts anything, as an administrator with a fresh sign-in.
import type { HostedComputer, HostedOffer, HostedStart } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { HttpError } from "./http";

/** How long a computer's question stays open without a start. */
const POLL_MS = 25_000;
/** A computer that has not asked again by then is gone. */
const GONE_MS = 5000;
const START_MS = 40_000;
const MAX_OFFERS = 100;
const REVOKED = "This computer is not allowed to run agents for you any more";

interface Computer {
  person: string;
  machine: string;
  offers: HostedOffer[];
  /** Wakes its open question, which takes what is in `starts`. */
  poll?: () => void;
  starts: HostedStart[];
  gone?: ReturnType<typeof setTimeout>;
}

interface Waiting {
  key: string;
  done: (result: { agent?: string; error?: string }) => void;
}

export class HostedComputers {
  /** By the key's hash. */
  private readonly computers = new Map<string, Computer>();
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly ctx: BusContext,
    /** Whether the key with this hash, and its machine's token, are allowed now. */
    private readonly allowed: (key: string) => boolean,
    private readonly startMs = START_MS
  ) {}

  stop(): void {
    for (const computer of this.computers.values()) {
      clearTimeout(computer.gone);
      computer.poll?.();
    }
    for (const { done } of this.waiting.values()) done({ error: "The Hub is restarting." });
  }

  /** POST /api/hosted/computer {key, offers}: answers with what is to be started, or with nothing after a while. */
  async ask(req: Request, key: { hash: string; person: string; machine: string }, body: Record<string, unknown>): Promise<{ starts: HostedStart[] }> {
    const offers = offersOf(body.offers);
    const before = this.computers.get(key.hash);
    clearTimeout(before?.gone);
    before?.poll?.(); // Asked anew: the old question is nobody's any more.
    const computer: Computer = before ?? { person: key.person, machine: key.machine, offers: [], starts: [] };
    const changed = !before || !Bun.deepEquals(before.offers, offers);
    computer.offers = offers;
    if (offers.length === 0) {
      if (before) this.forget(key.hash, "This computer does not allow that any more");
      return { starts: [] };
    }
    this.computers.set(key.hash, computer);
    if (changed) this.ctx.hub.hostedChanged(computer.person);
    const { promise, resolve } = Promise.withResolvers<void>();
    computer.poll = resolve;
    const time = setTimeout(resolve, POLL_MS);
    const aborted = (): void => resolve();
    req.signal.addEventListener("abort", aborted);
    if (computer.starts.length > 0) resolve();
    await promise;
    clearTimeout(time);
    req.signal.removeEventListener("abort", aborted);
    if (computer.poll !== resolve) return { starts: [] };
    computer.poll = undefined;
    if (!this.allowed(key.hash)) {
      this.forget(key.hash, REVOKED);
      throw new HttpError(403, REVOKED);
    }
    computer.gone = setTimeout(() => this.forget(key.hash, `${computer.machine} is not there any more`), GONE_MS);
    computer.gone.unref?.();
    return { starts: req.signal.aborted ? [] : computer.starts.splice(0) };
  }

  /** It is not there for the website any more, and who waits for it hears why. A start it has may still be answered. */
  private forget(key: string, why: string): void {
    const computer = this.computers.get(key);
    if (!computer) return;
    clearTimeout(computer.gone);
    this.computers.delete(key);
    for (const start of computer.starts.splice(0)) this.waiting.get(start.id)?.done({ error: why });
    computer.poll?.();
    this.ctx.hub.hostedChanged(computer.person);
  }

  /** POST /api/hosted/computer/started {key, start, agent?, error?}. */
  started(key: string, body: Record<string, unknown>): { ok: true } {
    const waiting = typeof body.start === "string" ? this.waiting.get(body.start) : undefined;
    if (waiting?.key === key) waiting.done({ ...(typeof body.agent === "string" ? { agent: body.agent } : {}), ...(typeof body.error === "string" ? { error: body.error.slice(0, 4000) } : {}) });
    return { ok: true };
  }

  /** What `person` may start, and where; nothing for who is no administrator. */
  of(person: string): HostedComputer[] {
    if (!this.ctx.auth.hasRole(person, "admin")) return [];
    return [...this.computers].flatMap(([hash, c]) => (c.person === person && this.allowed(hash) ? [{ id: hash.slice(0, 16), machine: c.machine, offers: c.offers }] : []));
  }

  /** POST /api/hosted/start {computer, offer, level?, name?}: waits until the agent is there, or its computer says why not. */
  async start(req: Request, body: Record<string, unknown>): Promise<{ agent: string }> {
    const me = this.ctx.requireHuman(req);
    if (!this.ctx.auth.hasRole(me, "admin")) throw new HttpError(403, "Only an administrator can start an agent from the website");
    const hash = [...this.computers.keys()].find((key) => key.slice(0, 16) === body.computer);
    const computer = hash === undefined ? undefined : this.computers.get(hash);
    if (!computer || computer.person !== me) throw new HttpError(404, "This computer is not there any more, or it does not run agents for you");
    if (!this.allowed(hash!)) {
      this.forget(hash!, REVOKED);
      throw new HttpError(403, REVOKED);
    }
    const offer = computer.offers.find((o) => o.id === body.offer);
    if (!offer) throw new HttpError(404, "This computer does not allow that any more");
    const level = typeof body.level === "string" ? body.level : undefined;
    if (offer.levels.length > 0 ? !offer.levels.some((l) => l.id === level) : level !== undefined) throw new HttpError(400, "This computer does not allow that level");
    if (body.name !== undefined && typeof body.name !== "string") throw new HttpError(400, "name must be text");
    // Who finds a browser signed in does not get to run programs with it.
    this.ctx.auth.requireFresh(me, req);
    const start: HostedStart = { id: crypto.randomUUID(), offer: offer.id, ...(level === undefined ? {} : { level }), ...(body.name ? { name: body.name.slice(0, 100) } : {}) };
    const { promise, resolve } = Promise.withResolvers<{ agent?: string; error?: string }>();
    this.waiting.set(start.id, { key: hash!, done: resolve });
    const time = setTimeout(() => resolve({ error: `No answer from ${computer.machine} yet. Look for the agent in your list in a moment before you try again.` }), this.startMs);
    computer.starts.push(start);
    computer.poll?.();
    const { agent, error } = await promise;
    clearTimeout(time);
    this.waiting.delete(start.id);
    computer.starts = computer.starts.filter((s) => s !== start);
    if (agent === undefined || error !== undefined) throw new HttpError(502, error ?? "It did not start");
    return { agent };
  }
}

function offersOf(raw: unknown): HostedOffer[] {
  if (!Array.isArray(raw) || raw.length > MAX_OFFERS) throw new HttpError(400, `offers must be a list of at most ${MAX_OFFERS}`);
  const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
  return raw.map((o): HostedOffer => {
    if (!o || !text(o.id, 100) || !text(o.tool, 100) || !text(o.folder, 1000) || !Array.isArray(o.levels) || o.levels.length > 50) throw new HttpError(400, "an offer is {id, tool, folder, levels}");
    const levels = (o.levels as HostedOffer["levels"]).map((l) => {
      if (!l || !text(l.id, 100) || !text(l.name, 100)) throw new HttpError(400, "a level is {id, name, description?}");
      return { id: l.id, name: l.name, ...(text(l.description, 500) ? { description: l.description } : {}) };
    });
    return { id: o.id, tool: o.tool, folder: o.folder, levels, ...(text(o.unasked, 500) ? { unasked: o.unasked } : {}) };
  });
}
