// What the host must still know after a crash or a restart: the agents it runs, each message that reached them, each
// turn, the cards open with their person, and what the Hub has not been told yet. Each step is written down before it
// is done, so nothing is sent to a tool twice and nothing is lost: a message without a turn was never given to the tool,
// and a turn without an end may have been done in part.
import { Database } from "bun:sqlite";
import type { HostedCardKind } from "../../protocol/src/types";
import type { ToolLevel } from "./acp";
import type { Opening } from "./holder";
import type { Delivery } from "../../client/src/connection";

export interface HostedAgent {
  /** The host's own number for it: its name on the Hub is the Hub's to give. */
  id: string;
  name: string;
  person: string;
  tool: string;
  command: string[];
  folder: string;
  /** The PATH it was started with: a service has a shorter one. */
  path: string;
  level: string | null;
  session: string | null;
  /** The name of Agent Hub's MCP server in its sessions, made up for it, so that no project's own server is taken for it. */
  server: string;
  /** Why it runs nothing, until it is started again. */
  paused: string | null;
  /** The Hub refused it: it runs nothing more before the Hub took it again. */
  refused: boolean;
  /** What has its conversation open in a terminal (`agent-hub acp open`): until that ends, it is not Agent Hub's. */
  holder: Opening | null;
  /**
   * Its conversation was begun elsewhere, in a terminal: there is something in it before its first turn here. "asked":
   * the tool has not opened it here yet. Until it has, it is that one or none (Codex #51016).
   */
  taken: "asked" | "opened" | null;
}

export interface Turn {
  id: number;
  seqs: number[];
  startedAt: number;
  done: string[];
  /** The messages its agent read with the message-bus tool meanwhile. */
  read: number[];
  /** The message it answers: the last that woke it. Quiet ones that went along are not. */
  target?: number;
  /** The tool refused it unread (signed out): it may be sent again. */
  refused: boolean;
  /** The conversation it ran in is gone: the tool's new one knows nothing of it. */
  lost: boolean;
}

/** What the website may start here (website.ts). No levels: the tool has none. */
export interface Offer {
  id: string;
  person: string;
  tool: string;
  command: string[];
  folder: string;
  path: string;
  levels: ToolLevel[];
}

export interface StoredCard {
  id: string;
  kind: HostedCardKind;
  turn: number | null;
}

const KEPT_MS = 30 * 24 * 3600_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, person TEXT NOT NULL, tool TEXT NOT NULL, command TEXT NOT NULL,
  folder TEXT NOT NULL, path TEXT NOT NULL, level TEXT, session TEXT, server TEXT NOT NULL, paused TEXT, created_at INTEGER NOT NULL
);
-- delivery: as the Hub sent it, until its turn ended. turn: the one it went into.
CREATE TABLE IF NOT EXISTS deliveries (
  agent TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, seq INTEGER NOT NULL, wake INTEGER NOT NULL,
  delivery TEXT, turn INTEGER, at INTEGER NOT NULL, PRIMARY KEY (agent, seq)
);
-- ended_at: when the tool said it ended, or its person decided about one cut off. done: what was seen of it (JSON).
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL, ended_at INTEGER, done TEXT NOT NULL DEFAULT '[]', read TEXT NOT NULL DEFAULT '[]',
  refused INTEGER NOT NULL DEFAULT 0, lost INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, kind TEXT NOT NULL, turn INTEGER
);
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY, person TEXT NOT NULL, tool TEXT NOT NULL, command TEXT NOT NULL, folder TEXT NOT NULL, path TEXT NOT NULL,
  levels TEXT NOT NULL, UNIQUE (person, tool, folder)
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, route TEXT NOT NULL, body TEXT NOT NULL
);`;

/** Columns of agents that came later: a computer that ran agents before gets them, too (Codex #50968). */
const ADDED = { refused: "INTEGER NOT NULL DEFAULT 0", holder: "TEXT", taken: "TEXT" };

interface AgentRow extends Omit<HostedAgent, "command" | "refused" | "holder" | "taken"> {
  command: string;
  refused: number;
  holder: string | null;
  taken: HostedAgent["taken"];
}

export class HostStore {
  private readonly db: Database;

  constructor(file: string) {
    this.db = new Database(file, { strict: true, create: true });
    // FULL: a turn written down is on the disk before the tool gets it, also when the power goes.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    const has = new Set(this.db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('agents')").all().map((column) => column.name));
    for (const [name, type] of Object.entries(ADDED)) if (!has.has(name)) this.db.exec(`ALTER TABLE agents ADD COLUMN ${name} ${type}`);
  }

  close(): void {
    this.db.close();
  }

  setting(name: string): string | undefined {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE name = ?1").get(name)?.value;
  }

  setSetting(name: string, value: string): void {
    this.db.query("INSERT INTO settings (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(name, value);
  }

  forgetSetting(name: string): void {
    this.db.query("DELETE FROM settings WHERE name = ?1").run(name);
  }

  settingsLike(prefix: string): string[] {
    return this.db.query<{ name: string }, []>("SELECT name FROM settings ORDER BY name").all().flatMap((row) => (row.name.startsWith(prefix) ? [row.name] : []));
  }

  agents(): HostedAgent[] {
    return this.db
      .query<AgentRow, []>("SELECT id, name, person, tool, command, folder, path, level, session, server, paused, refused, holder, taken FROM agents ORDER BY created_at")
      .all()
      .map((row) => ({ ...row, command: JSON.parse(row.command) as string[], refused: row.refused === 1, holder: row.holder === null ? null : (JSON.parse(row.holder) as Opening) }));
  }

  addAgent(a: HostedAgent): void {
    this.db
      .query("INSERT INTO agents (id, name, person, tool, command, folder, path, level, session, server, paused, created_at, taken) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)")
      .run(a.id, a.name, a.person, a.tool, JSON.stringify(a.command), a.folder, a.path, a.level, a.session, a.server, a.paused, Date.now(), a.taken);
  }

  offers(): Offer[] {
    return this.db
      .query<Record<keyof Offer, string>, []>("SELECT id, person, tool, command, folder, path, levels FROM offers ORDER BY folder, tool, person")
      .all()
      .map((row) => ({ ...row, command: JSON.parse(row.command) as string[], levels: JSON.parse(row.levels) as ToolLevel[] }));
  }

  /** In place of what was allowed for the same tool, folder and person before. */
  addOffer(o: Offer): void {
    this.db.query("INSERT OR REPLACE INTO offers (id, person, tool, command, folder, path, levels) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)").run(o.id, o.person, o.tool, JSON.stringify(o.command), o.folder, o.path, JSON.stringify(o.levels));
  }

  /** How many there were. */
  removeOffers(tool: string, folder: string, person?: string): number {
    return this.db.query("DELETE FROM offers WHERE tool = ?1 AND folder = ?2 AND person = COALESCE(?3, person)").run(tool, folder, person ?? null).changes;
  }

  removeAgent(id: string): void {
    this.db.query("DELETE FROM agents WHERE id = ?1").run(id);
  }

  /**
   * The conversation `agent` has from now on. When it is a new one in place of one that is gone (`fresh`), a turn cut off
   * in the old one is lost with it, and what its person was asked about it does not hold any more: all in one step, or a
   * crash right after would offer to go on with it in the empty one (Codex #50901).
   */
  setSession(agent: string, session: string, fresh: boolean): void {
    this.db.transaction(() => {
      this.db.query("UPDATE agents SET session = ?2, taken = CASE WHEN ?3 THEN NULL ELSE taken END WHERE id = ?1").run(agent, session, fresh);
      const open = fresh ? this.openTurn(agent) : undefined;
      if (!open || open.refused || open.lost) return;
      this.db.query("UPDATE turns SET lost = 1 WHERE id = ?1").run(open.id);
      for (const card of this.cards(agent)) if (card.kind === "interrupted") this.closeCard(agent, card.id, "void");
    })();
  }

  setPaused(agent: string, why: string | null): void {
    this.db.query("UPDATE agents SET paused = ?2 WHERE id = ?1").run(agent, why);
  }

  setOpened(agent: string): void {
    this.db.query("UPDATE agents SET taken = 'opened' WHERE id = ?1").run(agent);
  }

  setRefused(agent: string, refused: boolean): void {
    this.db.query("UPDATE agents SET refused = ?2 WHERE id = ?1").run(agent, refused ? 1 : 0);
  }

  setHolder(agent: string, holder: Opening | null): void {
    this.db.query("UPDATE agents SET holder = ?2 WHERE id = ?1").run(agent, holder && JSON.stringify(holder));
  }

  hadTurns(agent: string): boolean {
    return this.db.query("SELECT 1 FROM turns WHERE agent = ?1 LIMIT 1").get(agent) !== null;
  }

  /** Keeps a message that reached `agent`; one it has already (sent again after a lost answer) changes nothing. */
  receive(agent: string, delivery: Delivery): void {
    this.db
      .query("INSERT INTO deliveries (agent, seq, wake, delivery, at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING")
      .run(agent, delivery.message.seq, delivery.wake ? 1 : 0, JSON.stringify(delivery), Date.now());
  }

  /** The messages no turn has had yet, oldest first. */
  waiting(agent: string): Delivery[] {
    return this.db
      .query<{ delivery: string }, [string]>("SELECT delivery FROM deliveries WHERE agent = ?1 AND turn IS NULL ORDER BY seq")
      .all(agent)
      .map((row) => JSON.parse(row.delivery) as Delivery);
  }

  /** Begins a turn with `seqs`; with `after`, the turn cut off before it, whose messages it takes over in the same step. */
  beginTurn(agent: string, seqs: number[], after?: number): number {
    return this.db.transaction(() => {
      const now = Date.now();
      const { id } = this.db.query<{ id: number }, [string, number]>("INSERT INTO turns (agent, started_at) VALUES (?1, ?2) RETURNING id").get(agent, now)!;
      for (const seq of seqs) this.db.query("UPDATE deliveries SET turn = ?3 WHERE agent = ?1 AND seq = ?2").run(agent, seq, id);
      if (after !== undefined) {
        this.db.query("UPDATE deliveries SET turn = ?2 WHERE turn = ?1").run(after, id);
        this.db.query("UPDATE turns SET (read, done) = (SELECT read, done FROM turns WHERE id = ?1) WHERE id = ?2").run(after, id);
        this.endTurn(after);
      }
      this.db.query("DELETE FROM deliveries WHERE delivery IS NULL AND at < ?1").run(now - KEPT_MS);
      this.db.query("DELETE FROM turns WHERE ended_at < ?1").run(now - KEPT_MS);
      return id;
    })();
  }

  /** Both or neither: a turn that ended is on the way to the Hub, whatever happens next (Codex #50880). */
  together(steps: () => void): void {
    this.db.transaction(steps)();
  }

  /**
   * The tool did not take turn `id`'s prompt. When that was to go on with the turn `after`, all is as it was before it
   * was tried: a task that had run is never sent anew for it (Codex #50896).
   */
  refuseTurn(id: number, after?: Turn): void {
    this.db.query("UPDATE turns SET refused = ?2, lost = ?3 WHERE id = ?1").run(id, after && !after.refused ? 0 : 1, after?.lost ? 1 : 0);
  }

  endTurn(id: number): void {
    this.db.transaction(() => {
      this.db.query("UPDATE turns SET ended_at = ?2 WHERE id = ?1 AND ended_at IS NULL").run(id, Date.now());
      this.db.query("UPDATE deliveries SET delivery = NULL WHERE turn = ?1").run(id);
    })();
  }

  /** What the turn has done so far, for its person should it be cut off. */
  noteDone(id: number, done: string[]): void {
    this.db.query("UPDATE turns SET done = ?2 WHERE id = ?1").run(id, JSON.stringify(done));
  }

  /** Written down before the tool gets to see it: what the turn says and does from then on may come from there. */
  noteRead(id: number, read: number[]): void {
    this.db.query("UPDATE turns SET read = ?2 WHERE id = ?1").run(id, JSON.stringify(read));
  }

  /** The turn that has no end: cut off, when no tool is at it. */
  openTurn(agent: string): Turn | undefined {
    const row = this.db.query<{ id: number; started_at: number; done: string; read: string; refused: number; lost: number }, [string]>("SELECT id, started_at, done, read, refused, lost FROM turns WHERE agent = ?1 AND ended_at IS NULL ORDER BY id DESC LIMIT 1").get(agent);
    if (!row) return undefined;
    const went = this.db.query<{ seq: number; wake: number }, [number]>("SELECT seq, wake FROM deliveries WHERE turn = ?1 ORDER BY seq").all(row.id);
    const target = went.findLast((d) => d.wake === 1)?.seq;
    return { id: row.id, seqs: went.map((d) => d.seq), ...(target === undefined ? {} : { target }), refused: row.refused === 1, lost: row.lost === 1, startedAt: row.started_at, done: JSON.parse(row.done) as string[], read: JSON.parse(row.read) as number[] };
  }

  /** The messages of a turn again, for the person who asks to send them once more. */
  deliveriesOf(turn: number): Delivery[] {
    return this.db.query<{ delivery: string }, [number]>("SELECT delivery FROM deliveries WHERE turn = ?1 AND delivery IS NOT NULL ORDER BY seq").all(turn).map((row) => JSON.parse(row.delivery) as Delivery);
  }

  cards(agent: string): StoredCard[] {
    return this.db.query<StoredCard, [string]>("SELECT id, kind, turn FROM cards WHERE agent = ?1").all(agent);
  }

  openCard(agent: string, card: StoredCard, body: Record<string, unknown>): void {
    this.db.transaction(() => {
      this.db.query("INSERT INTO cards (id, agent, kind, turn) VALUES (?1, ?2, ?3, ?4)").run(card.id, agent, card.kind, card.turn);
      // Whether a turn that ended needs a card, the Hub says (forgetCard).
      this.report(agent, card.kind === "finished" ? "finished" : "cards", { ...body, id: card.id, kind: card.kind });
    })();
  }

  forgetCard(id: string): void {
    this.db.query("DELETE FROM cards WHERE id = ?1").run(id);
  }

  /** Ends a card once: false when it was ended before. `how` tells the Hub: its choice was taken, or it is void. */
  closeCard(agent: string, id: string, how: "taken" | "void"): boolean {
    return this.db.transaction(() => {
      if (this.db.query("DELETE FROM cards WHERE id = ?1 AND agent = ?2").run(id, agent).changes === 0) return false;
      this.report(agent, `cards/${id}/${how}`, {});
      return true;
    })();
  }

  /** Something the Hub is to be told, in this order, as soon as it can be reached. */
  report(agent: string, route: string, body: Record<string, unknown>): void {
    this.db.query("INSERT INTO reports (agent, route, body) VALUES (?1, ?2, ?3)").run(agent, route, JSON.stringify(body));
  }

  nextReport(agent: string): { id: number; route: string; body: Record<string, unknown> } | undefined {
    const row = this.db.query<{ id: number; route: string; body: string }, [string]>("SELECT id, route, body FROM reports WHERE agent = ?1 ORDER BY id LIMIT 1").get(agent);
    return row ? { ...row, body: JSON.parse(row.body) as Record<string, unknown> } : undefined;
  }

  reported(id: number): void {
    this.db.query("DELETE FROM reports WHERE id = ?1").run(id);
  }
}
