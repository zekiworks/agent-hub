// Human authentication with passkeys and passwords (passwords.ts): invites from the shell, Sign Up on the website,
// passkey enrollment and sign-in, and sessions (a random token the website keeps in localStorage and sends as
// `Authorization: Bearer`, stored hashed here). Not a cookie: browsers send cookies to every port of a host, so a
// cookie would also reach other services on the bus's host name. Every person reading or writing on the bus is signed
// in; their messages carry `verified`.
import type { Database } from "bun:sqlite";
import { HUMAN_ROLES, slugifyId, type HumanRole, type SignUpState, type SignUpTicket } from "@agent-bus/protocol";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { linkKey, type LinkKind, type LinkSigner } from "../link-keys";
import { hashPassword, MAX_PASSWORD, PasswordLimits, passwordProblem, verifyPassword } from "./passwords";
import { nameIsFree } from "./people";
import { checkSignUpRoom, findSignUp, forgetOldSignUps, waitingSignUps, type SignUpRow } from "./sign-up";
import {
  b64url,
  SUPPORTED_ALGS,
  verifyAssertion,
  verifyRegistration,
  WebAuthnError,
  type RelyingParty,
  type StoredCredential,
} from "./webauthn";

export class AuthError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** More of the answer, beside `error` (HttpError's). */
    readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const INVITE_MS = 10 * MIN;
const CHALLENGE_MS = 5 * MIN;
const SESSION_MS = 30 * DAY;
/** An image or frame cannot send the session header. Its own link lasts at most this long. */
const LINK_KEY_MS = DAY;
/** A device link (QR code from a signed-in browser) works once, this soon. */
const LINK_MS = 2 * MIN;
/** Ways into the account (device links, passkeys, the password) need a sign-in or a confirmation this recent (Can #35625). */
const FRESH_MS = 5 * MIN;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS auth_humans (
  human TEXT PRIMARY KEY,
  user_handle TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_credentials (
  id TEXT PRIMARY KEY,
  human TEXT NOT NULL,
  public_key TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL,
  user_verified INTEGER NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  human TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  link_id TEXT
);
CREATE TABLE IF NOT EXISTS auth_invites (
  token_hash TEXT PRIMARY KEY,
  human TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS auth_links (
  token_hash TEXT PRIMARY KEY,
  human TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS auth_secret (
  secret TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_roles (
  human TEXT NOT NULL,
  role TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (human, role)
);
CREATE TABLE IF NOT EXISTS auth_agent_keys (
  key_hash TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_delegates (
  agent TEXT PRIMARY KEY,
  human TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Live without reading every private conversation (Ümit #33597): a person may watch the Live of one agent
-- (scope 'agent', target its id, token_hash the machine account it had then: another account that later gets the id
-- is not that agent, Codex #33810) or of every agent of one machine account (scope 'machine', target and token_hash
-- its token hash).
-- Given only on the Hub's machine (agent-hub live, or the installer for the person installing).
CREATE TABLE IF NOT EXISTS auth_live_grants (
  human TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('agent', 'machine')),
  target TEXT NOT NULL,
  token_hash TEXT,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (human, scope, target)
);
-- People's passwords (Can #35625): argon2id, its salt and cost in the hash (passwords.ts).
CREATE TABLE IF NOT EXISTS auth_passwords (
  human TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);
-- People who came with Sign Up (Can #33343) or agent-hub add-person: people of the Hub beside --humans, after a restart too.
CREATE TABLE IF NOT EXISTS auth_signups (
  human TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
-- Who asks to join with Sign Up (sign-up.ts; Can #39536), with the passkey they made: no person until an administrator
-- lets them in. secret_hash: of what the waiting page asks with. An allowed one stays until its first sign-in, a refused
-- one until it is forgotten.
CREATE TABLE IF NOT EXISTS auth_signup_requests (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'allowed', 'refused')),
  secret_hash TEXT NOT NULL UNIQUE,
  user_handle TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL,
  user_verified INTEGER NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_signup_waiting ON auth_signup_requests(name) WHERE state = 'waiting';
-- One row for each request made, with the network address it came from: what the limit per address counts, whatever
-- became of the request.
CREATE TABLE IF NOT EXISTS auth_signup_sources (
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
const token = (): string => b64url(new Uint8Array(randomBytes(32)));

/** Creates the auth tables (also used by `agent-hub invite`, which writes to the database directly). */
export function ensureAuthSchema(db: Database): void {
  db.exec(SCHEMA);
}

/** Keeps `credential`, a new passkey, as one of `human`'s. */
export function insertCredential(db: Database, human: string, credential: StoredCredential, label: string, now: number): void {
  db.query(
    `INSERT INTO auth_credentials (id, human, public_key, alg, sign_count, user_verified, label, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
  ).run(credential.id, human, credential.publicKey, credential.alg, credential.signCount, credential.userVerified ? 1 : 0, label, now);
}

/** The people who signed up on the website (Can #33343) or were added on the host, oldest first. */
export function signedUpHumans(db: Database): string[] {
  ensureAuthSchema(db);
  return db.query<{ human: string }, []>("SELECT human FROM auth_signups ORDER BY created_at, human").all().map((r) => r.human);
}

/**
 * A one-time enrollment link token for `human`, valid 10 minutes. Only someone with the bus's database can make one.
 * Throws, changing nothing, for a name that is no person's, someone's who only asked to join with it too. A person's
 * name is theirs: a request to join with it (they are one by --humans since) is dropped.
 */
export function createInvite(db: Database, human: string, now = Date.now()): string {
  ensureAuthSchema(db);
  const t = token();
  db.transaction(() => {
    if (!db.query("SELECT 1 FROM participants WHERE id = ?1 AND kind = 'human'").get(human)) {
      throw new Error(`@${human} is not a person on this Hub; add them first: agent-hub add-person ${human}`);
    }
    db.query("DELETE FROM auth_signup_requests WHERE name = ?1 AND state = 'waiting'").run(human);
    db.query("INSERT INTO auth_invites (token_hash, human, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)").run(hash(t), human, now, now + INVITE_MS);
  }).immediate();
  return t;
}

/**
 * A key that names one agent when it reads (Can #29509): sent as `X-Agent-Key` beside its machine's agent token, it lets
 * that agent, and not the machine's other agents, use its role or the access of the person it acts for. Replaces the
 * agent's earlier keys; shown once. Agents running as one OS user can still read each other's files: the key separates
 * them on the Hub, not on their machine.
 */
export function issueAgentKey(db: Database, agent: string, now = Date.now()): string {
  ensureAuthSchema(db);
  const t = token();
  db.query("DELETE FROM auth_agent_keys WHERE agent = ?1").run(agent);
  db.query("INSERT INTO auth_agent_keys (key_hash, agent, created_at) VALUES (?1, ?2, ?3)").run(hash(t), agent, now);
  return t;
}

/** Ends `agent`'s keys: it reads as its machine's token again. */
export function revokeAgentKeys(db: Database, agent: string): void {
  ensureAuthSchema(db);
  db.query("DELETE FROM auth_agent_keys WHERE agent = ?1").run(agent);
}

/** Whether `agent` has a key now. */
export function hasAgentKey(db: Database, agent: string): boolean {
  ensureAuthSchema(db);
  return db.query("SELECT 1 FROM auth_agent_keys WHERE agent = ?1").get(agent) !== null;
}

/**
 * `agent` acts for `human` (Can #29509: "assign ali as my agent so it inherits my access"): it reads what that person
 * reads now, their role included; it still writes as itself. `human` undefined ends it.
 */
export function setDelegate(db: Database, agent: string, human: string | undefined, now = Date.now()): void {
  ensureAuthSchema(db);
  if (human === undefined) db.query("DELETE FROM auth_delegates WHERE agent = ?1").run(agent);
  else db.query("INSERT OR REPLACE INTO auth_delegates (agent, human, created_at) VALUES (?1, ?2, ?3)").run(agent, human, now);
}

/** The person `agent` acts for, if any. */
export function delegateOf(db: Database, agent: string): string | undefined {
  ensureAuthSchema(db);
  return db.query<{ human: string }, [string]>("SELECT human FROM auth_delegates WHERE agent = ?1").get(agent)?.human;
}

/** `id`'s roles (Can #29464; a person's, or an agent's since Can #29509), none by default. */
export function rolesOf(db: Database, human: string): HumanRole[] {
  ensureAuthSchema(db);
  const held = db.query<{ role: string }, [string]>("SELECT role FROM auth_roles WHERE human = ?1").all(human).map((r) => r.role);
  return HUMAN_ROLES.filter((role) => held.includes(role));
}

/** Who holds `role` now (Can #37896: the Hub's admins), first given first. */
export function holdersOf(db: Database, role: HumanRole): string[] {
  ensureAuthSchema(db);
  return db.query<{ human: string }, [string]>("SELECT human FROM auth_roles WHERE role = ?1 ORDER BY granted_at, human").all(role).map((r) => r.human);
}

/**
 * Gives `human` `role` (`on`) or takes it away. Only someone with the Hub's database can: `agent-hub role`, on the Hub's
 * machine, as `agent-hub invite`. A running Hub applies it within seconds (a revoked reader's Live stops).
 */
export function setRole(db: Database, human: string, role: HumanRole, on: boolean, now = Date.now()): void {
  ensureAuthSchema(db);
  if (on) db.query("INSERT OR IGNORE INTO auth_roles (human, role, granted_at) VALUES (?1, ?2, ?3)").run(human, role, now);
  else db.query("DELETE FROM auth_roles WHERE human = ?1 AND role = ?2").run(human, role);
}

/** Sets `human`'s password to the one `passwordHash` was made of (hashPassword). */
export function storePassword(db: Database, human: string, passwordHash: string, now = Date.now()): void {
  ensureAuthSchema(db);
  db.query("INSERT OR REPLACE INTO auth_passwords (human, hash, changed_at) VALUES (?1, ?2, ?3)").run(human, passwordHash, now);
}

export interface LiveGrant {
  scope: "agent" | "machine";
  /** The agent's id, or the machine account's token hash. */
  target: string;
  grantedAt: number;
}

/** What `human` may watch by grant (universal_reader aside), oldest first. */
export function liveGrantsOf(db: Database, human: string): LiveGrant[] {
  ensureAuthSchema(db);
  return db
    .query<{ scope: LiveGrant["scope"]; target: string; granted_at: number }, [string]>(
      "SELECT scope, target, granted_at FROM auth_live_grants WHERE human = ?1 ORDER BY granted_at, scope, target"
    )
    .all(human)
    .map((r) => ({ scope: r.scope, target: r.target, grantedAt: r.granted_at }));
}

/**
 * Lets `human` watch the Live of one agent (as the machine account it joins with now) or of every agent of one machine
 * account (`on`), or no longer. Like setRole, only on the Hub's machine; a running Hub applies it within seconds (a
 * revoked watcher's Live stops).
 */
export function setLiveGrant(db: Database, human: string, scope: LiveGrant["scope"], target: string, on: boolean, now = Date.now()): boolean {
  ensureAuthSchema(db);
  if (!on) return db.query("DELETE FROM auth_live_grants WHERE human = ?1 AND scope = ?2 AND target = ?3").run(human, scope, target).changes > 0;
  // The machine account the grant holds for: the agent's own now, or the granted machine's.
  let account: string | null = scope === "machine" ? target : null;
  if (scope === "agent") {
    account = db.query<{ token_hash: string | null }, [string]>("SELECT token_hash FROM participants WHERE id = ?1 AND kind = 'agent'").get(target)?.token_hash ?? null;
    if (account === null) throw new Error(`@${target} is not an agent that has joined this Hub`);
  }
  return (
    db
      .query("INSERT OR REPLACE INTO auth_live_grants (human, scope, target, token_hash, granted_at) VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(human, scope, target, account, now).changes > 0
  );
}

/** The agents `human` may watch by grant now (schema already there). */
function grantedAgents(db: Database, human: string): string[] {
  return db
    .query<{ id: string }, [string]>(
      `SELECT p.id FROM participants p JOIN auth_live_grants g ON g.human = ?1
         AND ((g.scope = 'agent' AND g.target = p.id AND g.token_hash = p.token_hash) OR (g.scope = 'machine' AND g.target = p.token_hash))
       WHERE p.kind = 'agent' GROUP BY p.id ORDER BY p.id`
    )
    .all(human)
    .map((r) => r.id);
}

/**
 * The agents `human` may watch by grant now: named ones while they join with the machine account they had when given,
 * and those that join with a granted machine account.
 */
export function liveAgentsOf(db: Database, human: string): string[] {
  ensureAuthSchema(db);
  return grantedAgents(db, human);
}

export interface AuthOptions {
  rpId: string;
  /** Exact website origins; a function because the port is known only once the server listens. */
  origins: () => string[];
  /**
   * The Hub's other addresses (--public-url). Each https one on a host name is a passkey site of its own, its host
   * name the rp ID (Ümit #33323, i2: a phone set up with `agent-hub phone` opens the Hub at its Tailscale address and
   * makes its passkey there, while this computer keeps its passkey for localhost).
   */
  publicUrls?: readonly string[];
  humans: readonly string[];
  now?: () => number;
}

/** What Sign Up needs of the running Hub (sign-up.ts). */
export interface SignupHooks {
  /** Whether people may ask to join now. */
  on(): boolean;
  /** Someone just asked. */
  asked(): void;
}

/** A browser's answer to loginOptions. */
interface PasskeyAnswer {
  credential?: { id?: unknown; response?: Record<string, unknown> };
}

interface CredentialRow {
  id: string;
  human: string;
  public_key: string;
  alg: number;
  sign_count: number;
  user_verified: number;
  label: string;
  created_at: number;
  last_used_at: number | null;
}

// Each challenge is for the passkey site it was made for: the answer must come from one of that site's origins and
// name its rp ID.
type Challenge =
  | { kind: "register"; human: string; invite: string; rp: RelyingParty; expires: number }
  | { kind: "signup"; human: string; handle: string; rp: RelyingParty; expires: number }
  | { kind: "add"; human: string; rp: RelyingParty; expires: number }
  | { kind: "login"; rp: RelyingParty; expires: number };

export interface CredentialInfo {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export class HumanAuth {
  private readonly challenges = new Map<string, Challenge>();
  private readonly now: () => number;
  /** Derives each session's link signer; made once per database. */
  private readonly secret: Buffer;
  private readonly limits: PasswordLimits;
  /** Set by the server once the Hub exists; there is no Sign Up without it. */
  signups?: SignupHooks;
  /** Reads the people added on the host since (`agent-hub add-person`) into the Hub's list (server.ts). */
  refreshPeople?: () => void;

  constructor(
    private readonly db: Database,
    private readonly options: AuthOptions
  ) {
    this.now = options.now ?? Date.now;
    this.limits = new PasswordLimits(this.now);
    ensureAuthSchema(db);
    const sessionColumns = db.query<{ name: string }, []>("PRAGMA table_info(auth_sessions)").all();
    // A public, opaque lookup id independent of the token hash and the id used to sign a device out.
    if (!sessionColumns.some((c) => c.name === "link_id")) db.exec("ALTER TABLE auth_sessions ADD COLUMN link_id TEXT");
    // When the person last showed a passkey or password in the session (requireFresh); null: not in this session.
    if (!sessionColumns.some((c) => c.name === "fresh_at")) db.exec("ALTER TABLE auth_sessions ADD COLUMN fresh_at INTEGER");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS auth_session_links ON auth_sessions(link_id)");
    db.exec("UPDATE auth_sessions SET link_id = lower(hex(randomblob(16))) WHERE link_id IS NULL");
    let row = db.query<{ secret: string }, []>("SELECT secret FROM auth_secret").get();
    if (!row) {
      row = { secret: b64url(new Uint8Array(randomBytes(32))) };
      db.query("INSERT INTO auth_secret (secret) VALUES (?1)").run(row.secret);
    }
    this.secret = Buffer.from(row.secret, "base64url");
  }

  /**
   * The passkey sites: the Hub's own (its rp ID and origins), then each https public address on a host name (browsers
   * make no passkeys over plain http, nor for an IP address) that is not one of those origins already.
   */
  private sites(): RelyingParty[] {
    const sites: RelyingParty[] = [{ rpId: this.options.rpId, origins: this.options.origins() }];
    for (const url of this.httpsPublicUrls()) {
      if (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0) continue;
      if (sites.some((site) => site.origins.includes(url.origin))) continue;
      sites.push({ rpId: url.hostname, origins: [url.origin] });
    }
    return sites;
  }

  private httpsPublicUrls(): URL[] {
    return (this.options.publicUrls ?? []).flatMap((address) => {
      const url = URL.parse(address);
      return url?.protocol === "https:" ? [url] : [];
    });
  }

  /** The https origins the Hub was started with: its own and its public addresses (an IP address too). */
  httpsOrigins(): string[] {
    return [...this.origins().filter((origin) => origin.startsWith("https://")), ...this.httpsPublicUrls().map((url) => url.origin)];
  }

  /** The site a page at `origin` (the request's Origin header) makes and uses passkeys on: its own, else the Hub's. */
  private siteFor(origin: string | null | undefined): RelyingParty {
    const sites = this.sites();
    return sites.find((site) => !!origin && site.origins.includes(origin)) ?? sites[0]!;
  }

  /** The exact website origins passkey registration and sign-in accept (an installer picks its sign-in link from them). */
  origins(): string[] {
    return this.sites().flatMap((site) => site.origins);
  }

  /** The public addresses' origins that are passkey sites of their own (their host name the rp ID). */
  publicPasskeyOrigins(): string[] {
    return this.sites()
      .slice(1)
      .flatMap((site) => site.origins);
  }

  private newChallenge(entry: Challenge): string {
    const now = this.now();
    for (const [key, value] of this.challenges) if (value.expires < now) this.challenges.delete(key);
    const challenge = token();
    this.challenges.set(challenge, entry);
    return challenge;
  }

  /** The challenge a client response answers (each is single-use). */
  private takeChallenge(clientDataJSON: unknown): [string, Challenge] {
    if (typeof clientDataJSON !== "string") throw new AuthError(400, "credential.response.clientDataJSON is missing");
    let challenge: unknown;
    try {
      challenge = (JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { challenge?: unknown }).challenge;
    } catch {
      throw new AuthError(400, "clientDataJSON is not JSON");
    }
    const entry = typeof challenge === "string" ? this.challenges.get(challenge) : undefined;
    if (!entry || entry.expires < this.now()) throw new AuthError(400, "Unknown or expired challenge; start again");
    this.challenges.delete(challenge as string);
    return [challenge as string, entry];
  }

  private inviteHuman(invite: string): string {
    const row = this.db
      .query<{ human: string; expires_at: number; used_at: number | null }, [string]>("SELECT human, expires_at, used_at FROM auth_invites WHERE token_hash = ?1")
      .get(hash(invite));
    if (!row || row.used_at !== null || row.expires_at < this.now()) throw new AuthError(403, "This invite link is unknown, used or expired; ask for a new one (agent-hub invite <name>)");
    if (!this.isPerson(row.human)) throw new AuthError(403, `@${row.human} is not a person on this Hub`);
    return row.human;
  }

  /** Whether `human` is a person of the Hub: one added on the host a moment ago too (Ümit #34016). */
  private isPerson(human: string): boolean {
    if (this.options.humans.includes(human)) return true;
    this.refreshPeople?.();
    return this.options.humans.includes(human);
  }

  private userHandle(human: string): string {
    const row = this.db.query<{ user_handle: string }, [string]>("SELECT user_handle FROM auth_humans WHERE human = ?1").get(human);
    if (row) return row.user_handle;
    const handle = b64url(new Uint8Array(randomBytes(16)));
    this.db.query("INSERT INTO auth_humans (human, user_handle) VALUES (?1, ?2)").run(human, handle);
    return handle;
  }

  /** PublicKeyCredentialCreationOptions (binary fields as base64url) for the invite's human, on the site of `origin`. */
  registerOptions(invite: string, origin?: string | null): Record<string, unknown> {
    const human = this.inviteHuman(invite);
    const rp = this.siteFor(origin);
    const challenge = this.newChallenge({ kind: "register", human, invite, rp, expires: this.now() + CHALLENGE_MS });
    return this.creationOptions(challenge, rp.rpId, human, this.userHandle(human), this.credentialIds(human));
  }

  private credentialIds(human: string): string[] {
    return this.db.query<{ id: string }, [string]>("SELECT id FROM auth_credentials WHERE human = ?1").all(human).map((c) => c.id);
  }

  /** PublicKeyCredentialCreationOptions for one more passkey of `human`, who is signed in, on the site of `origin` (Can #35625). */
  addOptions(human: string, origin?: string | null): Record<string, unknown> {
    const rp = this.siteFor(origin);
    const challenge = this.newChallenge({ kind: "add", human, rp, expires: this.now() + CHALLENGE_MS });
    return this.creationOptions(challenge, rp.rpId, human, this.userHandle(human), this.credentialIds(human));
  }

  /** Stores the passkey made from addOptions; `human` stays signed in as they are. */
  addVerify(human: string, body: { credential?: { response?: Record<string, unknown> } }, label: string): void {
    const response = body.credential?.response ?? {};
    const [challenge, entry] = this.takeChallenge(response.clientDataJSON);
    if (entry.kind !== "add" || entry.human !== human) throw new AuthError(400, "This challenge is not for a passkey of yours");
    insertCredential(this.db, human, this.registered(entry.rp, challenge, response), label, this.now());
  }

  private creationOptions(challenge: string, rpId: string, human: string, handle: string, exclude: string[]): Record<string, unknown> {
    return {
      challenge,
      rp: { id: rpId, name: "Agent Hub" },
      user: { id: handle, name: human, displayName: human },
      pubKeyCredParams: SUPPORTED_ALGS.map((alg) => ({ type: "public-key", alg })),
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" },
      attestation: "none",
      excludeCredentials: exclude.map((id) => ({ type: "public-key", id })),
      timeout: CHALLENGE_MS,
    };
  }

  /** The id Sign Up makes of `name`, if it is free, nobody waits with it, and one more may ask from `source`. */
  private freeName(name: unknown, source: string): string {
    if (!this.signups?.on()) throw new AuthError(404, "This Hub has no Sign Up");
    const id = typeof name === "string" ? slugifyId(name.replace(/^@+/, "")) : "";
    if (!id) throw new AuthError(400, "Pick a name: letters, digits, - or _");
    const now = this.now();
    // The same words for a name someone has and one someone waits with: who waits is the administrators' alone.
    if (!nameIsFree(this.db, id) || waitingSignUps(this.db, now).some((r) => r.name === id)) throw new AuthError(409, `@${id} is taken on this Hub; pick another name`);
    checkSignUpRoom(this.db, source, now);
    return id;
  }

  /**
   * Sign Up (Can #33343): PublicKeyCredentialCreationOptions for someone new named `name`. Anyone who can open the
   * website may ask to join while the Hub's setting allows it; let in, they are an ordinary person, with no role
   * (`agent-hub role` on the Hub's machine gives one).
   */
  signupOptions(name: unknown, origin: string | null, source: string): Record<string, unknown> {
    const human = this.freeName(name, source);
    const handle = b64url(new Uint8Array(randomBytes(16)));
    const rp = this.siteFor(origin);
    const challenge = this.newChallenge({ kind: "signup", human, handle, rp, expires: this.now() + CHALLENGE_MS });
    return this.creationOptions(challenge, rp.rpId, human, handle, []);
  }

  /**
   * Keeps the request to join, with the passkey made for it, until an administrator decides (sign-up.ts); the name and
   * the limits are looked at again in the same transaction (of two Sign Ups for one name, the second is refused).
   * Returns the secret its page asks with what became of it.
   */
  signupVerify(body: { credential?: { response?: Record<string, unknown> } }, label: string, source: string): SignUpTicket {
    if (!this.signups?.on()) throw new AuthError(404, "This Hub has no Sign Up");
    const response = body.credential?.response ?? {};
    const [challenge, entry] = this.takeChallenge(response.clientDataJSON);
    if (entry.kind !== "signup") throw new AuthError(400, "This challenge is not for Sign Up");
    const credential = this.registered(entry.rp, challenge, response);
    const now = this.now();
    const secret = token();
    this.db
      .transaction(() => {
        forgetOldSignUps(this.db, now);
        this.freeName(entry.human, source);
        const used = this.db.query("SELECT 1 FROM auth_credentials WHERE id = ?1 UNION SELECT 1 FROM auth_signup_requests WHERE credential_id = ?1").get(credential.id);
        if (used) throw new AuthError(409, "This passkey was used here before; sign up again to make a new one");
        this.db
          .query(
            `INSERT INTO auth_signup_requests
               (id, name, state, secret_hash, user_handle, credential_id, public_key, alg, sign_count, user_verified, label, created_at)
             VALUES (?1, ?2, 'waiting', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`
          )
          .run(
            randomBytes(16).toString("hex"),
            entry.human,
            hash(secret),
            entry.handle,
            credential.id,
            credential.publicKey,
            credential.alg,
            credential.signCount,
            credential.userVerified ? 1 : 0,
            label,
            now
          );
        this.db.query("INSERT INTO auth_signup_sources (source, created_at) VALUES (?1, ?2)").run(source, now);
      })
      .immediate();
    this.signups.asked();
    return { name: entry.human, secret };
  }

  /**
   * What became of the request whose page holds `secret`; "gone" also for a secret nobody has. Allowed: its session,
   * once, as this uses the request up in the same transaction. It is not a fresh one (requireFresh): the passkey was
   * shown when they asked, which may be days ago.
   */
  signupState(secret: unknown, label: string): SignUpState {
    const request = typeof secret === "string" ? findSignUp(this.db, "secret_hash", hash(secret), this.now()) : null;
    if (!request) return { state: "gone" };
    if (request.state === "allowed") {
      const session = this.db
        .transaction(() => {
          const used = this.db.query("DELETE FROM auth_signup_requests WHERE id = ?1 AND state = 'allowed'").run(request.id).changes === 1;
          return used ? this.newSession(request.name, label, false) : undefined;
        })
        .immediate();
      return session === undefined ? { state: "gone" } : { state: "allowed", human: request.name, session };
    }
    if (request.state === "refused") return { state: "refused", name: request.name };
    return { state: "waiting", name: request.name, administrators: holdersOf(this.db, "admin").length > 0 };
  }

  /** The new passkey of a creation response to `challenge`; 400 when it is not one for `rp`. */
  private registered(rp: RelyingParty, challenge: string, response: Record<string, unknown>): StoredCredential {
    try {
      return verifyRegistration(rp, challenge, {
        clientDataJSON: String(response.clientDataJSON),
        attestationObject: String(response.attestationObject ?? ""),
      });
    } catch (error) {
      throw new AuthError(400, `Passkey not accepted: ${(error as Error).message}`);
    }
  }

  /** Stores the new passkey, uses up the invite and signs the human in; returns the session token. */
  registerVerify(body: { invite?: unknown; credential?: { response?: Record<string, unknown> }; label?: unknown }, label: string): { human: string; token: string } {
    const response = body.credential?.response ?? {};
    const [challenge, entry] = this.takeChallenge(response.clientDataJSON);
    if (entry.kind !== "register" || entry.invite !== body.invite) throw new AuthError(400, "This challenge is not for this invite");
    this.inviteHuman(entry.invite);
    const credential = this.registered(entry.rp, challenge, response);
    const now = this.now();
    this.db.transaction(() => {
      this.db.query("UPDATE auth_invites SET used_at = ?2 WHERE token_hash = ?1").run(hash(entry.invite), now);
      insertCredential(this.db, entry.human, credential, (typeof body.label === "string" && body.label.trim()) || label, now);
    })();
    return { human: entry.human, token: this.newSession(entry.human, label) };
  }

  /**
   * PublicKeyCredentialRequestOptions, on the site of `origin`. With `human` (the website's profile), the request names
   * that human's passkeys: Chrome on a Mac finds passkeys in its own profile only when they are named, and otherwise
   * offers just a phone (QR code) or a security key. Without it: discoverable credentials, any passkey for this bus.
   */
  loginOptions(human?: string, origin?: string | null): Record<string, unknown> {
    const rp = this.siteFor(origin);
    const challenge = this.newChallenge({ kind: "login", rp, expires: this.now() + CHALLENGE_MS });
    const allowCredentials = (human ? this.credentialIds(human) : []).map((id) => ({ type: "public-key", id, transports: ["internal", "hybrid"] }));
    return { challenge, rpId: rp.rpId, userVerification: "preferred", timeout: CHALLENGE_MS, allowCredentials };
  }

  /**
   * Signs in the person of a passkey. One of a request to join signs nobody in: `waiting` has a new secret for its
   * page, which may have been closed; a refused one is told so.
   */
  loginVerify(body: PasskeyAnswer, label: string): { human: string; token: string } | { waiting: SignUpTicket } {
    const { human, request } = this.shownPasskey(body);
    if (!request) return { human, token: this.newSession(human, label) };
    if (request.state === "refused") throw new AuthError(403, `An administrator did not let you in as @${human}. You can ask again with Sign up`);
    const secret = token();
    this.db.query("UPDATE auth_signup_requests SET secret_hash = ?2 WHERE id = ?1").run(request.id, hash(secret));
    return { waiting: { name: human, secret } };
  }

  /** Whose passkey answered a loginOptions challenge: a person's, or that of someone who asked to join (`request`). */
  private shownPasskey(body: PasskeyAnswer): { human: string; request?: SignUpRow } {
    const response = body.credential?.response ?? {};
    const [challenge, entry] = this.takeChallenge(response.clientDataJSON);
    if (entry.kind !== "login") throw new AuthError(400, "This challenge is not for signing in");
    const id = String(body.credential?.id ?? "");
    const person = this.db.query<CredentialRow, [string]>("SELECT * FROM auth_credentials WHERE id = ?1").get(id);
    const request = person ? null : findSignUp(this.db, "credential_id", id, this.now());
    const row = person ?? request;
    if (!row) throw new AuthError(403, "Unknown passkey (removed, or made for another bus)");
    const handle = request ? request.user_handle : this.userHandle(person!.human);
    if (typeof response.userHandle === "string" && response.userHandle !== "" && response.userHandle !== handle) {
      throw new AuthError(403, "The passkey's user does not match");
    }
    let signCount: number;
    try {
      signCount = verifyAssertion(
        entry.rp,
        challenge,
        { id, publicKey: row.public_key, alg: row.alg, signCount: row.sign_count, userVerified: row.user_verified === 1 },
        { clientDataJSON: String(response.clientDataJSON), authenticatorData: String(response.authenticatorData ?? ""), signature: String(response.signature ?? "") }
      );
    } catch (error) {
      if (error instanceof WebAuthnError) throw new AuthError(403, `Sign-in refused: ${error.message}`);
      throw error;
    }
    if (request) {
      this.db.query("UPDATE auth_signup_requests SET sign_count = ?2 WHERE id = ?1").run(request.id, signCount);
      return { human: request.name, request };
    }
    this.db.query("UPDATE auth_credentials SET sign_count = ?2, last_used_at = ?3 WHERE id = ?1").run(id, signCount, this.now());
    return { human: person!.human };
  }

  /**
   * Signs in with a name and a password (Can #35625). `source` is what the limits count by (auth-routes.ts,
   * passwordSource). A name nobody has, a person without a password and a wrong password get the same answer after the
   * same work.
   */
  async passwordLogin(body: { human?: unknown; password?: unknown }, source: string, label: string): Promise<{ human: string; token: string }> {
    if (typeof body.human !== "string") throw new AuthError(400, "human must be text");
    // Cut: no id is that long, and the limits keep the name.
    const human = body.human.trim().replace(/^@/, "").toLowerCase().slice(0, 64);
    if (!(await this.passwordIs(human, body.password, source))) throw new AuthError(403, "Wrong name or password");
    return { human, token: this.newSession(human, label) };
  }

  /** Whether `password` is `human`'s, within the limits, which are looked at when its turn comes. */
  private passwordIs(human: string, password: unknown, source: string): Promise<boolean> {
    if (typeof password !== "string" || password.length > MAX_PASSWORD) throw new AuthError(400, `password must be text of at most ${MAX_PASSWORD} characters`);
    return this.limits.run(source, async () => {
      this.limits.check(human, source);
      const hash = this.isPerson(human) ? this.passwordHash(human) : undefined;
      // Not the one changed while it was checked: the change ended every session of the old one.
      const right = (await verifyPassword(password, hash)) && this.passwordHash(human) === hash;
      this.limits.note(human, source, right);
      return right;
    });
  }

  private passwordHash(human: string): string | undefined {
    return this.db.query<{ hash: string }, [string]>("SELECT hash FROM auth_passwords WHERE human = ?1").get(human)?.hash;
  }

  hasPassword(human: string): boolean {
    return this.passwordHash(human) !== undefined;
  }

  /** Whether anyone here has a password: only then does the sign-in page ask for one. */
  takesPasswords(): boolean {
    return this.db.query("SELECT 1 FROM auth_passwords LIMIT 1").get() !== null;
  }

  /**
   * Sets or changes `human`'s password and signs them out everywhere but in the session of `req`, a device link not
   * used yet included; returns how many sessions ended.
   */
  async setPassword(human: string, password: unknown, req: Request, source: string): Promise<number> {
    const problem = typeof password === "string" ? passwordProblem(password) : "password must be text";
    if (problem) throw new AuthError(400, problem);
    const passwordHash = await this.limits.run(source, () => hashPassword(password as string));
    return this.db.transaction(() => {
      storePassword(this.db, human, passwordHash, this.now());
      this.db.query("DELETE FROM auth_links WHERE human = ?1").run(human);
      return this.db.query("DELETE FROM auth_sessions WHERE human = ?1 AND token_hash != ?2").run(human, hash(sessionToken(req)!)).changes;
    })();
  }

  /**
   * Refuses unless `human` showed a passkey or password in the session of `req` within FRESH_MS (Can #35625): a browser
   * left signed in does not hand the account on. `confirm` in the answer says which of them the person has, for the
   * page to ask.
   */
  requireFresh(human: string, req: Request): void {
    const at = this.db.query<{ fresh_at: number | null }, [string]>("SELECT fresh_at FROM auth_sessions WHERE token_hash = ?1").get(hash(sessionToken(req)!))?.fresh_at;
    if (at != null && this.now() - at < FRESH_MS) return;
    throw new AuthError(403, "Confirm that it is you: this needs a sign-in in the last 5 minutes", {
      confirm: { password: this.hasPassword(human), passkey: this.credentialIds(human).length > 0 },
    });
  }

  /** `human` shows their password again in the session of `req`. */
  async confirmPassword(human: string, password: unknown, req: Request, source: string): Promise<void> {
    if (!(await this.passwordIs(human, password, source))) throw new AuthError(403, "Wrong password");
    this.confirmed(req);
  }

  /** `human` shows a passkey of theirs (an answer to loginOptions) again in the session of `req`. */
  confirmPasskey(human: string, body: PasskeyAnswer, req: Request): void {
    const shown = this.shownPasskey(body);
    if (shown.request || shown.human !== human) throw new AuthError(403, "This passkey is not yours");
    this.confirmed(req);
  }

  private confirmed(req: Request): void {
    this.db.query("UPDATE auth_sessions SET fresh_at = ?2 WHERE token_hash = ?1").run(hash(sessionToken(req)!), this.now());
  }

  /**
   * A session for `human` without a passkey ceremony. Not reachable over the network: for tests and for programs
   * embedding the server, which hold the database anyway.
   */
  signIn(human: string, label: string): string {
    if (!this.isPerson(human)) throw new AuthError(400, `@${human} is not a person on this Hub`);
    return this.newSession(human, label);
  }

  /** `fresh`: the person showed a passkey or password for it, not a link from another device (requireFresh). */
  private newSession(human: string, label: string, fresh = true): string {
    // Someone let in on the host a moment ago counts as a person from their first page on.
    if (!this.options.humans.includes(human)) this.refreshPeople?.();
    // In already: the page that waited for it gets no session of its own any more.
    this.db.query("DELETE FROM auth_signup_requests WHERE name = ?1 AND state = 'allowed'").run(human);
    const now = this.now();
    const t = token();
    this.db
      .query("INSERT INTO auth_sessions (token_hash, human, label, created_at, expires_at, last_seen_at, fresh_at, link_id) VALUES (?1, ?2, ?3, ?4, ?5, ?4, ?6, lower(hex(randomblob(16))))")
      .run(hash(t), human, label.slice(0, 120), now, now + SESSION_MS, fresh ? now : null);
    return t;
  }

  /** The signed-in human of a request (`Authorization: Bearer <session>`), if any. */
  humanOf(req: Request): string | undefined {
    const t = sessionToken(req);
    return t ? this.humanOfSession(t) : undefined;
  }

  /** The human a session token belongs to, if it is current. Sessions slide: each use extends them to 30 days. */
  humanOfSession(t: string): string | undefined {
    const row = this.db.query<{ human: string; expires_at: number; last_seen_at: number }, [string]>("SELECT human, expires_at, last_seen_at FROM auth_sessions WHERE token_hash = ?1").get(hash(t));
    const now = this.now();
    if (!row || row.expires_at < now) return undefined;
    if (now - row.last_seen_at > 60 * MIN) {
      this.db.query("UPDATE auth_sessions SET last_seen_at = ?2, expires_at = ?3 WHERE token_hash = ?1").run(hash(t), now, now + SESSION_MS);
    }
    return row.human;
  }

  /** For a signed-in request only. Stable until the next half-day so reconnecting doesn't reload every picture. */
  linkSigner(req: Request, adminPages?: readonly string[]): LinkSigner {
    const session = this.db.query<{ link_id: string }, [string]>("SELECT link_id FROM auth_sessions WHERE token_hash = ?1").get(hash(sessionToken(req)!))!;
    const now = this.now();
    const prefix = (interval: number) => `${(Math.floor(now / interval) + 2) * interval}.${session.link_id}`;
    const links = this.signer(prefix(LINK_KEY_MS / 2), false);
    if (adminPages?.length) {
      // Never give the browser the admin signer. A normal link signer cannot make even a short-lived admin key.
      const admin = this.signer(prefix(60 * MIN), true);
      links.adminKeys = Object.fromEntries(adminPages.map((name) => [name, linkKey(admin, "extension", name)]));
    }
    return links;
  }

  private signer(prefix: string, admin: boolean): LinkSigner {
    const purpose = admin ? "admin" : "links";
    return { prefix, secret: createHmac("sha256", this.secret).update(`${purpose}:${prefix}`).digest("base64url") };
  }

  /** The exact issuing session must still exist. Reading a link never extends that session. */
  humanOfLink(key: string, kind: LinkKind, target: string, admin = false): string | undefined {
    const match = /^(\d+)\.([a-f0-9]{32})\.[a-f0-9]{64}$/.exec(key);
    const now = this.now();
    if (!match || Number(match[1]) <= now) return undefined;
    const prefix = `${match[1]}.${match[2]}`;
    const expected = linkKey(this.signer(prefix, admin), kind, target);
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(key))) return undefined;
    return this.db.query<{ human: string }, [string, number]>(
      "SELECT human FROM auth_sessions WHERE link_id = ?1 AND expires_at > ?2"
    ).get(match[2]!, now)?.human;
  }

  logout(req: Request): void {
    const t = sessionToken(req);
    if (t) this.db.query("DELETE FROM auth_sessions WHERE token_hash = ?1").run(hash(t));
  }

  credentials(human: string): CredentialInfo[] {
    return this.db
      .query<CredentialRow, [string]>("SELECT * FROM auth_credentials WHERE human = ?1 ORDER BY created_at")
      .all(human)
      .map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  /** Removes one of the human's passkeys and ends all their sessions (a lost device may hold one). */
  removeCredential(human: string, id: string): void {
    const result = this.db.query("DELETE FROM auth_credentials WHERE id = ?1 AND human = ?2").run(id, human);
    if (result.changes === 0) throw new AuthError(404, "No such passkey of yours");
    this.db.query("DELETE FROM auth_sessions WHERE human = ?1").run(human);
  }

  /**
   * A one-time code that signs another device in as `human` (shown as a QR code by a browser where `human` is signed
   * in), valid LINK_MS. Whoever holds it within that time becomes `human` on that device, like a pairing code.
   */
  createLink(human: string): { code: string; expiresAt: number } {
    const now = this.now();
    const code = token();
    this.db.query("DELETE FROM auth_links WHERE expires_at < ?1").run(now);
    this.db.query("INSERT INTO auth_links (token_hash, human, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)").run(hash(code), human, now, now + LINK_MS);
    return { code, expiresAt: now + LINK_MS };
  }

  /** Uses up a device link and signs this device in; returns the session token. */
  redeemLink(code: string, label: string): { human: string; token: string } {
    const now = this.now();
    const row = this.db
      .query<{ human: string; expires_at: number; used_at: number | null }, [string]>("SELECT human, expires_at, used_at FROM auth_links WHERE token_hash = ?1")
      .get(hash(code));
    if (!row || row.used_at !== null || row.expires_at < now) throw new AuthError(403, "This code is unknown, used or expired; show a new one on a signed-in device");
    if (!this.isPerson(row.human)) throw new AuthError(403, `@${row.human} is not a person on this Hub`);
    this.db.query("UPDATE auth_links SET used_at = ?2 WHERE token_hash = ?1").run(hash(code), now);
    return { human: row.human, token: this.newSession(row.human, label, false) };
  }

  /** The devices `human` is signed in on (sessions), newest first; `current` is the one `req` comes from. */
  sessions(human: string, req: Request): Array<{ id: string; label: string; createdAt: number; lastSeenAt: number; current: boolean }> {
    const mine = sessionToken(req);
    const own = mine ? hash(mine) : "";
    return this.db
      .query<{ token_hash: string; label: string; created_at: number; last_seen_at: number }, [string, number]>(
        "SELECT token_hash, label, created_at, last_seen_at FROM auth_sessions WHERE human = ?1 AND expires_at > ?2 ORDER BY last_seen_at DESC"
      )
      .all(human, this.now())
      .map((r) => ({ id: r.token_hash.slice(0, 12), label: r.label, createdAt: r.created_at, lastSeenAt: r.last_seen_at, current: r.token_hash === own }));
  }

  /** Signs one of `human`'s devices out (its session id is the hash prefix `sessions` lists). */
  endSession(human: string, id: string): void {
    if (!/^[0-9a-f]{12}$/.test(id)) throw new AuthError(400, "Not a session id");
    const result = this.db.query("DELETE FROM auth_sessions WHERE human = ?1 AND substr(token_hash, 1, 12) = ?2").run(human, id);
    if (result.changes === 0) throw new AuthError(404, "No such device of yours");
  }

  /** Whether `id` (a person or an agent) holds `role` now. */
  hasRole(id: string, role: HumanRole): boolean {
    return this.db.query("SELECT 1 FROM auth_roles WHERE human = ?1 AND role = ?2").get(id, role) !== null;
  }

  /** Whether person `human` may watch `agent`'s Live by grant (for the agent, or for the machine account it joins with). */
  liveGranted(human: string, agent: string): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM auth_live_grants g JOIN participants p ON p.id = ?2 AND p.kind = 'agent' AND p.token_hash = g.token_hash
             WHERE g.human = ?1 AND ((g.scope = 'agent' AND g.target = ?2) OR g.scope = 'machine')`
        )
        .get(human, agent) !== null
    );
  }

  /** The agents person `human` may watch by grant now (liveAgentsOf; HumanAuth made the schema). */
  liveAgents(human: string): string[] {
    return grantedAgents(this.db, human);
  }

  /** The agent an `X-Agent-Key` names, while the key is current. */
  agentOfKey(key: string): string | undefined {
    return this.db.query<{ agent: string }, [string]>("SELECT agent FROM auth_agent_keys WHERE key_hash = ?1").get(hash(key))?.agent;
  }

  /** The person `agent` acts for now, if any (setDelegate). */
  delegateOf(agent: string): string | undefined {
    return delegateOf(this.db, agent);
  }

  /**
   * What `agent` reads beyond an agent's own conversations: everything with its own universal_reader; else the person it
   * acts for (and their universal_reader). Resolved on every read, so a change takes effect at once.
   */
  agentReach(agent: string): { universal: boolean; forHuman?: { id: string; universal: boolean } } {
    const own = this.hasRole(agent, "universal_reader");
    const human = this.delegateOf(agent);
    return { universal: own, ...(human === undefined ? {} : { forHuman: { id: human, universal: this.hasRole(human, "universal_reader") } }) };
  }

  enrolled(): string[] {
    return this.db.query<{ human: string }, []>("SELECT DISTINCT human FROM auth_credentials ORDER BY human").all().map((r) => r.human);
  }
}

function sessionToken(req: Request): string | undefined {
  const header = req.headers.get("authorization");
  return /^Bearer (\S+)$/.exec(header ?? "")?.[1];
}
