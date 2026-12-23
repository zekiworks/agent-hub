// Sign Up on the website (Can #33343, #39536): someone without an account asks for one on the sign-in page and waits
// until an administrator lets them in, on the website or with `agent-hub sign-up` on the Hub's host. Whether the page
// offers it is the Hub's setting, in sign-up.json in its data; off until someone turns it on. A request is no person:
// it is in auth_signup_requests alone until it is allowed. The passkey is made and shown in auth.ts.
import type { Database } from "bun:sqlite";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SignUpRequest, SignUpResponse } from "@agent-bus/protocol";
import { AuthError, holdersOf, insertCredential } from "./auth";
import type { BusContext } from "./context";
import type { Reader } from "./conversations";
import { HttpError, jsonNoStore, readJsonObject } from "./http";
import { addPerson, nameIsFree } from "./people";
import type { WebPush } from "./push";

const DAY_MS = 86_400_000;
/** A request is forgotten this long after it was made, whatever came of it. */
const KEPT_MS = 7 * DAY_MS;
/** How many may wait at a time, and how many requests one network address may have here, those refused included. */
const MAX_WAITING = 20;
const PER_SOURCE = 5;
/** The administrators' devices get at most one notification of new requests in this time. */
const PUSH_EVERY_MS = 10 * 60_000;

// ---- The setting ----

interface Saved {
  on: boolean;
  /** The Hub's last start was with `--sign-up`: on, whatever `on` says. For `agent-hub sign-up`, which does not see the start. */
  startOption?: true;
}

const SETTING_FILE = "sign-up.json";

/** What the setting is now. A file that cannot be read may have said "off", so it is off, with why in `error`. */
export function signUpSetting(dataDir: string): Saved & { error?: string } {
  const file = path.join(dataDir, SETTING_FILE);
  try {
    const { on, startOption } = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;
    if (typeof on !== "boolean" || (startOption !== undefined && startOption !== true)) throw new Error("not what this Hub writes there");
    return { on, startOption };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { on: false };
    return { on: false, error: `${file} cannot be read (${error instanceof Error ? error.message : String(error)}), so Sign up is off until you turn it on again` };
  }
}

/** Keeps the setting; a running Hub reads it each time it needs it. */
export function saveSignUp(dataDir: string, saved: Saved): void {
  const file = path.join(dataDir, SETTING_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

// ---- The requests (the table is auth.ts's) ----

export interface SignUpRow {
  id: string;
  name: string;
  state: "waiting" | "allowed" | "refused";
  secret_hash: string;
  user_handle: string;
  credential_id: string;
  public_key: string;
  alg: number;
  sign_count: number;
  user_verified: number;
  label: string;
  source: string;
  created_at: number;
}

const toRequest = (row: SignUpRow): SignUpRequest => ({ id: row.id, name: row.name, label: row.label, requestedAt: row.created_at });

/** The request made with a passkey, or whose page holds a secret, while it is kept. */
export function findSignUp(db: Database, by: "secret_hash" | "credential_id", value: string, now: number): SignUpRow | null {
  return db.query<SignUpRow, [string, number]>(`SELECT * FROM auth_signup_requests WHERE ${by} = ?1 AND created_at > ?2`).get(value, now - KEPT_MS);
}

/** Who waits, first come first. */
export function waitingSignUps(db: Database, now = Date.now()): SignUpRequest[] {
  return db
    .query<SignUpRow, [number]>("SELECT * FROM auth_signup_requests WHERE state = 'waiting' AND created_at > ?1 ORDER BY created_at, name")
    .all(now - KEPT_MS)
    .map(toRequest);
}

export function forgetOldSignUps(db: Database, now: number): void {
  db.query("DELETE FROM auth_signup_requests WHERE created_at <= ?1").run(now - KEPT_MS);
}

/** Refuses one more request (429) when too many wait, or too many came from `source`. */
export function checkSignUpRoom(db: Database, source: string, now: number): void {
  const count = (where: string, ...args: Array<string | number>): number =>
    db.query<{ n: number }, Array<string | number>>(`SELECT COUNT(*) AS n FROM auth_signup_requests WHERE created_at > ?1 AND ${where}`).get(now - KEPT_MS, ...args)!.n;
  if (count("source = ?2", source) >= PER_SOURCE) throw new AuthError(429, "Too many people asked to join from your network this week. Ask an administrator of this Hub to add you");
  if (count("state = 'waiting'") >= MAX_WAITING) throw new AuthError(429, "Too many people are waiting to join this Hub. Try again later, or ask an administrator of it to add you");
}

/**
 * Lets the person of a waiting request in, or refuses them. Allowed, they become a person of the Hub with the passkey
 * they made, all in one transaction that first takes the request: of two decisions at once, on the website or on the
 * host, the second finds it no longer waiting. The name is checked again: an agent or a person may have it by now.
 */
export function decideSignUp(db: Database, which: { id: string } | { name: string }, allow: boolean, now = Date.now()): SignUpRequest {
  const [by, value] = "id" in which ? ["id", which.id] : ["name", which.name];
  return db
    .transaction(() => {
      const row = db
        .query<SignUpRow, [string, number, string]>(
          `UPDATE auth_signup_requests SET state = ?3 WHERE ${by} = ?1 AND state = 'waiting' AND created_at > ?2 RETURNING *`
        )
        .get(value!, now - KEPT_MS, allow ? "allowed" : "refused");
      if (!row) throw new AuthError(404, `${"name" in which ? `@${which.name}` : "This person"} is not waiting to join (any more)`);
      if (allow) {
        if (!nameIsFree(db, row.name)) throw new AuthError(409, `@${row.name} is taken on this Hub by now. Refuse this request; they can sign up again with another name`);
        if (db.query("SELECT 1 FROM auth_credentials WHERE id = ?1").get(row.credential_id)) throw new AuthError(409, "This passkey is someone's on this Hub already. Refuse this request");
        addPerson(db, row.name, now);
        db.query("INSERT INTO auth_humans (human, user_handle) VALUES (?1, ?2)").run(row.name, row.user_handle);
        const credential = { id: row.credential_id, publicKey: row.public_key, alg: row.alg, signCount: row.sign_count, userVerified: row.user_verified === 1 };
        insertCredential(db, row.name, credential, row.label, now);
      }
      return toRequest(row);
    })
    .immediate();
}

// ---- In the running Hub ----

export interface SignUpOptions {
  dataDir: string;
  /** Started with `--sign-up`. */
  startOption: boolean;
  now?: () => number;
  /** Tests only: PUSH_EVERY_MS. */
  pushEveryMs?: number;
}

export class SignUps {
  private readonly now: () => number;
  /** Who waits, as the administrators' pages were last told. */
  private known = "";
  /** The requests a notification told of. */
  private told: ReadonlySet<string> = new Set();
  private quiet: Timer | undefined;
  private readonly forgetting: Timer;

  constructor(
    private readonly ctx: BusContext,
    private readonly push: WebPush,
    private readonly options: SignUpOptions
  ) {
    this.now = options.now ?? Date.now;
    const { on, startOption, error } = signUpSetting(options.dataDir);
    if (error) console.error(`sign up: ${error}`);
    if ((startOption === true) !== options.startOption) saveSignUp(options.dataDir, { on, ...(options.startOption ? { startOption: true } : {}) });
    forgetOldSignUps(this.db, this.now());
    this.forgetting = setInterval(() => forgetOldSignUps(this.db, this.now()), 3600_000);
  }

  private get db(): Database {
    return this.ctx.db.db;
  }

  /** Whether the sign-in page offers Sign up now. */
  on(): boolean {
    return this.options.startOption || signUpSetting(this.options.dataDir).on;
  }

  private state(): SignUpResponse {
    const { on, error } = signUpSetting(this.options.dataDir);
    return {
      on: on || this.options.startOption,
      ...(this.options.startOption ? { startOption: true } : {}),
      ...(error !== undefined ? { error } : {}),
      waiting: waitingSignUps(this.db, this.now()),
    };
  }

  /** Someone asked to join: the administrators see it on their open pages, and on their devices. */
  asked(): void {
    this.settle();
    this.notify();
  }

  /** The administrators' pages ask again when it changed who waits, here or on the host (`agent-hub sign-up`). */
  settle(): void {
    const known = waitingSignUps(this.db, this.now()).map((r) => r.id).join();
    if (known === this.known) return;
    this.known = known;
    this.tellPages();
  }

  private tellPages(): void {
    this.ctx.hub.signUpsChanged(holdersOf(this.db, "admin"));
  }

  /** Notifies of the requests no notification told of yet: at once, and for PUSH_EVERY_MS after one, together at its end. */
  private notify(): void {
    if (this.quiet) return;
    const waiting = waitingSignUps(this.db, this.now());
    if (waiting.every((r) => this.told.has(r.id))) return;
    this.told = new Set(waiting.map((r) => r.id));
    const [first, ...others] = waiting;
    const payload = {
      title: others.length === 0 ? `${first!.name} wants to join your Agent Hub` : `${waiting.length} people want to join your Agent Hub`,
      body: others.length === 0 ? `${first!.label}. Tap to let them in or refuse.` : waiting.map((r) => r.name).join(", "),
      // The page shows the request by itself; an open one stays where it is (ui/push.ts).
      url: "/?sign-up",
      tag: `sign-up-${waiting.at(-1)!.id}`,
    };
    for (const id of holdersOf(this.db, "admin")) this.push.alert(id, payload);
    this.quiet = setTimeout(() => {
      this.quiet = undefined;
      this.notify();
    }, this.options.pushEveryMs ?? PUSH_EVERY_MS);
  }

  /** GET /api/sign-up, POST /api/sign-up {on} and POST /api/sign-up/<id>/(allow|refuse): for the Hub's administrators alone. */
  async route(req: Request, pathname: string, viewer: Reader): Promise<Response> {
    if (viewer.kind !== "human" || !this.ctx.auth.hasRole(viewer.id, "admin")) throw new HttpError(403, "Who joins this Hub is for its administrators");
    const decision = /^\/api\/sign-up\/([0-9a-f]+)\/(allow|refuse)$/.exec(pathname);
    if (req.method === "POST" && decision?.[1]) {
      const allow = decision[2] === "allow";
      const { name } = decideSignUp(this.db, { id: decision[1] }, allow, this.now());
      console.log(`sign up: @${viewer.id} ${allow ? "let in" : "refused"} @${name}`);
      this.ctx.auth.refreshPeople?.();
      this.settle();
    } else if (req.method === "POST" && pathname === "/api/sign-up") {
      const { on } = await readJsonObject(req);
      if (typeof on !== "boolean") throw new HttpError(400, "Give on: true or false");
      if (this.options.startOption) throw new HttpError(409, "This Hub was started with --sign-up, which keeps Sign up on");
      saveSignUp(this.options.dataDir, { on });
      this.tellPages();
    } else if (req.method !== "GET" || pathname !== "/api/sign-up") throw new HttpError(404, `No route for ${req.method} ${pathname}`);
    return jsonNoStore(this.state());
  }

  stop(): void {
    clearTimeout(this.quiet);
    clearInterval(this.forgetting);
  }
}
