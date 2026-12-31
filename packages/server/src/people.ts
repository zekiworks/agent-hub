// People added to a running Hub without restarting it (Ümit #33323, #34016): `agent-hub add-person NAME` on the Hub's
// host writes them into its database, as Sign Up does (Can #33343), and the running Hub picks them up within seconds
// (refreshPeople), or at once when one of them signs in. After a restart they are read with --humans.
import type { Database } from "bun:sqlite";
import { ALL_CONVERSATION_ID, DEFAULT_AGENT_SETTINGS, RESOURCES_AGENT_ID, slugifyId, SYSTEM_AGENT_ID, SYSTEM_SOURCE_AGENT_IDS } from "@agent-bus/protocol";
import { ensureAuthSchema } from "./auth";

/** Ids the Hub keeps for itself: never a person's (nor an agent's). */
const RESERVED_IDS: ReadonlySet<string> = new Set([ALL_CONVERSATION_ID, SYSTEM_AGENT_ID, RESOURCES_AGENT_ID, "task", ...SYSTEM_SOURCE_AGENT_IDS]);

/** Whether someone new may take the name `id`: no person, agent, agent's old name, built-in id or passkey has it. */
export function nameIsFree(db: Database, id: string): boolean {
  if (RESERVED_IDS.has(id)) return false;
  return (
    db
      .query(
        `SELECT 1 FROM participants WHERE id = ?1 UNION SELECT 1 FROM participant_aliases WHERE old_id = ?1
         UNION SELECT 1 FROM auth_humans WHERE human = ?1 UNION SELECT 1 FROM auth_credentials WHERE human = ?1`
      )
      .get(id) === null
  );
}

/** The id `name` gives a person; throws for one that is not an id as written, or that the Hub keeps for itself. */
export function personId(name: string): string {
  const id = name.trim().replace(/^@/, "").toLowerCase();
  if (!id || slugifyId(id) !== id || id === ALL_CONVERSATION_ID) {
    throw new Error(`"${name}" cannot be a name on the Hub: use lowercase letters, digits, - and _ (e.g. maya), at most 48`);
  }
  if (RESERVED_IDS.has(id)) throw new Error(`"${id}" is the Hub's own agent and cannot be a person's name`);
  return id;
}

/**
 * Makes `name` a person of the Hub whose database is `db`: their participant row (made unless there) and a row in
 * auth_signups, in one transaction. `added` is false when the participant row was there already (a person by --humans,
 * Sign Up or an earlier add, or one taken out of --humans, who is a person again). Throws, changing nothing, for a name
 * that is not an id as written (the Hub would read it otherwise), a built-in id, an agent or an agent's old name.
 * Someone who asked to join with this name (Sign Up) and still waits is no longer asked about: the name is taken now.
 */
export function addPerson(db: Database, name: string, now = Date.now()): { id: string; added: boolean } {
  const id = personId(name);
  ensureAuthSchema(db);
  // Immediate: one that reads first and writes then does not wait for the running Hub's write, it fails at once.
  const add = db.transaction(() => {
    const row = db.query<{ kind: string }, [string]>("SELECT kind FROM participants WHERE id = ?1").get(id);
    if (row?.kind === "agent") throw new Error(`"${id}" is an agent on this Hub and cannot also be a person's name`);
    const alias = db.query<{ new_id: string }, [string]>("SELECT new_id FROM participant_aliases WHERE old_id = ?1").get(id);
    if (alias) throw new Error(`"${id}" is the old name of agent "${alias.new_id}" on this Hub and cannot also be a person's name`);
    if (!row) {
      db.query("INSERT INTO participants (id, kind, settings_json, created_at, last_seen_at) VALUES (?1, 'human', ?2, ?3, ?3)").run(
        id,
        JSON.stringify(DEFAULT_AGENT_SETTINGS),
        now
      );
    }
    db.query("INSERT OR IGNORE INTO auth_signups (human, created_at) VALUES (?1, ?2)").run(id, now);
    db.query("DELETE FROM auth_signup_requests WHERE name = ?1 AND state = 'waiting'").run(id);
    return { id, added: !row };
  });
  return add.immediate();
}
