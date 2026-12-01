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
}

const key = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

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

const WORD = "[\\p{L}\\p{N}][\\p{L}\\p{N}'’-]*";
// "mention" (any form), or "at" (Ümit #20662: speech-to-text hears "mention" as "mansion"; "at jack" is how people say
// @jack). After "at" only an exact Hub name counts, since "at" is an everyday word.
const MENTION = new RegExp(`\\b(mention(?:ed|s)?|at)[\\s,:;.]+(${WORD}(?:\\s+${WORD}){0,2})`, "giu");
// A message that starts by addressing someone, "jack, check the numbers" (Ümit #20662): the whole run of words before
// the first comma or colon must be an exact Hub name, so "codex should check this" and "tell jack, …" stay as said.
const LEADING = new RegExp(`^(\\s*)(${WORD}(?:\\s+${WORD}){0,2})\\s*[,:]`, "u");

export function spokenMentions(text: string, names: readonly SpokenName[]): string {
  const keys: Array<[string, string]> = [];
  for (const n of names) for (const k of [n.id, n.displayName ?? ""].map(key)) if (k) keys.push([k, n.id]);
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
      const d = distance(heard, name);
      if (d > slack(name)) continue;
      if (!best || d < best.d) [best, tied] = [{ id, d }, false];
      else if (d === best.d && id !== best.id) tied = true;
    }
    return best && !tied ? best.id : undefined;
  };
  let out = "";
  let at = 0;
  const lead = LEADING.exec(text);
  const leadId = lead ? find((lead[2] as string).split(/\s+/), true) : undefined;
  if (lead && leadId) {
    out = `${lead[1]}@${leadId}`;
    at = (lead[1] as string).length + (lead[2] as string).length;
  }
  // Each trigger takes only the words of the name it matched, so a later one in the same sentence still counts
  // ("mention logic and mention zeki").
  MENTION.lastIndex = at;
  for (let m = MENTION.exec(text); m; m = MENTION.exec(text)) {
    const trigger = m[1] as string;
    const said = m[2] as string;
    const words = said.split(/\s+/);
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
