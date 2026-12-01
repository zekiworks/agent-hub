"""Spelling corrections for the typing-suggestion training copy (packages/complete-ext/finetune/spelling.py; Can #20842)."""

import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

FINETUNE = Path(__file__).resolve().parent.parent / "packages" / "complete-ext" / "finetune"
sys.path.insert(0, str(FINETUNE))
import spelling  # noqa: E402


class WhyNotTests(unittest.TestCase):
    def test_plain_typos_are_kept(self):
        for original, corrected in [
            ("cna we ship it?", "can we ship it?"),
            ("teh model is redy", "the model is ready"),
            ("equestionsfrom the list", "questions from the list"),
            ("deceion modles", "decision models"),
            ("I cant do it", "I can't do it"),
            ("was't it", "wasn't it"),
        ]:
            self.assertIsNone(spelling.why_not(original, corrected), original)

    def test_meaning_changes_are_refused(self):
        # Codex #21140: the same word count can still drop a negation or change a number.
        for original, corrected in [
            ("I cant do it", "I can do it"),
            ("it works", "it does not work"),
            ("run 15 times", "run 50 times"),
            ("ask @codx now", "ask @codex now"),
            ("`cna` stays", "`can` stays"),
            ("this is wrong", "this is right"),
            ("plz check", "please check"),
        ]:
            self.assertIsNotNone(spelling.why_not(original, corrected), original)


class ExportTests(unittest.TestCase):
    def test_export_trains_on_matching_corrections_and_leaves_out_the_test_messages(self):
        with tempfile.TemporaryDirectory() as d:
            db_path = f"{d}/hub.sqlite"
            db = sqlite3.connect(db_path)
            db.executescript("""
                CREATE TABLE conversations (id TEXT, kind TEXT, name TEXT, title TEXT);
                CREATE TABLE conversation_members (conversation_id TEXT, participant_id TEXT);
                CREATE TABLE messages (seq INTEGER, conversation_id TEXT, from_id TEXT, text TEXT, created_at INTEGER,
                                       deleted_at INTEGER);
                INSERT INTO conversations VALUES ('c', 'room', 'team', NULL), ('d', 'room', 'docs', NULL);
                INSERT INTO conversation_members VALUES ('c', 'carol'), ('c', 'uma'), ('d', 'carol'), ('d', 'uma');
            """)
            texts = {1: "cna we ship it?", 2: "teh tests pass", 3: "edited since it was corrected", 4: "a test message"}
            db.executemany("INSERT INTO messages VALUES (?, 'c', 'carol', ?, ?, NULL)", [(s, t, 1000 + s) for s, t in texts.items()])
            # A second room: export.py needs at least two windows to hold one out.
            db.executemany("INSERT INTO messages VALUES (?, 'd', 'uma', ?, ?, NULL)", [(10 + i, f"line {i}", 1100 + i) for i in range(5)])
            db.commit()
            with open(f"{d}/spelling.jsonl", "w") as f:
                for seq, original, corrected in [(1, "cna we ship it?", "can we ship it?"), (2, "teh tests pass", "the tests pass"),
                                                 (3, "edited befor", "edited before")]:
                    f.write(json.dumps({"seq": seq, "sha256": spelling.sha(original), "text": corrected}) + "\n")
            json.dump([4], open(f"{d}/exclude.json", "w"))
            out = f"{d}/data"
            subprocess.run([sys.executable, "export.py", "--db", db_path, "--people", "carol,uma", "--cutoff",
                            "2099-01-01T00:00:00+00:00", "--out", out, "--corrections", f"{d}/spelling.jsonl",
                            "--exclude", f"{d}/exclude.json"], cwd=FINETUNE, check=True, capture_output=True)
            text = "".join(json.loads(line)["text"] for split in ("train", "heldout") for line in open(f"{out}/{split}.jsonl"))
            stats = json.load(open(f"{out}/stats.json"))
        self.assertIn("can we ship it?", text)
        self.assertIn("the tests pass", text)
        self.assertNotIn("cna we", text)
        # A message edited after its correction keeps its own text; the test message is not trained on.
        self.assertIn("edited since it was corrected", text)
        self.assertNotIn("a test message", text)
        self.assertEqual((stats["spelling_corrected"], stats["excluded"]), (2, 1))


if __name__ == "__main__":
    unittest.main()
