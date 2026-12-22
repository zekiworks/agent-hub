// The Hub's first account (Can #35625): `agent-hub admin create` makes the administrator, with a password, before the
// Hub starts for the first time, and `agent-hub admin status` says who is there. Both need the Hub's data directory, so
// only the Hub's host can.
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { setRole, storePassword } from "./auth";
import { BusDatabase } from "./db";
import { hashPassword, passwordProblem } from "./passwords";
import { addPerson, personId } from "./people";

/** A name, password or password file that cannot be used: the caller's to put right. */
export class AdminInputError extends Error {}

/** The ids of the Hub's people, its admins and those with a password. Only reads: a Hub of any release, running or not, or none. */
export function accounts(dataDir: string): { people: string[]; admins: string[]; passwords: string[] } {
  const dbPath = path.join(dataDir, "message-bus.sqlite");
  if (!existsSync(dbPath)) return { people: [], admins: [], passwords: [] };
  const db = new Database(dbPath, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
    const ids = (table: string, sql: string): string[] => (tables.includes(table) ? db.query<{ id: string }, []>(sql).all().map((r) => r.id) : []);
    return {
      people: ids("participants", "SELECT id FROM participants WHERE kind = 'human'"),
      admins: ids("auth_roles", "SELECT human AS id FROM auth_roles WHERE role = 'admin'"),
      passwords: ids("auth_passwords", "SELECT human AS id FROM auth_passwords"),
    };
  } finally {
    db.close();
  }
}

/**
 * Makes `name` a person of the Hub in `dataDir`, its admin, with `password`: all in one transaction, so a stop halfway
 * leaves a Hub without people, where it can be run again. False, changing nothing, when the Hub has people already:
 * nobody becomes admin of an existing Hub this way. Makes the directory and the database when they are not there.
 */
export async function createAdmin(dataDir: string, name: string, password: string, now = Date.now()): Promise<boolean> {
  let id: string;
  try {
    id = personId(name);
  } catch (error) {
    throw new AdminInputError((error as Error).message);
  }
  if (id !== name) throw new AdminInputError(`"${name}" cannot be a name on the Hub as written; "${id}" can`);
  const problem = passwordProblem(password);
  if (problem) throw new AdminInputError(problem);
  // Looked at first without the Hub's own opening, which brings a database up to this release.
  if (accounts(dataDir).people.length > 0) return false;
  const passwordHash = await hashPassword(password);
  // The account's alone, as the Hub makes it (server.ts).
  process.umask(0o077);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const bus = new BusDatabase(path.join(dataDir, "message-bus.sqlite"), [], now);
  try {
    return bus.db
      .transaction(() => {
        if (bus.db.query("SELECT 1 FROM participants WHERE kind = 'human'").get() !== null) return false;
        addPerson(bus.db, id, now);
        setRole(bus.db, id, "admin", true, now);
        storePassword(bus.db, id, passwordHash, now);
        return true;
      })
      .immediate();
  } finally {
    bus.close();
  }
}
