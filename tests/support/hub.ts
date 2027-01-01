// A Hub for behaviour tests that observe a bug from outside (Can #31364: test the behaviour, not the implementation).
// Written against the server's public entry point only, so the same test also runs on the older revisions it was
// checked against (BugBench, Can #31361): where `signIn` is missing the website runs without passkeys.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBusServer } from "../../packages/server/src/server";
import { BusConnection, type Delivery } from "../../packages/client/src/connection";

/** The agent token test agents connect with (approved on each Hub by `connectAgent`). */
const AGENT_TOKEN = `behaviour-test-${crypto.randomUUID()}`;

/**
 * An agent named `name` connected to the Hub through the shared client, as a coding agent's adapter connects; resolves
 * once the Hub has let it in. `close()` takes it offline. `got` hears what reaches it.
 */
export async function connectAgent(hub: TestHub, name: string, host = "test-host", got: (delivery: Delivery) => void = () => {}): Promise<{ id: string; connection: BusConnection }> {
  hub.approveAgent(AGENT_TOKEN);
  let resolve!: (id: string) => void;
  const joined = new Promise<string>((r) => (resolve = r));
  const connection = new BusConnection({
    url: hub.url,
    host,
    harness: "test",
    name,
    token: AGENT_TOKEN,
    onDeliver: async (delivery: Delivery) => got(delivery),
    onJoined: (id: string) => resolve(id),
  } as never);
  connection.connect();
  const id = await joined;
  return { id, connection };
}

export interface TestHub {
  url: string;
  dataDir: string;
  /** A signed-in session for `human`, or undefined where the Hub had no sign-in yet. */
  session(human: string): string | undefined;
  /** Headers that identify a request as `human`. */
  as(human: string): Record<string, string>;
  /** Approves an agent token, where the Hub asks a person to (newer Hubs); a no-op on older ones. */
  approveAgent(token: string): void;
  stop(): Promise<void>;
}

/** A Hub on a free port in a temporary data folder, with `humans` as its people. */
export function startHub(options: { humans?: string[] } & Record<string, unknown> = {}): TestHub {
  const humans = options.humans ?? ["carol"];
  const dataDir = mkdtempSync(path.join(tmpdir(), "behaviour-hub-"));
  // Older revisions take an `auth.mode` the current options type no longer has, so the options stay untyped here.
  const base: Record<string, unknown> = { host: "127.0.0.1", port: 0, dataDir, ...options, humans };
  const create = createBusServer as unknown as (o: Record<string, unknown>) => any;
  let hub: any;
  try {
    hub = create(base);
  } catch {
    // The oldest Hubs required a mode; "off" is their website without passkeys.
    hub = create({ ...base, auth: { mode: "off" } });
  }
  const sessions = new Map<string, string>();
  const session = (human: string): string | undefined => {
    if (typeof hub.signIn !== "function") return undefined;
    if (!sessions.has(human)) sessions.set(human, hub.signIn(human));
    return sessions.get(human);
  };
  return {
    url: hub.url,
    dataDir: base.dataDir as string,
    session,
    as(human): Record<string, string> {
      const s = session(human);
      return s === undefined ? {} : { Authorization: `Bearer ${s}` };
    },
    approveAgent(token) {
      if (typeof hub.approveAgentToken === "function") hub.approveAgentToken(token);
    },
    stop: () => hub.stop(),
  };
}

/** POST JSON to the Hub as `human` and return the parsed reply (throws on a non-2xx status). */
export async function post<T = any>(hub: TestHub, route: string, human: string, body: unknown): Promise<T> {
  const res = await fetch(`${hub.url}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...hub.as(human) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}
