// What the host of Agent Hub's own agents keeps (packages/acp-host/src/store.ts) when a newer version opens it.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HostStore } from "../packages/acp-host/src/store";

test("a store from before keeps its agents, with their conversation and pause, each time it is opened (Codex #50968)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "acp-store-"));
  const file = path.join(dir, "host.sqlite");
  // The table as the first version made it.
  const old = new Database(file, { create: true });
  old.exec(`CREATE TABLE agents (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, person TEXT NOT NULL, tool TEXT NOT NULL, command TEXT NOT NULL,
    folder TEXT NOT NULL, path TEXT NOT NULL, level TEXT, session TEXT, server TEXT NOT NULL, paused TEXT, created_at INTEGER NOT NULL
  );
  INSERT INTO agents VALUES ('a', 'shop-kimi', 'umit', 'kimi', '["kimi","acp"]', '/shop', '/bin', 'default', 'session_1', 'agent-hub-1', 'Stopped at the computer.', 1);`);
  old.close();
  for (const refused of [false, true]) {
    const store = new HostStore(file);
    expect(store.agents()).toMatchObject([{ id: "a", command: ["kimi", "acp"], session: "session_1", paused: "Stopped at the computer.", refused, holder: null }]);
    store.setRefused("a", true);
    store.close();
  }
  rmSync(dir, { recursive: true, force: true });
});
