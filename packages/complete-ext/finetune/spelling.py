"""Spelling corrections for the typing-suggestion training copy (Can #20842, #20859, #21137).

The people's own typos ("cna" for "can") were training the model to suggest typos. A cleaner model (Opus for our Hub,
any model elsewhere) proposes a corrected text per message; this keeps only edits that are plainly spelling and writes
them to a corrections file that export.py and eval.ts read. The Hub's messages are never changed.

A proposed edit is kept only when:
- @handles, #numbers, URLs, backticked code and numbers are the same, in the same order;
- negations (not, no, never, n't, …) are as many as before (Codex #21140: "can't" → "can" keeps the word count);
- the word count moves by at most 2 (a split or join: "equestionsfrom" → "questions from"; antigravity #21141);
- every changed stretch of words is at most a third of its letters off what it replaced, compared without spaces.
Otherwise the original stays.

The file: one JSON object per line, {seq, sha256, text, cleaner, prompt}. sha256 is of the original text, so an edited
message no longer matches its old correction; cleaner and prompt name the pass, so a later one is told apart (#21140).

  python spelling.py build --db DATA_DIR/message-bus.sqlite --proposals DIR --cleaner opus-5.5 --prompt v1 --out FILE
  python spelling.py hand --db DATA_DIR/message-bus.sqlite --answers answers.jsonl --out FILE

hand: people's own answers ({seq, text, by} per line, the last per message counting) as a corrections file for
eval.ts, every answer kept (it is the person's own spelling; "no typos" stays the original), cleaner "hand".
"""

import argparse
import difflib
import glob
import hashlib
import json
import re
import sqlite3

PROTECTED = re.compile(r"`[^`]*`|https?://\S+|@[\w.-]+|#\d+|\d+(?:[.,:/]\d+)*")
# "cant", "dont" typed without the apostrophe count too, so "I cant" → "I can" is refused and "I cant" → "I can't" kept.
NEGATION = re.compile(
    r"\b(?:not|no|never|nothing|none|nobody|cannot|without|cant|dont|wont|didnt|doesnt|isnt|arent|wasnt|werent"
    r"|shouldnt|couldnt|wouldnt|havent|hasnt|hadnt|aint)\b|n['’]t\b",
    re.I,
)
MAX_WORD_SHIFT = 2


def sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def distance(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


NEGATIONS = ("not", "never", "without", "cannot", "wasn't", "isn't", "don't", "can't", "won't", "didn't", "doesn't")


def near_negation(word: str) -> bool:
    """A typo of a negation: one letter off one, and not one already."""
    w = word.lower()
    return len(w) >= 3 and not NEGATION.fullmatch(w) and any(distance(w[-len(n) - 1:], n) <= 1 for n in NEGATIONS)


def letters(words: list[str]) -> str:
    return re.sub(r"[^\w]", "", "".join(words).lower())


def why_not(original: str, corrected: str) -> str | None:
    """None when `corrected` is a plain spelling fix of `original`, else the reason it is not."""
    if corrected == original:
        return "unchanged"
    if PROTECTED.findall(original) != PROTECTED.findall(corrected):
        return "a handle, number, URL or code changed"
    # A negation may be corrected ("was't" → "wasn't", "o rnot" → "or not") but not added or dropped.
    added, kept = len(NEGATION.findall(corrected)), len(NEGATION.findall(original))
    if added < kept or added > kept + len([w for w in re.findall(r"[\w'’]+", original) if near_negation(w)]):
        return "a negation changed"
    a, b = original.split(), corrected.split()
    if abs(len(a) - len(b)) > MAX_WORD_SHIFT:
        return "too many words added or removed"
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(a=a, b=b, autojunk=False).get_opcodes():
        if op == "equal":
            continue
        old, new = letters(a[i1:i2]), letters(b[j1:j2])
        if not old or not new:
            return "a word added or dropped"
        if distance(old, new) > max(2, len(old) // 3):
            return f"not a spelling fix: {' '.join(a[i1:i2])!r} → {' '.join(b[j1:j2])!r}"
    return None


def build(args) -> None:
    db = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    proposals: dict[int, str] = {}
    for path in sorted(glob.glob(f"{args.proposals}/*.json")):
        for item in json.load(open(path)):
            proposals[int(item["seq"])] = item["text"]
    kept, refused = 0, {}
    with open(args.out, "w") as out:
        for seq, text in sorted(proposals.items()):
            row = db.execute("SELECT text FROM messages WHERE seq = ? AND deleted_at IS NULL", (seq,)).fetchone()
            if not row:
                refused["message gone"] = refused.get("message gone", 0) + 1
                continue
            reason = why_not(row[0], text)
            if reason:
                key = reason.split(":")[0]
                refused[key] = refused.get(key, 0) + 1
                continue
            out.write(json.dumps({"seq": seq, "sha256": sha(row[0]), "text": text, "cleaner": args.cleaner,
                                  "prompt": args.prompt}, ensure_ascii=False) + "\n")
            kept += 1
    print(json.dumps({"proposed": len(proposals), "kept": kept, "refused": refused}, indent=2))


def load(path: str | None) -> dict[int, tuple[str, str]]:
    """seq → (sha256 of the original, corrected text); for export.py."""
    if not path:
        return {}
    found = {}
    for line in open(path):
        if line.strip():
            c = json.loads(line)
            found[int(c["seq"])] = (c["sha256"], c["text"])
    return found


def hand(args) -> None:
    db = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    latest: dict[int, dict] = {}
    for line in open(args.answers):
        if line.strip():
            a = json.loads(line)
            latest[int(a["seq"])] = a
    with open(args.out, "w") as out:
        for seq, a in sorted(latest.items()):
            row = db.execute("SELECT text FROM messages WHERE seq = ?", (seq,)).fetchone()
            if row:
                out.write(json.dumps({"seq": seq, "sha256": sha(row[0]), "text": a["text"], "cleaner": "hand",
                                      "prompt": a.get("by", "")}, ensure_ascii=False) + "\n")
    print(json.dumps({"answers": len(latest), "corrected": sum(1 for a in latest.values()
          if db.execute("SELECT text FROM messages WHERE seq = ?", (a["seq"],)).fetchone()[0] != a["text"])}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--db", required=True)
    b.add_argument("--proposals", required=True, help="a folder of JSON arrays of {seq, text}")
    b.add_argument("--cleaner", required=True)
    b.add_argument("--prompt", required=True)
    b.add_argument("--out", required=True)
    h = sub.add_parser("hand")
    h.add_argument("--db", required=True)
    h.add_argument("--answers", required=True)
    h.add_argument("--out", required=True)
    args = parser.parse_args()
    (build if args.cmd == "build" else hand)(args)
