// Commit receipts from before they had a repository (Codex #33431): kept, in order, under repository "", so the same
// hash reported again with its repository is a receipt of its own, and the newest one is the last reported.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BusDatabase } from "../packages/server/src/db";

test("old receipts keep their order under no repository and never block one with a repository", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bug-commits-"));
  try {
    const file = path.join(dir, "message-bus.sqlite");
    const old = new Database(file);
    old.exec("CREATE TABLE bug_commits (bug_seq INTEGER NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (bug_seq, sha))");
    old.query("INSERT INTO bug_commits (bug_seq, sha, at) VALUES (7, ?1, 1), (7, ?2, 2)").run("a".repeat(40), "b".repeat(40));
    old.close();
    const db = new BusDatabase(file, ["carol"]);
    try {
      expect(db.latestBugCommit(7, "")).toMatchObject({ sha: "b".repeat(40), repo: "" });
      expect(db.bugCommitPosted(7, "a".repeat(40), { repo: "acme/shop", poster: "inkling", tool: "omp" })).toBe(true);
      expect(db.bugCommitPosted(7, "a".repeat(40), { repo: "acme/shop", poster: "inkling", tool: "omp" })).toBe(false);
      expect(db.latestBugCommit(7, "acme/shop")).toMatchObject({ sha: "a".repeat(40), by: "inkling", tool: "omp" });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
