// What the route and socket modules share: the store, the configured humans, human authentication, the approved
// agent tokens, the live state (`Hub`), and the identity checks every request makes.
import { parseAddress, RESOURCES_AGENT_ID, SYSTEM_AGENT_ID, type ParsedAddress } from "@agent-bus/protocol";
import type { AgentTokens } from "./agent-tokens";
import type { HumanAuth } from "./auth";
import type { BusDatabase } from "./db";
import { HttpError } from "./http";
import { Hub } from "./hub";
import type { ExtensionRuntime } from "./extension-runtime";
import type { Permissions } from "./permissions";
import type { Reminders } from "./reminders";
import type { Review } from "./review";
import { DEFAULT_WAKE_BUDGET } from "./wake-budget";
import type { Presence } from "./presence";
import type { Summary } from "./summary";
import type { WakeQueue } from "./wake-queue";

/** SHA-256 hex of an agent token (the database never holds the token itself). */
export function tokenHash(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

/** Who a request comes from: a signed-in person, or an agent whose machine account's token is approved. */
/** `agent`: the one agent its `X-Agent-Key` names (bound to this token), when it sent one (Can #29509). */
export type Reader = { kind: "human"; id: string } | { kind: "agent"; tokenHash: string; agent?: string };

export class BusContext {
  readonly hub: Hub;
  /** Configured after construction because the runtime needs this context. */
  extensions?: ExtensionRuntime;
  /** @system's reminders (reminders.ts); configured after construction, like `extensions`. */
  reminders?: Reminders;
  /** Tools' "may I run this?" relayed to people (permissions.ts); with the task extension. */
  permissions?: Permissions;
  /** Reviews (review.ts); with a review extension. */
  review?: Review;
  /** Wakes agents get from agents and @system in a conversation before a person writes there (wake-budget.ts); 0: no limit. */
  wakeBudget = DEFAULT_WAKE_BUDGET;
  /** Turns owed to agents whose wakes the budget held, released slowly (wake-queue.ts); configured after construction. */
  wakeQueue?: WakeQueue;
  /** The morning summary and each person's time in front (summary.ts); configured after construction, like `extensions`. */
  summary?: Summary;
  /** Who of the people is here (presence.ts); configured after construction too. */
  presence?: Presence;

  constructor(
    readonly db: BusDatabase,
    /** The people's ids: --humans in configuration order, then those who signed up (they are added as they do). */
    readonly humans: string[],
    readonly auth: HumanAuth,
    readonly tokens: AgentTokens,
    /** Uploaded files, one blob per file id. */
    readonly filesDir: string
  ) {
    this.hub = new Hub(db, new Set(humans));
  }

  /** A person who just signed up (Can #33343): everything that lists the Hub's people has them from now on. */
  addHuman(id: string): void {
    if (!this.humans.includes(id)) this.humans.push(id);
    this.hub.addHuman(id);
  }

  /** The reader of `req`, or undefined: a passkey session (`Authorization: Bearer`) or an approved `X-Agent-Token`. */
  readerOf(req: Request): Reader | undefined {
    const human = this.auth.humanOf(req);
    if (human !== undefined) return { kind: "human", id: human };
    const token = req.headers.get("x-agent-token");
    if (!token) return undefined;
    const hash = tokenHash(token);
    if (!this.tokens.isApproved(hash)) return undefined;
    this.tokens.touch(hash);
    const key = req.headers.get("x-agent-key");
    if (key) {
      const agent = this.auth.agentOfKey(key);
      // A key works only beside the token of the machine its agent joined from.
      if (agent === undefined || this.db.agentTokenHash(agent) !== hash) return undefined;
      return { kind: "agent", tokenHash: hash, agent };
    }
    return { kind: "agent", tokenHash: hash };
  }

  /** What `agent` reads beyond its own on `req`: something only when the request carries that agent's own key. */
  reachOf(req: Request, agent: string): Partial<ReturnType<HumanAuth["agentReach"]>> {
    const reader = this.readerOf(req);
    return reader?.kind === "agent" && reader.agent === agent ? this.auth.agentReach(agent) : {};
  }

  /** Every request but /api/health and /api/auth/* needs a reader; 401 otherwise. */
  requireReader(req: Request): Reader {
    const reader = this.readerOf(req);
    if (reader) return reader;
    const token = req.headers.get("x-agent-token");
    const hash = token ? tokenHash(token) : undefined;
    const state = hash ? this.tokens.state(hash) : undefined;
    if (hash && state === "pending") {
      const code = this.tokens.codeOf(hash);
      throw new HttpError(
        401,
        `This machine's agent token waits to be allowed: code ${code} (allow it on Agent Hub's website, or run \`agent-hub approve ${code}\` on the Hub's computer)`
      );
    }
    if (state === "denied") throw new HttpError(401, "This machine's agent token was denied or revoked on this Hub");
    throw new HttpError(401, "Sign in (passkey, /auth) or send an approved agent token (X-Agent-Token)");
  }

  /** A signed-in person (approving agents, managing tokens); 401/403 otherwise. */
  requireHuman(req: Request): string {
    const reader = this.requireReader(req);
    if (reader.kind !== "human") throw new HttpError(403, "Only a signed-in person can do this");
    return reader.id;
  }

  /**
   * Every write's check of its `from`. Humans: the request's passkey session must be that human's. Agents: an
   * approved agent token, and the one the id is bound to (its first join) when bound; nobody writes as the
   * built-in @resources. Returns `verified` for a human's message (always true now; kept on the message for the
   * agents' delivery header and for messages stored before sign-in was required).
   */
  checkWriter(req: Request, writer: { id: string; kind: "agent" | "human" }): boolean | undefined {
    if (writer.kind === "human") {
      const signedIn = this.auth.humanOf(req);
      if (signedIn === undefined) throw new HttpError(401, `Sign in to write as ${writer.id} (passkey; see /auth)`);
      if (signedIn !== writer.id) throw new HttpError(403, `You are signed in as ${signedIn}, not ${writer.id}`);
      return true;
    }
    if (writer.id === RESOURCES_AGENT_ID || writer.id === SYSTEM_AGENT_ID) throw new HttpError(403, `@${writer.id} is the bus's own notices; nobody writes as it`);
    const reader = this.requireReader(req);
    if (reader.kind !== "agent") throw new HttpError(403, `Signed in as a person; @${writer.id} is an agent`);
    const bound = this.db.agentTokenHash(writer.id);
    if (bound !== null && bound !== reader.tokenHash) {
      throw new HttpError(401, `@${writer.id} is bound to another agent token (another machine or account). Nothing was sent.`);
    }
    return undefined;
  }

  /**
   * `to` parsed as an address, with `@id-n` for session n of agent `id` mapped to `id` (an id that is itself a
   * participant always wins); 400 when it is not an address or names an id that is not a participant.
   */
  knownAddress(to: string): ParsedAddress & { sessions: Map<string, number> } {
    let parsed: ParsedAddress;
    try {
      parsed = parseAddress(to);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    const sessions = new Map<string, number>();
    if (parsed.kind !== "ids") return { ...parsed, sessions };
    const ids = parsed.ids.map((id) => {
      // A renamed agent's old id reaches it under its new one.
      const known = this.hub.knownParticipant(id);
      if (known) return known.id;
      const match = /^(.+)-(\d+)$/.exec(id);
      const base = match?.[1] ? this.hub.knownParticipant(match[1]) : null;
      if (!match || base?.kind !== "agent") return id;
      sessions.set(base.id, Number(match[2]));
      return base.id;
    });
    const unknown = ids.filter((id) => !this.hub.knownParticipant(id));
    if (unknown.length > 0) {
      throw new HttpError(
        400,
        `Unknown id${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}. Known ids: ${this.hub.knownIds().join(", ")}`
      );
    }
    return { kind: "ids", ids: Array.from(new Set(ids)), ...(parsed.project ? { project: parsed.project } : {}), sessions };
  }
}
