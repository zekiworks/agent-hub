// Message search (Can #20088, #20094), shared by the Hub (which picks the hits) and the website (which ranks and marks
// them). Two ways to match:
// - "fuzzy" (the default): every typed word matches a word of the message: the same word, a word it starts
//   ("deplo" → "deployed"), a word it is part of (3+ letters), or one with a typo or two (1 from 4 letters, 2 from 8).
//   The whole query as written also matches where it appears, even inside a word, as search always did; and typed
//   words also match written as one ("pass key" → "passkey").
// - "words": whole words only: every typed word is a word of the message; no typos, no parts of words.
// Both ignore case and Turkish letters (ı i, ş s, ğ g, ü u, ö o, ç c), so a keyboard without them finds them.

export type SearchMatch = "fuzzy" | "words";

/** Where a hit matched: [start, end) in the text as written, and how close it is (0 = as typed; lower is better). */
export interface TextMatch {
  score: number;
  spans: Array<[number, number]>;
}

export interface SearchQuery {
  mode: SearchMatch;
  /** The typed words, folded. */
  words: string[];
  /** The whole query folded, spaces kept single: matched anywhere in "fuzzy". */
  phrase: string;
  /** The typed words joined ("pass key" → "passkey"), when there are several. */
  joined: string | undefined;
  /** Per typed word (the joined one last), the cost of each folded text word seen so far; -1 = no match. */
  memo: Array<Map<string, number>>;
  /**
   * Names typed with "@" ("@can", "@message-bus"), folded, without the "@": each must be in the text as that mention,
   * never as the plain word (Can #21772: "@can" found every "can").
   */
  mentions: string[];
}

const WORD = /[\p{L}\p{N}]+/gu;
const MARKS = /\p{M}/gu;
const NON_ASCII = /[^\x00-\x7f]/;
const NON_ASCII_ALL = /[^\x00-\x7f]/g;
const folds = new Map<string, string>();

/**
 * One character folded: lower case, accents and Turkish letters to their plain ones. Always as long as the character
 * (else left as it is), so a folded text lines up with the text as written.
 */
function foldChar(c: string): string {
  let f = folds.get(c);
  if (f === undefined) {
    f = c === "ı" || c === "I" || c === "İ" ? "i" : c.toLowerCase().normalize("NFD").replace(MARKS, "");
    if (f.length !== c.length) f = c.toLowerCase().length === c.length ? c.toLowerCase() : c;
    folds.set(c, f);
  }
  return f;
}

/** Text folded the same way the search compares it; the same length as the text. */
export function foldText(text: string): string {
  const lower = text.toLowerCase();
  if (!NON_ASCII.test(text)) return lower;
  // toLowerCase keeps the length except for a few letters (İ → i̇); fold those one character at a time.
  if (lower.length === text.length) return lower.replace(NON_ASCII_ALL, foldChar);
  let out = "";
  for (const c of text) out += c.charCodeAt(0) < 0x80 ? c.toLowerCase() : foldChar(c);
  return out;
}

export function searchQuery(query: string, mode: SearchMatch = "fuzzy"): SearchQuery {
  const all = foldText(query.trim());
  const mentions = [...all.matchAll(MENTION)].map((m) => m[1]!.replace(/[._-]+$/, ""));
  const folded = all.replace(MENTION, " ").trim();
  const words = folded.match(WORD) ?? [];
  const joined = words.length > 1 ? words.join("") : undefined;
  return {
    mode,
    words,
    phrase: folded.replace(/\s+/g, " "),
    joined,
    memo: [...words, ...(joined ? [joined] : [])].map(() => new Map<string, number>()),
    mentions,
  };
}

/** "@name" in a query: a Hub id, letters, digits, ".", "_" and "-". */
const MENTION = /(?<![\p{L}\p{N}])@([\p{L}\p{N}][\p{L}\p{N}._-]*)/gu;

/** Typos allowed in a typed word of this length. */
function typosAllowed(length: number): number {
  return length >= 8 ? 2 : length >= 4 ? 1 : 0;
}

/** Edits (insert, delete, change, swap two neighbours) from a to b, or max + 1 when it is more than `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      row.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}

/** How a typed word matches a word of the text (both folded): its cost, or -1 when it does not. */
function wordCost(typed: string, word: string, mode: SearchMatch): number {
  if (typed === word) return 0;
  if (mode === "words") return -1;
  if (word.startsWith(typed)) return 0.25;
  if (typed.length >= 3 && word.includes(typed)) return 0.5;
  const max = typosAllowed(typed.length);
  if (max === 0) return -1;
  // The typed word against the text word, or against its start (a typo in a word still being typed).
  let best = max + 1;
  for (const length of [typed.length - 1, typed.length, typed.length + 1, word.length]) {
    if (length < 1 || length > word.length) continue;
    const d = editDistance(typed, word.slice(0, length), max) + (length < word.length ? 0.25 : 0);
    if (d < best) best = d;
  }
  return best <= max ? best : -1;
}

/**
 * Pieces of a typed word one of which a match keeps as typed: an edit spoils at most two neighbouring pieces (a swap
 * across their border), so 2n + 1 pieces for n typos (the word itself for none).
 */
function pieces(typed: string, mode: SearchMatch): string[] {
  const n = mode === "fuzzy" ? 2 * typosAllowed(typed.length) + 1 : 1;
  const size = Math.ceil(typed.length / n);
  const out: string[] = [];
  for (let at = 0; at < typed.length; at += size) out.push(typed.slice(at, at + size));
  return out;
}

/**
 * Whether, and how well, `text` matches the query; undefined when it does not. `folded` is foldText(text) when the
 * caller keeps it (the Hub does, so a search does not fold every message again).
 */
export function matchText(text: string, query: SearchQuery, folded = foldText(text)): TextMatch | undefined {
  const tagged: Array<[number, number]> = [];
  for (const id of query.mentions) {
    const before = tagged.length;
    const at = `@${id}`;
    for (let i = folded.indexOf(at); i >= 0; i = folded.indexOf(at, i + 1)) {
      const end = i + at.length;
      // A whole mention: not inside an address ("x@can.com") nor the start of a longer id ("@candidate", "@can-2").
      if (i > 0 && isWordChar(folded, i - 1)) continue;
      if (end < folded.length && (isWordChar(folded, end) || folded[end] === "-" || folded[end] === "_")) continue;
      tagged.push([i, end]);
    }
    if (tagged.length === before) return undefined;
  }
  const byStart = (a: [number, number], b: [number, number]): number => a[0] - b[0];
  if (query.phrase === "") return tagged.length > 0 ? { score: 0, spans: tagged.sort(byStart) } : undefined;
  const hit = matchWords(query, folded);
  if (hit && tagged.length > 0) hit.spans = [...hit.spans, ...tagged].sort(byStart);
  return hit;
}

/** The typed words (without the mentions) against the folded text. */
function matchWords(query: SearchQuery, folded: string): TextMatch | undefined {
  if (query.mode === "fuzzy") {
    const at = folded.indexOf(query.phrase);
    if (at >= 0) return { score: 0, spans: [[at, at + query.phrase.length]] };
  }
  if (query.words.length === 0) return undefined;
  const typed = [query.words];
  if (query.joined && query.mode === "fuzzy") typed.push([query.joined]);
  let best: TextMatch | undefined;
  for (const list of typed) {
    const joined = list !== query.words;
    let score = joined ? 0.5 : 0; // a joined match ("pass key" → "passkey") ranks a little below the words apart
    const spans: Array<[number, number]> = [];
    let all = true;
    for (let i = 0; i < list.length && all; i++) {
      const memo = query.memo[joined ? query.words.length : i]!;
      let wordBest = -1;
      // A word matched with up to n typos keeps one of the typed word's pieces (above) as typed, so only words around
      // where a piece is are worth comparing; the rest of the text is never split up.
      const seen = new Set<number>();
      for (const piece of pieces(list[i]!, query.mode)) {
        for (let at = folded.indexOf(piece); at >= 0; at = folded.indexOf(piece, at + 1)) {
          let start = at;
          while (start > 0 && isWordChar(folded, start - 1)) start--;
          if (seen.has(start)) continue;
          seen.add(start);
          let end = at;
          while (end < folded.length && isWordChar(folded, end)) end++;
          if (end === start) continue;
          const word = folded.slice(start, end);
          let cost = memo.get(word);
          if (cost === undefined) {
            cost = wordCost(list[i]!, word, query.mode);
            memo.set(word, cost);
          }
          if (cost < 0) continue;
          spans.push([start, end]);
          if (wordBest < 0 || cost < wordBest) wordBest = cost;
        }
      }
      if (wordBest < 0) all = false;
      else score += wordBest;
    }
    if (all && (!best || score < best.score)) best = { score, spans };
  }
  if (!best) return undefined;
  best.spans.sort((a, b) => a[0] - b[0]);
  return best;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Whether the folded text's character at `i` belongs to a word (letters and digits). */
function isWordChar(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  if (c < 0x80) return (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
  return WORD_CHAR.test(text[i]!);
}
