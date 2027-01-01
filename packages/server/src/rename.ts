// Renaming an agent (agent-bus rename-agent; Can #13874, #13877): its id changes everywhere the bus keeps it, its
// project follows the new name, and the old id stays an alias (participant_aliases) so "@old", "@@old" and old wake
// lists still reach it. Optionally the folder it lives in changes too, so the harness started there joins as the
// renamed agent with its history. Run with the bus stopped: the running bus keeps ids in memory.
import type { Database } from "bun:sqlite";
import { slugifyId, type NotifyFromChoices } from "@agent-bus/protocol";

export interface RenameResult {
  /** Conversations whose members changed (its DMs, groups, projects). */
  conversations: number;
  messages: number;
  /** The agent's own project, renamed with it ("@@old" → "@@new"), if it had one. */
  project?: string;
  /** Other harnesses' agents of the same folder (`old-codex`), left as they are. */
  siblings: string[];
}

/** JSON text columns that hold participant ids as string values. */
const JSON_COLUMNS: Array<[table: string, column: string]> = [
  ["messages", "wake_json"],
  ["messages", "would_wake_json"], // whom a message held by the wake budget would have woken (Can #36508)
  ["messages", "ext_json"], // task annotations (assignees, allowed actions) since 546098f
  ["messages", "forwarded_json"],
  ["checklists", "assignees_json"],
  ["checklists", "items_json"],
  ["agent_tokens", "agents"],
];

/** Plain columns that hold one participant id. */
const ID_COLUMNS: Array<[table: string, column: string]> = [
  ["messages", "from_id"],
  ["conversation_members", "participant_id"],
  ["pins", "participant_id"],
  ["checklists", "owner"],
  ["checklists", "updated_by"],
  ["pinned_messages", "pinned_by"],
  ["thread_titles", "set_by"],
  ["thread_titles", "asked_to"],
  ["message_forwards", "by_id"],
  ["files", "uploaded_by"],
  ["published_files", "published_by"],
  ["file_comments", "from_id"],
  ["shared_file_comments", "from_id"],
  ["receipts", "recipient"],
  ["reservations", "holder"],
  ["reservations", "created_by"],
  ["reservations", "approved_by"],
  ["gpu_subscriptions", "subscriber"],
  // Its scheduled work goes on under its new id (scheduled.ts: a run needs its agent to be a member).
  ["scheduled_tasks", "assignee"],
  ["scheduled_tasks", "owner"],
  ["scheduled_own_runs", "agent"],
  ["hosted_agents", "agent"],
  ["hosted_cards", "agent"],
  // Its welfare pings (Can #35868): a slot it was pinged in under its old id does not wake it again under its new one.
  ["welfare_pings", "agent"],
  // Its delayed turns (Can #36486) are still owed to it, and what it wrote still held for others.
  ["owed_wakes", "agent"],
  ["owed_wakes", "by_id"],
  // The delayed turns it was given (Codex #36544): a review notice still knows it had its turn for those messages.
  ["released_wakes", "agent"],
];

export function renameAgent(db: Database, from: string, to: string, newPath?: string, now = Date.now()): RenameResult {
  const oldId = from.replace(/^@+/, "").toLowerCase();
  const newId = to.replace(/^@+/, "").toLowerCase();
  if (!newId || slugifyId(newId) !== newId) throw new Error(`"${to}" is not an agent id (a-z, 0-9, - and _, at most 48)`);
  if (newPath !== undefined && !newPath.startsWith("/")) throw new Error(`--path wants an absolute folder, got "${newPath}"`);
  db.exec(
    "CREATE TABLE IF NOT EXISTS participant_aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, renamed_at INTEGER NOT NULL);"
  );
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  const agent = db
    .query<{ id: string; host: string | null; harness: string | null }, [string]>(
      "SELECT id, host, harness FROM participants WHERE id = ?1 AND kind = 'agent'"
    )
    .get(oldId);
  if (!agent) throw new Error(`No agent @${oldId}`);
  if (db.query("SELECT 1 FROM participants WHERE id = ?1").get(newId)) throw new Error(`@${newId} is taken`);
  if (db.query("SELECT 1 FROM participant_aliases WHERE old_id = ?1").get(newId)) throw new Error(`@${newId} is an old name of another agent`);
  const ownProject = db.query<{ id: string }, [string]>("SELECT id FROM conversations WHERE kind = 'project' AND name = ?1").get(oldId);
  if (db.query("SELECT 1 FROM conversations WHERE kind = 'project' AND name = ?1").get(newId)) {
    throw new Error(`A project or room is named "${newId}" already`);
  }
  if (newPath !== undefined) {
    const clash = db
      .query<{ id: string }, [string | null, string, string, string]>(
        "SELECT id FROM participants WHERE kind = 'agent' AND host = ?1 AND path = ?2 AND COALESCE(harness, '') = ?3 AND id != ?4"
      )
      .get(agent.host, newPath, agent.harness ?? "", oldId);
    if (clash) throw new Error(`@${clash.id} already lives in ${newPath}`);
  }
  const siblings = db
    .query<{ id: string }, [string]>("SELECT id FROM participants WHERE kind = 'agent' AND id LIKE ?1 || '-%'")
    .all(oldId)
    .map((r) => r.id);

  return db.transaction((): RenameResult => {
    if (newPath === undefined) db.query("UPDATE participants SET id = ?2 WHERE id = ?1").run(oldId, newId);
    else db.query("UPDATE participants SET id = ?2, path = ?3 WHERE id = ?1").run(oldId, newId, newPath);
    for (const [table, column] of ID_COLUMNS) {
      if (tables.has(table)) db.query(`UPDATE ${table} SET ${column} = ?2 WHERE ${column} = ?1`).run(oldId, newId);
    }
    // Its back-and-forth backoff (wake-queue.ts) starts afresh: a pair is stored ordered by id, which the new one changes
    // (antigravity-benchmark #36539); it resets after a quiet hour anyway.
    if (tables.has("wake_pairs")) db.query("DELETE FROM wake_pairs WHERE a = ?1 OR b = ?1 OR last_from = ?1").run(oldId);
    const quotedOld = JSON.stringify(oldId);
    const quotedNew = JSON.stringify(newId);
    for (const [table, column] of JSON_COLUMNS) {
      if (!tables.has(table)) continue;
      // A database no Hub opened since a column was added lacks it (would_wake_json, Can #36508): nothing to rename.
      if (!db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) continue;
      db.query(`UPDATE ${table} SET ${column} = replace(${column}, ?1, ?2) WHERE ${column} LIKE '%' || ?1 || '%'`).run(quotedOld, quotedNew);
    }
    // Whom people's Bugs form offers again (types.ts, bugForm; Can #38410): its values alone, never its keys.
    const forms = db.query<{ id: string; form: string }, []>("SELECT id, json_extract(settings_json, '$.bugForm') AS form FROM participants WHERE json_type(settings_json, '$.bugForm') = 'object'");
    for (const { id, form } of forms.all()) {
      const renamed = JSON.stringify(JSON.parse(form, (_key, value: unknown) => (value === oldId ? newId : value)));
      if (renamed !== form) db.query("UPDATE participants SET settings_json = json_set(settings_json, '$.bugForm', json(?2)) WHERE id = ?1").run(id, renamed);
    }
    // The level people gave it in Who may notify me (Can #38941): there its id is the key. A change like theirs, so of a
    // higher revision.
    const choices = db.query<{ id: string; stored: string }, []>("SELECT id, json_extract(settings_json, '$.notifyFrom') AS stored FROM participants WHERE json_type(settings_json, '$.notifyFrom.levels') = 'object'");
    for (const { id, stored } of choices.all()) {
      const { levels, rev } = JSON.parse(stored) as NotifyFromChoices;
      const { [oldId]: level, ...others } = levels;
      if (level === undefined) continue;
      const renamed: NotifyFromChoices = { levels: { ...others, [newId]: level }, rev: Math.max(rev + 1, now) };
      db.query("UPDATE participants SET settings_json = json_set(settings_json, '$.notifyFrom', json(?2)) WHERE id = ?1").run(id, JSON.stringify(renamed));
    }
    if (tables.has("message_forwards")) {
      db.query("UPDATE message_forwards SET to_label = ?2 WHERE to_label = ?1").run(`@${oldId}`, `@${newId}`);
    }
    // A person given this agent's Live keeps it under the new name (a machine's grant names no agent).
    if (tables.has("auth_live_grants")) db.query("UPDATE auth_live_grants SET target = ?2 WHERE scope = 'agent' AND target = ?1").run(oldId, newId);
    if (ownProject) db.query("UPDATE conversations SET name = ?2 WHERE id = ?1").run(ownProject.id, newId);
    // Members are kept sorted in addressed_json (DMs and groups are found by it).
    const touched = db
      .query<{ conversation_id: string }, [string]>("SELECT conversation_id FROM conversation_members WHERE participant_id = ?1")
      .all(newId)
      .map((r) => r.conversation_id);
    const sync = db.query(
      `UPDATE conversations SET addressed_json = (
         SELECT COALESCE(json_group_array(participant_id), '[]') FROM
           (SELECT participant_id FROM conversation_members WHERE conversation_id = ?1 ORDER BY participant_id))
       WHERE id = ?1 AND kind != 'all'`
    );
    for (const id of touched) sync.run(id);
    db.query("UPDATE participant_aliases SET new_id = ?2 WHERE new_id = ?1").run(oldId, newId);
    db.query("INSERT INTO participant_aliases (old_id, new_id, renamed_at) VALUES (?1, ?2, ?3)").run(oldId, newId, now);
    const messages = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM messages WHERE from_id = ?1").get(newId)?.n ?? 0;
    return { conversations: touched.length, messages, ...(ownProject ? { project: newId } : {}), siblings };
  })();
}
