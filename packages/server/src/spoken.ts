// "mention codex" said in a voice message becomes @codex (Can #19276, #19278), so a spoken message can wake and notify
// like a typed one. Only for a name on the Hub: an agent's id or display name, a person's id. Three ways to say it:
// - "mention NAME" anywhere. Speech-to-text writes these loosely, so (Can #19280, #19281): "mention", "mentioned" or
//   "mentions", then commas, colons or dots before the name ("mention, message-bus"); up to three words after it are
//   tried together, with spaces, hyphens, case, a trailing "s" and punctuation ignored; a name may be a letter or two
//   off ("message box" for message-bus), when only one Hub name is that close.
// - "at NAME" at the start of a sentence or after a comma ("At jack, …"; Ümit #20662: "mention" is often heard as
//   "mansion"). The name must be exact, since "look at status" is everyday speech.
// - "NAME," opening the message ("jack, check the numbers"; Ümit #20662), the name exact.
// The longest match wins; anything else stays as it was said.

export interface SpokenName {
  id: string;
  displayName?: string;
  /** A person: said without a comma as a message's first word, their name is too often an everyday word ("Can you…"). */
  person?: boolean;
}

// Letters with marks keep their letter ("Ümit" is umit, Can #20979), the dotless ı is i.
const key = (s: string): string =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").replace(/ı/g, "i").toLowerCase().replace(/[^a-z0-9]/g, "");

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min((prev[j] as number) + 1, (row[j - 1] as number) + 1, (prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length] as number;
}

/** Letters a heard name may be off by: none for short names, where a near miss is another word. */
const slack = (k: string): number => (k.length >= 8 ? 2 : k.length >= 5 ? 1 : 0);

/** Words one letter off an agent's usual name that people say all day: "the code" does not ask codex. */
const EVERYDAY_NEAR = new Set(["code", "codes", "coded", "coder", "codec", "login", "trading", "reading"]);

/** As it sounds, not as it is spelled: Turkish speech-to-text writes codex "Kodeks" and toolbench "Tulbenç" (Ümit #43497). */
const sound = (k: string): string =>
  k.replace(/ck|ch|[cq]/g, "k").replace(/x/g, "ks").replace(/w/g, "v").replace(/ph/g, "f").replace(/oo/g, "u");

/** Whether the heard `word` is `name`, or off by no more than a mishearing. */
export function soundsLike(word: string, name: string): boolean {
  if (key(word) !== key(name) && EVERYDAY_NEAR.has(key(word))) return false;
  return near(key(word), key(name)) || near(sound(key(word)), sound(key(name)));
}

function near(heard: string, known: string): boolean {
  return known !== "" && Math.min(distance(heard, known), heard.endsWith("s") ? distance(heard.slice(0, -1), known) : Infinity) <= slack(known);
}

const WORD = "[\\p{L}\\p{N}][\\p{L}\\p{N}'’-]*";
// "mention" (any form), or "at" (Ümit #20662: speech-to-text hears "mention" as "mansion"; "at jack" is how people say
// @jack). After "at" only an exact Hub name counts, since "at" is an everyday word.
const MENTION = new RegExp(`\\b(mention(?:ed|s|ing)?|at)[\\s,:;.]+(${WORD}(?:\\s+${WORD}){0,2})`, "giu");
// Someone addressed by name, "jack, check the numbers", "… this and that. Codex, review this" or "It's a test, codex,
// review this" (Ümit #20662, #20715, #20719): at the start, after a sentence's end or after a comma, an exact Hub name
// followed by a comma or colon. A list stays as said: the next word may not be "and"/"or", nor a Hub name that goes on
// with a comma, "and" or "or" ("webapp, docs, and codex"); "Astra, bench is offline" still mentions astra (Astra and
// Neon review R13). "tell jack, …" stays as said.
const LEADING = new RegExp(
  `(^\\s*|[.!?,;]\\s+)(${WORD}(?:\\s+${WORD}){0,2})(?=\\s*[,:]\\s*(?:(${WORD})(\\s*,|\\s+(?:and|or)\\b)?)?)`,
  "giu",
);
// The message's very first words, an exact Hub name with no comma after it (Can #20908: "message-bus trying it as the
// first word"; speech-to-text often drops the comma).
const FIRST = new RegExp(`^(\\s*)(${WORD}(?:\\s+${WORD}){0,2})(?=\\s)`, "u");
const EVERYDAY = new Set(["status", "system", "task", "all"]);
// The message's first words alone before a comma, dot, colon or question mark, then more: a name said on its own, so
// one a letter or two off counts and a leading "a"/"the" goes (Ümit #20916–#20921: "Message was, …", "A message
// bus. …", "Message box. …", "Codets. …" for message-bus and codex).
const OPENER = new RegExp(`^(\\s*)(?:(?:a|an|the)\\s+)?(${WORD}(?:\\s+${WORD}){0,2})(?=\\s*[,.:!?]\\s*\\S)`, "iu");
// The same at the end: a name said alone as the message's last sentence, "… Change that. Message pass." (Ümit #20935).
const CLOSER = new RegExp(`([.!?]\\s+)(?:(?:a|an|the)\\s+)?(${WORD}(?:\\s+${WORD}){0,2})(?=\\s*[.!?]*\\s*$)`, "iu");
// Addressed at the end, "… without saying it before, message-bus?" (Can #20906): after a comma, an exact Hub name that
// ends the sentence. The word before the comma may not be a Hub name, so a list ending a sentence ("we saw codex,
// umit.") stays as said.
const TRAILING = new RegExp(`(\\S)(,\\s+)(${WORD}(?:\\s+${WORD}){0,2})(?=\\s*[.!?]+(?:\\s|$)|\\s*$)`, "gu");
// Anywhere, without punctuation: an exact Hub name right before "review" or "check" ("… and then codex review this";
// Ümit #20719, Codex #20725).
const COMMAND = new RegExp(`(^|[^\\p{L}\\p{N}@'’-])(${WORD})(?=\\s+(?:please\\s+)?(?:review|check)\\b)`, "giu");

/** `strict`: only "mention NAME" (not "mentioned"), "at NAME" and "NAME, …", for talk that names agents in passing. */
export function spokenMentions(text: string, names: readonly SpokenName[], strict = false): string {
  const keys: Array<[string, string]> = [];
  const people = new Set(names.filter((n) => n.person).map((n) => n.id));
  for (const n of names) for (const k of [n.id, n.displayName ?? ""].map(key)) if (k) keys.push([k, n.id]);
  // People say an agent by its id's first part when that is long and no other name has it: "anti-gravity" for
  // antigravity-benchmark (Ümit #20932). Not short ones ("message" is everyday speech) nor shared ones.
  const firsts = new Map<string, string[]>();
  for (const n of names) {
    const first = key(n.id.split(/[-@]/)[0] ?? "");
    if (first.length >= 9 && first !== key(n.id)) firsts.set(first, [...(firsts.get(first) ?? []), n.id]);
  }
  for (const [first, ids] of firsts) if (ids.length === 1 && !keys.some(([k]) => k === first)) keys.push([first, ids[0] as string]);
  const find = (words: string[], exactOnly: boolean): string | undefined => {
    const heard = key(words.join(""));
    if (!heard) return undefined;
    for (const k of [heard, heard.endsWith("s") ? heard.slice(0, -1) : ""]) {
      const exact = keys.find(([name]) => name === k);
      if (exact) return exact[1];
    }
    if (exactOnly) return undefined;
    // Closest Hub name within its slack; two different names equally close: neither.
    let best: { id: string; d: number } | undefined;
    let tied = false;
    for (const [name, id] of keys) {
      const d = Math.min(distance(heard, name), heard.endsWith("s") ? distance(heard.slice(0, -1), name) : Infinity);
      if (d > slack(name)) continue;
      if (!best || d < best.d) [best, tied] = [{ id, d }, false];
      else if (d === best.d && id !== best.id) tied = true;
    }
    return best && !tied ? best.id : undefined;
  };
  const addressed = text.replace(
    LEADING,
    (whole, start: string, said: string, next: string | undefined, goesOn: string | undefined) => {
      const id = find(said.split(/\s+/), true);
      const list = next !== undefined && (/^(and|or)$/i.test(next) || (goesOn !== undefined && find([next], true)));
      return id && !list ? `${start}@${id}` : whole;
    },
  );
  const loosely = (addressed: string): string => {
    const opener = (s: string): string =>
      s.replace(OPENER, (whole, start: string, said: string) => {
        if (/^(mention(ed|s|ing)?|at)\b/i.test(said)) return whole;
        const id = find(said.split(/\s+/), false);
        return id && !EVERYDAY.has(id) ? `${start}@${id}` : whole;
      });
    const opened = /^\s*@/.test(addressed)
      ? addressed
      : /^\s*@/.test(opener(addressed))
        ? opener(addressed)
        : addressed.replace(FIRST, (whole, start: string, said: string) => {
          // The longest run of first words that is a Hub name ("ml train" before "ml").
          const words = said.split(/\s+/);
          for (let n = words.length; n >= 1; n--) {
            const id = find(words.slice(0, n), true);
            // Hub names that are everyday words open many sentences ("Status: …", "Task done"): not these.
            if (id && !EVERYDAY.has(id) && !people.has(id)) return `${start}@${id}${said.slice(words.slice(0, n).join(" ").length)}`;
          }
          return whole;
        });
    const ended = opened.replace(TRAILING, (whole, last: string, comma: string, said: string, offset: number, all: string) => {
      const before = /([\p{L}\p{N}'’-]+)$/u.exec(all.slice(0, offset) + last)?.[1] ?? "";
      const id = find(said.split(/\s+/), true);
      // After "mention," the mention rule below takes it, with the trigger word.
      const trigger = /^(mention(ed|s|ing)?|at)$/i.test(before);
      return id && !trigger && !find([before], true) ? `${last}${comma}@${id}` : whole;
    });
    const closed = ended.replace(CLOSER, (whole, end: string, said: string) => {
      if (/^(mention(ed|s|ing)?|at)\b/i.test(said)) return whole;
      const id = find(said.split(/\s+/), false);
      return id && !EVERYDAY.has(id) ? `${end}@${id}` : whole;
    });
    return closed.replace(COMMAND, (whole, start: string, said: string) => {
      // An agent told to review or check. A person's name there is someone's review ("Ship it after Leo's review",
      // the phone demo's take wrote "@leo review"), so neither a person nor a possessive counts.
      if (/['’]s$/iu.test(said)) return whole;
      const id = find([said], true);
      return id && !people.has(id) && !EVERYDAY.has(id) ? `${start}@${id}` : whole;
    });
  };
  text = strict ? addressed : loosely(addressed);
  let out = "";
  let at = 0;
  // Each trigger takes only the words of the name it matched, so a later one in the same sentence still counts
  // ("mention logic and mention zeki").
  MENTION.lastIndex = 0;
  for (let m = MENTION.exec(text); m; m = MENTION.exec(text)) {
    const trigger = m[1] as string;
    const said = m[2] as string;
    const words = said.split(/\s+/);
    if (strict && !/^(mention|at)$/i.test(trigger)) {
      MENTION.lastIndex = m.index + trigger.length;
      continue;
    }
    // No Hub name here: look again right after this trigger word, not after the words it tried.
    MENTION.lastIndex = m.index + trigger.length;
    for (let n = words.length; n >= 1; n--) {
      if (trigger.toLowerCase() === "at" && !/(^|[.!?,;:])$/.test(text.slice(0, m.index).trimEnd())) break;
      const id = find(words.slice(0, n), trigger.toLowerCase() === "at");
      if (!id) continue;
      const taken = (new RegExp(`^${WORD}(?:\\s+${WORD}){${n - 1}}`, "u").exec(said) as RegExpExecArray)[0];
      out += `${text.slice(at, m.index)}@${id}`;
      at = m.index + m[0].length - said.length + taken.length;
      MENTION.lastIndex = at;
      break;
    }
  }
  return out + text.slice(at);
}
